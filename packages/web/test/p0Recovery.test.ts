import assert from 'node:assert/strict';
import { constants, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { portablePath } from '@agentbay/core';
import { createServer } from '../dist/server.js';

const token = 'p0-recovery-token';
const headers = { host: '127.0.0.1:4318', 'x-agentbay-token': token };

const originals: Record<string, string> = {
  'report.md': '# 项目报告\n\n原始正文 old body\n',
  'notes.md': '# 补充笔记\n\n必须保留\n',
};

async function recoveryFixture(t: test.TestContext) {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-p0-recovery-'));

  const rulesDir = path.join(homeDir, 'rules');
  await mkdir(rulesDir);
  const rootOverrides: Record<string, string> = {};
  for (const toolId of ['workbuddy', 'codex', 'antigravity']) {
    const root = path.join(homeDir, toolId);
    rootOverrides[toolId] = root;
    await mkdir(root, { recursive: true });
    await writeFile(path.join(rulesDir, toolId + '.json'), JSON.stringify({
      toolId, displayName: toolId, roots: [root], lockPatterns: [],
      rules: [
        { pattern: 'workspace/**', riskTier: 'confirm', category: 'artifacts', description: 'Project report' },
        { pattern: 'cache/**', riskTier: 'safe', category: 'cache', description: 'Disposable cache' },
      ],
    }));
  }
  const sessionDir = path.join(rootOverrides.workbuddy, 'workspace', 'demo', 'sessions', 'p0-session');
  await mkdir(sessionDir, { recursive: true });
  for (const [name, text] of Object.entries(originals)) await writeFile(path.join(sessionDir, name), text);

  const calls: { source: string; destination: string; mode?: number; existed: boolean }[] = [];
  const realCopy = (source: string, destination: string, mode?: number) =>
    mode === undefined ? copyFile(source, destination) : copyFile(source, destination, mode);
  let copyImpl = realCopy;
  const { app } = createServer({
    token, homeDir, rulesDir, rootOverrides, allowedArchiveRoots: [homeDir], ledgerDbPath: ':memory:',
    relocationCopyFile: async (source: string, destination: string, mode?: number) => {
      let existed = true;
      try { await lstat(destination); } catch { existed = false; }
      calls.push({ source, destination, mode, existed });
      return copyImpl(source, destination, mode);
    },
  });
  t.after(async () => { await app.close(); await rm(homeDir,{recursive:true,force:true}); });

  const api = async (url: string, payload?: Record<string, unknown>, status = 200) => {
    const response = await app.inject({
      url: url.startsWith('/api/') ? url : '/api/' + url,
      method: payload === undefined ? 'GET' : 'POST', headers, payload,
    });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };

  const snapshot = await api('scan', {});
  assert.equal(snapshot.projects.length, 1);
  const projectId = snapshot.projects[0].projectId;
  const items = snapshot.items.filter((item: any) =>
    Object.keys(originals).some(name => item.displayPath.endsWith(name)));
  assert.equal(items.length, 2, JSON.stringify(snapshot.items));
  const from = path.join(homeDir, 'archive-old');
  await mkdir(from);
  await api('projects/' + projectId + '/target', { archiveTargetDir: from });
  const archived = await api('archive', { projectId, itemIds: items.map((item: any) => item.itemId) });
  assert.equal(archived.archivedCount, 2);

  const assertOldIntact = async () => {
    for (const [name, text] of Object.entries(originals))
      assert.equal(await readFile(path.join(from, name), 'utf8'), text, '旧库原件必须无损：' + name);
  };
  const assertNewCopies = async (to: string) => {
    for (const [name, text] of Object.entries(originals))
      assert.equal(await readFile(path.join(to, name), 'utf8'), text, '新库副本必须完整：' + name);
  };
  const mapping = async () => {
    const undo = (await api('projects/' + projectId + '/relocate')).undo;
    const rescanned = await api('scan', {});
    const project = rescanned.projects.find((entry: any) => entry.projectId === projectId);
    return { undo, target: project.archiveTargetDir };
  };
  const relocate = (payload: Record<string, unknown>, status = 200) =>
    api('projects/' + projectId + '/relocate', payload, status);

  return {
    homeDir, projectId, from, calls, relocate, mapping, assertOldIntact, assertNewCopies, realCopy,
    setCopy: (fn: typeof copyImpl) => { copyImpl = fn; },
  };
}

test('relocation ENOSPC mid-copy does not overwrite, switch mapping or damage the old archive, and can retry', async t => {
  const f = await recoveryFixture(t);
  const to = path.join(f.homeDir, 'archive-next');
  await mkdir(to);
  const baseline = await f.mapping();
  assert.equal(baseline.undo, null);
  assert.equal(baseline.target, portablePath(f.from));

  const plan = await f.relocate({ action: 'preview', mode: 'copy', from: f.from, to });
  assert.equal(plan.canApply, true);
  assert.equal(plan.stats.copy, 2);
  assert.match(plan.token, /^[a-f0-9]{48}$/);

  f.setCopy(async (source, destination, mode) => {
    if (f.calls.length === 1) return f.realCopy(source, destination, mode);
    await writeFile(destination, 'partial ENOSPC bytes');
    throw Object.assign(new Error('ENOSPC: no space left on device, copyfile'), { code: 'ENOSPC' });
  });
  const failed = await f.relocate({ action: 'apply', token: plan.token }, 500);
  assert.match(failed.error, /重定位未完成/);
  assert.match(failed.error, /ENOSPC/);
  assert.equal(failed.copied, 1);
  assert.equal(failed.verified, 1);
  assert.equal(failed.mapped, 0);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls.map(call => call.mode), [constants.COPYFILE_EXCL, constants.COPYFILE_EXCL]);
  assert.deepEqual(f.calls.map(call => call.existed), [false, false], '复制只能写入不存在的目标，不得覆盖');

  const first = f.calls[0];
  const partial = f.calls[1];
  assert.equal(await readFile(first.destination, 'utf8'), originals[path.basename(first.source)]);
  assert.equal(await readFile(partial.destination, 'utf8'), 'partial ENOSPC bytes');
  await f.assertOldIntact();
  const afterFailure = await f.mapping();
  assert.equal(afterFailure.undo, null);
  assert.equal(afterFailure.target, portablePath(f.from));
  await f.relocate({ action: 'apply', token: plan.token }, 409);

  // Existing destination entries (including partial writes) block blind retry and are never overwritten.
  const blocked = await f.relocate({ action: 'preview', mode: 'copy', from: f.from, to });
  assert.equal(blocked.canApply, false);
  assert.equal(blocked.token, undefined);
  assert.equal(blocked.stats.conflict, 2);
  assert.equal(await readFile(first.destination, 'utf8'), originals[path.basename(first.source)]);
  assert.equal(await readFile(partial.destination, 'utf8'), 'partial ENOSPC bytes');
  await f.assertOldIntact();

  await rm(first.destination);
  await rm(partial.destination);
  f.setCopy(f.realCopy);
  const retry = await f.relocate({ action: 'preview', mode: 'copy', from: f.from, to });
  assert.equal(retry.canApply, true);
  assert.equal(retry.stats.copy, 2);
  const applied = await f.relocate({ action: 'apply', token: retry.token });
  assert.equal(applied.ok, true);
  assert.equal(applied.copied, 2);
  assert.equal(applied.moved, 2);
  assert.deepEqual(applied.undo, { from: f.from, to });
  await f.assertNewCopies(to);
  await f.assertOldIntact();
  const final = await f.mapping();
  assert.deepEqual(final.undo, { from: f.from, to });
  assert.equal(final.target, portablePath(to));
});

