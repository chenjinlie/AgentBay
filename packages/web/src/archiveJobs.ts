import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import {
  archiveItems, systemTrash, readArchiveManifest, digest, expireStaged, rejectSymlinkOrJunction, removeManifestEntry, stageOriginal, stagePath, undoFile, writeStub, contains,
  type AgentBayLedger, type ArchiveManifestEntry, type ScanItem, type ScanRegistry,
} from '@agentbay/core';

type Status = 'queued'|'running'|'paused'|'cancelled'|'completed'|'failed'|'partial'|'undoing'|'undone';
type FileState = {
  item: ScanItem;
  status: 'pending'|'copied'|'staged'|'skipped'|'failed'|'expired'|'undone'|'retiring'|'retired'|'unconfirmed';
  entry?: ArchiveManifestEntry;
  stage?: string;
  stagedAt?: number;
  origin?: string;
  confirmed?: Array<{path:string; duplicate:boolean}>;
  error?: string;
};
// Scans store new Date(mtimeMs).toISOString(), i.e. the mtime truncated to whole
// milliseconds. Re-derive it from mtimeMs the same way instead of using Stat.mtime,
// whose value is rounded on some platforms and can differ by 1 ms.
export const modifiedStamp = (mtimeMs: number) => new Date(mtimeMs).toISOString();

export async function sourceIdentity(file:string) {
  await rejectSymlinkOrJunction(file);
  const stat=await lstat(file,{bigint:true});
  if (!stat.isFile() || !stat.ino) return;
  return [stat.dev,stat.ino,stat.birthtimeNs].join(':');
}

export function category(item: ScanItem) {
  const ext = path.extname(item.path).toLowerCase().slice(1);
  if (item.isDirectoryGroup) return '其他';
  for (const [folder, types] of Object.entries({
    '文档':'md markdown doc docx pdf rtf txt html htm odt',
    '表格':'xls xlsx csv ods tsv', '演示文稿':'ppt pptx odp',
    '图片':'jpg jpeg png gif bmp webp svg tiff heic', '视频':'mp4 mov webm mkv avi',
    '音频':'mp3 wav flac m4a aac ogg', '代码':'js jsx mjs cjs ts tsx py css json yaml yml xml sql vue sh ps1 java go rs cpp c h'
  })) if (types.split(' ').includes(ext)) return folder;
  return '其他';
}

type Spec = {
  classify?: boolean;
  projectName: string; projectId: string; targetDir: string; projectRoot?: string;
  onConflict: 'version'|'skip'; writeRedirectStub: boolean; stage: boolean;
  allowedRoots: string[];
};
type Job = Spec & {
  id: string; status: Status; files: FileState[]; createdAt: string; updatedAt: string;
  error?: string; reversing?: boolean; undoOnly?: string;
};
const retention = 7 * 86400000;
const active = (job: Job) => ['queued','running','undoing'].includes(job.status);
const reversible = (file: FileState) => !!file.entry && !['undone','expired','retired','retiring','unconfirmed'].includes(file.status);
const canUndo = (job: Job) => !active(job) && job.status !== 'paused' && job.files.some(reversible);
const undoPaths = (f: FileState) => ({ source: f.item.path, target: f.entry!.archivedPath, sha256: f.entry!.sha256, stage: f.stage });
type ArchiveHistory = { repeated: number; unique: number; unknown: number };
type ArchiveGroups = Map<string, ArchiveManifestEntry[]>;
const historicalStatuses = new Set<FileState['status']>(['copied','staged','expired','retiring','retired','unconfirmed']);

