import { randomUUID } from 'node:crypto';
import { sensitiveCacheName } from './rules.js';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { ScanRegistry } from './adapters.js';
import type { AgentBayLedger } from './ledger.js';
import { archiveProtected, managedName, assertPathWithinAllowedRoots, rejectSymlinkOrJunction } from './security.js';
import type { DryRunPlan, LedgerEntry, ScanItem } from './types.js';

interface Consent {
  allowConfirmItems?: boolean;
}

function decision(item: ScanItem, options: Consent): DryRunPlan['items'][number] {
  const { itemId, riskTier, sizeBytes } = item;
  let action: 'trash_clean' | 'reject' | 'skip' = 'trash_clean';
  let reason = '移入系统回收站';
  if (riskTier === 'protected' || archiveProtected(item.path, !!item.isDirectoryGroup)) {
    action = 'reject';
    reason = '受保护，禁止清理';
  } else if (item.locked) {
    action = 'skip';
    reason = '正在使用或锁状态不明';
  } else if (item.category === 'unknown') {
    action = 'reject';
    reason = '用途未识别，默认保留';
  } else if ((riskTier === 'confirm' || /backup/i.test(item.category)) && options.allowConfirmItems !== true) {
    action = 'skip';
    reason = '需确认后才能清理';
  }
  if (item.unarchivedWarning) reason += ' · 存在未归档成果';
  return { itemId, action, riskTier, reason, sizeBytes };
}

export function createDryRunPlan(registry: ScanRegistry, itemIds: string[], options: Consent = {}): DryRunPlan {
  return {
    planId: randomUUID(),
    createdAt: new Date().toISOString(),
    items: [...new Set(itemIds)].map(itemId => {
      const item = registry.getById(itemId);
      if (!item) throw new Error('Unknown scan item');
      return decision(item, options);
    }),
  };
}

interface CleanOptions extends Consent {
  allowedRoots: string[];
  trashFn?: (paths: string[]) => Promise<void>;
  isLockedFn?: (item: ScanItem) => Promise<boolean>;
  verifyBeforeTrash?: (item: ScanItem) => Promise<boolean>;
}

export async function systemTrash(paths: string[]): Promise<void> {
  const { default: trash } = await import('trash');
  await trash(paths, { glob: false });
}

// A grouped cleanup moves the whole directory, including unseen descendants.
async function hasManagedChild(dir: string): Promise<boolean> {
  for (const child of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, child.name);
    if (child.isSymbolicLink() || sensitiveCacheName(child.name) || managedName(file) ||
        (child.isDirectory() && await hasManagedChild(file))) return true;
  }
  return false;
}

async function checkedSize(item: ScanItem, registry: ScanRegistry, options: CleanOptions): Promise<number | undefined> {
  try {
    const target = assertPathWithinAllowedRoots(item.path, options.allowedRoots);
    if (options.allowedRoots.some(root => path.relative(root, target) === '')) throw new Error();
    await rejectSymlinkOrJunction(target);
    if ((!options.isLockedFn || item.isDirectoryGroup) && await registry.isLocked(item)) throw new Error();
    if (await options.isLockedFn?.(item)) throw new Error();
    const stat = await lstat(target);
    if (item.isDirectoryGroup) {
      if (!stat.isDirectory() || !item.fileCount || await hasManagedChild(target)) throw new Error();
      return item.sizeBytes;
    }
    if (!stat.isFile() || stat.size !== item.sizeBytes) throw new Error();
    return stat.size;
  } catch {
    return undefined;
  }
}