test('relocation EBUSY writes nothing, preserves the old archive and mapping, and retries once the destination is free', async t => {
  const f = await recoveryFixture(t);
  const to = path.join(f.homeDir, 'archive-next');
  await mkdir(to);
  const baseline = await f.mapping();
  assert.equal(baseline.undo, null);
  assert.equal(baseline.target, portablePath(f.from));

  const plan = await f.relocate({ action: 'preview', mode: 'copy', from: f.from, to });
  assert.equal(plan.canApply, true);
  assert.equal(plan.stats.copy, 2);

  f.setCopy(async () => {
    throw Object.assign(new Error('EBUSY: resource busy or locked, copyfile'), { code: 'EBUSY' });
  });
  const failed = await f.relocate({ action: 'apply', token: plan.token }, 500);
  assert.match(failed.error, /重定位未完成/);
  assert.match(failed.error, /EBUSY/);
  assert.equal(failed.copied, 0);
  assert.equal(failed.mapped, 0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].mode, constants.COPYFILE_EXCL);
  assert.equal(f.calls[0].existed, false);
  assert.deepEqual(await readdir(to), []);
  await f.assertOldIntact();
  const afterFailure = await f.mapping();
  assert.equal(afterFailure.undo, null);
  assert.equal(afterFailure.target, portablePath(f.from));

  // A file occupying the destination is reported as a conflict, never overwritten.
  const occupied = path.join(to, 'report.md');
  await writeFile(occupied, 'occupied by someone else');
  const blocked = await f.relocate({ action: 'preview', mode: 'copy', from: f.from, to });
  assert.equal(blocked.canApply, false);
  assert.equal(blocked.token, undefined);
  assert.equal(blocked.stats.conflict, 1);
  assert.equal(blocked.stats.copy, 1);
  assert.equal(await readFile(occupied, 'utf8'), 'occupied by someone else');
  await f.assertOldIntact();
  await rm(occupied);

  f.setCopy(f.realCopy);
  const retry = await f.relocate({ action: 'preview', mode: 'copy', from: f.from, to });
  assert.equal(retry.canApply, true);
  assert.equal(retry.stats.copy, 2);
  const applied = await f.relocate({ action: 'apply', token: retry.token });
  assert.equal(applied.ok, true);
  assert.equal(applied.copied, 2);
  assert.equal(applied.moved, 2);
  assert.ok(f.calls.every(call => call.mode === constants.COPYFILE_EXCL));
  assert.ok(f.calls.every(call => !call.existed));
  await f.assertNewCopies(to);
  await f.assertOldIntact();
  const final = await f.mapping();
  assert.deepEqual(final.undo, { from: f.from, to });
  assert.equal(final.target, portablePath(to));
});
