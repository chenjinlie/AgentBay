import path from 'node:path';
import { lstat } from 'node:fs/promises';
import {
  archiveTargetFile, scanIdentity, digest, existingDigest, filesUnder, portablePath, readArchiveManifest,
  findVerifiedArchiveCopy, verifiedArchiveFile,
  type AgentBayLedger, type ArchiveManifestEntry, type ScanItem, type ScanRegistry,
} from '@agentbay/core';
import { category } from './archiveJobs.js';

export type ArchivePreviewStatus = 'new' | 'update' | 'conflict' | 'duplicate' | 'skip' | 'unavailable';
export interface ArchivePreviewFile {
  itemId: string;
  path: string;
  previousPath?: string;
  sameContentName?: string;
  status: ArchivePreviewStatus;
}

interface PreviewOptions {
  projectId: string;
  targetDir: string;
  items: ScanItem[];
  registry: ScanRegistry;
  ledger: AgentBayLedger;
  allowedRoots: string[];
  classify: boolean;
  onConflict: 'version' | 'skip';
  denied?: (file: string) => boolean;
}

const pathKey = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;

function candidate(dir: string, source: string) {
  return archiveTargetFile(dir, source, '', 1);
}

export async function previewArchive(options: PreviewOptions) {
  const { projectId, targetDir, items, registry, ledger, allowedRoots, classify, onConflict,
    denied = () => false } = options;
  const files: ArchivePreviewFile[] = [];
  // Target paths already selected earlier in this read-only preview.
  const planned = new Map<string, string>();
  const archived = new Map<string, ArchiveManifestEntry[]>();
  const archivedPathCounts = new Map<string, number>();
  const known = new Map<string, ArchiveManifestEntry[]>();
  const seenNames = new Map<string, string>();
  const hashes = new Map<string, string>();
  for (const entry of ledger.listProjectArchives(projectId)) {
    if (!denied(entry.originalPath) && !denied(entry.archivedPath)) {
      const matches = known.get(entry.sha256) ?? [];
      matches.push(entry);
      known.set(entry.sha256, matches);
    }
    const rows = archived.get(entry.originalPath);
    if (rows) rows.push(entry); else archived.set(entry.originalPath, [entry]);
    archivedPathCounts.set(entry.archivedPath, (archivedPathCounts.get(entry.archivedPath) ?? 0) + 1);
  }
  interface ManifestIndex {
    entries?: ArchiveManifestEntry[];
    bySource?: Map<string, ArchiveManifestEntry[]>;
    error?: boolean;
  }
  const manifests = new Map<string, ManifestIndex>();
  function manifestFor(dir: string): ManifestIndex {
    let pending = manifests.get(dir);
    if (!pending) {
      try {
        const manifest = readArchiveManifest(dir);
        if (manifest && manifest.projectId !== projectId) {
          pending = {error:true};
        } else {
          const entries = manifest?.entries;
          const bySource = new Map<string, ArchiveManifestEntry[]>();
          for (const entry of entries ?? []) {
            const list = bySource.get(entry.originalPath);
            if (list) list.push(entry); else bySource.set(entry.originalPath, [entry]);
          }
          pending = {entries, bySource};
        }
      } catch { pending = {error:true}; }
      manifests.set(dir, pending);
    }
    return pending;
  }

  function unavailable(item: ScanItem, dir: string, source = item.path): ArchivePreviewFile {
    return { itemId: item.itemId, path: portablePath(candidate(dir, source)), status: 'unavailable' };
  }

  async function resolveDestination(dir: string, source: string, sha: string,
    versioned: boolean): Promise<{ file: string; duplicate: boolean; versioned: boolean; skipped: boolean }> {
    for (let version = 1; ; version++) {
      const file = archiveTargetFile(dir, source, sha, version);
      const key = pathKey(file);
      const existing = planned.has(key) ? planned.get(key) : await existingDigest(file);
      if (!existing) return { file, duplicate: false, versioned: versioned || version > 1, skipped: false };
      if (existing === sha) return { file, duplicate: true, versioned: versioned || version > 1, skipped: false };
      if (onConflict === 'skip')
        return { file, duplicate: false, versioned: versioned || version > 1, skipped: true };
    }
  }

  async function inspect(item: ScanItem, source: string, dir: string): Promise<ArchivePreviewFile> {
    try {
      const manifest = manifestFor(dir);
      if (manifest.error) return unavailable(item, dir, source);
      const rows = archived.get(source) ?? [];
      let oldEntry = [...rows].reverse().find(entry => path.dirname(entry.archivedPath) === dir);
      if (!oldEntry) {
        oldEntry = [...(manifest.bySource?.get(source) ?? [])].reverse().find(entry =>
          path.dirname(entry.archivedPath) === dir);
      }
      if (oldEntry && (denied(oldEntry.originalPath) || denied(oldEntry.archivedPath)))
        return unavailable(item, dir, source);

      const before = await lstat(source, { bigint: true });
      if (!before.isFile() || (item.scanIdentity && scanIdentity(await lstat(source)) !== item.scanIdentity)) throw new Error('Not a regular file');
      const sha = await digest(source);
      hashes.set(source, sha);
      const after = await lstat(source, { bigint: true });
      if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs ||
          before.size !== after.size || after.isSymbolicLink())
        return unavailable(item, dir, source);

      let oldState: 'valid' | 'edited' | 'missing' | 'unavailable' | 'shared' = 'valid';
      if (oldEntry) {
        let oldSha: string | undefined;
        try { oldSha = await existingDigest(oldEntry.archivedPath); }
        catch { oldState = 'unavailable'; }
        if (oldState === 'valid') {
          if (oldSha === undefined) oldState = 'missing';
          else if (oldSha !== oldEntry.sha256) oldState = 'edited';
        }
        if (oldState === 'valid') {
          try {
            const shared = (archivedPathCounts.get(oldEntry.archivedPath) ?? 0) > 1 ||
              ledger.hasOtherArchiveSource(oldEntry as ArchiveManifestEntry) ||
              (manifest.entries?.filter(entry => entry.archivedPath === oldEntry!.archivedPath).length ?? 0) > 1;
            if (shared) oldState = 'shared';
          } catch { oldState = 'unavailable'; }
        }
      }

      const rootManifest = dir === targetDir ? manifest : manifestFor(targetDir);
      const candidates = [
        ...rows,
        ...(manifest.bySource?.get(source) ?? []),
        ...(rootManifest.error || dir === targetDir ? [] : rootManifest.bySource?.get(source) ?? []),
      ].filter(entry => entry.originalPath === source && !denied(entry.originalPath) && !denied(entry.archivedPath));
      const existingCopy = await findVerifiedArchiveCopy(
        projectId, targetDir, source, item.toolId, sha, candidates);
      if (existingCopy) {
        const key = pathKey(existingCopy.archivedPath);
        if (!planned.has(key)) planned.set(key, sha);
        return { itemId: item.itemId, path: portablePath(existingCopy.archivedPath), status: 'duplicate' };
      }

      if (oldEntry && oldState === 'unavailable') {
        try {
          const dest = await resolveDestination(dir, source, sha, false);
          return { itemId: item.itemId, path: portablePath(dest.file), status: 'unavailable' };
        } catch { return unavailable(item, dir, source); }
      }
      if (oldEntry && (oldState === 'edited' || oldState === 'missing')) {
        const dest = await resolveDestination(dir, source, sha, false);
        if (!dest.duplicate && !dest.skipped) planned.set(pathKey(dest.file), sha);
        return { itemId: item.itemId, path: portablePath(dest.file), previousPath: portablePath(oldEntry.archivedPath), status: dest.skipped ? 'skip' : 'conflict' };
      }
      if (oldEntry && oldEntry.sha256 === sha) {
        const key = pathKey(oldEntry.archivedPath);
        if (!planned.has(key)) planned.set(key, sha);
        return { itemId: item.itemId, path: portablePath(oldEntry.archivedPath), status: 'duplicate' };
      }
      if (oldEntry && oldState === 'shared') {
        const dest = await resolveDestination(dir, source, sha, false);
        if (!dest.duplicate && !dest.skipped) planned.set(pathKey(dest.file), sha);
        return { itemId: item.itemId, path: portablePath(dest.file), previousPath: portablePath(oldEntry.archivedPath), status: dest.skipped ? 'skip' : 'conflict' };
      }

      const dest = await resolveDestination(dir, source, sha, !!oldEntry);
      if (dest.skipped)
        return { itemId: item.itemId, path: portablePath(dest.file), status: 'skip' };
      if (dest.duplicate) {
        const key = pathKey(dest.file);
        if (!planned.has(key)) planned.set(key, sha);
        return { itemId: item.itemId, path: portablePath(dest.file), status: 'duplicate' };
      }
      planned.set(pathKey(dest.file), sha);
      if (oldEntry) {
        return { itemId: item.itemId, path: portablePath(dest.file),
          previousPath: portablePath(oldEntry.archivedPath), status: 'update' };
      }
      return { itemId: item.itemId, path: portablePath(dest.file),
        status: dest.versioned ? 'conflict' : 'new' };
    } catch {
      return unavailable(item, dir, source);
    }
  }

  for (const item of items) {
    if (denied(item.path)) continue;
    const dir = classify ? path.join(targetDir, category(item)) : targetDir;
    if (item.riskTier === 'protected') {
      files.push({ ...unavailable(item, dir), status: 'unavailable' });
      continue;
    }
    try {
      if ((!item.isDirectoryGroup && (item.locked || await registry.isLocked(item))) || item.locked) {
        files.push(unavailable(item, dir));
        continue;
      }
    } catch {
      files.push(unavailable(item, dir));
      continue;
    }
    let found = false;
    let failure: unknown;
    try {
      for await (const source of filesUnder(item.path, allowedRoots, !!item.isDirectoryGroup, denied)) {
        found = true;
        if (denied(source)) continue;
        const row = await inspect(item, source, dir);
        const sha = hashes.get(source);
        if (sha && row.status !== 'unavailable' && row.status !== 'skip') {
          const name = path.basename(source);
          const prior = seenNames.get(sha);
          if (prior && pathKey(prior) !== pathKey(name)) row.sameContentName = prior;
          else {
            for (const entry of known.get(sha) ?? []) {
              const other = path.basename(entry.originalPath);
              if (pathKey(other) !== pathKey(name) && await verifiedArchiveFile(entry.archivedPath, targetDir, sha)) {
                row.sameContentName = other;
                break;
              }
            }
          }
          if (!prior) seenNames.set(sha, name);
        }
        files.push(row);
      }
    } catch (error) { failure = error; }
    if (!found) {
      if (failure) files.push(unavailable(item, dir));
      else if (!item.isDirectoryGroup) {
        files.push({ itemId: item.itemId, path: portablePath(candidate(dir, item.path)), status: 'skip' });
      } else {
        files.push({ itemId: item.itemId, path: portablePath(dir), status: 'skip' });
      }
    } else if (failure) {
      files.push(unavailable(item, dir));
    }
  }
  return { files };
}
