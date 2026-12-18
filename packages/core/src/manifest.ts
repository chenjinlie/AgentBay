import { lstatSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertPathWithinAllowedRoots } from './security.js';
import type { ArchiveManifestEntry } from './types.js';

export interface ArchiveManifest {
  version: 1;
  projectId: string;
  updatedAt: string;
  entries: ArchiveManifestEntry[];
}

export function portablePath(file: string): string {
  const rel = path.relative(os.homedir(), file);
  return path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)
    ? file : '~/' + rel.split(path.sep).join('/');
}

function expand(file: string) {
  if (/^~([\\/]|$)/.test(file)) return path.resolve(os.homedir(), file.slice(2));
  if (!path.isAbsolute(file)) throw new Error('Absolute archive path required');
  return path.resolve(file);
}

// Legacy manifests store absolute (or ~/) paths. New manifests store a path
// relative to the archive directory and resolve it against the current root.
function resolveArchivedPath(dir: string, value: string) {
  if (/^~([\\/]|$)/.test(value) || path.isAbsolute(value) || path.win32.isAbsolute(value)) {
    return assertPathWithinAllowedRoots(expand(value), [dir]);
  }
  const parts = value.split(/[\\/]/);
  if (!value || value !== value.trim() || parts.some(part =>
      !part || part === '.' || part === '..' || part !== part.trim() ||
      /[ .]$/.test(part) || /[\x00-\x1f\x7f:]/.test(part))) {
    throw new Error('Unsafe archive path');
  }
  return assertPathWithinAllowedRoots(path.resolve(dir, ...parts), [dir]);
}

export function assertSafeArchiveTargetDir(targetDir: string, allowedArchiveRoots = [os.homedir(), os.tmpdir()]) {
  const target = assertPathWithinAllowedRoots(expand(targetDir), allowedArchiveRoots.map(expand));
  let current = path.parse(target).root;
  if (target === current) throw new Error('Filesystem root rejected');
  const parts = target.slice(current.length).split(path.sep);
  if (/(^|\/)(\.codex|\.workbuddy|\.gemini\/antigravity|\.agentbay)(\/|$)/i.test(parts.join('/'))) {
    throw new Error('Protected archive target');
  }
  for (const part of parts) {
    if (process.platform === 'win32' && /[.: ]$|:/.test(part)) throw new Error('Invalid archive path');
    current = path.join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('Archive path is linked or not a directory');
  }
  return target;
}

export function manifestPathFor(dir: string): string {
  const metadata = path.join(dir, '.agentbay');
  const stat = lstatSync(metadata, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error('Unsafe manifest directory');
  return path.join(metadata, 'manifest.json');
}

export function readArchiveManifest(directory: string, allowFallback = false): ArchiveManifest | undefined {
  const dir = assertSafeArchiveTargetDir(directory, [directory]);
  let file = manifestPathFor(dir);
  if (allowFallback && !lstatSync(file, { throwIfNoEntry: false })) file = path.join(dir, 'manifest.json');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Unsafe manifest');
  const data = JSON.parse(readFileSync(file, 'utf8')) as ArchiveManifest;
  if (data.version !== 1 || typeof data.projectId !== 'string' || !data.projectId.trim() ||
      !Array.isArray(data.entries)) throw new Error('Invalid archive manifest');
  for (const entry of data.entries) {
    if (!entry || typeof entry !== 'object' ||
        typeof entry.originalPath !== 'string' || typeof entry.archivedPath !== 'string' ||
        entry.projectId !== data.projectId || !['antigravity', 'codex', 'workbuddy', 'workspace'].includes(entry.toolId) ||
        typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.sha256) ||
        typeof entry.archivedAt !== 'string' || !Number.isFinite(Date.parse(entry.archivedAt)) ||
        (entry.sessionId !== undefined && typeof entry.sessionId !== 'string')) {
      throw new Error('Invalid archive entry');
    }
    entry.originalPath = expand(entry.originalPath);
    entry.archivedPath = resolveArchivedPath(dir, entry.archivedPath);
    assertSafeArchiveTargetDir(path.dirname(entry.archivedPath), [dir]);
    const archived = lstatSync(entry.archivedPath, { throwIfNoEntry: false });
    if (archived && !archived.isFile()) throw new Error('Unsafe archive entry');
  }
  return data;
}
