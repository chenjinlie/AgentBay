import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { contains, type ScanRegistry } from './adapters.js';
import { createDryRunPlan, executeTrashClean } from './cleaner.js';
import type { AgentBayLedger } from './ledger.js';
import { assertSafeArchiveTargetDir, manifestPathFor, portablePath, readArchiveManifest } from './manifest.js';
import { assertPathWithinAllowedRoots, rejectSymlinkOrJunction, isRedirectStub } from './security.js';
import type { ArchiveManifestEntry, ArchiveRequest, LedgerEntry, ScanItem } from './types.js';

export { assertSafeArchiveTargetDir, portablePath };

interface ArchiveOptions {
  allowedRoots: string[];
  projectRoot?: string;
  allowedArchiveRoots?: string[];
  trashFn?: (paths: string[]) => Promise<void>;
}

export async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function* filesUnder(file: string, roots: string[], directory: boolean): AsyncGenerator<string> {
  assertPathWithinAllowedRoots(file, roots);
  await rejectSymlinkOrJunction(file);
  const stat = await lstat(file);
  if (!directory && stat.isFile()) {
    if (!await isRedirectStub(file)) yield file;
    return;
  }
  if (!directory || !stat.isDirectory()) throw new Error('Source type changed');
  for (const child of await readdir(file, { withFileTypes: true })) {
    if (child.isDirectory() || child.isFile()) {
      yield* filesUnder(path.join(file, child.name), roots, child.isDirectory());
    }
  }
}