// Archive cleanup requires re-checking each hash immediately before trashing, so it stays sequential.
async function sequentialTrashClean(
  plan: DryRunPlan, registry: ScanRegistry, ledger: AgentBayLedger, options: CleanOptions,
) {
  const result = {
    archivedCount: 0, trashedCount: 0, trashedBytes: 0, skippedCount: 0,
    failedCount: 0, actualFreedBytes: 0, errors: [] as string[], trashedItemIds: [] as string[],
  };
  const entries: LedgerEntry[] = [];
  const seen = new Set<string>();
  for (const entry of plan.items) {
    const item = registry.getById(entry.itemId);
    if (!item || seen.has(item.path) || entry.action !== 'trash_clean' ||
        decision(item, options).action !== 'trash_clean') {
      result.skippedCount++;
      continue;
    }
    seen.add(item.path);
    let size: number;
    try {
      const verified = await checkedSize(item, registry, options);
      if (verified === undefined) throw new Error();
      if (options.verifyBeforeTrash && !await options.verifyBeforeTrash(item)) throw new Error();
      size = verified;
    } catch {
      result.skippedCount++;
      result.errors.push(item.itemId + ' 路径、大小、摘要或锁状态校验未通过');
      continue;
    }
    const operation: LedgerEntry = {
      id: randomUUID(), opType: 'trash_clean', itemId: item.itemId, sourcePath: item.path,
      status: 'pending', createdAt: new Date().toISOString(),
    };
    ledger.recordLedger(operation);
    try {
      await (options.trashFn ?? systemTrash)([item.path]);
    } catch {
      const error = '移入回收站失败，已中止';
      entries.push({ ...operation, status: 'failed', error });
      result.failedCount++;
      result.errors.push(item.itemId + ' ' + error);
      result.skippedCount = plan.items.length - result.trashedCount - result.failedCount;
      break;
    }
    ledger.recordLedger({ ...operation, status: 'completed' });
    result.trashedItemIds.push(item.itemId);
    result.trashedCount++;
    result.trashedBytes += size;
  }
  ledger.recordLedgerMany(entries);
  return result;
}

export async function executeTrashClean(
  plan: DryRunPlan, registry: ScanRegistry, ledger: AgentBayLedger, options: CleanOptions,
) {
  const result = {
    archivedCount: 0, trashedCount: 0, trashedBytes: 0, skippedCount: 0,
    failedCount: 0, actualFreedBytes: 0, errors: [] as string[],
    trashedItemIds: [] as string[],
  };
  if (options.verifyBeforeTrash) return sequentialTrashClean(plan, registry, ledger, options);
  type Ready = { item: ScanItem; size: number; entry: LedgerEntry };
  const ready: Ready[] = [];
  const seen = new Set<string>();
  for (const entry of plan.items) {
    const item = registry.getById(entry.itemId);
    if (!item || seen.has(item.path) || entry.action !== 'trash_clean' ||
        decision(item, options).action !== 'trash_clean') {
      result.skippedCount++;
      continue;
    }
    seen.add(item.path);
    const size = await checkedSize(item, registry, options);
    if (size === undefined) {
      result.skippedCount++;
      result.errors.push(item.itemId + ' 路径、大小、摘要或锁状态校验未通过');
      continue;
    }
    ready.push({
      item, size,
      entry: {
        id: randomUUID(), opType: 'trash_clean', itemId: item.itemId,
        sourcePath: item.path, status: 'pending', createdAt: new Date().toISOString(),
      },
    });
  }
  if (!ready.length) return result;

  const trash = options.trashFn ?? systemTrash;
  const ledgerEntries: LedgerEntry[] = [];
  let batchFailed = false;
  try {
    await trash(ready.map(({ item }) => item.path));
  } catch {
    // A failed batch can have moved some files. Never retry paths that may now refer to new files.
    batchFailed = true;
  }
  for (const { item, entry, size } of ready) {
    if (batchFailed) {
      let error = '移入回收站失败，已中止';
      try {
        await lstat(item.path);
      } catch (cause) {
        // Only a missing path indicates that the helper already moved this item.
        error = (cause as NodeJS.ErrnoException).code === 'ENOENT' ? '' : '无法核实回收结果，请重新扫描';
      }
      if (error) {
        result.failedCount++;
        result.errors.push(item.itemId + ' ' + error);
        ledgerEntries.push({ ...entry, status: 'failed', error });
        continue;
      }
    }
    result.trashedItemIds.push(item.itemId);
    result.trashedBytes += size;
    ledgerEntries.push({ ...entry, status: 'completed' });
  }
  result.trashedCount = result.trashedItemIds.length;
  ledger.recordLedgerMany(ledgerEntries);
  return result;
}
