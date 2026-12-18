import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { AgentBayLedger, readArchiveManifest } from '../dist/index.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function entry(archivedPath: string, originalPath: string, sha256 = sha('file')) {
  return {
    originalPath, archivedPath, projectId: 'p0', toolId: 'codex' as const,
    sha256, archivedAt: '2026-01-02T03:04:05.000Z',
  };
}

async function writeManifest(dir: string, entries: unknown[]) {
  await mkdir(path.join(dir, '.agentbay'), { recursive: true });
  await writeFile(path.join(dir, '.agentbay', 'manifest.json'), JSON.stringify({
    version: 1, projectId: 'p0', updatedAt: new Date().toISOString(), entries,
  }));
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-p0-manifest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'archive'), original = path.join(root, 'origin.md');
  await mkdir(dir, { recursive: true });
  return { root, dir, original };
}

test('relative manifest resolves nested files after the archive folder moves and rebuilds', async t => {
  const { root, dir, original } = await fixture(t);
  const file = path.join(dir, 'nested', 'deep', 'report.md');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'nested');
  await writeManifest(dir, [entry('nested/deep/report.md', original, sha('nested'))]);
  const moved = path.join(root, 'moved');
  await rename(dir, moved);
  const manifest = readArchiveManifest(moved)!;
  assert.equal(manifest.entries[0].archivedPath, path.join(moved, 'nested', 'deep', 'report.md'));
  assert.equal(manifest.entries[0].originalPath, original);
  const ledger = new AgentBayLedger(':memory:');
  try {
    assert.equal(ledger.rebuildArchiveIndexFromManifests([moved]), 1);
    assert.equal(ledger.listProjectArchives('p0')[0].archivedPath, path.join(moved, 'nested', 'deep', 'report.md'));
  } finally { ledger.close(); }
});

test('legacy absolute manifests stay scoped to the original root and reject moved roots', async t => {
  const { root, dir, original } = await fixture(t);
  const file = path.join(dir, 'report.md');
  await writeFile(file, 'legacy');
  await writeManifest(dir, [entry(file, original, sha('legacy'))]);
  assert.equal(readArchiveManifest(dir)!.entries[0].archivedPath, file);
  const outside = path.join(root, 'outside.md');
  await writeFile(outside, 'outside');
  await writeManifest(dir, [entry(outside, original, sha('outside'))]);
  assert.throws(() => readArchiveManifest(dir), /outside allowed roots/);
  await writeManifest(dir, [entry(file, original, sha('legacy'))]);
  const moved = path.join(root, 'moved');
  await rename(dir, moved);
  assert.throws(() => readArchiveManifest(moved), /outside allowed roots/);
});

test('relative paths reject traversal, absolute paths, invalid names, and linked parents', async t => {
  const { root, dir, original } = await fixture(t);
  const outside = path.join(root, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'secret.md'), 'secret');
  await writeFile(path.join(dir, 'ok.md'), 'ok');
  const unsafe = [
    '', ' ', '../outside/secret.md', 'nested/../../outside/secret.md',
    '/outside/secret.md', 'C:/outside/secret.md', '..\\outside\\secret.md',
    './ok.md', 'nested/', 'nested//ok.md', 'nested/a:b.md', 'nested/file. ',
    '.agentbay/manifest.json', '~/.agentbay/manifest.json',
  ];
  for (const archivedPath of unsafe) {
    await writeManifest(dir, [entry(archivedPath, original, sha('x'))]);
    assert.throws(() => readArchiveManifest(dir), undefined, archivedPath);
  }
  await symlink(outside, path.join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeManifest(dir, [entry('linked/secret.md', original, sha('secret'))]);
  assert.throws(() => readArchiveManifest(dir), /linked or not a directory/);
});

test('relative entries still require a valid sha256 and missing files remain readable', async t => {
  const { dir, original } = await fixture(t);
  await writeManifest(dir, [entry('missing/nested/gone.md', original, sha('x'))]);
  assert.equal(readArchiveManifest(dir)!.entries[0].archivedPath, path.join(dir, 'missing', 'nested', 'gone.md'));
  for (const bad of ['abc', 'g'.repeat(64), '0'.repeat(63)]) {
    await writeManifest(dir, [entry('missing/nested/gone.md', original, bad)]);
    assert.throws(() => readArchiveManifest(dir), /Invalid archive entry/, bad);
  }
});

test('rebuild rejects missing or altered bytes without indexing a valid subset', async t => {
  const { dir, original } = await fixture(t);
  const a = path.join(dir,'a.md'), b = path.join(dir,'b.md');
  await writeFile(a,'file');
  await writeManifest(dir,[entry('a.md',original),entry('b.md',original+'.b')]);
  const ledger = new AgentBayLedger(':memory:');
  try {
    assert.throws(()=>ledger.rebuildArchiveIndexFromManifests([dir]));
    await writeFile(b,'fake');
    assert.throws(()=>ledger.rebuildArchiveIndexFromManifests([dir]),/校验/);
    assert.equal(ledger.countArchives(),0);
    await writeFile(b,'file');
    assert.equal(ledger.rebuildArchiveIndexFromManifests([dir]),2);
    assert.equal(ledger.rebuildArchiveIndexFromManifests([dir]),0);
  } finally { ledger.close(); }
});
