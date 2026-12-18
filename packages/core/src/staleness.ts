import { digest } from './archiver.js';
import type { AgentBayLedger } from './ledger.js';
import { rejectSymlinkOrJunction } from './security.js';
import type { ScanItem } from './types.js';

export async function detectStaleArchives(items: ScanItem[], ledger: AgentBayLedger) {
  const queue = items.values();
  async function worker() {
    for (const item of queue) {
      delete item.staleArchive;
      if (item.isDirectoryGroup) continue;
      delete item.copyUnavailable;
      const archived = ledger.latestCopy(item.toolId, item.path);
      if (!archived) continue;
      try {
        await rejectSymlinkOrJunction(item.path);
        if (await digest(item.path) !== archived.sha256) item.staleArchive = true;
        await rejectSymlinkOrJunction(archived.archivedPath);
        if (await digest(archived.archivedPath) !== archived.sha256) item.copyUnavailable = true;
      } catch {
        item.copyUnavailable = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
  return items;
}
