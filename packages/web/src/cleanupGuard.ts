import { lstat, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { classifyProjectOutput, assertPathWithinAllowedRoots, rejectSymlinkOrJunction, type AgentBayLedger,
  type DryRunPlan, type ScanItem, type ScanRegistry } from '@agentbay/core';

// Only the server holds the fingerprints. A client can confirm a plan, never supply its evidence.
export async function fingerprint(file: string) {
  await rejectSymlinkOrJunction(file);
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) throw Error();
  const handle = await open(file, 'r');
  try {
    const identity = (s: typeof before) => [s.dev,s.ino,s.nlink,s.size,s.mtimeNs,s.ctimeNs].join(':');
    const key = identity(before);
    if (identity(await handle.stat({ bigint: true })) !== key) throw Error();
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    await rejectSymlinkOrJunction(file);
    if (identity(await lstat(file, { bigint: true })) !== key) throw Error();
    return { key, sha: hash.digest('hex'), bytes: Number(before.size) };
  } finally { await handle.close(); }
}

async function evidence(item: ScanItem, roots: string[], ledger: AgentBayLedger) {
  if (item.locked || item.isDirectoryGroup || item.staleArchive || item.copyUnavailable || item.riskTier === 'protected') throw Error();
  const file = assertPathWithinAllowedRoots(item.path, roots);
  const cache = item.riskTier === 'safe' && !item.unarchivedWarning && !item.isWorkspaceFile &&
    !/backup/i.test(item.category);
  const saved = cache ? undefined : ledger.hasArchiveWithSha(item.projectId || 'unclaimed', file);
  if (!cache && (classifyProjectOutput(item).kind === 'excluded' || !saved || !ledger.hasArchive(item.toolId, file))) throw Error();
  const source = await fingerprint(file);
  if (source.bytes !== item.sizeBytes) throw Error();
  if (!saved) return JSON.stringify([file,source]);
  const copy = await fingerprint(saved.archivedPath);
  if (source.key === copy.key || source.sha !== saved.sha256 || copy.sha !== saved.sha256) throw Error();
  return JSON.stringify([file,source,saved.archivedPath,copy]);
}

export async function guardPreview(plan: DryRunPlan, registry: ScanRegistry, roots: string[], ledger: AgentBayLedger, keeper?: ScanItem) {
  const keep = async () => {
    if (!keeper || keeper.locked || keeper.isDirectoryGroup || keeper.riskTier === 'protected' ||
        keeper.riskTier === 'safe' || classifyProjectOutput(keeper).kind === 'excluded' || await registry.isLocked(keeper)) throw Error();
    const value = await fingerprint(assertPathWithinAllowedRoots(keeper.path, roots));
    if (value.bytes !== keeper.sizeBytes) throw Error();
    return value;
  };
  const retained = keeper && await keep();
  async function bound(item: ScanItem) {
    const proof = await evidence(item,roots,ledger);
    if (retained) {
      const source = await fingerprint(item.path);
      const current = await keep();
      if (source.key === current.key || current.key !== retained.key || current.sha !== retained.sha ||
          source.sha !== current.sha || item.riskTier === 'safe') throw Error();
    }
    return proof;
  }
  const proofs = new Map<string,string>();
  for (const row of plan.items) {
    if (row.action !== 'trash_clean') continue;
    const item = registry.getById(row.itemId);
    try {
      if (!item || await registry.isLocked(item)) throw Error();
      proofs.set(row.itemId, await bound(item));
      row.reason = item.riskTier === 'safe' ? '已核验缓存或临时文件' : '归档校验通过，回收后原路径将失效';
    } catch {
      row.action = 'skip';
      row.reason = item?.isDirectoryGroup ? '目录成员未逐项核验，暂不回收' : '缺少有效归档，或文件状态无法核验';
    }
  }
  const expires = Date.now() + 120_000;
  return {
    plan, expires,
    async verify(item: ScanItem) {
      const proof = proofs.get(item.itemId);
      return !!proof && proof === await bound(item) && Date.now() < expires &&
        !await registry.isLocked(item);
    },
  };
}

// Read-only comparison. Never forward file bodies, hashes or absolute paths to the browser.
export async function duplicateGroups(items: ScanItem[], registry: ScanRegistry, roots: string[]) {
  const sizes=new Map<number,ScanItem[]>();
  const seen=new Set<string>();
  for(const item of items) {
    if (item.locked || item.isDirectoryGroup || item.riskTier === 'protected' ||
        item.riskTier === 'safe' || classifyProjectOutput(item).kind === 'excluded') continue;
    const key=process.platform==='win32'?item.path.toLowerCase():item.path;
    if(seen.has(key)) continue;
    seen.add(key);
    if (!sizes.has(item.sizeBytes)) sizes.set(item.sizeBytes,[]);
    sizes.get(item.sizeBytes)!.push(item);
  }
  const equal=new Map<string,string[]>();
  let skipped=0;
  for (const list of sizes.values()) {
    if(list.length<2) continue;
    for(const item of list) {
      try {
        if(await registry.isLocked(item)) throw Error();
        const {sha,bytes}=await fingerprint(assertPathWithinAllowedRoots(item.path,roots));
        if (bytes!==item.sizeBytes) throw Error();
        if (!equal.has(sha)) equal.set(sha,[]);
        equal.get(sha)!.push(item.itemId);
      } catch { skipped++; }
    }
  }
  return { groups:[...equal.values()].filter(group=>group.length>1),skipped };
}
