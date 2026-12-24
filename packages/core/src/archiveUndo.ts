import { link, lstat, mkdir, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { digest } from './archiver.js';
import { archiveProtected, rejectSymlinkOrJunction } from './security.js';

/** The caller must record ownership of a newly created target before staging. */
export type UndoFile = { source: string; target: string; sha256: string; stage?: string };

export function stagePath(source: string, jobId: string) {
  if (!path.isAbsolute(source) || !/^[a-z0-9_-]{1,128}$/i.test(jobId) ||
      /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(jobId)) throw new Error('无效暂存路径');
  return path.join(path.dirname(source), '.agentbay-stage', jobId, path.basename(source));
}

function checkPaths(file: UndoFile) {
  const { source, target, stage } = file;
  if (!path.isAbsolute(source) || !path.isAbsolute(target) || !path.relative(source, target) ||
      !/^[0-9a-f]{64}$/.test(file.sha256) ||
      [source, target].some(p => /(?:^|[\\/])\.agentbay-stage(?:[\\/]|$)/i.test(p))) {
    throw new Error('无效归档记录');
  }
  if (stage !== undefined && (!path.isAbsolute(stage) ||
      path.relative(stagePath(source, path.basename(path.dirname(stage))), stage))) {
    throw new Error('暂存路径与原件不匹配');
  }
}

async function inspect(file: string) {
  try {
    await rejectSymlinkOrJunction(file);
    const stat = await lstat(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('请检查文件类型');
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

type Stat = NonNullable<Awaited<ReturnType<typeof inspect>>>;
function same(a: Stat, b: Stat) {
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

async function verified(file: string, sha256: string, count = 1n) {
  const stat = await inspect(file);
  if (!stat || stat.nlink !== count || await digest(file) !== sha256) throw new Error('文件已变更、缺失或含额外链接，已停止');
  const after = await inspect(file);
  if (!after || !same(stat, after) || after.nlink !== count) throw new Error('文件在校验时发生变化');
  return after;
}

// link() is exclusive, unlike rename() which can overwrite another file. A crash
// between link and unlink leaves exactly two names for the same verified inode.
async function moveOnce(from: string, to: string, hash: string) {
  let src = await inspect(from);
  const dst = await inspect(to);
  if (!src) {
    await verified(to, hash);
    return;
  }
  if (dst) {
    if (!same(src, dst) || dst.nlink !== 2n) throw new Error('目标已有同名文件，已保留双方');
    src = await verified(from, hash, 2n);
  } else {
    src = await verified(from, hash);
    await rejectSymlinkOrJunction(path.dirname(to));
    await link(from, to);
  }
  const [a, b] = await Promise.all([inspect(from), inspect(to)]);
  if (!a || !b || !same(src, a) || !same(a, b) || a.nlink !== 2n || b.nlink !== 2n) {
    throw new Error('暂存文件发生变化，已停止');
  }
  await unlink(from);
}

async function cleanup(stage: string) {
  const dir = path.dirname(stage);
  for (const folder of [dir, path.dirname(dir)]) {
    try { await rejectSymlinkOrJunction(folder); await rmdir(folder); }
    catch { break; } // Only empty, ordinary staging directories are removable.
  }
}

export async function stageOriginal(file: UndoFile) {
  checkPaths(file);
  const { source, target, stage, sha256 } = file;
  if (archiveProtected(source) || archiveProtected(target)) throw new Error('Protected source or destination');
  if (!stage) throw new Error('缺少暂存路径');
  await verified(target, sha256);
  await rejectSymlinkOrJunction(path.dirname(source));
  const folder = path.dirname(stage);
  for (const dir of [path.dirname(folder), folder]) {
    try { await mkdir(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    await rejectSymlinkOrJunction(dir);
    if (!(await lstat(dir)).isDirectory()) throw new Error('暂存目录不可用');
  }
  await moveOnce(source, stage, sha256);
}

export async function undoFile(file: UndoFile, preserveTarget = false) {
  checkPaths(file);
  const { source, target, stage, sha256 } = file;
  if (stage && await inspect(stage)) {
    await moveOnce(stage, source, sha256);
    await cleanup(stage);
  }
  const original = await verified(source, sha256);
  if (preserveTarget || !await inspect(target)) return; // Repeated undo after the copy was removed.
  const copy = await verified(target, sha256);
  const current = await inspect(source);
  const archived = await inspect(target);
  if (!current || !archived || !same(original, current) || !same(copy, archived) ||
      same(current, archived) || current.nlink !== 1n || archived.nlink !== 1n) {
    throw new Error('文件在撤销时发生变化');
  }
  await unlink(target);
}

async function recycle(paths: string[]) {
  const { default: trash } = await import('trash');
  await trash(paths, { glob: false });
}

/** Only pass entries whose persisted retention deadline has elapsed. */
export async function expireStaged(files: UndoFile[], trashFn = recycle, requireAll = false) {
  const pending = new Set<string>();
  for (const file of files) {
    checkPaths(file);
    if (archiveProtected(file.source)) throw new Error('Protected source');
    const { stage, sha256, target } = file;
    if (!stage || !await inspect(stage)) {
      if (requireAll) throw new Error('暂存文件缺失');
      continue;
    }
    await verified(target, sha256);
    await verified(stage, sha256);
    pending.add(stage);
  }
  if (requireAll && pending.size !== files.length) throw new Error('暂存路径重复');
  if (!pending.size) return;
  await trashFn([...pending]);
  for (const stage of pending) {
    if (await inspect(stage)) throw new Error('未能移入系统回收站');
    await cleanup(stage);
  }
}
