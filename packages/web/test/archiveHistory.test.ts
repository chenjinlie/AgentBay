import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { portablePath } from '@agentbay/core';
import { createServer } from '../dist/server.js';
import { ArchiveQueue } from '../dist/archiveJobs.js';

async function fixture(t: test.TestContext, contents: string[]) {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-history-'));
  const dir = path.join(homeDir, 'notes'), target = path.join(homeDir, 'out');
  await mkdir(dir);
  for (let i = 0; i < contents.length; i++) await writeFile(path.join(dir, i + '.md'), contents[i]);
  const opened: string[] = [];
  const options = { token: 'htest', ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), homeDir,
    allowedArchiveRoots: [homeDir], openFileFn: async (targetPath: string) => { opened.push(targetPath); } };
  const { app } = createServer(options);
  t.after(async () => { await app.close(); await rm(homeDir, { recursive: true, force: true }); });
  async function api(url: string, payload?: object, status = 200) {
    const res = await app.inject({ url: '/api/' + url, method: payload ? 'POST' : 'GET', payload,
      headers: { host: '127.0.0.1:4318', 'x-agentbay-token': options.token } });
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  }
  await api('scan-dirs', { dirPath: dir });
  const snapshot = await api('scan', {});
  const projectId = snapshot.projects[0].projectId;
  const itemIds = snapshot.items.map((item: { itemId: string }) => item.itemId);
  const body = { projectId, targetDir: target, itemIds };
  const submit = async (overrides: object = {}) => (await api('archive-jobs', { ...body, ...overrides }, 202)).job;
  const list = async () => (await api('archive-jobs')).jobs;
  async function wait(id: string) {
    for (let i = 0; i < 500; i++) {
      const job = (await list()).find((item: { id: string }) => item.id === id);
      if (!['queued', 'running', 'undoing'].includes(job.status)) return job;
      await delay(20);
    }
    throw Error('timeout');
  }
  return { homeDir, dir, target, projectId, itemIds, body, api, submit, list, wait, opened };
}

test('archive history counts first-time copies and excludes skipped files', async t => {
  const { target, submit, wait, list } = await fixture(t, ['file0', 'file1']);
  await mkdir(target);
  await writeFile(path.join(target, '1.md'), 'file1');
  const { id } = await submit();
  const done = await wait(id);
  assert.equal(done.copied, 1);
  assert.equal(done.skipped, 1);
  const job = (await list()).find((item: { id: string }) => item.id === id);
  assert.deepEqual(job.history, { repeated: 0, unique: 1, unknown: 0 });
});

test('archive history counts a newer copy of the same source and hash as repeated', async t => {
  const { target, submit, wait, list } = await fixture(t, ['file0']);
  const first = await submit();
  await wait(first.id);
  assert.deepEqual((await list()).find((item: { id: string }) => item.id === first.id).history,
    { repeated: 0, unique: 1, unknown: 0 });
  await writeFile(path.join(target, '0.md'), 'edited copy');
  await delay(5);
  const second = await submit();
  assert.equal((await wait(second.id)).copied, 1);
  const jobs = await list();
  assert.deepEqual(jobs.find((item: { id: string }) => item.id === first.id).history,
    { repeated: 0, unique: 1, unknown: 0 });
  assert.deepEqual(jobs.find((item: { id: string }) => item.id === second.id).history,
    { repeated: 1, unique: 0, unknown: 0 });
});

test('archive history marks existing content archived from another source as unknown', async t => {
  const { itemIds, submit, wait, list } = await fixture(t, ['same', 'same']);
  const first = await submit({ itemIds: [itemIds[0]] });
  await wait(first.id);
  await delay(5);
  const second = await submit({ itemIds: [itemIds[1]] });
  assert.equal((await wait(second.id)).copied, 1);
  const jobs = await list();
  assert.deepEqual(jobs.find((item: { id: string }) => item.id === first.id).history,
    { repeated: 0, unique: 1, unknown: 0 });
  assert.deepEqual(jobs.find((item: { id: string }) => item.id === second.id).history,
    { repeated: 0, unique: 0, unknown: 1 });
});

test('archive history ignores other target directories and excludes undone copies', async t => {
  const { homeDir, api, submit, wait, list } = await fixture(t, ['file0']);
  const first = await submit();
  await wait(first.id);
  await delay(5);
  const second = await submit({ targetDir: path.join(homeDir, 'out-b') });
  await wait(second.id);
  let jobs = await list();
  assert.deepEqual(jobs.find((item: { id: string }) => item.id === first.id).history,
    { repeated: 0, unique: 1, unknown: 0 });
  assert.deepEqual(jobs.find((item: { id: string }) => item.id === second.id).history,
    { repeated: 0, unique: 1, unknown: 0 });
  await api('archive-jobs/' + second.id + '/undo', {});
  await wait(second.id);
  jobs = await list();
  assert.deepEqual(jobs.find((item: { id: string }) => item.id === second.id).history,
    { repeated: 0, unique: 0, unknown: 0 });
});

test('archive history excludes failed copies', async t => {
  const { dir, submit, wait, list } = await fixture(t, ['file0']);
  await writeFile(path.join(dir, '0.md'), 'changed after scan');
  const { id } = await submit();
  const done = await wait(id);
  assert.equal(done.status, 'failed');
  assert.equal(done.copied, 0);
  assert.deepEqual((await list()).find((item: { id: string }) => item.id === id).history,
    { repeated: 0, unique: 0, unknown: 0 });
});

