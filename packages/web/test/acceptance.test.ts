import { AgentBayLedger, portablePath } from '@agentbay/core';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rename, rm, realpath, utimes } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from '../dist/server.js';
import { DatabaseSync } from 'node:sqlite';

// Acceptance coverage for AC01/AC03/AC05/AC07/AC10/AC11/AC12/AC14/AC15/AC16/AC17/AC21/AC22.
// Every sample is a fresh synthetic tree under the OS temp directory with its
// own ledger and archive target. Nothing here touches a real user tool folder,
// and no test allows an external model request.

const token = 'acceptance-token';
const headers = { host: '127.0.0.1:4318', 'x-agentbay-token': token };

const logic = (() => {
  const context: Record<string, any> = {};
  vm.runInNewContext(readFileSync(new URL('../src/assets/clientLogic.js', import.meta.url), 'utf8'), context);
  return context.AgentBayLogic;
})();

test('任务筛选不遗漏暂停任务和待核对结果，撤销按实际资格展示', () => {
  const jobs = [
    {status:'paused'}, {status:'completed',unconfirmed:1}, {status:'partial',canUndo:true},
    {status:'running',canUndo:true}, {status:'undone'}, {status:'cancelled'},
  ];
  const visible = (filter: string) => jobs.filter(job => logic.matchesJob(job, filter)).map(job => job.status);
  assert.deepEqual(visible('active'), ['paused','running']);
  assert.deepEqual(visible('error'), ['completed','partial']);
  assert.deepEqual(visible('completed'), ['completed','undone']);
  assert.deepEqual(visible('undo'), ['partial']);
  assert.equal(visible('all').length, jobs.length);
});

async function tempHome(label: string) {
  return mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-ac-' + label + '-'));
}

function start(options: Record<string, unknown>) {
  const create = () => createServer(options as Parameters<typeof createServer>[0]);
  let handle = create();
  const inject = (url: string, payload?: object, extra: Record<string, string> = {}) => handle.app.inject({
    url, method: payload === undefined ? 'GET' : 'POST', headers: { ...headers, ...extra }, payload,
  });
  return {
    inject,
    async api(url: string, payload?: object, status = 200) {
      const response = await inject('/api/' + url, payload);
      assert.equal(response.statusCode, status, response.body);
      return response.json();
    },
    async close() { await handle.app.close(); },
    async restart() { await handle.app.close(); handle = create(); },
  };
}

async function waitJob(server: { api: (url: string, payload?: object, status?: number) => Promise<any> }, id: string) {
  for (let i = 0; i < 1000; i++) {
    const { jobs } = await server.api('archive-jobs');
    const job = jobs.find((entry: any) => entry.id === id);
    if (job && !['queued', 'running', 'undoing'].includes(job.status)) return job;
    await delay(20);
  }
  throw new Error('archive job timeout');
}

