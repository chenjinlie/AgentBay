import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { digest } from '../dist/archiver.js';
import { expireStaged, stageOriginal, stagePath, undoFile } from '../dist/archiveUndo.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'agentbay-undo-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'original.txt');
  const target = path.join(root, 'copy.txt');
  await writeFile(source, 'original');
  await writeFile(target, 'original');
  return { source, target, stage: stagePath(source, 'test-job'), sha256: await digest(target) };
}

test('staging and undo can resume safely after interruptions', async t => {
  const f = await fixture(t);
  await mkdir(path.dirname(f.stage), { recursive: true });
  await link(f.source, f.stage);
  await stageOriginal(f);
  await stageOriginal(f);
  await assert.rejects(readFile(f.source));
  await link(f.stage, f.source);
  await undoFile(f);
  await undoFile(f);
  assert.equal(await readFile(f.source, 'utf8'), 'original');
  await assert.rejects(readFile(f.target));
  await assert.rejects(readFile(f.stage));
});

test('changed archive and restored-name conflicts preserve both files', async t => {
  const f = await fixture(t);
  await stageOriginal(f);
  await writeFile(f.source, 'conflict');
  await assert.rejects(undoFile(f));
  assert.equal(await readFile(f.stage, 'utf8'), 'original');
  assert.equal(await readFile(f.source, 'utf8'), 'conflict');
  await rename(f.source, f.source + '.new');
  await writeFile(f.target, 'edited');
  await assert.rejects(undoFile(f));
  assert.equal(await readFile(f.target, 'utf8'), 'edited');
  assert.equal(await readFile(f.source, 'utf8'), 'original');
});

test('copy-only undo checks originals and rejects links or unsafe staging paths', async t => {
  const f = await fixture(t);
  const parent = path.dirname(f.source);
  assert.throws(() => stagePath(f.source, '..'));
  await assert.rejects(stageOriginal({ ...f, stage: f.target }));
  await symlink(parent, path.join(parent, '.agentbay-stage'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(stageOriginal(f));
  await link(f.source, f.source + '.extra');
  await assert.rejects(undoFile({ ...f, stage: undefined }));
  await writeFile(f.source, 'changed');
  await assert.rejects(undoFile({ ...f, stage: undefined }));
  assert.equal(await readFile(f.target, 'utf8'), 'original');
});

test('expired files are recycled in one batch, with failed verification and retries protected', async t => {
  const a = await fixture(t);
  const b = await fixture(t);
  await stageOriginal(a);
  await stageOriginal(b);
  let calls = 0;
  const trash = async (paths: string[]) => {
    calls++;
    assert.deepEqual(paths, [a.stage, b.stage]);
    for (const file of paths) await rename(file, file + '.recycled');
  };
  await writeFile(b.target, 'edited');
  await assert.rejects(expireStaged([a, b], trash));
  assert.equal(calls, 0);
  await writeFile(b.target, 'original');
  await expireStaged([a, b], trash);
  await expireStaged([a, b], trash);
  assert.equal(calls, 1);
  await assert.rejects(undoFile(a));
  assert.equal(await readFile(a.target, 'utf8'), 'original');
});

test('copy-only undo preserves changed originals and never removes a lone copy', async t => {
  const f = { ...await fixture(t), stage: undefined };
  await writeFile(f.source, 'changed');
  await assert.rejects(undoFile(f));
  await rename(f.source, f.source + '.bak');
  await assert.rejects(undoFile(f));
  assert.equal(await readFile(f.target, 'utf8'), 'original');
  await writeFile(f.source, 'original');
  await undoFile(f);
  assert.equal(await readFile(f.source, 'utf8'), 'original');
  await assert.rejects(readFile(f.target));
});
