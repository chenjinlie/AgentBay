import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { lstatSync } from 'node:fs';

// A scan, preview or persisted job can predate the marker. Never cache an
// unprotected decision across operations, or stop at a nested workspace root.
export function managedName(file: string) {
  return /(?:^|\/)(?:projects\/(?:记忆|memory)|\.codex\/memories|\.memory-runtime|\.agentbay-memory)(?:\/|$)|(?:^|\/)(?:\.agentbay-protect|AGENTS\.md|MEMORY\.md|CLAUDE\.md|GEMINI\.md)$/i.test(file.replaceAll('\\', '/'));
}

export function archiveProtected(file: string, directory = false) {
  const target = path.resolve(file);
  if (managedName(target)) return true;
  let current = directory ? target : path.dirname(target);
  while (true) {
    try {
      if (lstatSync(path.join(current, '.agentbay-protect'), { throwIfNoEntry: false })) return true;
    } catch { return true; }
    const parent = path.dirname(current);
    if (current === parent) return false;
    current = parent;
  }
}

export function assertPathWithinAllowedRoots(targetPath: string, allowedRoots: string[]): string {
  const target = path.resolve(targetPath);
  const allowed = allowedRoots.some(root => {
    if (!root.trim()) return false;
    // path.relative uses case-insensitive comparison on Windows.
    const relative = path.relative(path.resolve(root), target);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  });
  if (!targetPath.trim() || !allowed) throw new Error('Path outside allowed roots');
  return target;
}

// Check the normalized path before use. Missing components propagate ENOENT.
export async function rejectSymlinkOrJunction(targetPath: string): Promise<void> {
  const target = path.resolve(targetPath);
  let current = path.parse(target).root;
  for (const part of target.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink()) {
      throw new Error('Symbolic link or junction rejected: ' + current);
    }
  }
}

export async function isRedirectStub(file: string): Promise<boolean> {
  if (!file.endsWith('.archived.md')) return false;
  const marker = '<!-- AgentBay archive -->';
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return false;
  try {
    const buffer = Buffer.alloc(marker.length);
    await handle.read(buffer);
    return buffer.toString() === marker;
  } finally {
    await handle.close();
  }
}