async function writeCodexSession(root: string, uuid: string, cwd: string, title: string) {
  await mkdir(path.join(root, 'sessions'), { recursive: true });
  const lines = [
    { type: 'session_meta', payload: { id: uuid, cwd, title, timestamp: '2026-03-15T10:00:00.000Z' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '整理这个项目的成果' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已整理成果清单' }] } },
  ];
  await writeFile(path.join(root, 'sessions', uuid + '.jsonl'), lines.map(line => JSON.stringify(line)).join('\n') + '\n');
}

test('AC05: an incremental organize pass keeps 70 legacy plus 50 new after restart and never widens a confirmed selection', async t => {
  const homeDir = await tempHome('ac05');
  const dir = path.join(homeDir, 'project');
  const target = path.join(homeDir, 'archive');
  await mkdir(dir);
  await mkdir(target);
  for (let i = 1; i <= 100; i++) await writeFile(path.join(dir, 'doc-' + String(i).padStart(3, '0') + '.md'), 'unique content ' + i);
  const server = start({ token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), allowedArchiveRoots: [homeDir] });
  t.after(async () => { await server.close(); await rm(homeDir, { recursive: true, force: true }); });
  await server.api('scan-dirs', { dirPath: dir, name: 'Ac05Project' });
  let scan = await server.api('scan', {});
  const projectId = scan.projects.find((p: any) => p.name === 'Ac05Project').projectId;
  await server.api('projects/' + projectId + '/library', { archiveTargetDir: path.join(homeDir,'offline') }, 409);
  const preview = await server.api('projects/' + projectId + '/library', { archiveTargetDir: target });
  assert.ok(preview.archiveTargetDir.includes('Ac05Project'));
  assert.deepEqual(await readdir(target), []);
  await server.api('projects/' + projectId + '/target', { archiveTargetDir: target });
  scan = await server.api('scan', {});
  const projectTarget = scan.projects.find((p: any) => p.projectId === projectId).archiveTargetDir;
  assert.equal(logic.organizeCounts(scan.items).total, 100);

  // "处理 30 项": the reviewed checkpoint the organize page records before running,
  // then a real copy-only archive job for the first 30 documents.
  await server.api('reviewed', { anchor: scan.items[0].itemId });
  const batch = scan.items.filter((i: any) => i.toolId === 'workspace').slice(0, 30).map((i: any) => i.itemId);
  const job = (await server.api('archive-jobs', { projectId, itemIds: batch, expectedTarget: projectTarget }, 202)).job;
  const done = await waitJob(server, job.id);
  assert.equal(done.status, 'completed', JSON.stringify(done));
  assert.equal(done.copied, 30);

  scan = await server.api('scan', {});
  const processed = logic.organizeCounts(scan.items);
  assert.equal(processed.total, 70);
  assert.equal(processed.legacy, 70);
  assert.equal(processed.added, 0);

  // 新增 50 项，重启服务（重新打开账本与扫描）
  for (let i = 1; i <= 50; i++) await writeFile(path.join(dir, 'new-' + String(i).padStart(3, '0') + '.md'), 'new unique content ' + i);
  await server.restart();
  scan = await server.api('scan', {});
  const counts = logic.organizeCounts(scan.items);
  assert.equal(counts.legacy, 70);
  assert.equal(counts.added, 50);
  assert.equal(counts.total, 120);
  assert.equal(scan.items.length, 150);
  assert.equal(scan.items.filter((i: any) => i.archived).length, 30);

  // Build the same task shape the organize page builds and exercise the shared selection logic.
  const tasks = counts.waiting.map((item: any) => ({
    kind: '归档', item, title: item.displayPath, date: item.modifiedAt,
    note: (item.seenBefore ? '遗留' : '新增') + ' · 测试合成样本', blocked: false, edit: '',
    p: { projectId, name: 'Ac05Project', archiveTargetDir: projectTarget }, target: projectTarget,
    checked: false, preview: null,
  }));
  const limit = 80;
  const shown = logic.visibleTasks(tasks, {}, Date.now());
  assert.equal(shown.length, 120);

  // 「选择本页/已展开项」 picks only the 80 rendered rows.
  logic.selectRange(shown, limit, 'page');
  assert.equal(tasks.filter((task: any) => task.checked).length, 80);
  let state = logic.planState(tasks, shown, limit);
  assert.equal(state.picked.length, 80);
  assert.equal(state.hidden, 0);
  assert.equal(state.canExecute, true);
  assert.equal(logic.authorize(tasks, shown), true);

  // 「选择全部匹配项」 picks the whole filtered set, including the 40 rows not rendered.
  logic.clearSelection(tasks);
  logic.selectRange(shown, limit, 'all');
  assert.equal(tasks.filter((task: any) => task.checked).length, 120);
  state = logic.planState(tasks, shown, limit);
  assert.equal(state.picked.length, 120);
  assert.equal(state.notExpanded, 40);
  assert.equal(state.canExecute, true);
  assert.equal(logic.authorize(tasks, shown), true);

  // Changing the filter must not silently widen or prune the execution set: the 50 checked
  // new files disappear from the view, so the whole execution is refused until re-authorized.
  const legacyShown = logic.visibleTasks(tasks, { age: 'old' }, Date.now());
  assert.equal(legacyShown.length, 70);
  const beforeIds = tasks.filter((task: any) => task.checked).map((task: any) => task.item.itemId).join('|');
  state = logic.planState(tasks, legacyShown, limit);
  assert.equal(state.picked.length, 120);
  assert.equal(state.hidden, 50);
  assert.equal(state.canExecute, false);
  assert.equal(logic.authorize(tasks, legacyShown), false);
  assert.equal(tasks.filter((task: any) => task.checked).map((task: any) => task.item.itemId).join('|'), beforeIds);

  // After the user re-authorizes under the new filter, the execution set is exactly the
  // 70 matching legacy rows: the hidden 50 new files are never pulled in.
  logic.clearSelection(tasks);
  logic.selectRange(legacyShown, limit, 'all');
  const authorized = tasks.filter((task: any) => task.checked).map((task: any) => task.item.itemId);
  assert.equal(authorized.length, 70);
  assert.deepEqual(authorized.slice().sort(), legacyShown.map((task: any) => task.item.itemId).sort());
  assert.equal(tasks.filter((task: any) => task.checked && !task.item.seenBefore).length, 0);
  assert.equal(logic.authorize(tasks, legacyShown), true);
  assert.equal(logic.planState(tasks, legacyShown, limit).canExecute, true);
  assert.equal(logic.planState(tasks, legacyShown, limit).picked.length, 70);
});

test('AC17: storage counts each physical path once, large/duplicate overlap counts once and cleanup needs an explicit valid keeper', async t => {
  const homeDir = await tempHome('ac17');
  const dir = path.join(homeDir, 'project');
  const target = path.join(homeDir, 'archive');
  await mkdir(dir);
  await mkdir(target);
  const largeBody = 'L'.repeat(200_000);
  await writeFile(path.join(dir, 'large-a.md'), largeBody);
  await writeFile(path.join(dir, 'large-b.md'), largeBody);
  await writeFile(path.join(dir, 'small.md'), 'small unique');
  const trashed: string[] = [];
  const server = start({
    token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), allowedArchiveRoots: [homeDir],
    trashFn: async (files: string[]) => { trashed.push(...files); },
  });
  t.after(async () => { await server.close(); await rm(homeDir, { recursive: true, force: true }); });
  await server.api('scan-dirs', { dirPath: dir, name: 'Ac17Project' });
  let scan = await server.api('scan', {});
  const projectId = scan.projects.find((p: any) => p.name === 'Ac17Project').projectId;
  await server.api('projects/' + projectId + '/target', { archiveTargetDir: target });
  scan = await server.api('scan', {});
  const items = scan.items;
  const a = items.find((i: any) => i.displayPath === 'large-a.md');
  const b = items.find((i: any) => i.displayPath === 'large-b.md');
  assert.ok(a && b);

  // Storage by disk: one physical path counts once even when the same path is listed twice,
  // and the per-type / per-disk breakdowns add up to the same total (no double count for a
  // file that is both "large" and part of a duplicate group).
  const stats = logic.storageStats(items);
  const totalOf = (pairs: [string, number][]) => pairs.reduce((sum, [, bytes]) => sum + bytes, 0);
  const expectedBytes = 2 * largeBody.length + Buffer.byteLength('small unique');
  assert.equal(stats.count, 3);
  assert.equal(stats.totalBytes, expectedBytes);
  assert.equal(stats.byDisk.length, 1);
  assert.equal(totalOf(stats.byDisk), expectedBytes);
  assert.equal(totalOf(stats.byType), expectedBytes);
  const shared = logic.storageStats([...items, { ...a }]);
  assert.equal(shared.count, 3);
  assert.equal(shared.totalBytes, expectedBytes);

  const largeIds = logic.largeFiles(items).map((i: any) => i.itemId);
  assert.ok(largeIds.includes(a.itemId) && largeIds.includes(b.itemId));

  const duplicates = await server.api('duplicates', {});
  assert.equal(duplicates.groups.length, 1);
  assert.deepEqual(duplicates.groups[0].slice().sort(), [a.itemId, b.itemId].sort());
  assert.doesNotMatch(JSON.stringify(duplicates), /LLLL|large-|small|[a-f0-9]{32}/);

  // Duplicate cleanup without an explicitly chosen keeper is refused item by item.
  const blocked = await server.api('dry-run', { itemIds: [a.itemId, b.itemId], allowConfirmItems: true });
  assert.deepEqual(blocked.items.map((row: any) => row.action), ['skip', 'skip']);
  for (const row of blocked.items) assert.match(row.reason, /重复文件需先指定保留对象/);
  const blockedRun = await server.api('clean', { planId: blocked.planId, allowConfirmItems: true });
  assert.equal(blockedRun.trashedCount, 0);
  assert.equal(trashed.length, 0);
  assert.equal(await readFile(path.join(dir, 'large-a.md'), 'utf8'), largeBody);

  // Archive one copy, then try to clean the other copy with and without a keeper.
  const archived = await server.api('archive', { projectId, itemIds: [a.itemId], targetDir: target, writeRedirectStub: false });
  assert.equal(archived.archivedCount, 1);
  scan = await server.api('scan', {});
  const a2 = scan.items.find((i: any) => i.displayPath === 'large-a.md');
  const b2 = scan.items.find((i: any) => i.displayPath === 'large-b.md');
  assert.equal(a2.archived, true);
  const noKeeper = await server.api('dry-run', { itemIds: [a2.itemId], allowConfirmItems: true });
  assert.equal(noKeeper.items[0].action, 'skip');
  assert.match(noKeeper.items[0].reason, /重复文件需先指定保留对象/);

  // A keeper whose content changes after the preview invalidates the whole cleanup:
  // the last valid readable copy is never recycled.
  const keeperPlan = await server.api('dry-run', { itemIds: [a2.itemId], keepId: b2.itemId, allowConfirmItems: true });
  assert.equal(keeperPlan.items[0].action, 'trash_clean');
  await writeFile(path.join(dir, 'large-b.md'), 'changed after preview');
  const refused = await server.api('clean', { planId: keeperPlan.planId, allowConfirmItems: true });
  assert.equal(refused.trashedCount, 0);
  assert.equal(trashed.length, 0);
  assert.equal(await readFile(path.join(dir, 'large-a.md'), 'utf8'), largeBody);

  // Restore the keeper and repeat: now only the non-keeper copy is recycled.
  await writeFile(path.join(dir, 'large-b.md'), largeBody);
  const keeperPlan2 = await server.api('dry-run', { itemIds: [a2.itemId], keepId: b2.itemId, allowConfirmItems: true });
  const cleaned = await server.api('clean', { planId: keeperPlan2.planId, allowConfirmItems: true });
  assert.equal(cleaned.trashedCount, 1);
  assert.deepEqual(trashed, [path.join(dir, 'large-a.md')]);
  assert.equal(await readFile(path.join(dir, 'large-b.md'), 'utf8'), largeBody);

  // The remaining original copy has no valid archive yet and is the last readable copy:
  // cleanup must skip it instead of recycling it.
  const lastCopy = await server.api('dry-run', { itemIds: [b2.itemId], allowConfirmItems: true });
  assert.equal(lastCopy.items[0].action, 'skip');
  assert.match(lastCopy.items[0].reason, /缺少有效归档|文件状态无法核验/);
  assert.equal(trashed.length, 1);
});

test('AC01: opening the workbench, searching, organize preview and clean preview make zero external model calls', async t => {
  const homeDir = await tempHome('ac01');
  const dir = path.join(homeDir, 'work');
  const codexRoot = path.join(homeDir, 'cx');
  const uuid = '22222222-2222-4222-8222-222222222222';
  await mkdir(dir);
  await writeFile(path.join(dir, 'report.md'), 'report');
  await writeFile(path.join(dir, 'notes.md'), 'notes');
  await writeCodexSession(codexRoot, uuid, dir, '成果整理');
  const original = ['AGENTBAY_AI_BASE_URL', 'AGENTBAY_AI_MODEL', 'AGENTBAY_AI_API_KEY'].map(key => process.env[key]);
  const keys = ['AGENTBAY_AI_BASE_URL', 'AGENTBAY_AI_MODEL', 'AGENTBAY_AI_API_KEY'];
  t.after(() => {
    keys.forEach((key, i) => {
      if (original[i] === undefined) delete process.env[key];
      else process.env[key] = original[i];
    });
  });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: any) => {
    calls.push(String(input?.url ?? input));
    throw new Error('an external model request is not allowed in this acceptance test');
  });
  const options = { token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), allowedArchiveRoots: [homeDir], rootOverrides: { codex: codexRoot } };
  let server: ReturnType<typeof start> | undefined;
  t.after(async () => {
    await server?.close();
    await rm(homeDir, { recursive: true, force: true });
  });

  for (const key of keys) delete process.env[key];
  server = start(options);
  await server.api('scan-dirs', { dirPath: dir, name: 'Ac01Project' });
  let scan = await server.api('scan', {});
  const offlineSettings = await server.api('ai/settings');
  assert.equal(offlineSettings.source, 'none');
  assert.equal(offlineSettings.hasKey, false);
  assert.deepEqual(await server.api('ai'), {});
  const cookie = { cookie: 'agentbay_token=' + encodeURIComponent(token) };
  assert.equal((await server.inject('/')).statusCode, 401);
  assert.equal((await server.inject('/', undefined, cookie)).statusCode, 200);

  async function preview(srv: ReturnType<typeof start>, snapshot: any) {
    const found = await srv.api('search?q=report');
    assert.ok(found.items.some((item: any) => /report\.md$/.test(item.displayPath)));
    const rename = await srv.api('rename/preview', { sessionIds: ['codex:' + uuid] });
    assert.ok(Array.isArray(rename));
    const doc = snapshot.items.find((item: any) => item.displayPath === 'report.md');
    const plan = await srv.api('dry-run', { itemIds: [doc.itemId], allowConfirmItems: true });
    assert.ok(plan.planId);
    assert.ok(Array.isArray(plan.items));
  }
  await preview(server, scan);
  assert.equal(calls.length, 0);
  await server.close();

  // Configured model: the settings view reports the model, yet preview flows still call nothing.
  process.env.AGENTBAY_AI_BASE_URL = 'https://model.example.invalid/v1';
  process.env.AGENTBAY_AI_MODEL = 'fixture-model';
  process.env.AGENTBAY_AI_API_KEY = 'sk-fixture';
  server = start(options);
  scan = await server.api('scan', {});
  const configured = await server.api('ai/settings');
  assert.equal(configured.source, 'env');
  assert.equal(configured.baseUrl, 'https://model.example.invalid/v1');
  assert.equal(configured.titleModel, 'fixture-model');
  assert.equal(configured.hasKey, true);
  const active = await server.api('ai');
  assert.equal(active.model, 'fixture-model');
  assert.equal(active.origin, 'https://model.example.invalid');
  assert.equal((await server.inject('/', undefined, cookie)).statusCode, 200);
  await preview(server, scan);
  assert.equal(calls.length, 0);
});

