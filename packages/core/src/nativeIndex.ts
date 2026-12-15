import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertPathWithinAllowedRoots, rejectSymlinkOrJunction } from './security.js';

export async function checkFile(root: string, file: string) {
  assertPathWithinAllowedRoots(file, [root]);
  try {
    await rejectSymlinkOrJunction(file);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe native session file');
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function openIndex(root: string, name: string, readOnly = false) {
  const file = path.join(root, name);
  if (!await checkFile(root, file)) return;
  // SQLite can also write its journal and shared-memory sidecars.
  for (const suffix of ['-journal', '-wal', '-shm']) await checkFile(root, file + suffix);
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function openCodexState(root: string, readOnly = false) {
  const versions = (await readdir(root)).filter(name => /^state_\d+\.sqlite$/.test(name));
  const version = (name: string) => Number(name.slice(6, -7));
  const latest = versions.sort((a, b) => version(b) - version(a))[0];
  if (!latest) return;
  const db = await openIndex(root, latest, readOnly);
  if (!db) throw new Error('Codex state database disappeared');
  try {
    const hasName = db.prepare('PRAGMA table_info(threads)').all().some(row => row.name === 'name');
    return { db, hasName };
  } catch (error) {
    db.close();
    throw error;
  }
}
