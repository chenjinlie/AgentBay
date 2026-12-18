import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import {
  measureVolumes, volumeDelta, type VolumeChange, type VolumeSnapshot, type VolumeUsage,
} from '../src/diskUsage.ts';

async function temp(t: test.TestContext) {
  const dir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-disk-usage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const usage = (dev: string, available: number | null, extra: Partial<VolumeUsage> = {}): VolumeUsage => ({
  dev, label: dev.toUpperCase(), available, total: 10_000, unknown: false, ...extra,
});
const snapshot = (volumes: VolumeUsage[], extra: Partial<VolumeSnapshot> = {}): VolumeSnapshot => ({
  volumes, unknown: volumes.some(v => v.unknown), unknownPaths: 0, ...extra,
});

test('measureVolumes deduplicates paths on the same volume and includes nested files', async t => {
  const dir = await temp(t);
  const nested = path.join(dir, 'nested');
  await mkdir(nested);
  const a = path.join(dir, 'a.md');
  const b = path.join(nested, 'b.md');
  await writeFile(a, 'a');
  await writeFile(b, 'b');
  const measured = await measureVolumes([a, b, dir, a]);
  assert.equal(measured.volumes.length, 1);
  assert.equal(measured.unknownPaths, 0);
  assert.equal(measured.unknown, false);
  const [volume] = measured.volumes;
  assert.equal(typeof volume.dev, 'string');
  assert.ok(volume.dev.length > 0);
  assert.equal(volume.unknown, false);
  assert.ok(Number.isFinite(volume.available) && volume.available! >= 0);
  assert.ok(Number.isFinite(volume.total) && volume.total! >= 0);
  assert.equal((await lstat(a)).dev.toString(), volume.dev);
});

test('measureVolumes falls back to the nearest existing parent after cleanup removed the file', async t => {
  const dir = await temp(t);
  const doomed = path.join(dir, 'removed', 'gone.md');
  await mkdir(path.dirname(doomed));
  await writeFile(doomed, 'temporary');
  const before = await measureVolumes([doomed]);
  await rm(doomed);
  const after = await measureVolumes([doomed]);
  assert.equal(after.unknownPaths, 0);
  assert.equal(after.unknown, false);
  assert.equal(after.volumes.length, 1);
  assert.equal(after.volumes[0].dev, before.volumes[0].dev);
  assert.ok(after.volumes[0].available! >= 0);
  assert.ok(after.volumes[0].total! >= 0);
  // A path whose entire temporary parent chain disappeared still anchors on its parent.
  const missingParent = path.join(dir, 'never-created', 'child', 'ghost.txt');
  const fallback = await measureVolumes([missingParent]);
  assert.equal(fallback.unknownPaths, 0);
  assert.equal(fallback.volumes[0].dev, before.volumes[0].dev);
});

test('measureVolumes rejects a symlink/junction itself and paths below it', async t => {
  const dir = await temp(t);
  const target = path.join(dir, 'real');
  await mkdir(target);
  await writeFile(path.join(target, 'inside.md'), 'synthetic');
  const link = path.join(dir, 'linked');
  try {
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(code ?? '')) {
      t.skip(`symlink/junction creation unavailable in this environment: ${code}`);
      return;
    }
    throw error;
  }
  assert.equal((await lstat(link)).isSymbolicLink(), true);
  const measured = await measureVolumes([link, path.join(link, 'inside.md'), path.join(link, 'missing', 'deep.md')]);
  assert.deepEqual(measured.volumes, []);
  assert.equal(measured.unknownPaths, 3);
  assert.equal(measured.unknown, true);
  // The real directory is still measurable; rejecting the link must not poison unrelated paths.
  const real = await measureVolumes([target]);
  assert.equal(real.unknown, false);
  assert.equal(real.volumes.length, 1);
});

test('measureVolumes reports invalid, unreadable and unknown inputs without throwing', async t => {
  const dir = await temp(t);
  const measured = await measureVolumes(['', '   ', 'bad\u0000path', 42 as any, null as any, dir]);
  assert.equal(measured.volumes.length, 1, 'only the valid directory produces a volume');
  assert.equal(measured.unknownPaths, 5);
  assert.equal(measured.unknown, true);
  assert.equal(measured.volumes[0].unknown, false);
  assert.deepEqual(await measureVolumes(null as any), { volumes: [], unknown: false, unknownPaths: 0 });
  assert.deepEqual(await measureVolumes([]), { volumes: [], unknown: false, unknownPaths: 0 });
});

test('volumeDelta reports measured available-space changes for matching volumes only', () => {
  const delta = volumeDelta(
    snapshot([usage('disk-a', 1_000), usage('disk-b', 4_000, { total: 20_000 })]),
    snapshot([usage('disk-a', 1_250), usage('disk-b', 3_200, { total: 20_000 })]),
  );
  assert.equal(delta.unknown, false);
  assert.equal(delta.totalChange, 250 - 800);
  assert.equal(delta.knownChange, -550);
  assert.deepEqual(delta.volumes, [
    { dev: 'disk-a', label: 'DISK-A', before: 1_000, after: 1_250, change: 250, unknown: false },
    { dev: 'disk-b', label: 'DISK-B', before: 4_000, after: 3_200, change: -800, unknown: false },
  ]);
  assert.deepEqual(volumeDelta(snapshot([]), snapshot([])), { volumes: [], totalChange: 0, knownChange: 0, unknown: false });
});

test('volumeDelta keeps known changes visible but returns a null total when any volume or path is unknown', () => {
  const unknownVolume = usage('disk-b', null, { unknown: true });
  const delta = volumeDelta(snapshot([usage('disk-a', 100), usage('disk-b', 500)]), snapshot([usage('disk-a', 160), unknownVolume]));
  assert.equal(delta.knownChange, 60);
  assert.equal(delta.totalChange, null);
  assert.equal(delta.unknown, true);
  assert.deepEqual(delta.volumes, [
    { dev: 'disk-a', label: 'DISK-A', before: 100, after: 160, change: 60, unknown: false },
    { dev: 'disk-b', label: 'DISK-B', before: 500, after: null, change: null, unknown: true },
  ] satisfies VolumeChange[]);
  const vanished = volumeDelta(snapshot([usage('only-before', 200)]), snapshot([]));
  assert.equal(vanished.totalChange, null);
  assert.equal(vanished.knownChange, 0);
  assert.deepEqual(vanished.volumes, [{ dev: 'only-before', label: 'ONLY-BEFORE', before: 200, after: null, change: null, unknown: true }]);
  const appeared = volumeDelta(snapshot([]), snapshot([usage('new-disk', 700)]));
  assert.equal(appeared.totalChange, null);
  assert.deepEqual(appeared.volumes[0], { dev: 'new-disk', label: 'NEW-DISK', before: null, after: 700, change: null, unknown: true });
  const badPath = volumeDelta(snapshot([usage('disk-a', 100)], { unknownPaths: 1, unknown: true }), snapshot([usage('disk-a', 160)]));
  assert.equal(badPath.totalChange, null);
  assert.equal(badPath.knownChange, 60);
  assert.equal(badPath.unknown, true);
  const nonFinite = volumeDelta(snapshot([usage('disk-a', Infinity)]), snapshot([usage('disk-a', 50)]));
  assert.equal(nonFinite.totalChange, null);
  assert.equal(nonFinite.volumes[0].before, null);
  assert.equal(nonFinite.volumes[0].after, 50);
});