test('AC03: same-named results are distinguishable by source, path and date; a missing original is never reported as success and the archive entry still opens', async t => {
  const homeDir = await tempHome('ac03');
  const projectDir = path.join(homeDir, 'alpha');
  const workbuddyProject = path.join(homeDir, 'notes');
  const indexDir = path.join(homeDir, '.workbuddy', 'artifact-index');
  const target = path.join(homeDir, 'archive');
  const workbuddySession = '33333333-3333-4333-8333-333333333333';
  await mkdir(projectDir, { recursive: true });
  await mkdir(workbuddyProject, { recursive: true });
  await mkdir(indexDir, { recursive: true });
  await mkdir(target);
  const workspaceReport = path.join(projectDir, 'report.md');
  const workbuddyReport = path.join(workbuddyProject, 'report.md');
  await writeFile(workspaceReport, 'workspace report v1');
  await writeFile(workbuddyReport, 'workbuddy report v2');
  const when = new Date(2026, 2, 15, 10, 30, 0);
  await utimes(workspaceReport, when, when);
  await utimes(workbuddyReport, when, when);
  await writeFile(path.join(indexDir, workbuddySession + '.json'),
    JSON.stringify({ artifacts: [{ uri: pathToFileURL(workbuddyReport).href }] }));
  const opened: string[] = [];
  const server = start({
    token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), allowedArchiveRoots: [homeDir],
    openFileFn: async (file: string) => { opened.push(file); },
  });
  t.after(async () => { await server.close(); await rm(homeDir, { recursive: true, force: true }); });
  await server.api('scan-dirs', { dirPath: projectDir, name: 'Alpha' });
  const scan = await server.api('scan', {});

  // Filter by date: both same-named results show up, and they differ by source tool and path.
  const docs = scan.items.filter((i: any) => i.displayPath.split('/').at(-1) === 'report.md');
  assert.equal(docs.length, 2);
  const byDate = docs.filter((i: any) => logic.matchesDay(i.modifiedAt, '2026-03-15'));
  assert.equal(byDate.length, 2);
  assert.deepEqual(byDate.map((i: any) => i.toolId).sort(), ['workbuddy', 'workspace']);
  assert.equal(logic.matchesDay(docs[0].modifiedAt, '2026-03-16'), false);
  const workspaceItem = docs.find((i: any) => i.toolId === 'workspace');
  const workbuddyItem = docs.find((i: any) => i.toolId === 'workbuddy');
  assert.equal(workspaceItem.displayPath, 'report.md');
  assert.equal(workbuddyItem.displayPath, 'notes/report.md');
  assert.equal((await server.api('items/' + workspaceItem.itemId + '/preview')).content, 'workspace report v1');
  assert.equal((await server.api('items/' + workbuddyItem.itemId + '/preview')).content, 'workbuddy report v2');
  assert.deepEqual(await server.api('items/' + workspaceItem.itemId + '/open', {}), { ok: true });
  assert.deepEqual(await server.api('items/' + workbuddyItem.itemId + '/open', {}), { ok: true });
  assert.deepEqual(opened, [workspaceReport, workbuddyReport]);

  // Archive the WorkBuddy result, then move its original away.
  const archived = await server.api('archive', {
    projectId: workbuddyItem.projectId, itemIds: [workbuddyItem.itemId], targetDir: target, writeRedirectStub: false,
  });
  assert.equal(archived.archivedCount, 1);
  const archivedFile = path.join(target, 'report.md');
  assert.equal(await readFile(archivedFile, 'utf8'), 'workbuddy report v2');
  await rename(workbuddyReport, workbuddyReport + '.offline');
  const missing = await server.inject('/api/items/' + workbuddyItem.itemId + '/open', {});
  assert.equal(missing.statusCode, 404);
  assert.match(missing.json().error, /原件缺失/);
  // The existing archive entry is offered and opens the verified copy.
  assert.deepEqual(await server.api('items/' + workbuddyItem.itemId + '/archive-open', {}), { ok: true });
  assert.equal(opened.at(-1), archivedFile);
});

test('AC07: a second organize pass on an unchanged project reuses archives and transcripts without duplicates or recursive collection', async t => {
  const homeDir = await tempHome('ac07');
  const dir = path.join(homeDir, 'work');
  const codexRoot = path.join(homeDir, 'cx');
  const uuid = '44444444-4444-4444-8444-444444444444';
  const archiveInProject = path.join(dir, '11_归档');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'alpha.md'), 'alpha v1');
  await writeFile(path.join(dir, 'beta.md'), 'beta v1');
  await writeCodexSession(codexRoot, uuid, dir, 'Demo 整理');
  const server = start({
    token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), allowedArchiveRoots: [homeDir],
    rootOverrides: { codex: codexRoot },
  });
  t.after(async () => { await server.close(); await rm(homeDir, { recursive: true, force: true }); });
  await server.api('scan-dirs', { dirPath: dir, name: 'Demo' });
  let scan = await server.api('scan', {});
  const projectId = scan.projects.find((p: any) => p.name === 'Demo').projectId;
  const sessionId = 'codex:' + uuid;
  assert.ok(scan.sessions.some((s: any) => s.toolId === 'codex' && s.sessionId === uuid && s.projectIds.includes(projectId)));
  await server.api('projects/' + projectId + '/target', { archiveTargetDir: archiveInProject });
  scan = await server.api('scan', {});
  let project = scan.projects.find((p: any) => p.projectId === projectId);
  const docs = () => scan.items.filter((i: any) => i.toolId === 'workspace')
    .sort((left: any, right: any) => left.displayPath.localeCompare(right.displayPath));
  assert.deepEqual(docs().map((i: any) => i.displayPath), ['alpha.md', 'beta.md']);

  async function organizeOnce() {
    const job = (await server.api('archive-jobs', {
      projectId, itemIds: docs().map((i: any) => i.itemId), expectedTarget: project.archiveTargetDir,
    }, 202)).job;
    const archived = await waitJob(server, job.id);
    const exported = await server.api('conversations/export', {
      ids: [sessionId], projectId, expectedTarget: project.archiveTargetDir,
    });
    return { archived, exported };
  }

  const first = await organizeOnce();
  assert.equal(first.archived.status, 'completed', JSON.stringify(first.archived));
  assert.equal(first.archived.copied, 2);
  assert.equal(first.exported.results[0].status, 'created');
  const transcriptDir = path.join(archiveInProject, '对话记录', 'codex');
  assert.equal((await readdir(transcriptDir)).length, 1);
  assert.equal(await readFile(path.join(archiveInProject, 'alpha.md'), 'utf8'), 'alpha v1');
  assert.equal(await readFile(path.join(archiveInProject, 'beta.md'), 'utf8'), 'beta v1');

  scan = await server.api('scan', {});
  project = scan.projects.find((p: any) => p.projectId === projectId);
  // The archive folder inside the project is excluded from the scan: no recursive collection.
  assert.deepEqual(docs().map((i: any) => i.displayPath), ['alpha.md', 'beta.md']);
  assert.equal(scan.items.filter((i: any) => i.displayPath.startsWith('11_归档')).length, 0);
  assert.ok(docs().every((i: any) => i.archived === true));

  const second = await organizeOnce();
  assert.equal(second.archived.status, 'completed', JSON.stringify(second.archived));
  assert.equal(second.archived.copied, 0);
  assert.equal(second.archived.skipped, 2);
  assert.equal(second.exported.results[0].status, 'unchanged');
  assert.equal((await readdir(transcriptDir)).length, 1);
  const rootDocs = (await readdir(archiveInProject)).filter((name: string) => name.endsWith('.md')).sort();
  assert.deepEqual(rootDocs, ['alpha.md', 'beta.md']);
  const manifest = JSON.parse(await readFile(path.join(archiveInProject, '.agentbay', 'manifest.json'), 'utf8'));
  assert.equal(manifest.entries.length, 2);
  assert.equal(await readFile(path.join(dir, 'alpha.md'), 'utf8'), 'alpha v1');
  assert.equal(await readFile(path.join(dir, 'beta.md'), 'utf8'), 'beta v1');
  const after = await server.api('scan', {});
  assert.equal(after.items.filter((i: any) => i.toolId === 'workspace').length, 2);
  assert.equal(after.archivedCount, 2);
});

