import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from '../dist/server.js';

const token = 'cross-directory-token';
const headers = { host: '127.0.0.1:4318', 'x-agentbay-token': token };

async function fixture(t: test.TestContext, files: Record<string, string> = { 'report.md': 'original' }) {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-cross-'));
  const sourceRoot = path.join(homeDir, 'source');
  const targetDir = path.join(homeDir, 'archive');
  await mkdir(sourceRoot, { recursive: true });
  await mkdir(targetDir, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(sourceRoot, ...relative.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }

  const options = {
    token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'),
    allowedArchiveRoots: [homeDir],
  };
  const { app } = createServer(options);
  t.after(async () => {
    await app.close();
    await rm(homeDir, { recursive: true, force: true });
  });

  async function api(url: string, payload?: object, status = 200) {
    const response = await app.inject({
      url: '/api/' + url, method: payload === undefined ? 'GET' : 'POST', headers, payload,
    });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  }

  await api('scan-dirs', { dirPath: sourceRoot, name: 'CrossDirectory' });
  const initial = await api('scan', {});
  const project = initial.projects.find((p: any) => p.name === 'CrossDirectory');
  assert.ok(project);
  const projectId = project.projectId as string;
  await api('projects/' + encodeURIComponent(projectId) + '/target', { archiveTargetDir: targetDir });

  async function itemAt(relative: string) {
    const view = await api('scan', {});
    const item = view.items.find((i: any) => i.toolId === 'workspace' && i.displayPath === relative);
    assert.ok(item, 'missing scanned source ' + relative);
    return item.itemId as string;
  }

  async function flatArchive(relative = 'report.md') {
    const itemId = await itemAt(relative);
    const result = await api('archive', {
      projectId, targetDir, itemIds: [itemId], writeRedirectStub: false,
    });
    assert.equal(result.archivedCount, 1, JSON.stringify(result));
    return result;
  }

  async function previewClassified(relative = 'report.md') {
    const itemId = await itemAt(relative);
    const preview = await api('archive-preview', {
      projectId, targetDir, itemIds: [itemId], classify: true,
    });
    return { itemId, preview };
  }

  async function wait(id: string) {
    for (let i = 0; i < 500; i++) {
      const { jobs } = await api('archive-jobs');
      const job = jobs.find((j: any) => j.id === id);
      if (job && !['queued', 'running', 'undoing'].includes(job.status)) return job;
      await delay(20);
    }
    throw Error('archive job timeout');
  }

  async function classifiedJob(itemId: string) {
    const { job } = await api('archive-jobs', {
      projectId, targetDir, itemIds: [itemId], classify: true, trashSourceAfterVerify: false,
    }, 202);
    return wait(job.id);
  }

  async function visible(dir: string) {
    try {
      return (await readdir(dir)).filter(name => !name.startsWith('.'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  return {
    api, sourceRoot, targetDir, projectId, itemAt, flatArchive, previewClassified, classifiedJob, visible,
  };
}

test('flat legacy archive makes a classified preview and job skip the same source without duplicating or staging', async t => {
  const f = await fixture(t);
  await f.flatArchive();

  const { itemId, preview } = await f.previewClassified();
  assert.equal(preview.files.length, 1);
  assert.equal(preview.files[0].status, 'duplicate', JSON.stringify(preview));
  assert.deepEqual(await f.visible(f.targetDir), ['report.md']);
  assert.deepEqual(await f.visible(path.join(f.targetDir, '文档')), []);

  const done = await f.classifiedJob(itemId);
  assert.equal(done.status, 'completed', JSON.stringify(done));
  assert.equal(done.copied, 0, JSON.stringify(done));
  assert.equal(done.skipped, 1, JSON.stringify(done));
  assert.equal(done.failed, 0, JSON.stringify(done));
  assert.equal(done.staged, 0, JSON.stringify(done));
  assert.equal(await readFile(path.join(f.sourceRoot, 'report.md'), 'utf8'), 'original');
  assert.equal(await readFile(path.join(f.targetDir, 'report.md'), 'utf8'), 'original');
  assert.deepEqual(await f.visible(f.targetDir), ['report.md']);
  assert.deepEqual(await f.visible(path.join(f.targetDir, '文档')), []);
});

test('changed content is archived into its category after a flat legacy archive', async t => {
  const f = await fixture(t);
  await f.flatArchive();
  const source = path.join(f.sourceRoot, 'report.md');
  await writeFile(source, 'changed content');

  const { itemId, preview } = await f.previewClassified();
  assert.ok(!['duplicate', 'skip', 'unavailable'].includes(preview.files[0].status), JSON.stringify(preview));

  const done = await f.classifiedJob(itemId);
  assert.equal(done.status, 'completed', JSON.stringify(done));
  assert.equal(done.copied, 1, JSON.stringify(done));
  assert.equal(done.skipped, 0, JSON.stringify(done));
  assert.equal(done.staged, 0, JSON.stringify(done));
  assert.equal(await readFile(source, 'utf8'), 'changed content');
  assert.equal(await readFile(path.join(f.targetDir, 'report.md'), 'utf8'), 'original');
  assert.equal(await readFile(path.join(f.targetDir, '文档', 'report.md'), 'utf8'), 'changed content');
});

for (const damage of ['missing', 'corrupt'] as const) {
  test(`${damage} stored copy can be archived again into its category`, async t => {
    const f = await fixture(t);
    await f.flatArchive();
    const stored = path.join(f.targetDir, 'report.md');
    if (damage === 'missing') await unlink(stored);
    else await writeFile(stored, 'tampered');

    const { itemId, preview } = await f.previewClassified();
    assert.ok(!['duplicate', 'skip', 'unavailable'].includes(preview.files[0].status), JSON.stringify(preview));

    const done = await f.classifiedJob(itemId);
    assert.equal(done.status, 'completed', JSON.stringify(done));
    assert.equal(done.copied, 1, JSON.stringify(done));
    assert.equal(done.skipped, 0, JSON.stringify(done));
    assert.equal(done.staged, 0, JSON.stringify(done));
    assert.equal(await readFile(path.join(f.sourceRoot, 'report.md'), 'utf8'), 'original');
    assert.equal(await readFile(path.join(f.targetDir, '文档', 'report.md'), 'utf8'), 'original');
  });
}

test('a different source with the same bytes and basename is not skipped as a duplicate', async t => {
  const f = await fixture(t, {
    'one/report.md': 'same bytes',
    'two/report.md': 'same bytes',
  });
  await f.flatArchive('one/report.md');

  const { itemId, preview } = await f.previewClassified('two/report.md');
  assert.ok(!['duplicate', 'skip', 'unavailable'].includes(preview.files[0].status), JSON.stringify(preview));

  const done = await f.classifiedJob(itemId);
  assert.equal(done.status, 'completed', JSON.stringify(done));
  assert.equal(done.copied, 1, JSON.stringify(done));
  assert.equal(done.skipped, 0, JSON.stringify(done));
  assert.equal(done.staged, 0, JSON.stringify(done));
  assert.equal(await readFile(path.join(f.targetDir, 'report.md'), 'utf8'), 'same bytes');
  assert.equal(await readFile(path.join(f.targetDir, '文档', 'report.md'), 'utf8'), 'same bytes');
});
