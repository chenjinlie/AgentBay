import { lstat } from 'node:fs/promises';
import path from 'node:path';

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