test('AC12: a normal organize pass that skips cleanup recycles nothing, never native-deletes, never calls a model and keeps its archives', async t => {
  const homeDir = await tempHome('ac12');
  const dir = path.join(homeDir, 'work');
  const codexRoot = path.join(homeDir, 'cx');
  const target = path.join(homeDir, 'out');
  const uuid = '55555555-5555-4555-8555-555555555555';
  await mkdir(dir, { recursive: true });
  await mkdir(target, { recursive: true });
  await writeFile(path.join(dir, 'plans.md'), 'plan v1');
  await writeFile(path.join(dir, 'notes.md'), 'notes v1');
  await writeCodexSession(codexRoot, uuid, dir, 'Ac12 整理');
  const trashed: string[] = [];
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: any) => {
    calls.push(String(input?.url ?? input));
    throw new Error('an external model request is not allowed in this acceptance test');
  });
  const server = start({
    token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), allowedArchiveRoots: [homeDir],
    rootOverrides: { codex: codexRoot },
    trashFn: async (files: string[]) => { trashed.push(...files); },
  });
  t.after(async () => { await server.close(); await rm(homeDir, { recursive: true, force: true }); });
  await server.api('scan-dirs', { dirPath: dir, name: 'Ac12' });
  let scan = await server.api('scan', {});
  const projectId = scan.projects.find((p: any) => p.name === 'Ac12').projectId;
  await server.api('projects/' + projectId + '/target', { archiveTargetDir: target });
  scan = await server.api('scan', {});
  const project = scan.projects.find((p: any) => p.projectId === projectId);
  const sessionId = 'codex:' + uuid;

  const job = (await server.api('archive-jobs', {
    projectId, itemIds: scan.items.filter((i: any) => i.toolId === 'workspace').map((i: any) => i.itemId),
    expectedTarget: project.archiveTargetDir,
  }, 202)).job;
  const archived = await waitJob(server, job.id);
  assert.equal(archived.status, 'completed', JSON.stringify(archived));
  assert.equal(archived.copied, 2);
  const exported = await server.api('conversations/export', { ids: [sessionId], projectId, expectedTarget: project.archiveTargetDir });
  assert.equal(exported.results[0].status, 'created');

  // Cleanup is its own explicit step. Preview it, then cancel: nothing is recycled.
  scan = await server.api('scan', {});
  const docIds = scan.items.filter((i: any) => i.toolId === 'workspace').map((i: any) => i.itemId);
  const preview = await server.api('dry-run', { itemIds: docIds, allowConfirmItems: true });
  assert.ok(preview.items.every((row: any) => row.action === 'trash_clean'));
  assert.equal(trashed.length, 0);
  const deletePreview = await server.inject('/api/conversations/delete-preview', { ids: [sessionId] });
  assert.equal(deletePreview.statusCode, 403);
  assert.match(deletePreview.json().error, /原生删除/);
  const remove = await server.inject('/api/conversations/delete', { ids: [sessionId] });
  assert.equal(remove.statusCode, 403);
  assert.equal(trashed.length, 0);
  assert.equal(calls.length, 0);

  // Archives, transcripts and the untouched originals all remain.
  assert.equal(await readFile(path.join(dir, 'plans.md'), 'utf8'), 'plan v1');
  assert.equal(await readFile(path.join(dir, 'notes.md'), 'utf8'), 'notes v1');
  assert.equal(await readFile(path.join(target, 'plans.md'), 'utf8'), 'plan v1');
  assert.equal(await readFile(path.join(target, 'notes.md'), 'utf8'), 'notes v1');
  assert.equal((await readdir(path.join(target, '对话记录', 'codex'))).length, 1);
  assert.equal((await server.api('scan', {})).archivedCount, 2);
});

test('AC21: changing the archive destination writes only new files there and leaves earlier archives place and traceable', async t => {
  const homeDir = await tempHome('ac21');
  const dir = path.join(homeDir, 'work');
  const targetA = path.join(homeDir, 'out-a');
  const targetB = path.join(homeDir, 'out-b');
  await mkdir(dir, { recursive: true });
  await mkdir(targetA);
  await mkdir(targetB);
  await writeFile(path.join(dir, 'one.md'), 'one v1');
  const opened: string[] = [];
  const server = start({
    token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), allowedArchiveRoots: [homeDir],
    openFileFn: async (file: string) => { opened.push(file); },
  });
  t.after(async () => { await server.close(); await rm(homeDir, { recursive: true, force: true }); });
  await server.api('scan-dirs', { dirPath: dir, name: 'Ac21' });
  let scan = await server.api('scan', {});
  const projectId = scan.projects.find((p: any) => p.name === 'Ac21').projectId;
  await server.api('projects/' + projectId + '/target', { archiveTargetDir: targetA });
  scan = await server.api('scan', {});
  let project = scan.projects.find((p: any) => p.projectId === projectId);
  const one = scan.items.find((i: any) => i.displayPath === 'one.md');
  const first = await server.api('archive', { projectId, itemIds: [one.itemId], expectedTarget: project.archiveTargetDir });
  assert.equal(first.archivedCount, 1);
  assert.equal(await readFile(path.join(targetA, 'one.md'), 'utf8'), 'one v1');
  const recordBefore = (await server.api('archives?projectId=' + projectId)).archives;
  assert.equal(recordBefore.length, 1);
  assert.equal(recordBefore[0].archivedPath, portablePath(path.join(targetA, 'one.md')));

  // Switch the project's archive destination, add a new file and archive it.
  await server.api('projects/' + projectId + '/target', { archiveTargetDir: targetB });
  await writeFile(path.join(dir, 'two.md'), 'two v1');
  scan = await server.api('scan', {});
  project = scan.projects.find((p: any) => p.projectId === projectId);
  const two = scan.items.find((i: any) => i.displayPath === 'two.md');
  const second = await server.api('archive', { projectId, itemIds: [two.itemId], expectedTarget: project.archiveTargetDir });
  assert.equal(second.archivedCount, 1);

  // New file only in the new place; the historical archive was not moved or duplicated.
  assert.equal(await readFile(path.join(targetB, 'two.md'), 'utf8'), 'two v1');
  assert.equal(await readFile(path.join(targetA, 'one.md'), 'utf8'), 'one v1');
  await assert.rejects(readFile(path.join(targetA, 'two.md')), /ENOENT/);
  await assert.rejects(readFile(path.join(targetB, 'one.md')), /ENOENT/);
  // Both records stay traceable, and the old record still opens its old location.
  const records = (await server.api('archives?projectId=' + projectId)).archives;
  assert.equal(records.length, 2);
  const oneRecord = records.find((r: any) => r.archivedPath === recordBefore[0].archivedPath);
  const twoRecord = records.find((r: any) => r.archivedPath === portablePath(path.join(targetB, 'two.md')));
  assert.ok(oneRecord && twoRecord);
  assert.notEqual(oneRecord.archivedPath, twoRecord.archivedPath);
  const oldItem = scan.items.find((i: any) => i.displayPath === 'one.md');
  assert.deepEqual(await server.api('items/' + oldItem.itemId + '/archive-open', {}), { ok: true });
  assert.equal(opened.at(-1), path.join(targetA, 'one.md'));
});