function archiveHistory(job: Job, groups: ArchiveGroups | undefined): ArchiveHistory {
  const history: ArchiveHistory = { repeated: 0, unique: 0, unknown: 0 };
  for (const f of job.files) {
    if (!historicalStatuses.has(f.status)) continue;
    if (!f.entry) { history.unknown++; continue; }
    const current = f.entry;
    const at = Date.parse(current.archivedAt ?? '');
    if (!groups || !job.targetDir || !current.originalPath || !current.toolId || !current.sha256 ||
        !current.archivedPath || !Number.isFinite(at)) {
      history.unknown++;
      continue;
    }
    const sha = current.sha256.toLowerCase();
    const entries = groups.get(sha) ?? [];
    let repeated = false;
    let ambiguous = false;
    for (const old of entries) {
      if (typeof old.sha256 !== 'string' || old.sha256.toLowerCase() !== sha) continue;
      if (typeof old.archivedPath !== 'string' || old.archivedPath === current.archivedPath) continue;
      if (!contains(job.targetDir, old.archivedPath)) continue;
      const oldAt = Date.parse(old.archivedAt ?? '');
      const sameSource = old.originalPath === current.originalPath && old.toolId === current.toolId;
      if (!Number.isFinite(oldAt) || oldAt === at) { ambiguous = true; continue; }
      if (oldAt > at) continue;
      if (sameSource) { repeated = true; break; }
      ambiguous = true;
    }
    if (repeated) history.repeated++;
    else if (ambiguous) history.unknown++;
    else history.unique++;
  }
  return history;
}

export function jobView(job: Job) {
  const { id, projectName, status, createdAt, updatedAt, error } = job;
  const count = (state: FileState['status']) => job.files.filter(f => f.status === state).length;
  return { id, projectName, status, createdAt, updatedAt, error, total: job.files.length,
    processed: job.files.length - count('pending'), copied: count('copied') + count('staged') + count('expired') + count('unconfirmed'),
    unconfirmed: count('unconfirmed'),
    skipped: count('skipped'), failed: count('failed'), staged: count('staged'), canUndo: canUndo(job),
    files: job.files.map(f => ({ itemId: f.item.itemId, name: path.basename(f.item.path), status: f.status, error: f.error, canUndo: reversible(f),
      expiresAt: f.stagedAt && f.status === 'staged' ? new Date(f.stagedAt + retention).toISOString() : undefined })) };
}

export class ArchiveQueue {
  private jobs: Job[];
  private worker?: Promise<void>;
  private expiring?: Job;
  private inBatch?: Job;
  private indices = new WeakMap<ScanRegistry, Map<string, ScanItem>>();
  private stopping = false;
  private timer?: NodeJS.Timeout;
  private expiryDue = true;
  private registries = new Map<string, ScanRegistry>();

  constructor(private ledger: AgentBayLedger, private hooks: {
    blocked: () => boolean;
    changed: (item: ScanItem, state: FileState['status']) => void;
    trashFn?: (paths: string[]) => Promise<void>;
  }) {
    this.jobs = ledger.archiveJobs().map(row => {
      const job: Job = { ...JSON.parse(row.data), files: row.files.map(s => JSON.parse(s)) };
      if (active(job)) {
        job.status = job.reversing ? 'partial' : 'paused';
        job.error = '服务曾中断，请核对后继续操作';
        this.save(job);
      }
      return job;
    });
    this.timer = setInterval(() => { this.expiryDue = true; this.kick(); }, 3600000);
    this.timer.unref();
    if (this.jobs.some(job => job.files.some(f => f.status === 'staged'))) this.kick();
    else this.expiryDue = false;
  }