test('list caches per-project archive indexes and reports unknown when lookup is unavailable', async () => {
  const target = path.resolve('history-target');
  const sources = path.resolve('history-source');
  const stamp = (offset: number) => new Date(Date.UTC(2026, 0, 1) + offset).toISOString();
  const meta = (id: string, projectId: string) => ({
    id, projectName: 'P', projectId, targetDir: target, onConflict: 'version',
    writeRedirectStub: false, stage: false, allowedRoots: [], status: 'completed',
    createdAt: stamp(0), updatedAt: stamp(0),
  });
  const entry = (projectId: string, source: string, archivedPath: string, sha256: string, archivedAt: string) => ({
    projectId, originalPath: source, archivedPath, sha256, toolId: 'codex', sessionId: 's', archivedAt,
  });
  const file = (itemId: string, source: string, sha256: string, archivedAt: string) => ({
    item: { itemId, path: source, toolId: 'codex', sizeBytes: 1 }, status: 'copied',
    entry: entry('p1', source, path.join(target, itemId + '.md'), sha256, archivedAt),
  });
  const a = path.join(sources, 'a.md'), b = path.join(sources, 'b.md'), c = path.join(sources, 'c.md');
  const p1 = [
    entry('p1', a, path.join(target, 'a.md'), 'a', stamp(1000)),
    entry('p1', b, path.join(target, 'b.old.md'), 'b', stamp(2000)),
    entry('p1', b, path.join(target, 'b.md'), 'b', stamp(3000)),
    entry('p1', c, path.join(target, 'c.md'), 'c', stamp(4000)),
  ];
  const p2File = file('c', c, 'c', stamp(1000));
  p2File.entry.projectId = 'p2';
  const rows = [
    { id: 'one', data: JSON.stringify(meta('one', 'p1')),
      files: [JSON.stringify(file('a', a, 'a', stamp(1000)))] },
    { id: 'two', data: JSON.stringify(meta('two', 'p1')),
      files: [JSON.stringify(file('b', b, 'b', stamp(3000)))] },
    { id: 'three', data: JSON.stringify(meta('three', 'p2')),
      files: [JSON.stringify(p2File)] },
  ];
  const calls: string[] = [];
  const ledger = {
    archiveJobs: () => rows,
    listProjectArchives: (projectId: string) => {
      calls.push(projectId);
      if (projectId === 'p2') throw new Error('unavailable');
      return projectId === 'p1' ? p1 : [];
    },
    saveArchiveJob: () => { throw new Error('list must not save data'); },
  };
  const queue = new ArchiveQueue(ledger as any, { blocked: () => false, changed: () => {} });
  try {
    const jobs = queue.list();
    assert.deepEqual(calls, ['p2', 'p1']);
    assert.deepEqual(jobs.find((job: any) => job.id === 'one').history,
      { repeated: 0, unique: 1, unknown: 0 });
    assert.deepEqual(jobs.find((job: any) => job.id === 'two').history,
      { repeated: 1, unique: 0, unknown: 0 });
    assert.deepEqual(jobs.find((job: any) => job.id === 'three').history,
      { repeated: 0, unique: 0, unknown: 1 });
  } finally { await queue.close(); }
});

test('opening a staged archive verifies its ledger record and rejects forged, cross-project, mismatched, deleted or tampered requests', async t => {
  const { homeDir, dir, target, projectId, api, submit, wait, opened } = await fixture(t, ['payload']);
  const { id } = await submit({ writeRedirectStub: true, trashSourceAfterVerify: true });
  const done = await wait(id);
  assert.equal(done.status, 'completed');
  assert.equal(done.staged, 1);
  await api('scan', {});
  await assert.rejects(readFile(path.join(dir, '0.md')), { code: 'ENOENT' });
  const [record] = (await api('archives?projectId=' + encodeURIComponent(projectId))).archives;
  assert.equal(record.projectId, projectId);
  assert.equal(record.archivedPath, portablePath(path.join(target, '0.md')));
  assert.equal(record.sha256.length, 64);
  const payload = { projectId, archivedPath: record.archivedPath, sha256: record.sha256 };
  await api('archives/open', payload);
  assert.deepEqual(opened, [path.join(target, '0.md')]);

  await api('archives/open', { ...payload, archivedPath: portablePath(path.join(homeDir, 'forged.md')) }, 404);
  const otherDir = path.join(homeDir, 'other-project');
  await mkdir(otherDir);
  await writeFile(path.join(otherDir, 'other.md'), 'other');
  await api('scan-dirs', { dirPath: otherDir });
  const otherProject = (await api('scan', {})).projects
    .find((p: any) => p.projectId !== projectId && p.projectId !== 'unclaimed');
  assert.ok(otherProject);
  await api('archives/open', { ...payload, projectId: otherProject.projectId }, 404);
  await api('archives/open', { ...payload, sha256: '0'.repeat(64) }, 404);
  await writeFile(path.join(target, '0.md'), 'tampered');
  await api('archives/open', payload, 409);
  await rm(path.join(target, '0.md'));
  await api('archives/open', payload, 409);
  assert.equal(opened.length, 1);
});