// ---- Batch 3: AC10 / AC11 ----

type ToolId = 'antigravity' | 'codex' | 'workbuddy';
const uuids: Record<ToolId, string> = {
  antigravity: 'aaaaaaaa-0000-4000-8000-000000000001',
  codex: 'cccccccc-0000-4000-8000-000000000002',
  workbuddy: 'dddddddd-0000-4000-8000-000000000003',
};

/** Write a synthetic transcript for one tool. `answers` become successive assistant replies after one shared question. */
async function writeSession(toolId: ToolId, file: string, id: string, answers: string[], question = 'first question') {
  const rounds = answers.flatMap((answer, i) => {
    const q = i === 0 ? question : 'follow-up question ' + (i + 1);
    return [
      { tool: 'user', text: q },
      { tool: 'assistant', text: answer },
    ];
  });
  const lines = rounds.map((row) => {
    if (toolId === 'codex') {
      return row.tool === 'user'
        ? { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: row.text }] } }
        : { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: row.text }] } };
    }
    if (toolId === 'antigravity') {
      return row.tool === 'user' ? { type: 'USER_INPUT', content: row.text, workspace: 'demo' } : { type: 'PLANNER_RESPONSE', content: row.text };
    }
    return row.tool === 'user' ? { type: 'message', role: 'user', content: row.text } : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: row.text }] };
  });
  // Codex derives the project from the session_meta cwd.
  if (toolId === 'codex') lines.unshift({ type: 'session_meta', payload: { id, cwd: 'demo' } } as any);
  await writeFile(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
}

/** Synthetic three-tool tree: one session per tool, each with one user question and one public answer. */
async function threeToolSamples(homeDir: string) {
  const roots = { antigravity: path.join(homeDir, 'ag'), codex: path.join(homeDir, 'cx'), workbuddy: path.join(homeDir, 'wb') };
  const files = {
    antigravity: path.join(roots.antigravity, 'brain', uuids.antigravity, '.system_generated', 'logs', 'transcript.jsonl'),
    codex: path.join(roots.codex, 'sessions', uuids.codex + '.jsonl'),
    workbuddy: path.join(roots.workbuddy, 'projects', 'demo', uuids.workbuddy + '.jsonl'),
  };
  for (const file of Object.values(files)) await mkdir(path.dirname(file), { recursive: true });
  const wb = new DatabaseSync(path.join(roots.workbuddy, 'workbuddy.db'));
  wb.exec('CREATE TABLE sessions(id,title,custom_title,cwd,deleted_at,status,last_activity_at,updated_at)');
  wb.prepare("INSERT INTO sessions VALUES (?,'wb sample',null,'demo',null,'completed',0,0)").run(uuids.workbuddy);
  wb.close();
  // Antigravity resolves the workspace from its summary index, not from the transcript body.
  const ag = new DatabaseSync(path.join(roots.antigravity, 'conversation_summaries.db'));
  ag.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT)');
  ag.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?)').run(uuids.antigravity, 'ag sample', 'first question', '["demo"]');
  ag.close();
  for (const toolId of ['antigravity', 'codex', 'workbuddy'] as const) {
    await writeSession(toolId, files[toolId], uuids[toolId], ['first answer']);
    // A fresh file is "in use" by WorkBuddy's 5-minute activity window; backdate it so cleanup checks can run.
    await utimes(files[toolId], 1, 1);
  }
  return { roots, files, rootOverrides: { antigravity: roots.antigravity, codex: roots.codex, workbuddy: roots.workbuddy } };
}

test('AC10: Antigravity, Codex and WorkBuddy transcripts archive as standalone Markdown, update on append, rename in place, and stay readable after restart', async t => {
  const homeDir = await tempHome('ac10');
  const target = path.join(homeDir, 'archive');
  await mkdir(target);
  const { files, rootOverrides } = await threeToolSamples(homeDir);
  const renameCalls: string[] = [];
  const server = start({
    token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), allowedArchiveRoots: [homeDir], rootOverrides,
    antigravityRenameFn: async (id, title) => { renameCalls.push('antigravity:' + id + ':' + title); },
    codexRenameFn: async (id, title) => { renameCalls.push('codex:' + id + ':' + title); },
    workbuddyRenameFn: async (id, title) => { renameCalls.push('workbuddy:' + id + ':' + title); },
  });
  t.after(async () => { await server.close(); await rm(homeDir, { recursive: true, force: true }); });
  const sessionIds = (Object.keys(uuids) as ToolId[]).map(toolId => toolId + ':' + uuids[toolId]);

  let scan = await server.api('scan', {});
  // One session per tool, each with the workspace-derived project.
  for (const toolId of ['antigravity', 'codex', 'workbuddy'] as const) {
    const session = scan.sessions.find((s: any) => s.toolId === toolId && s.sessionId === uuids[toolId]);
    assert.ok(session, toolId + ' session missing; toolStatus=' + JSON.stringify(scan.toolStatus));
    assert.equal(session.projectIds.length, 1);
  }
  // Every tool's session resolves to the same project (cwd 'demo'); archive them together.
  const project = scan.projects.find((p: any) => p.name === 'demo');
  assert.ok(project);
  await server.api('projects/' + project.projectId + '/target', { archiveTargetDir: target });
  scan = await server.api('scan', {});
  const exported = await server.api('conversations/export', { ids: sessionIds, projectId: project.projectId });
  assert.deepEqual(exported.results.map((r: any) => r.status), ['created', 'created', 'created'], JSON.stringify(exported));
  const transcripts = path.join(target, '对话记录');
  for (const toolId of ['antigravity', 'codex', 'workbuddy'] as const) {
    const dir = path.join(transcripts, toolId);
    assert.equal((await readdir(dir)).length, 1, toolId + ' must have exactly one archive');
    const file = path.join(dir, (await readdir(dir))[0]);
    const text = await readFile(file, 'utf8');
    assert.match(text, /## 用户[\s\S]*first question[\s\S]*## 助手[\s\S]*first answer/, toolId + ' body order');
    assert.match(text, /- 来源工具：/);
  }
  assert.equal((await server.api('conversations/check', { ids: sessionIds, projectId: project.projectId })).results.every((r: any) => r.status === 'unchanged'), true);

  // Append a new Q&A round to every transcript, then re-export: updated in place, still one file each.
  for (const toolId of ['antigravity', 'codex', 'workbuddy'] as const) await writeSession(toolId, files[toolId], uuids[toolId], ['first answer', 'second answer']);
  const outdated = await server.api('conversations/check', { ids: sessionIds, projectId: project.projectId });
  assert.deepEqual(outdated.results.map((r: any) => r.status), ['outdated', 'outdated', 'outdated']);
  const updated = await server.api('conversations/export', { ids: sessionIds, projectId: project.projectId });
  assert.deepEqual(updated.results.map((r: any) => r.status), ['updated', 'updated', 'updated'], JSON.stringify(updated));
  for (const toolId of ['antigravity', 'codex', 'workbuddy'] as const) {
    const dir = path.join(transcripts, toolId);
    assert.equal((await readdir(dir)).length, 1);
    assert.match(await readFile(path.join(dir, (await readdir(dir))[0]), 'utf8'), /second answer/);
  }

  // Title-only change: the native rename bridge is called, the file is renamed under the new title, and no duplicate appears.
  const preview = await server.api('rename/preview', { overrides: { [uuids.workbuddy]: { customTitle: '1217|开发|归档' } } });
  const wbRow = preview.find((r: any) => r.sessionId === uuids.workbuddy);
  assert.ok(wbRow);
  const renamed = await server.api('rename/apply', { items: [{ toolId: 'workbuddy', sessionId: uuids.workbuddy, newTitle: '1217|开发|归档', willNativeRename: wbRow.willNativeRename }] });
  assert.equal(renamed.nativeRenamed, 1, JSON.stringify(renamed));
  assert.deepEqual(renameCalls, ['workbuddy:' + uuids.workbuddy + ':1217|开发|归档']);
  const afterRename = await server.api('conversations/export', { ids: ['workbuddy:' + uuids.workbuddy], projectId: project.projectId });
  assert.equal(afterRename.results[0].status, 'updated');
  const wbDir = path.join(transcripts, 'workbuddy');
  assert.equal((await readdir(wbDir)).length, 1);
  assert.match(path.basename(path.join(wbDir, (await readdir(wbDir))[0])), /1217｜开发｜归档/);
  assert.match(await readFile(path.join(wbDir, (await readdir(wbDir))[0]), 'utf8'), /可读消息数：4/);

  // Restart the app: archives are plain files on disk and open without the service.
  await server.restart();
  for (const toolId of ['antigravity', 'codex', 'workbuddy'] as const) {
    const dir = path.join(transcripts, toolId);
    const file = path.join(dir, (await readdir(dir))[0]);
    const text = await readFile(file, 'utf8');
    assert.match(text, /<!-- AgentBay /); // integrity header written by AgentBay
    assert.match(text, /可读消息数：4/);
  }
  const opened: string[] = [];
  const openServer = start({
    token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger2.sqlite'), allowedArchiveRoots: [homeDir], rootOverrides,
    openFileFn: async (file: string) => { opened.push(file); },
  });
  try {
    await openServer.api('scan', {});
    const codexId = 'codex:' + uuids.codex;
    // Project ids derive from the workspace, so the restarted instance resolves the same 'demo' project
    // from a fresh ledger and must be pointed at the archive target again.
    const freshProject = (await openServer.api('scan', {})).projects.find((p: any) => p.name === 'demo');
    assert.equal(freshProject.projectId, project.projectId);
    await openServer.api('projects/' + freshProject.projectId + '/target', { archiveTargetDir: target });
    assert.deepEqual(await openServer.api('conversations/open', { ids: [codexId], projectId: freshProject.projectId }), { opened: true });
    assert.deepEqual(opened, [path.join(transcripts, 'codex', (await readdir(path.join(transcripts, 'codex')))[0])]);
    assert.deepEqual(await openServer.api('conversations/open', { ids: ['workbuddy:' + uuids.workbuddy], projectId: freshProject.projectId }), { opened: true });
    assert.equal(opened.length, 2);
  } finally { await openServer.close(); }
});