  get writing() { return !!this.worker || this.jobs.some(active); }
  list() {
    const archives = new Map<string, ArchiveGroups | null>();
    const groupsFor = (projectId: string) => {
      if (!archives.has(projectId)) {
        try {
          const groups: ArchiveGroups = new Map();
          for (const entry of this.ledger.listProjectArchives(projectId)) {
            if (typeof entry.sha256 !== 'string') continue;
            const sha = entry.sha256.toLowerCase();
            const group = groups.get(sha);
            if (group) group.push(entry);
            else groups.set(sha, [entry]);
          }
          archives.set(projectId, groups);
        } catch { archives.set(projectId, null); }
      }
      return archives.get(projectId) ?? undefined;
    };
    return this.jobs.slice().reverse().map(job => ({
      ...jobView(job),
      history: archiveHistory(job, groupsFor(job.projectId)),
    }));
  }
  private save(job: Job, changes: FileState[] = []) {
    job.updatedAt = new Date().toISOString();
    const { files, ...meta } = job;
    this.ledger.saveArchiveJob(job.id, JSON.stringify(meta),
      changes.map(f => ({ itemId: f.item.itemId, data: JSON.stringify(f) })));
  }

  // Only files created by a completed copy-only job can enter version retirement.
  versionOwner(entry: ArchiveManifestEntry) {
    const matches = [];
    for (const job of this.jobs) {
      if (job.projectId !== entry.projectId || job.status !== 'completed' || job.stage || job.writeRedirectStub) continue;
      for (const f of job.files) {
        const e = f.entry;
        if (f.status === 'copied' && !f.stage && e && e.archivedPath === entry.archivedPath &&
            e.originalPath === entry.originalPath && e.sha256 === entry.sha256 &&
            e.archivedAt === entry.archivedAt && e.toolId === entry.toolId) matches.push({job,f});
      }
    }
    return matches.length === 1 ? matches[0] : undefined;
  }

