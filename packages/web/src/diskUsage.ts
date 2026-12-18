import { lstat, statfs } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';

export interface VolumeUsage {
  /** Volume identity from stat.dev, used to deduplicate paths on the same disk. */
  dev: string;
  /** Human-readable volume label, e.g. "C:" on Windows or "/" on POSIX. */
  label: string;
  /** Free bytes available to the current user, or null when sampling failed. */
  available: number | null;
  /** Total capacity in bytes, or null when sampling failed. */
  total: number | null;
  /** True when the volume could not be sampled reliably. */
  unknown: boolean;
}

export interface VolumeSnapshot {
  volumes: VolumeUsage[];
  /** True when any path or volume could not be measured. */
  unknown: boolean;
  /** Number of input paths that could not be attributed to a volume. */
  unknownPaths: number;
}

export interface VolumeChange {
  dev: string;
  label: string;
  /** Free bytes before cleanup; null when unknown or the volume was not present. */
  before: number | null;
  /** Free bytes after cleanup; null when unknown or the volume was not present. */
  after: number | null;
  /** after - before in bytes; positive means free space grew. Null when unknown. */
  change: number | null;
  unknown: boolean;
}

export interface VolumeDelta {
  volumes: VolumeChange[];
  /** Net available-space change across all volumes, or null when anything is unknown. */
  totalChange: number | null;
  /** Sum of known per-volume changes, for display even when some volumes are unknown. */
  knownChange: number;
  /** True when any snapshot, volume or pairing is unknown. */
  unknown: boolean;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

// Refuse any symlink or junction component instead of following it to another volume.
async function assertNoSymlink(target: string): Promise<void> {
  const resolved = path.resolve(target);
  const root = path.parse(resolved).root;
  let current = root;
  for (const part of resolved.slice(root.length).split(path.sep)) {
    if (!part) continue;
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink()) throw new Error('符号链接或目录联接被拒绝');
  }
}

function volumeLabel(anchor: string): string {
  const root = path.parse(anchor).root;
  const stripped = root.replace(/[\\/]+$/, '');
  return stripped || root || anchor;
}

// Files may already be gone on the second sample, so fall back to the nearest existing
// directory (normally the parent) for stat.dev and statfs.
async function resolveAnchor(input: string): Promise<{ anchor: string; dev: string; label: string }> {
  if (typeof input !== 'string' || !input.trim()) throw new Error('路径无效');
  let current = path.resolve(input);
  for (;;) {
    let info: Stats;
    try {
      info = await lstat(current);
    } catch (error) {
      if (!isMissing(error)) throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
      continue;
    }
    if (info.isSymbolicLink()) throw new Error('符号链接或目录联接被拒绝');
    if (!info.isDirectory()) {
      const parent = path.dirname(current);
      if (parent === current) throw new Error('无法定位所在目录');
      current = parent;
      continue;
    }
    await assertNoSymlink(current);
    return { anchor: current, dev: String(info.dev), label: volumeLabel(current) };
  }
}

async function sampleSpace(anchor: string): Promise<{ available: number; total: number }> {
  const stats = await statfs(anchor);
  const blockSize = Number(stats.bsize);
  const available = Number(stats.bavail) * blockSize;
  const total = Number(stats.blocks) * blockSize;
  if (!Number.isFinite(blockSize) || blockSize <= 0 ||
      !Number.isFinite(available) || available < 0 ||
      !Number.isFinite(total) || total < 0) throw new Error('磁盘空间采样无效');
  return { available, total };
}

// Samples available space per actual volume; failures become unknown entries instead of throwing.
export async function measureVolumes(paths: string[]): Promise<VolumeSnapshot> {
  const groups = new Map<string, { label: string; anchors: string[] }>();
  let unknownPaths = 0;
  const list = Array.isArray(paths) ? paths : [];
  for (const item of list) {
    try {
      const { anchor, dev, label } = await resolveAnchor(item);
      const group = groups.get(dev);
      if (group) group.anchors.push(anchor);
      else groups.set(dev, { label, anchors: [anchor] });
    } catch {
      unknownPaths++;
    }
  }

  const volumes: VolumeUsage[] = [];
  for (const [dev, group] of groups) {
    let sampled: { available: number; total: number } | undefined;
    for (const anchor of group.anchors) {
      try {
        sampled = await sampleSpace(anchor);
        break;
      } catch { /* try another path on the same volume, otherwise mark unknown */ }
    }
    if (sampled) {
      volumes.push({ dev, label: group.label, available: sampled.available, total: sampled.total, unknown: false });
    } else {
      volumes.push({ dev, label: group.label, available: null, total: null, unknown: true });
    }
  }
  return { volumes, unknown: unknownPaths > 0 || volumes.some(volume => volume.unknown), unknownPaths };
}

// Compares measured free space only; it never infers reclaimed bytes from input file sizes.
export function volumeDelta(before: VolumeSnapshot, after: VolumeSnapshot): VolumeDelta {
  const beforeVolumes = before?.volumes ?? [];
  const afterVolumes = after?.volumes ?? [];
  const beforeMap = new Map<string, VolumeUsage>();
  for (const volume of beforeVolumes) beforeMap.set(volume.dev, volume);
  const afterMap = new Map<string, VolumeUsage>();
  for (const volume of afterVolumes) afterMap.set(volume.dev, volume);

  const devs: string[] = [];
  const seen = new Set<string>();
  for (const volume of [...beforeVolumes, ...afterVolumes]) {
    if (seen.has(volume.dev)) continue;
    seen.add(volume.dev);
    devs.push(volume.dev);
  }

  let unknown = !!before?.unknown || !!after?.unknown ||
    (before?.unknownPaths ?? 0) > 0 || (after?.unknownPaths ?? 0) > 0;
  let knownChange = 0;
  const volumes: VolumeChange[] = [];
  for (const dev of devs) {
    const oldVolume = beforeMap.get(dev);
    const newVolume = afterMap.get(dev);
    const label = newVolume?.label || oldVolume?.label || dev;
    const oldAvailable = oldVolume && !oldVolume.unknown &&
      typeof oldVolume.available === 'number' && Number.isFinite(oldVolume.available) ? oldVolume.available : null;
    const newAvailable = newVolume && !newVolume.unknown &&
      typeof newVolume.available === 'number' && Number.isFinite(newVolume.available) ? newVolume.available : null;
    const change = oldAvailable === null || newAvailable === null ? null : newAvailable - oldAvailable;
    if (change === null) unknown = true;
    else knownChange += change;
    volumes.push({ dev, label, before: oldAvailable, after: newAvailable, change, unknown: change === null });
  }
  return { volumes, totalChange: unknown ? null : knownChange, knownChange, unknown };
}
