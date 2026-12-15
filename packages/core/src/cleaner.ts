import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { ScanRegistry } from './adapters.js';
import type { AgentBayLedger } from './ledger.js';
import { assertPathWithinAllowedRoots, rejectSymlinkOrJunction } from './security.js';
import type { DryRunPlan, ScanItem } from './types.js';

interface Consent {
  allowConfirmItems?: boolean;
}

function decision(item: ScanItem, options: Consent): DryRunPlan['items'][number] {
  const { itemId, riskTier, sizeBytes } = item;
  let action: 'trash_clean' | 'reject' | 'skip' = 'trash_clean';
  let reason = '移入系统回收站';
  if (riskTier === 'protected') {
    action = 'reject';
    reason = '受保护，禁止清理';
  } else if (item.locked) {
    action = 'skip';
    reason = '正在使用或锁状态不明';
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

async function systemTrash(paths: string[]): Promise<void> {
  const { default: trash } = await import('trash');
  await trash(paths, { glob: false });
}

export async function executeTrashClean(
  plan: DryRunPlan, registry: ScanRegistry, ledger: AgentBayLedger, options: CleanOptions,
) {
  const result = {
    archivedCount: 0, trashedCount: 0, trashedBytes: 0, skippedCount: 0,
    failedCount: 0, actualFreedBytes: 0, errors: [] as string[],
  };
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
      const target = assertPathWithinAllowedRoots(item.path, options.allowedRoots);
      if (options.allowedRoots.some(root => path.relative(root, target) === '')) throw new Error();
      await rejectSymlinkOrJunction(target);
      if ((!options.isLockedFn || item.isDirectoryGroup) && await registry.isLocked(item)) throw new Error();
      if (await options.isLockedFn?.(item)) throw new Error();
      const stat = await lstat(target);
      if (item.isDirectoryGroup) {
        if (!stat.isDirectory() || !item.fileCount) throw new Error();
        size = item.sizeBytes;
      } else {
        if (!stat.isFile() || stat.size !== item.sizeBytes) throw new Error();
        size = stat.size;
      }
      if (options.verifyBeforeTrash && !await options.verifyBeforeTrash(item)) throw new Error();
    } catch {
      result.skippedCount++;
      result.errors.push(item.itemId + ' 路径、大小、摘要或锁状态校验未通过');
      continue;
    }

    const operation = {
      id: randomUUID(), opType: 'trash_clean' as const, itemId: item.itemId,
      sourcePath: item.path, createdAt: new Date().toISOString(),
    };
    try {
      await (options.trashFn ?? systemTrash)([item.path]);
    } catch {
      const error = '移入回收站失败，已中止';
      ledger.recordLedger({ ...operation, status: 'failed', error });
      result.failedCount++;
      result.errors.push(item.itemId + ' ' + error);
      result.skippedCount = plan.items.length - result.trashedCount - result.failedCount;
      break;
    }
    ledger.recordLedger({ ...operation, status: 'completed' });
    result.trashedCount++;
    result.trashedBytes += size;
  }
  return result;
}