  private async reconcileVersion(job: Job, f: FileState) {
    const entry = f.entry!;
    try {
      await lstat(entry.archivedPath);
      f.status = 'copied'; // A failed or interrupted attempt never authorizes another move.
      this.save(job,[f]);
      return false;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const dir = path.dirname(entry.archivedPath);
    await rejectSymlinkOrJunction(dir);
    const manifest = readArchiveManifest(dir);
    if (!manifest || manifest.projectId !== job.projectId) throw Error();
    if (manifest.entries.some(e=>e.archivedPath === entry.archivedPath) && !removeManifestEntry(dir,entry)) throw Error();
    this.ledger.removeArchiveEntry(entry);
    f.status = 'retired';
    this.save(job,[f]);
    return true;
  }

  async reconcileVersions(projectId: string, target: string) {
    for (const job of this.jobs) {
      if (job.projectId !== projectId || job.targetDir !== target) continue;
      for (const f of job.files) {
        if (f.status !== 'retiring' || !f.entry) continue;
        const dir = job.classify ? path.join(target,category(f.item)) : target;
        if (path.dirname(f.entry.archivedPath) !== dir) throw Error();
        await this.reconcileVersion(job,f);
      }
    }
  }

  async retireVersion(entry: ArchiveManifestEntry, verify: () => Promise<boolean>) {
    const owner = this.versionOwner(entry);
    if (!owner || this.writing || this.stopping) return false;
    const {job,f} = owner;
    if (!await verify() || this.writing || this.stopping || !this.versionOwner(entry)) return false;
    f.status = 'retiring';
    this.save(job,[f]);
    try {
      await (this.hooks.trashFn ?? systemTrash)([entry.archivedPath]);
    } catch {
      await this.reconcileVersion(job,f);
      return false;
    }
    return this.reconcileVersion(job,f);
  }

  submit(spec: Spec, items: ScanItem[], registry: ScanRegistry, confirmed?: Map<string, FileState['confirmed']>) {
    if (this.stopping) return;
    const paths = new Set(items.map(i => i.path));
    if (this.jobs.some(j => (this.inBatch === j || active(j) || j.status === 'paused') && j.files.some(f => paths.has(f.item.path)))) return;
    const now = new Date().toISOString();
    const job: Job = { ...spec, status: 'queued', id: randomUUID(), createdAt: now, updatedAt: now,
      files: items.map(item => ({ item: { ...item }, confirmed:confirmed?.get(item.itemId), status: 'pending' })) };
    this.save(job, job.files);
    this.jobs.push(job);
    this.registries.set(job.id, registry);
    this.kick();
    return jobView(job);
  }

  action(id: string, action: string, registry?: ScanRegistry, itemId?: string) {
    const j = this.jobs.find(job => job.id === id);
    if (!j || j === this.expiring || this.stopping) return;
    if (j === this.inBatch && !['cancel','pause','resume'].includes(action)) return;
    const changes: FileState[] = [];
    if (action === 'pause' && ['queued','running'].includes(j.status)) j.status = 'paused';
    else if (action === 'cancel' && ['queued','running','paused'].includes(j.status)) j.status = 'cancelled';
    else if (action === 'undo' && canUndo(j)) {
      if (itemId !== undefined && !j.files.some(f => f.item.itemId === itemId && reversible(f))) return;
      j.undoOnly = itemId;
      j.reversing = true;
      j.status = 'undoing';
    } else if (action === 'resume' && j.status === 'paused') j.status = 'queued';
    else if (action === 'retry' && ['failed','partial'].includes(j.status)) {
      if (j.reversing) j.status = 'undoing';
      else {
        if (!j.files.some(f => f.status === 'failed' || f.status === 'pending')) return;
        for (const f of j.files) if (f.status === 'failed') {
          f.status = 'pending'; f.error = undefined; changes.push(f);
        }
        j.status = 'queued';
      }
    } else return;
    j.error = undefined;
    if (registry && j.status === 'queued') this.registries.set(j.id, registry);
    if (j.status === 'cancelled' && this.inBatch !== j) this.registries.delete(id);
    this.save(j, changes);
    this.kick();
    return jobView(j);
  }

  private kick() {
    if (this.worker || this.stopping) return;
    this.worker = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      while (!this.stopping) {
        if (this.hooks.blocked()) {
          await new Promise(resolve => setTimeout(resolve, 150));
          continue;
        }
        const j = this.jobs.find(active);
        if (!j) {
          if (this.expiryDue) { this.expiryDue = false; await this.expire(); continue; }
          break;
        }
        try {
          if (j.status === 'undoing') await this.undo(j);
          else {
            this.inBatch = j;
            try { await this.batch(j); } finally { this.inBatch = undefined; }
          }
        } catch {
          j.status = 'failed'; j.error = '处理未完成，请检查文件访问权限和磁盘空间后重试';
          this.save(j, j.files);
        }
        if (!active(j) && j.status !== 'paused') this.registries.delete(j.id);
      }
    }).catch(() => {
      // A failed persistence layer must not trigger further filesystem operations.
      this.stopping = true;
    }).finally(() => { this.worker = undefined; });
  }

  async close() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.worker;
  }

  private async batch(job: Job) {
    const registry = this.registries.get(job.id);
    if (!registry) { job.status = 'paused'; job.error = '请先扫描，再恢复任务'; this.save(job); return; }
    job.status = 'running';
    const pending = job.files.filter(f => f.status === 'pending');
    const folder = job.classify && pending.length ? category(pending[0].item) : '';
    const dest = folder ? path.join(job.targetDir,folder) : job.targetDir;
    const batch = pending.filter(f => !folder || category(f.item) === folder).slice(0,8);
    const byId = new Map<string, FileState>();
    const fail = (f: FileState, error: string) => { f.status = 'failed'; f.error = error; };
    let index = this.indices.get(registry);
    if (!index) {
      index = new Map(registry.listAll().map(item => [item.path, item]));
      this.indices.set(registry, index);
    }
    const byPath = index;
    for (const f of batch) {
      const item = byPath.get(f.item.path);
      if (f.entry && f.stage) continue;
      if (!item || !registry.getById(item.itemId) || item.toolId !== f.item.toolId || item.riskTier === 'protected' ||
          item.sizeBytes !== f.item.sizeBytes || item.modifiedAt !== f.item.modifiedAt || item.scanIdentity !== f.item.scanIdentity ||
          !!item.isDirectoryGroup !== !!f.item.isDirectoryGroup) {
        fail(f, '原件已变化或不可用，请重新扫描'); continue;
      }
      if (f.entry) {
        try {
          for (const name of [item.path, f.entry.archivedPath]) {
            await rejectSymlinkOrJunction(name);
            if (await digest(name) !== f.entry.sha256) throw new Error();
          }
        } catch { fail(f, '副本或原件已变化，请重新扫描'); continue; }
        if (job.writeRedirectStub) {
          try { await writeStub(f.entry); }
          catch { fail(f, '已复制，搬家纸条写入失败，原件保留'); }
        }
      } else {
        if (!item.isDirectoryGroup) {
          try {
            if (await registry.isLocked(item)) throw Error();
            const current=await lstat(item.path);
            // Scans record mtime as new Date(mtimeMs).toISOString(), which truncates the
            // sub-millisecond fraction. lstat().mtime rounds instead, so compare the same way.
            if (current.size!==item.sizeBytes || (item.modifiedAt && modifiedStamp(current.mtimeMs)!==item.modifiedAt)) throw Error();
            f.origin=await sourceIdentity(item.path);
          } catch { fail(f,'原件已变化或被占用，请重新扫描'); continue; }
        }
        byId.set(item.itemId, f);
      }
    }
    if (byId.size) {
      await archiveItems({
        itemIds: [...byId.keys()], projectId: job.projectId, targetDir: dest,
        onConflict: job.onConflict, writeRedirectStub: job.writeRedirectStub, trashSourceAfterVerify: false,
      }, registry, this.ledger, {
        requireScannedVersion: true, allowedRoots: job.allowedRoots, projectRoot: job.projectRoot,
        allowedArchiveRoots: [job.targetDir], archiveRoot: job.targetDir,
        acceptsDestination: (item, target, duplicate) => {
          const paths = byId.get(item.itemId)?.confirmed;
          return !paths || paths.some(p => p.path === target && p.duplicate === duplicate);
        },
        onCopied: (item, entry) => {
          if (item.isDirectoryGroup) return;
          const f = byId.get(item.itemId)!;
          f.entry = entry;
        },
        onSkipped: (item, reason) => {
          if (item.isDirectoryGroup) return;
          const f = byId.get(item.itemId)!;
          f.status = 'skipped';
          f.error = reason === 'duplicate' ? '已有相同副本' : '同名冲突';
        },
        onFailed: (item,error) => {
          const f = byId.get(item.itemId)!;
          if (error instanceof Error && error.message === 'Archive destination changed')
            return fail(f,'目标路径或副本状态已变化，请重新预览');
          fail(f, f.entry ? '已复制，搬家纸条写入失败，原件保留' : '复制或校验失败，原件保留');
        },
      });
      for (const f of byId.values()) {
        if (f.status !== 'pending' || f.entry) continue;
        if (f.item.isDirectoryGroup) f.status = 'copied';
        else fail(f, '未确认复制结果，请核对');
      }
    }
    for (const f of batch) {
      if (f.status !== 'pending' || !f.entry) continue;
      if (job.stage && !f.item.locked) f.stage = stagePath(f.item.path, job.id);
      else f.status = 'copied';
    }
    // Commit the recovery paths before moving any original.
    this.save(job, batch);
    await Promise.all(batch.map(async f => {
      if (f.status !== 'pending' || !f.stage || !f.entry) return;
      try {
        const item = byPath.get(f.item.path);
        if (item && (await registry.isLocked(item) || !f.origin || f.origin!==await sourceIdentity(item.path))) throw new Error();
        if (!item && !(await lstat(f.stage)).isFile()) throw new Error();
        await stageOriginal(undoPaths(f));
        f.status = 'staged'; f.stagedAt = Date.now();
      } catch (error) {
        const cause = error as NodeJS.ErrnoException;
        fail(f, cause.syscall === 'link' && ['EPERM','EACCES','ENOTSUP'].includes(cause.code ?? '')
          ? '已复制，当前环境不允许创建暂存硬链接，未移走原件'
          : '已复制，暂存未确认，请检查原件是否变化或被占用');
      }
    }));
    for (const f of batch) this.hooks.changed(f.item, f.status);
    if (job.status === 'running' && !job.files.some(f => f.status === 'pending')) {
      const failures = job.files.filter(f => f.status === 'failed').length;
      job.status = failures === job.files.length ? 'failed' : failures ? 'partial' : 'completed';
    }
    this.save(job, batch);
  }

  private async undo(job: Job) {
    let conflicts = 0;
    for (const f of job.files) {
      if (!reversible(f) || (job.undoOnly && job.undoOnly !== f.item.itemId)) continue;
      if (this.stopping) return;
      try {
        const entry = f.entry!;
        const dir = job.classify ? path.dirname(entry.archivedPath) : job.targetDir;
        // A second attribution can already be durable on disk after interruption
        // between manifest publication and updating the local index.
        const manifest = readArchiveManifest(dir);
        if (!manifest || manifest.projectId !== entry.projectId) throw Error('归档清单缺失或归属已变化');
        const shared = this.ledger.hasOtherArchiveSource(entry) || manifest.entries.some(other =>
          path.relative(other.archivedPath, entry.archivedPath) === '' &&
          (other.toolId !== entry.toolId || other.sessionId !== entry.sessionId ||
           other.originalPath !== entry.originalPath || other.sha256 !== entry.sha256 || other.archivedAt !== entry.archivedAt));
        await undoFile(undoPaths(f), shared);
        removeManifestEntry(dir, entry);
        this.ledger.removeArchiveEntry(entry);
        f.status = 'undone';
        f.error = shared ? '共用副本已保留' : undefined;
        this.hooks.changed(f.item, f.status);
      } catch {
        conflicts++;
        f.status = 'failed'; f.error = '撤销未完成，请核对原件、副本或同名冲突';
      }
      this.save(job, [f]);
    }
    const remaining = job.files.some(reversible);
    job.status = conflicts || remaining || job.files.some(f => f.status === 'failed') ? 'partial' : 'undone';
    if (!conflicts) {
      job.reversing = false;
      job.undoOnly = undefined;
    }
    if (job.files.some(f => f.status === 'expired' || f.status === 'unconfirmed' || f.item.isDirectoryGroup)) {
      job.status = 'partial'; job.error = '到期或目录组项目未撤销，请核对明细';
    }
    if (conflicts) job.error = '部分文件无法安全撤销，已保留冲突文件';
    this.save(job);
  }

  private async expire() {
    for (const job of this.jobs) {
      if (active(job) || job.reversing || job === this.inBatch) continue;
      const due = job.files.filter(f => f.status === 'staged' && f.stagedAt && Number.isSafeInteger(f.stagedAt) &&
        f.stagedAt > 0 && Date.now() - f.stagedAt > retention);
      for (let i = 0; i < due.length; i += 32) {
        if (this.stopping || active(job)) return;
        const batch = due.slice(i, i + 32);
        try {
          this.expiring = job;
          await expireStaged(batch.map(undoPaths), async paths => {
            // Persist before crossing the OS boundary. A rejected batch can already
            // have moved some files, so never replay it after a restart.
            for (const f of batch) {
              f.status = 'unconfirmed';
              f.error = '回收结果待核对，已停止自动重试。请检查暂存目录和系统回收站';
            }
            this.save(job, batch);
            await (this.hooks.trashFn ?? systemTrash)(paths);
          }, true);
          for (const f of batch) { f.status = 'expired'; f.error = undefined; }
        } catch {
          for (const f of batch) if (f.status === 'staged') f.error = '暂存校验未通过，未发起回收';
        }
        this.expiring = undefined;
        this.save(job, batch);
      }
    }
  }
}