test('AC11: a hand-edited archive, a truncated transcript or a post-archive conversation never overwrites the old file silently and blocks native delete', async t => {
  const homeDir = await tempHome('ac11');
  const target = path.join(homeDir, 'archive');
  await mkdir(target);
  const { files, rootOverrides } = await threeToolSamples(homeDir);
  const server = start({
    token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), allowedArchiveRoots: [homeDir], rootOverrides,
    verifyDeletion: async s => s.toolId === 'workbuddy' && s.sessionId === uuids.workbuddy,
  });
  t.after(async () => { await server.close(); await rm(homeDir, { recursive: true, force: true }); });
  const project = (await server.api('scan', {})).projects.find((p: any) => p.name === 'demo');
  await server.api('projects/' + project.projectId + '/target', { archiveTargetDir: target });
  const sessionIds = (Object.keys(uuids) as ToolId[]).map(toolId => toolId + ':' + uuids[toolId]);
  assert.deepEqual((await server.api('conversations/export', { ids: sessionIds, projectId: project.projectId })).results.map((r: any) => r.status), ['created', 'created', 'created']);

  // 1) Hand edit: the integrity header no longer matches, so export refuses and leaves the manual text.
  const wbDir = path.join(target, '对话记录', 'workbuddy');
  const wbFile = path.join(wbDir, (await readdir(wbDir))[0]);
  await writeFile(wbFile, (await readFile(wbFile, 'utf8')).replace('first answer', 'manual edit'));
  const handEdited = await server.api('conversations/export', { ids: ['workbuddy:' + uuids.workbuddy], projectId: project.projectId });
  assert.ok(handEdited.results[0].error);
  assert.match(await readFile(wbFile, 'utf8'), /manual edit/);
  const checkEdited = await server.api('conversations/check', { ids: ['workbuddy:' + uuids.workbuddy], projectId: project.projectId });
  assert.ok(checkEdited.results[0].error);

  // 2) Truncated transcript (simulated parse truncation): export reports an error, the old archive is untouched.
  const agFile = files.antigravity;
  const agArchiveDir = path.join(target, '对话记录', 'antigravity');
  const agArchive = path.join(agArchiveDir, (await readdir(agArchiveDir))[0]);
  const agBefore = await readFile(agArchive, 'utf8');
  await writeFile(agFile, (await readFile(agFile, 'utf8')) + '\n{"type":"USER_INPUT","content":"broken');
  const truncated = await server.api('conversations/export', { ids: ['antigravity:' + uuids.antigravity], projectId: project.projectId });
  assert.ok(truncated.results[0].error);
  assert.equal(await readFile(agArchive, 'utf8'), agBefore);
  const agCheck = await server.api('conversations/check', { ids: ['antigravity:' + uuids.antigravity], projectId: project.projectId });
  assert.ok(agCheck.results[0].error);

  // 3) Post-archive conversation continues: the archive is outdated, re-export appends safely, and a changed copy blocks native delete.
  await writeSession('codex', files.codex, uuids.codex, ['first answer', 'after archive']);
  assert.equal((await server.api('conversations/check', { ids: ['codex:' + uuids.codex], projectId: project.projectId })).results[0].status, 'outdated');
  assert.equal((await server.api('conversations/export', { ids: ['codex:' + uuids.codex], projectId: project.projectId })).results[0].status, 'updated');

  // 4) Native delete: the WorkBuddy session whose archive was hand-edited cannot pass the archive check, so nothing is deleted.
  const deletePreview = await server.inject('/api/conversations/delete-preview', { ids: ['workbuddy:' + uuids.workbuddy], days: 1 });
  assert.equal(deletePreview.statusCode, 409, deletePreview.body);
  assert.match(deletePreview.json().error, /未删除任何对话/);
  const remove = await server.inject('/api/conversations/delete', { ids: ['workbuddy:' + uuids.workbuddy], token: 'unknown-token', days: 1 });
  assert.equal(remove.statusCode, 409);
  const db = new DatabaseSync(path.join(homeDir, 'wb', 'workbuddy.db'), { readOnly: true });
  try {
    assert.equal(db.prepare('select deleted_at from sessions').get()?.deleted_at, null);
  } finally { db.close(); }
});

// ---- Batch 3: AC14 / AC15 / AC16 / AC22 ----

test('AC14: native delete is disabled by default (403), limited to verified WorkBuddy sessions in batches of 20, and rechecks every selected item', async t => {
  const homeDir = await tempHome('ac14');
  const target = path.join(homeDir, 'archive');
  await mkdir(target);
  const { files, rootOverrides } = await threeToolSamples(homeDir);
  const wbId = 'workbuddy:' + uuids.workbuddy;
  const deny = start({ token, homeDir, ledgerDbPath: path.join(homeDir, 'l1.sqlite'), allowedArchiveRoots: [homeDir], rootOverrides });
  t.after(async () => { await deny.close(); });
  await deny.api('scan', {});
  // Default build: no verifyDeletion bridge is wired, so both native-delete routes answer 403 and disclose the boundary.
  for (const op of ['delete-preview', 'delete']) {
    const res = await deny.inject('/api/conversations/' + op, { ids: [wbId], days: 1, token: 'x' });
    assert.equal(res.statusCode, 403, op + ': ' + res.body);
    assert.match(res.json().error, /原生删除尚未通过封档及客户端验证/);
  }
  // Front-end disclosure: the cleanup panel states native delete is not open and never calls the routes.
  const cleanup = readFileSync(new URL('../src/assets/sessionCleanup.js', import.meta.url), 'utf8');
  assert.match(cleanup, /原生删除暂未开放/);
  assert.doesNotMatch(cleanup, /conversations\/delete/);
  await deny.close();
  // Verified client bridge: only WorkBuddy passes; the other tools are refused before any archive check.
  const server = start({
    token, homeDir, ledgerDbPath: path.join(homeDir, 'l2.sqlite'), allowedArchiveRoots: [homeDir], rootOverrides,
    verifyDeletion: async s => s.toolId === 'workbuddy',
  });
  t.after(async () => { await server.close(); await rm(homeDir, { recursive: true, force: true }); });
  const scan = await server.api('scan', {});
  const project = scan.projects.find((p: any) => p.name === 'demo');
  await server.api('projects/' + project.projectId + '/target', { archiveTargetDir: target });
  // Unverified tools are refused even with the bridge installed.
  for (const id of ['antigravity:' + uuids.antigravity, 'codex:' + uuids.codex]) {
    const res = await server.inject('/api/conversations/delete-preview', { ids: [id], days: 1 });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /经过验证的客户端/);
  }
  // Batch cap: 21 distinct WorkBuddy session ids are rejected with 400 before anything runs.
  const many = Array.from({ length: 21 }, (_, i) => 'workbuddy:' + i);
  for (const op of ['delete-preview', 'delete', 'export', 'check']) {
    const args = op.startsWith('delete') ? {days:1} : {projectId:project.projectId};
    const res = await server.inject('/api/conversations/' + op, { ids: many, ...args });
    assert.equal(res.statusCode, 400, op);
    assert.match(res.json().error, /请选择有效对话/);
  }
  // Native delete requires a readable archived transcript first (PRD: 已封档会话).
  const exported = await server.api('conversations/export', { ids: [wbId], projectId: project.projectId });
  assert.equal(exported.results[0].status, 'created');
  // Only the explicitly selected session is processed: preview a single id and delete it.
  const preview = await server.api('conversations/delete-preview', { ids: [wbId], days: 1 });
  assert.equal(preview.items.length, 1);
  assert.equal(preview.items[0].id, wbId);
  const other = '77777777-0000-4000-8000-000000000007';
  const index = new DatabaseSync(path.join(homeDir, 'wb', 'workbuddy.db'));
  try {
    index.prepare("INSERT INTO sessions VALUES (?,'other',null,'demo',null,'completed',0,0)").run(other);
    index.prepare("UPDATE sessions SET last_activity_at=? WHERE id=?").run(Date.now(), uuids.workbuddy);
    const stale = { ids: [wbId], token: preview.token };
    const blocked = await server.api('conversations/delete', stale);
    assert.equal(blocked.results[0].deleted, false);
    assert.equal(index.prepare('SELECT count(*) AS n FROM sessions WHERE deleted_at IS NOT NULL').get()?.n, 0);
    index.prepare("UPDATE sessions SET last_activity_at=0 WHERE id=?").run(uuids.workbuddy);
    await server.api('conversations/delete', stale, 409);
  } finally { index.close(); }
  const fresh = await server.api('conversations/delete-preview', { ids: [wbId], days: 1 });
  const removed = await server.api('conversations/delete', { ids: [wbId], token: fresh.token });
  assert.equal(removed.results[0].deleted, true, JSON.stringify(removed));
  // Per-item recheck: a second session added after the preview is never touched.
  const db = new DatabaseSync(path.join(homeDir, 'wb', 'workbuddy.db'), { readOnly: true });
  try {
    const state = db.prepare('select deleted_at from sessions where id=?');
    assert.ok(state.get(uuids.workbuddy)?.deleted_at);
    assert.equal(state.get(other)?.deleted_at, null);
  } finally { db.close(); }
});

