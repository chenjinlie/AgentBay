import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { link, lstat, mkdir, open, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { contains, scanIdentity, type ScanRegistry } from './adapters.js';
import { createDryRunPlan, executeTrashClean } from './cleaner.js';
import type { AgentBayLedger } from './ledger.js';
import { assertSafeArchiveTargetDir, manifestPathFor, portablePath, readArchiveManifest, type ArchiveManifest } from './manifest.js';
import { archiveProtected, assertPathWithinAllowedRoots, rejectSymlinkOrJunction, isRedirectStub } from './security.js';
import type { ArchiveManifestEntry, ArchiveRequest, LedgerEntry, ScanItem } from './types.js';

export { assertSafeArchiveTargetDir, portablePath, readArchiveManifest };

export interface ArchiveOptions {
  // Interactive selections bind to a scan. Programmatic copy-only callers may archive newer revisions.
  requireScannedVersion?: boolean;
  // A confirmation may narrow the computed destination, never choose one.
  acceptsDestination?: (item: ScanItem, path: string, duplicate: boolean) => boolean;
  onPrepared?: (item: ScanItem, entry: ArchiveManifestEntry) => void;
  onCopied?: (item: ScanItem, entry: ArchiveManifestEntry) => void;
  onSkipped?: (item: ScanItem, reason: 'duplicate' | 'conflict') => void;
  onFailed?: (item: ScanItem, error: unknown) => void;
  allowedRoots: string[];
  projectRoot?: string;
  allowedArchiveRoots?: string[];
  archiveRoot?: string;
  trashFn?: (paths: string[]) => Promise<void>;
}

export async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function* filesUnder(file: string, roots: string[], directory: boolean,
  skip?: (file: string) => boolean): AsyncGenerator<string> {
  if (skip?.(file) || archiveProtected(file, directory)) return;
  assertPathWithinAllowedRoots(file, roots);
  await rejectSymlinkOrJunction(file);
  const stat = await lstat(file);
  if (!directory && stat.isFile()) {
    if (!await isRedirectStub(file)) yield file;
    return;
  }
  if (!directory || !stat.isDirectory()) throw new Error('Source type changed');
  for (const child of await readdir(file, { withFileTypes: true })) {
    if (/^\.agentbay(?:-stage)?$/i.test(child.name)) continue;
    if (child.isDirectory() || child.isFile()) {
      yield* filesUnder(path.join(file, child.name), roots, child.isDirectory(), skip);
    }
  }
}

export async function existingDigest(file: string) {
  try {
    await rejectSymlinkOrJunction(file);
    if (!(await lstat(file)).isFile()) throw new Error('Unsafe destination');
    return await digest(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function verifiedArchiveFile(file: string, root: string, sha256: string) {
  try {
    assertPathWithinAllowedRoots(file, [root]);
    const relative = path.relative(path.resolve(root), path.resolve(file));
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
      return false;
    await rejectSymlinkOrJunction(file);
    const before = await lstat(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) return false;
    if ((await digest(file)).toLowerCase() !== sha256.toLowerCase()) return false;
    const after = await lstat(file, { bigint: true });
    return after.isFile() && !after.isSymbolicLink() && after.nlink === 1n &&
      after.dev === before.dev && after.ino === before.ino && after.size === before.size &&
      after.ctimeNs === before.ctimeNs;
  } catch {
    return false;
  }
}

// Only a real, still-matching copy of the same source/tool without links is reusable.
export async function findVerifiedArchiveCopy(
  projectId: string,
  root: string,
  source: string,
  toolId: ArchiveManifestEntry['toolId'],
  sha256: string,
  entries: Iterable<ArchiveManifestEntry>,
): Promise<ArchiveManifestEntry | undefined> {
  for (const entry of entries) {
    if (entry.projectId !== projectId || entry.originalPath !== source || entry.toolId !== toolId ||
        entry.sha256.toLowerCase() !== sha256.toLowerCase()) continue;
    if (!await verifiedArchiveFile(entry.archivedPath, root, sha256)) continue;
    return entry;
  }
  return undefined;
}

export function archiveTargetFile(dir: string, source: string, sha: string, version: number) {
  const { name, ext, base } = path.parse(source);
  return path.join(dir, version === 1 ? base : name + '.v' + version + '.' + sha.slice(0, 8) + ext);
}

async function destination(dir: string, source: string, sha: string, prior: string | undefined,
  conflict: ArchiveRequest['onConflict']) {
  if (prior && path.relative(dir, path.dirname(prior)) === '' && await existingDigest(prior) === sha) {
    return { file: prior, duplicate: true, versioned: false };
  }
  for (let version = 1; ; version++) {
    const file = archiveTargetFile(dir, source, sha, version);
    const existing = await existingDigest(file);
    if (!existing || existing === sha) return { file, duplicate: !!existing, versioned: version > 1 };
    if (conflict === 'skip') return;
  }
}

async function verifiedCopy(source: string, target: string, sha: string, prepared: () => void) {
  await rejectSymlinkOrJunction(source);
  await rejectSymlinkOrJunction(path.dirname(target));
  // Only a file successfully created by this operation can be removed on failure.
  const tmp = path.join(path.dirname(target),'.agentbay-'+randomUUID()+'.part');
  const handle = await open(tmp, 'wx', 0o600);
  const created = await handle.stat({ bigint: true }).catch(async error => {
    await handle.close();
    throw error;
  });
  const ownsTarget = async (file: string) => {
    await rejectSymlinkOrJunction(file);
    const current = await lstat(file, { bigint: true });
    return current.isFile() && current.nlink === 1n && current.dev === created.dev && current.ino === created.ino;
  };
  try {
    await pipeline(createReadStream(source), handle.createWriteStream());
    if (await existingDigest(tmp) !== sha || await existingDigest(source) !== sha || !await ownsTarget(tmp))
      throw new Error('SHA256 mismatch or replaced target');
    // Publish without overwriting any file created while this copy was streaming.
    await link(tmp,target);
    await unlink(tmp);
    if (!await ownsTarget(target)) throw new Error('Replaced target');
    prepared();
  } catch (error) {
    await handle.close();
    if (await ownsTarget(tmp).catch(() => false)) await unlink(tmp);
    throw error;
  }
}

function writeManifest(dir: string, manifest: ArchiveManifest) {
  const file = manifestPathFor(dir);
  const tmp = file + '.' + randomUUID() + '.tmp';
  const json = JSON.stringify(manifest, (key, value) =>
    key === 'archivedPath' ? path.relative(dir, value).split(path.sep).join('/') :
    key === 'originalPath' ? portablePath(value) : value, 2);
  writeFileSync(tmp, json + '\n', { flag: 'wx', mode: 0o600 });
  try { renameSync(tmp, file); }
  catch (error) { unlinkSync(tmp); throw error; }
}

export function removeManifestEntry(dir: string, entry: ArchiveManifestEntry) {
  const manifest = readArchiveManifest(dir);
  if (!manifest || manifest.projectId !== entry.projectId) return false;
  const index = manifest.entries.findIndex(e => e.originalPath === entry.originalPath &&
    e.archivedPath === entry.archivedPath && e.sha256 === entry.sha256 &&
    e.archivedAt === entry.archivedAt && e.toolId === entry.toolId && e.sessionId === entry.sessionId);
  if (index < 0) return false;
  manifest.entries.splice(index, 1);
  manifest.updatedAt = new Date().toISOString();
  writeManifest(dir, manifest);
  return true;
}

type Prepared = {
  item: ScanItem;
  op: LedgerEntry;
  entry: ArchiveManifestEntry;
  duplicate: boolean;
  versioned: boolean;
};

function indexBySource(entries: ArchiveManifestEntry[] | undefined) {
  const index = new Map<string, ArchiveManifestEntry[]>();
  for (const entry of entries ?? []) {
    const list = index.get(entry.originalPath);
    if (list) list.push(entry);
    else index.set(entry.originalPath, [entry]);
  }
  return index;
}

// Read, merge and replace without yielding, so another in-process batch cannot lose entries.
function appendBatch(dir: string, projectId: string, batch: Prepared[]) {
  const manifest: ArchiveManifest = readArchiveManifest(dir) ?? {
    version: 1, projectId, updatedAt: new Date().toISOString(), entries: [],
  };
  if (manifest.projectId !== projectId) throw new Error('Different archive project');
  const key = (e: ArchiveManifestEntry) => JSON.stringify([e.originalPath, e.archivedPath, e.sha256, e.toolId, e.sessionId]);
  const byKey = new Map(manifest.entries.map(e => [key(e), e]));
  let changed = false;
  for (const record of batch) {
    // A verified copy reused from another category remains owned by its original manifest.
    if (path.dirname(record.entry.archivedPath) !== dir) continue;
    const id = key(record.entry);
    const prior = byKey.get(id);
    if (prior) {
      if (record.duplicate) record.entry = prior;
      else { Object.assign(prior, record.entry); changed = true; }
    } else {
      manifest.entries.push(record.entry);
      byKey.set(id, record.entry);
      changed = true;
    }
  }
  if (changed) {
    manifest.updatedAt = new Date().toISOString();
    writeManifest(dir, manifest);
  }
}

export async function writeStub(entry: ArchiveManifestEntry) {
  if (archiveProtected(entry.originalPath)) throw new Error('Protected source');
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
  const archiveRoot = options.archiveRoot === undefined
    ? dir : assertSafeArchiveTargetDir(options.archiveRoot, options.allowedArchiveRoots);
  if (archiveProtected(dir, true)) throw new Error('Protected archive destination');
  if (!contains(archiveRoot, dir)) throw new Error('Archive target outside archive library');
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
  function fail(item: ScanItem, op: LedgerEntry, error: unknown) {
    ledger.recordLedger({ ...op, status: 'failed', error: error instanceof Error ? error.message : 'Archive failed' });
    result.failedCount++;
    options.onFailed?.(item, error);
  }

  let previous: ArchiveManifest | undefined;
  let rootManifest: ArchiveManifest | undefined;
  let previousBySource = new Map<string, ArchiveManifestEntry[]>();
  let rootBySource = new Map<string, ArchiveManifestEntry[]>();
  let initialized = false;
  async function prepare(item: ScanItem, op: LedgerEntry): Promise<Prepared | undefined> {
    const source = op.sourcePath;
    assertSafeArchiveTargetDir(dir, options.allowedArchiveRoots);
    if (!initialized) {
      previous = readArchiveManifest(dir);
      if (previous && previous.projectId !== projectId) throw new Error('Different archive project');
      if (archiveRoot === dir) rootManifest = previous;
      else {
        try { rootManifest = readArchiveManifest(archiveRoot); }
        catch { rootManifest = undefined; }
      }
      previousBySource = indexBySource(previous?.entries);
      rootBySource = indexBySource(rootManifest?.entries);
      initialized = true;
    }
    await rejectSymlinkOrJunction(source);
    const before = await lstat(source,{bigint:true});
    if ((options.requireScannedVersion || request.trashSourceAfterVerify) && item.scanIdentity && scanIdentity(await lstat(source)) !== item.scanIdentity)
      throw new Error('Source changed since scan');
    const sha256 = await digest(source);
    op.sha256 = sha256;
    const existing = await findVerifiedArchiveCopy(projectId, archiveRoot, source, item.toolId, sha256, [
      ...ledger.archiveCandidates(projectId, source),
      ...(previousBySource.get(source) ?? []),
      ...(rootBySource.get(source) ?? []),
    ]);
    const prior = ledger.hasArchiveWithSha(projectId, source);
    const saved = prior?.sha256 === sha256 ? prior.archivedPath :
      previousBySource.get(source)?.find(e => e.sha256 === sha256)?.archivedPath;
    const dest = existing
      ? { file: existing.archivedPath, duplicate: true, versioned: false }
      : await destination(dir, source, sha256, saved, onConflict);
    if (!dest) {
      ledger.recordLedger({ ...op, status: 'skipped', error: 'Name conflict' });
      result.skippedConflictCount++;
      options.onSkipped?.(item, 'conflict');
      return;
    }
    if (options.acceptsDestination && !options.acceptsDestination(item, portablePath(dest.file), dest.duplicate))
      throw new Error('Archive destination changed');
    if (path.dirname(dest.file) === dir) {
      await mkdir(path.dirname(result.manifestPath), { recursive: true });
      await rejectSymlinkOrJunction(path.dirname(result.manifestPath));
    }
    op.targetPath = dest.file;
    ledger.recordLedger(op);
    const entry = existing && existing.sessionId === item.sessionId ? { ...existing } : {
      originalPath: source, archivedPath: dest.file, projectId, sha256, toolId: item.toolId,
      sessionId: item.sessionId, archivedAt: new Date().toISOString(),
    };
    if (!dest.duplicate) await verifiedCopy(source, dest.file, sha256, () => options.onPrepared?.(item, entry));
    const after = await lstat(source,{bigint:true});
    if (before.ino!==after.ino || before.dev!==after.dev || before.ctimeNs!==after.ctimeNs ||
        before.size!==after.size || after.isSymbolicLink()) throw new Error('Source changed');
    return { item, op, entry, duplicate: dest.duplicate, versioned: dest.versioned };
  }

  async function commit(batch: Prepared[]) {
    if (!batch.length) return;
    const rows = batch.flatMap(record => [record, ...(record.item.additionalSessionIds ?? []).map(sessionId =>
      ({ ...record, entry: { ...record.entry, sessionId }, duplicate: true }))]);
    try {
      const groups = new Map<string, Prepared[]>();
      for (const row of rows) {
        const owner = path.dirname(row.entry.archivedPath);
        const group = groups.get(owner) ?? [];
        group.push(row);
        groups.set(owner, group);
      }
      for (const [owner, records] of groups) appendBatch(owner, projectId, records);
      for (const row of rows) if (!batch.includes(row)) ledger.recordArchiveManifest(row.entry);
    }
    catch (error) {
      for (const { item, op } of batch) fail(item, op, error);
      return;
    }
    for (const { item, op, entry, duplicate, versioned } of batch) {
      try {
        ledger.recordArchiveManifest(entry);
        ledger.recordLedger({ ...op, status: duplicate ? 'skipped' : 'completed' });
        if (duplicate) options.onSkipped?.(item, 'duplicate');
        else options.onCopied?.(item, entry);
        if (request.writeRedirectStub !== false && (!duplicate || path.dirname(entry.archivedPath) === dir))
          result.stubPaths.push(await writeStub(entry));
        result.entries.push(entry);
        if (duplicate) result.skippedDedupeCount++;
        else {
          result.archivedCount++;
          if (versioned) result.versionedCount++;
          if (request.trashSourceAfterVerify === true && !item.isDirectoryGroup && !item.locked) {
            verified.set(item.itemId, entry);
          }
        }
      } catch (error) { fail(item, op, error); }
    }
  }

  // Four streaming copies at most. Serialize equal basenames in input order to preserve
  // version/skip semantics, and persist up to 32 entries in one manifest replacement.
  const lanes = new Map<string, Promise<Prepared | undefined>>();
  const pendingCopies = new Set<Promise<Prepared | undefined>>();
  const batch: Promise<Prepared | undefined>[] = [];
  async function flush() {
    const entries = await Promise.all(batch.splice(0));
    await commit(entries.filter((e): e is Prepared => !!e));
    lanes.clear();
  }
  for (const item of items) {
    const initial = pending(item, item.path, dir);
    ledger.recordLedger(initial);
    let processed = false;
    try {
      if (item.riskTier === 'protected' || archiveProtected(item.path, !!item.isDirectoryGroup)) throw new Error('Protected item');
      for await (const source of filesUnder(item.path, options.allowedRoots, !!item.isDirectoryGroup)) {
        if (pendingCopies.size >= 4) await Promise.race(pendingCopies);
        const op = processed ? pending(item, source, dir) : { ...initial, sourcePath: source };
        if (processed || source !== item.path) ledger.recordLedger(op);
        processed = true;
        const key = path.basename(source).toLowerCase();
        const earlier = lanes.get(key);
        const work = Promise.resolve(earlier).then(() => prepare(item, op)).catch(error => {
          fail(item, op, error);
          return undefined;
        });
        lanes.set(key, work);
        pendingCopies.add(work);
        work.then(() => pendingCopies.delete(work), () => pendingCopies.delete(work));
        batch.push(work);
        if (batch.length >= 32) await flush();
      }
      if (!processed) ledger.recordLedger({ ...initial, status: 'skipped' });
    } catch (error) {
      fail(item, processed ? pending(item, item.path, dir) : initial, error);
    }
  }
  await flush();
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