async function existingDigest(file: string) {
  try {
    await rejectSymlinkOrJunction(file);
    if (!(await lstat(file)).isFile()) throw new Error('Unsafe destination');
    return await digest(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function destination(dir: string, source: string, sha: string, prior: string | undefined,
  conflict: ArchiveRequest['onConflict']) {
  if (prior && path.relative(dir, path.dirname(prior)) === '' && await existingDigest(prior) === sha) {
    return { file: prior, duplicate: true, versioned: false };
  }
  const { name, ext, base } = path.parse(source);
  for (let version = 1; ; version++) {
    const file = path.join(dir, version === 1 ? base : name + '.v' + version + '.' + sha.slice(0, 8) + ext);
    const existing = await existingDigest(file);
    if (!existing || existing === sha) return { file, duplicate: !!existing, versioned: version > 1 };
    if (conflict === 'skip') return;
  }
}

async function verifiedCopy(source: string, target: string, sha: string) {
  await rejectSymlinkOrJunction(source);
  await rejectSymlinkOrJunction(path.dirname(target));
  // Only a file successfully created by this operation can be removed on failure.
  const handle = await open(target, 'wx', 0o600);
  try {
    await pipeline(createReadStream(source), handle.createWriteStream());
    if (await existingDigest(target) !== sha) throw new Error('SHA256 mismatch');
  } catch (error) {
    await handle.close();
    await unlink(target);
    throw error;
  }
}

function appendManifest(dir: string, entry: ArchiveManifestEntry) {
  const manifest = readArchiveManifest(dir) ?? {
    version: 1, projectId: entry.projectId, updatedAt: entry.archivedAt, entries: [],
  };
  if (manifest.projectId !== entry.projectId) throw new Error('Different archive project');
  const existing = manifest.entries.find(e => e.originalPath === entry.originalPath &&
    e.archivedPath === entry.archivedPath && e.sha256 === entry.sha256);
  if (existing) return existing;
  manifest.entries.push(entry);
  manifest.updatedAt = entry.archivedAt;
  const file = manifestPathFor(dir);
  const tmp = file + '.' + randomUUID() + '.tmp';
  const json = JSON.stringify(manifest, (key, value) =>
    key === 'originalPath' || key === 'archivedPath' ? portablePath(value) : value, 2);
  writeFileSync(tmp, json + '\n', { flag: 'wx', mode: 0o600 });
  try { renameSync(tmp, file); }
  catch (error) { unlinkSync(tmp); throw error; }
  return entry;
}

async function writeStub(entry: ArchiveManifestEntry) {
  await rejectSymlinkOrJunction(entry.originalPath);
  const text = [
    '<!-- AgentBay archive -->', '# 归档副本', '项目 ID：' + entry.projectId,
    '原路径：' + portablePath(entry.originalPath), '归档路径：' + portablePath(entry.archivedPath),
    '归档时间：' + entry.archivedAt, 'SHA256：' + entry.sha256, '',
  ].join('\n\n');
  for (let i = 0; ; i++) {
    const file = entry.originalPath + (i ? '.' + i : '') + '.archived.md';
    try {
      await writeFile(file, text, { flag: 'wx', mode: 0o600 });
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (await existingDigest(file) === createHash('sha256').update(text).digest('hex')) return file;
    }
  }
}

function pending(item: ScanItem, sourcePath: string, targetPath: string): LedgerEntry {
  return { id: randomUUID(), opType: 'archive_copy', itemId: item.itemId, sourcePath,
    targetPath, status: 'pending', createdAt: new Date().toISOString() };
}

export async function archiveItems(request: ArchiveRequest, registry: ScanRegistry,
  ledger: AgentBayLedger, options: ArchiveOptions) {
  const { projectId, onConflict } = request;
  if (!projectId?.trim() || (onConflict && !['skip', 'version'].includes(onConflict))) {
    throw new Error('Invalid archive request');
  }
  const dir = assertSafeArchiveTargetDir(request.targetDir, options.allowedArchiveRoots);
  for (const root of options.allowedRoots) {
    if (options.projectRoot && contains(options.projectRoot, dir) && path.relative(options.projectRoot, dir) &&
        contains(root, dir) && path.relative(root, dir)) continue;
    const rel = path.relative(root, dir);
    if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) {
      throw new Error('Archive target inside source roots');
    }
  }
  const result = {
    archivedCount: 0, skippedDedupeCount: 0, skippedConflictCount: 0, versionedCount: 0, failedCount: 0,
    trashedSourceCount: 0, trashedBytes: 0, trashFailedCount: 0,
    manifestPath: manifestPathFor(dir), stubPaths: [] as string[], entries: [] as ArchiveManifestEntry[],
  };
  const items = [...new Set(request.itemIds)].map(id => {
    const item = registry.getById(id);
    if (!item) throw new Error('Unknown scan item');
    if (contains(dir, item.path) || (item.isDirectoryGroup && contains(item.path, dir))) {
      throw new Error('Archive destination overlaps selection');
    }
    const ids = item.projectIds ?? (item.projectId ? [item.projectId] : []);
    if (ids.length && !ids.includes('unclaimed') && !ids.includes(projectId)) throw new Error('Project mismatch');
    return item;
  });
  const verified = new Map<string, ArchiveManifestEntry>();
  async function archiveFile(item: ScanItem, op: LedgerEntry) {
    const source = op.sourcePath;
    assertSafeArchiveTargetDir(dir, options.allowedArchiveRoots);
    const manifest = readArchiveManifest(dir);
    if (manifest && manifest.projectId !== projectId) throw new Error('Different archive project');
    await mkdir(path.dirname(manifestPathFor(dir)), { recursive: true });
    await rejectSymlinkOrJunction(path.dirname(result.manifestPath));
    await rejectSymlinkOrJunction(source);
    const sha256 = await digest(source);
    op.sha256 = sha256;
    const prior = ledger.hasArchiveWithSha(projectId, source);
    const saved = prior?.sha256 === sha256 ? prior.archivedPath :
      manifest?.entries.find(e => e.originalPath === source && e.sha256 === sha256)?.archivedPath;
    const dest = await destination(dir, source, sha256, saved, onConflict);
    if (!dest) {
      ledger.recordLedger({ ...op, status: 'skipped', error: 'Name conflict' });
      result.skippedConflictCount++;
      return;
    }
    op.targetPath = dest.file;
    ledger.recordLedger(op);
    if (!dest.duplicate) await verifiedCopy(source, dest.file, sha256);
    const entry = appendManifest(dir, {
      originalPath: source, archivedPath: dest.file, projectId, sha256, toolId: item.toolId,
      sessionId: item.sessionId, archivedAt: new Date().toISOString(),
    });
    if (request.writeRedirectStub !== false) result.stubPaths.push(await writeStub(entry));
    ledger.recordArchiveManifest(entry);
    ledger.recordLedger({ ...op, status: dest.duplicate ? 'skipped' : 'completed' });
    result.entries.push(entry);
    if (dest.duplicate) result.skippedDedupeCount++;
    else {
      result.archivedCount++;
      if (dest.versioned) result.versionedCount++;
      if (request.trashSourceAfterVerify === true && !item.isDirectoryGroup && !item.locked) {
        verified.set(item.itemId, entry);
      }
    }
  }

  function fail(op: LedgerEntry, error: unknown) {
    ledger.recordLedger({ ...op, status: 'failed', error: error instanceof Error ? error.message : 'Archive failed' });
    result.failedCount++;
  }

  for (const item of items) {
    const initial = pending(item, item.path, dir);
    ledger.recordLedger(initial);
    let processed = false;
    try {
      if (item.riskTier === 'protected') throw new Error('Protected item');
      for await (const source of filesUnder(item.path, options.allowedRoots, !!item.isDirectoryGroup)) {
        const op = processed ? pending(item, source, dir) : { ...initial, sourcePath: source };
        if (processed || source !== item.path) ledger.recordLedger(op);
        processed = true;
        try {
          await archiveFile(item, op);
        } catch (error) {
          fail(op, error);
        }
      }
      if (!processed) ledger.recordLedger({ ...initial, status: 'skipped' });
    } catch (error) {
      fail(processed ? pending(item, item.path, dir) : initial, error);
    }
  }
  // Only new, completed copies from this invocation can authorize cleanup.
  if (verified.size) {
    const consent = { allowConfirmItems: true };
    const plan = createDryRunPlan(registry, [...verified.keys()], consent);
    const clean = await executeTrashClean(plan, registry, ledger, {
      ...consent, allowedRoots: options.allowedRoots, trashFn: options.trashFn,
      async verifyBeforeTrash(item) {
        const entry = verified.get(item.itemId);
        return !!entry && !item.isDirectoryGroup && entry.originalPath === item.path &&
          await existingDigest(entry.archivedPath) === entry.sha256 &&
          await existingDigest(item.path) === entry.sha256;
      },
    });
    result.trashedSourceCount = clean.trashedCount;
    result.trashedBytes = clean.trashedBytes;
    result.trashFailedCount = clean.failedCount;
  }
  const handoffNoticeText = [
    request.copyNotificationPrefix ?? '归档通知', '项目 ' + projectId + ' 已复制并校验 ' + result.archivedCount +
      ' 份文件，去重 ' + result.skippedDedupeCount + ' 份，冲突跳过 ' + result.skippedConflictCount +
      ' 份，失败 ' + result.failedCount + ' 项。' +
      (request.trashSourceAfterVerify === true
        ? '已将 ' + result.trashedSourceCount + ' 份原文件移入回收站，其余原文件保留。'
        : '源文件已保留。'),
    ...(result.entries.length ? ['归档清单：' + portablePath(result.manifestPath)] : []),
  ].join('\n');
  return { ...result, handoffNoticeText };
}