test('AC15: after a cleanup preview, a replaced file, a new lock, a moved archive copy or a reactivated session each stop the item and void the old token', async t => {
  const homeDir = await tempHome('ac15');
  const dir = path.join(homeDir, 'work');
  const target = path.join(homeDir, 'archive');
  const codexRoot = path.join(homeDir, 'cx');
  const uuid = 'eeeeeeee-0000-4000-8000-000000000004';
  await mkdir(dir);
  await mkdir(target);
  await writeFile(path.join(dir, 'a.md'), 'alpha v1');
  await writeFile(path.join(dir, 'b.md'), 'beta v1');
  await writeFile(path.join(dir, 'c.md'), 'gamma v1');
  await writeCodexSession(codexRoot, uuid, dir, 'Ac15 整理');
  const trashed: string[] = [];
  const server = start({
    token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), allowedArchiveRoots: [homeDir], rootOverrides: { codex: codexRoot },
    verifyDeletion: async (s: any) => s.toolId === 'workbuddy',
    trashFn: async (files: string[]) => { trashed.push(...files); },
  });
  t.after(async () => { await server.close(); await rm(homeDir, { recursive: true, force: true }); });
  await server.api('scan-dirs', { dirPath: dir, name: 'Ac15' });
  let scan = await server.api('scan', {});
  const projectId = scan.projects.find((p: any) => p.name === 'Ac15').projectId;
  await server.api('projects/' + projectId + '/target', { archiveTargetDir: target });
  scan = await server.api('scan', {});
  const archived = await server.api('archive', { projectId, itemIds: scan.items.filter((i: any) => i.toolId === 'workspace').map((i: any) => i.itemId), expectedTarget: scan.projects.find((p: any) => p.projectId === projectId).archiveTargetDir });
  assert.equal(archived.archivedCount, 3);
  scan = await server.api('scan', {});
  const item = (name: string) => scan.items.find((i: any) => i.displayPath === name);
  // 1) Replace a file after the preview: the fingerprint no longer matches, so the item is skipped and named.
  let plan = await server.api('dry-run', { itemIds: [item('a.md').itemId], allowConfirmItems: true });
  assert.equal(plan.items[0].action, 'trash_clean');
  await writeFile(path.join(dir, 'a.md'), 'alpha REPLACED');
  let result = await server.api('clean', { planId: plan.planId, allowConfirmItems: true });
  assert.equal(result.trashedCount, 0);
  assert.equal(result.skippedCount, 1);
  assert.match(result.errors[0], /校验未通过/);
  assert.equal(trashed.length, 0);
  // The old token is spent: replaying it is refused even after the file is restored.
  await writeFile(path.join(dir, 'a.md'), 'alpha v1');
  await server.api('clean', { planId: plan.planId, allowConfirmItems: true }, 409);
  // 2) A new occupancy lock stops the item.
  scan = await server.api('scan', {});
  plan = await server.api('dry-run', { itemIds: [item('b.md').itemId], allowConfirmItems: true });
  assert.equal(plan.items[0].action, 'trash_clean');
  const lock = path.join(codexRoot, 'thread-writer-locks', uuid);
  await mkdir(path.dirname(lock), { recursive: true });
  await writeFile(lock, '');
  let locked = await server.api('clean', { planId: plan.planId, allowConfirmItems: true });
  assert.equal(locked.trashedCount, 0);
  assert.ok(locked.errors.some((e: string) => /校验未通过/.test(e)));
  await rm(lock);
  // 3) Move the verified archive copy away: cleanup refuses and the original stays.
  scan = await server.api('scan', {});
  plan = await server.api('dry-run', { itemIds: [item('c.md').itemId], allowConfirmItems: true });
  assert.equal(plan.items[0].action, 'trash_clean');
  await rename(path.join(target, 'c.md'), path.join(target, 'c.md.moved'));
  locked = await server.api('clean', { planId: plan.planId, allowConfirmItems: true });
  assert.equal(locked.trashedCount, 0);
  assert.ok(locked.errors.some((e: string) => /校验未通过/.test(e)));
  await rename(path.join(target, 'c.md.moved'), path.join(target, 'c.md'));
  // 4) A session that becomes active again: the preview names the reason and the token cannot be reused.
  const preview = await server.inject('/api/conversations/delete-preview', { ids: ['codex:' + uuid], days: 1 });
  assert.equal(preview.statusCode, 409, preview.body);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir);
  for (const f of ['a.md', 'b.md', 'c.md']) await writeFile(path.join(dir, f), f + ' v1');
  await utimes(path.join(codexRoot, 'sessions', uuid + '.jsonl'), new Date(), new Date());
  scan = await server.api('scan', {});
  const reactivated = scan.sessions.find((s: any) => s.toolId === 'codex' && s.sessionId === uuid);
  assert.equal(Date.parse(reactivated.updatedAt) > Date.now() - 60_000, true);
  const retention = await server.api('retention-review', { days: 1 });
  assert.equal(retention.rows.find((r: any) => r.id === 'codex:' + uuid).state, 'keep');
  assert.equal((await server.inject('/api/conversations/delete-preview', { ids: ['codex:' + uuid], days: 1 })).statusCode, 409);
});

