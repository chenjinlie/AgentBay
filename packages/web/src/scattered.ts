import { lstat, opendir } from 'node:fs/promises';
import path from 'node:path';
import { archiveProtected, rejectSymlinkOrJunction, type PrivacyScope } from '@agentbay/core';

// Deliberately separate from the scan registry: candidates cannot be recycled by ID.
const locations = new Map([
  ['desktop', 'Desktop'], ['downloads', 'Downloads'], ['temp', 'AppData/Local/Temp'],
]);

export async function scattered(home: string, location: string, scope: PrivacyScope) {
  const relative = locations.get(location);
  if (!relative) throw Error();
  const root = path.join(home, relative);
  if (scope.denies(root)) throw Error();
  await rejectSymlinkOrJunction(root);
  if (archiveProtected(root, true)) throw Error();
  const rows = [];
  let inspected = 0, partial = false;
  for await (const entry of await opendir(root)) {
    if (inspected >= 5000 || rows.length >= 200) { partial = true; break; }
    inspected++;
    if (!entry.isFile()) continue;
    const match = /(?:^|[_. -])(codex|workbuddy|antigravity)(?=[_. -]|$)/i.exec(entry.name);
    if (!match) continue;
    const file = path.join(root, entry.name);
    if (scope.denies(file)) continue;
    try {
      await rejectSymlinkOrJunction(file);
      const stat = await lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || archiveProtected(file)) continue;
      rows.push({ name: entry.name, bytes: stat.size, modified: stat.mtime.toISOString(),
        evidence: '文件名含 ' + match[1] + '，尚未证实来源' });
    } catch { partial = true; }
  }
  return { relative, rows, partial };
}