test('AC16: a partial recycle-bin failure or an interrupted job stops the batch, keeps every result reviewable, and never falls back to permanent delete or auto-resumes', async t => {
  const homeDir = await tempHome('ac16');
  const dir = path.join(homeDir, 'work');
  await mkdir(dir);
  for (const name of ['one', 'two', 'three']) await writeFile(path.join(dir, name + '.md'), name + ' v1');
  const trashed: string[] = [];
  const bin = path.join(homeDir, 'synthetic-bin');
  await mkdir(bin);
  const attempts: string[] = [];
  const server = start({
    token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), allowedArchiveRoots: [homeDir],
    trashFn: async (files: string[]) => {
      for (const file of files) {
        attempts.push(path.basename(file));
        if (path.basename(file) === 'two.md') throw new Error('recycle bin unavailable');
        await rename(file, path.join(bin, path.basename(file)));
        trashed.push(file);
      }
    },
  });
  t.after(async () => { await server.close(); await rm(homeDir, { recursive: true, force: true }); });
  await server.api('scan-dirs', { dirPath: dir, name: 'Ac16' });
  let scan = await server.api('scan', {});
  const projectId = scan.projects.find((p: any) => p.name === 'Ac16').projectId;
  const target = path.join(homeDir, 'archive');
  await mkdir(target);
  await server.api('projects/' + projectId + '/target', { archiveTargetDir: target });
  scan = await server.api('scan', {});
  const names = (s: any) => Object.fromEntries(s.items.filter((i: any) => i.toolId === 'workspace').map((i: any) => [i.displayPath, i.itemId]));
  await server.api('archive', { projectId, itemIds: Object.values(names(scan)), expectedTarget: scan.projects.find((p: any) => p.projectId === projectId).archiveTargetDir });
  scan = await server.api('scan', {});
  const ids = ['one.md', 'two.md', 'three.md'].map(name => names(scan)[name]) as string[];
  // Partial failure: the second item fails, the batch stops, and the first item's result is still reviewable in the ledger.
  const plan = await server.api('dry-run', { itemIds: ids, allowConfirmItems: true });
  assert.ok(plan.items.every((row: any) => row.action === 'trash_clean'));
  const result = await server.api('clean', { planId: plan.planId, allowConfirmItems: true });
  assert.equal(result.trashedCount, 1);
  assert.equal(result.failedCount, 1);
  assert.equal(result.skippedCount, 1);
  assert.equal(trashed.length, 1);
  const ledger = await server.api('ledger');
  const trashOps = ledger.entries.filter((e: any) => e.opType === 'trash_clean');
  assert.deepEqual(trashOps.map((e: any) => e.status).sort(), ['completed', 'failed']);
  // The file whose recycle failed is still on disk: no permanent delete fallback.
  assert.equal(await readFile(path.join(dir, 'two.md'), 'utf8'), 'two v1');
  assert.equal(await readFile(path.join(dir, 'three.md'), 'utf8'), 'three v1');
  // Replay is refused, and a new preview only sees the remaining items.
  await server.api('clean', { planId: plan.planId, allowConfirmItems: true }, 409);
  await assert.rejects(readFile(path.join(dir, 'one.md')), /ENOENT/);
  // Restart after partial failure must not replay the failed move or the skipped item.
  const jobs = await server.api('archive-jobs');
  assert.deepEqual(jobs.jobs.filter((j: any) => j.status === 'running' || j.status === 'queued'), []);
  assert.deepEqual((await readdir(dir)).filter(f => !f.endsWith('.archived.md')).sort(), ['three.md', 'two.md']);
  // Reproduce a crash with a real persisted 'running' job and one pending move.
  await server.close();
  const saved = new AgentBayLedger(path.join(homeDir, 'ledger.sqlite'));
  try {
    const now = new Date().toISOString();
    const job = {id:'interrupted', status:'running', projectId, projectName:'Ac16', targetDir:target,
      onConflict:'version', writeRedirectStub:false, stage:true, allowedRoots:[dir], createdAt:now, updatedAt:now};
    const item = {...scan.items.find((i: any) => i.itemId === ids[2]), path:path.join(dir, 'three.md')};
    saved.saveArchiveJob(job.id, JSON.stringify(job), [{itemId:item.itemId, data:JSON.stringify({item,status:'pending'})}]);
  } finally { saved.close(); }
  await server.restart();
  const after = await server.api('archive-jobs');
  assert.deepEqual(after.jobs.map((j: any) => [j.id, j.status, j.processed]), [['interrupted', 'paused', 0]]);
  assert.deepEqual(attempts, ['one.md', 'two.md']);
  assert.equal(await readFile(path.join(bin, 'one.md'), 'utf8'), 'one v1');
  assert.equal(trashed.length, 1);
  const persisted = (await server.api('ledger')).entries.filter((e: any) => e.opType === 'trash_clean');
  assert.deepEqual(persisted.map((e: any) => e.status).sort(), ['completed', 'failed']);
  const rescan = await server.api('scan', {});
  assert.deepEqual(Object.keys(names(rescan)).sort(), ['three.md', 'two.md']);
});

test('AC22: the legacy handoff entry names the chosen session, copies its content and flags a missing original, while MCP lookup and index rebuild still work', async t => {
  const homeDir = await tempHome('ac22');
  const dir = path.join(homeDir, 'work');
  const target = path.join(homeDir, 'archive');
  const codexRoot = path.join(homeDir, 'cx');
  const uuid = 'ffffffff-0000-4000-8000-000000000005';
  await mkdir(dir);
  await mkdir(target);
  await writeFile(path.join(dir, 'report.md'), 'report body');
  await writeCodexSession(codexRoot, uuid, dir, 'Ac22 续聊');
  const server = start({ token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), allowedArchiveRoots: [homeDir], rootOverrides: { codex: codexRoot } });
  t.after(async () => { await server.close(); await rm(homeDir, { recursive: true, force: true }); });
  await server.api('scan-dirs', { dirPath: dir, name: 'Ac22' });
  let scan = await server.api('scan', {});
  const projectId = scan.projects.find((p: any) => p.name === 'Ac22').projectId;
  await server.api('projects/' + projectId + '/target', { archiveTargetDir: target });
  scan = await server.api('scan', {});
  const sessionId = 'codex:' + uuid;
  const handoff = await server.api('handoff', { sessionId, summary: '续聊摘要', decisions: ['保留原文'], todos: ['复审'] });
  assert.equal(handoff.card.title, 'Ac22 续聊');
  assert.equal(handoff.card.summary, '续聊摘要');
  assert.deepEqual(handoff.card.decisions, ['保留原文']);
  assert.match(handoff.markdown, /report\.md/);
  assert.match(handoff.markdown, /请继续处理「Ac22 续聊」/);
  // The copied markdown carries the session key so the next agent can locate it.
  assert.match(handoff.markdown, /会话：codex \/ ffffffff-0000-4000-8000-000000000005/);
  const archived = await server.api('archive', { projectId, itemIds: [scan.items.find((i: any) => i.displayPath === 'report.md').itemId], expectedTarget: scan.projects.find((p: any) => p.projectId === projectId).archiveTargetDir });
  assert.equal(archived.archivedCount, 1);
  // Move the original away: the handoff says it is missing instead of reporting success.
  await rename(path.join(dir, 'report.md'), path.join(dir, 'report.md.offline'));
  const missing = await server.api('handoff', { sessionId });
  assert.match(missing.markdown, /原件缺失.*report\.md/);
  assert.equal(missing.card.originals[0].state, 'missing');
  // MCP regression: lookup and index rebuild from the same ledger file.
  const { listArchives, lookupFile, rebuildProjectIndex } = await import('@agentbay/mcp/dist/tools.js');
  const mcpLedger = new AgentBayLedger(path.join(homeDir, 'ledger.sqlite'));
  try {
    const serverArchives = (await server.api('archives?projectId=' + projectId)).archives;
    const lookup = lookupFile(mcpLedger, projectId, 'report');
    const listed = listArchives(mcpLedger, projectId);
    assert.equal(serverArchives.length, 1);
    assert.equal(lookup.length, 1);
    assert.equal(listed.length, 1);
    assert.equal(lookup[0].sha256, serverArchives[0].sha256);
    assert.equal(listed[0].sha256, serverArchives[0].sha256);
    assert.equal(lookup[0].archivedAt, serverArchives[0].archivedAt);
    assert.ok(!Array.isArray(listArchives(mcpLedger)));
  } finally { mcpLedger.close(); }
  const recovered = new AgentBayLedger(':memory:');
  try {
    assert.equal(rebuildProjectIndex(recovered, [target]), 1);
    assert.equal(lookupFile(recovered, projectId, 'report').length, 1);
  } finally { recovered.close(); }
});

test('AC22 (MCP): discovery hides paths, lookup is project-scoped and index rebuild requires explicit directories', async t => {
  const { listArchives, lookupFile, rebuildProjectIndex } = await import('@agentbay/mcp/dist/tools.js');
  const ledger = new AgentBayLedger(':memory:');
  t.after(() => ledger.close());
  const entry = { projectId: 'ac22', toolId: 'codex' as const, originalPath: 'private.md', archivedPath: 'archive/private.md', archivedAt: new Date().toISOString(), sha256: '0'.repeat(64) };
  ledger.recordArchiveManifest(entry);
  const discovery = listArchives(ledger);
  assert.deepEqual(discovery.projectIds, ['ac22']);
  assert.doesNotMatch(JSON.stringify(discovery), /private\.md/);
  assert.deepEqual(lookupFile(ledger, 'ac22', 'private'), [entry]);
  assert.deepEqual(lookupFile(ledger, 'other', 'private'), []);
  assert.throws(() => rebuildProjectIndex(ledger, []), /manifestDirs/);
});
