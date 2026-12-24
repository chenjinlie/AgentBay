import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, symlink, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createServer, openInvocation } from '../dist/server.js';
import { portablePath } from '@agentbay/core';

const host = '127.0.0.1:4318';
const token = 'test-token';
const headers = { host, 'x-agentbay-token': token };

test('Windows open and reveal keep paths with spaces in one quoted argument', () => {
  const file = 'C:\\Work\\My Folder\\slides 2026.pptx';
  assert.deepEqual(openInvocation(file, true, 'win32'), {
    command: 'explorer.exe', args: ['/select,"' + file + '"'], verbatim: true,
  });
  assert.deepEqual(openInvocation(file, false, 'win32'), {
    command: 'explorer.exe', args: ['"' + file + '"'], verbatim: true,
  });
});

test('rejects invalid credentials, hosts and origins', async t => {
  const { app } = createServer({ token, ledgerDbPath: ':memory:' });
  t.after(() => app.close());
  const url = '/api/health';
  for (const request of [
    { url, headers: { host } },
    { url, headers: { host, 'x-agentbay-token': 'bad-token!' } },
    { url: url + '?token=' + token, headers: { host } },
  ]) {
    assert.equal((await app.inject(request)).statusCode, 401);
  }
  for (const invalid of [
    { host: 'evil.com' }, { host: 'localhost:4319' },
    { origin: 'http://evil.com' }, { origin: 'http://localhost:4319' },
  ]) {
    const res = await app.inject({ url, headers: { ...headers, ...invalid } });
    assert.equal(res.statusCode, 403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }
});

test('authenticated API responses', async t => {
  const { app } = createServer({ token, ledgerDbPath: ':memory:' });
  t.after(() => app.close());
  const health = await app.inject({ url: '/api/health', headers });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { ok: true, service: 'agentbay-web', version: '0.1.0' });
  const overview = await app.inject({ url: '/api/overview', headers });
  assert.equal(overview.statusCode, 200);
  assert.deepEqual(overview.json(), {
    archivedCount: 0, projectCount: 0, reclaimableBytes: 0, pendingArchives: 0, unnamedSessions: 0,
    trashedBytes: 0, actualFreedBytes: 0,
  });
});

test('landing page exchanges token and strips query', async t => {
  const { app } = createServer({ token, ledgerDbPath: ':memory:' });
  t.after(() => app.close());
  assert.equal((await app.inject({ url: '/', headers: { host } })).statusCode, 401);
  const login = await app.inject({ url: '/?token=' + token, headers: { host } });
  assert.equal(login.statusCode, 302);
  assert.equal(login.headers.location, '/');
  const cookie = 'agentbay_token=' + token;
  assert.equal(login.headers['set-cookie'], cookie + '; HttpOnly; SameSite=Strict; Path=/');
  const session = { host, cookie: 'other=1; ' + cookie, origin: 'http://' + host };
  const page = await app.inject({ url: '/', headers: session });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /AgentBay/);
  assert.match(page.body, /\/assets\/app\.js/);
  const script = await app.inject({ url: '/assets/app.js', headers: session });
  assert.equal(script.statusCode, 200);
  assert.match(String(script.headers['content-type']), /javascript/);
  const css = await app.inject({ url: '/assets/styles.css', headers: session });
  assert.equal(css.statusCode, 200);
  assert.match(String(css.headers['content-type']), /text\/css/);
  for (const response of [page, script, css]) {
    assert.equal(response.headers['content-security-policy'],
      "default-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'");
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['referrer-policy'], 'no-referrer');
    assert.doesNotMatch(response.body, /innerHTML|outerHTML|insertAdjacentHTML/i);
  }
  assert.equal((await app.inject({ url: '/api/health', headers: session })).statusCode, 200);
});

test('item IDs allow text and directory previews, open and reveal while protecting secrets', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-items-'));
  const root = path.join(homeDir, 'codex');
  const rootOverrides = { codex: root, workbuddy: path.join(homeDir, 'wb'), antigravity: path.join(homeDir, 'ag') };
  const calls: [string, boolean][] = [];
  const { app } = createServer({
    token, homeDir, rootOverrides, ledgerDbPath: ':memory:',
    openFileFn: async (targetPath, reveal) => { calls.push([targetPath, reveal]); },
  });
  t.after(async () => {
    await app.close();
    await rm(homeDir, { recursive: true, force: true });
  });
  const source = path.join(root, 'plans', 'report.md');
  const content = '报告 <b>demo</b>';
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, content);
  const plans = path.dirname(source);
  await writeFile(path.join(plans, 'large.txt'), 'a'.repeat(128 * 1024) + 'tail');
  const image = Buffer.from([137, 80, 78, 71]);
  await writeFile(path.join(plans, 'small.PNG'), image);
  await writeFile(path.join(plans, 'large.jpg'), Buffer.alloc(4 * 1024 * 1024 + 1));
  await mkdir(path.join(root, 'cache'));
  await writeFile(path.join(root, 'cache', 'a.txt'), 'a');
  await writeFile(path.join(root, 'cache', 'b.txt'), 'bc');
  await writeFile(path.join(root, '.codex-global-state.json'), '{"key":"hidden-value"}');

  const scan = await app.inject({ method: 'POST', url: '/api/scan', headers, payload: {} });
  assert.equal(scan.statusCode, 200, scan.body);
  const { items } = scan.json();
  const itemUrl = (name: string) => {
    const item = items.find((row: { displayPath: string }) => row.displayPath === name);
    assert.ok(item, name);
    return '/api/items/' + encodeURIComponent(item.itemId);
  };
  const file = itemUrl('plans/report.md');
  const preview = await app.inject({ url: file + '/preview', headers });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.json().content, content);
  assert.equal(preview.json().truncated, false);
  assert.equal(preview.json().kind, 'text');
  const readPreview = async (name: string) =>
    (await app.inject({ url: itemUrl('plans/' + name) + '/preview', headers })).json();
  const large = await readPreview('large.txt');
  assert.equal(large.truncated, true);
  assert.equal(large.content, 'a'.repeat(128 * 1024));
  const png = await readPreview('small.PNG');
  assert.equal(png.kind, 'image');
  assert.equal(png.dataUrl, 'data:image/png;base64,' + image.toString('base64'));
  assert.equal((await readPreview('large.jpg')).kind, 'binary');
  const directory = await app.inject({ url: itemUrl('cache') + '/preview', headers });
  assert.equal(directory.statusCode, 200, directory.body);
  assert.equal(directory.json().kind, 'directory');
  assert.equal(directory.json().fileCount, 2);
  assert.deepEqual(directory.json().entries.sort((a: { name: string }, b: { name: string }) =>
    a.name.localeCompare(b.name)), [{ name: 'a.txt', sizeBytes: 1 }, { name: 'b.txt', sizeBytes: 2 }]);

  const open = (url: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: url + '/open', headers, payload });
  assert.equal((await open(file, {})).statusCode, 200);
  assert.equal((await open(file, { reveal: true })).statusCode, 200);
  assert.equal((await open(file, { reveal: 'true' })).statusCode, 400);
  assert.equal((await open(file, { path: source })).statusCode, 400);
  const secret = itemUrl('.codex-global-state.json');
  const denied = await app.inject({ url: secret + '/preview', headers });
  assert.equal(denied.statusCode, 403);
  assert.doesNotMatch(denied.body, /hidden-value/);
  assert.equal((await open(secret, {})).statusCode, 403);
  assert.equal((await open(secret, { reveal: true })).statusCode, 403);
  await rm(plans, { recursive: true });
  await symlink(path.join(root, 'cache'), plans, 'junction');
  await writeFile(path.join(root, 'cache', 'report.md'), 'replacement');
  assert.equal((await app.inject({ url: file + '/preview', headers })).statusCode, 403);
  assert.equal((await open(file, {})).statusCode, 403);
  assert.deepEqual(calls, [[source, false], [source, true]]);
});

test('WorkBuddy indexed files support preview, open, archive and cleanup by ID while the index stays protected', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-wb-'));
  const sessionId = 'baf3788b-2029-454e-b04e-4952cba82650';
  const indexDir = path.join(homeDir, '.workbuddy', 'artifact-index');
  const project = path.join(homeDir, 'notes');
  const targetDir = path.join(homeDir, 'exports');
  const report = path.join(project, '报告 draft.md');
  const script = path.join(project, 'main.py');
  const opened: string[] = [];
  const trashed: string[] = [];
  const { app } = createServer({
    token, homeDir, ledgerDbPath: ':memory:', allowedArchiveRoots: [homeDir],
    openFileFn: async file => { opened.push(file); },
    trashFn: async files => { trashed.push(...files); },
  });
  t.after(async () => {
    await app.close();
    await rm(homeDir, { recursive: true, force: true });
  });
  await mkdir(indexDir, { recursive: true });
  await mkdir(project);
  await writeFile(report, 'draft');
  await writeFile(script, 'print(42)');
  await writeFile(path.join(indexDir, sessionId + '.json'), JSON.stringify({
    artifacts: [{ uri: pathToFileURL(report).href }, { uri: 'file-changes://' + encodeURIComponent(script) }],
  }));
  const api = async (url: string, payload?: Record<string, unknown>, status = 200) => {
    const response = await app.inject({ url, headers, method: payload ? 'POST' : 'GET', payload });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };

  const { sessions, items } = await api('/api/scan', {});
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].toolId, 'workbuddy');
  assert.equal(sessions[0].sessionId, sessionId);
  const docs = items.filter((item: { sessionId?: string }) => item.sessionId === sessionId);
  assert.equal(docs.length, 2);
  for (const [file, content] of [[report, 'draft'], [script, 'print(42)']]) {
    const doc = docs.find((item: { displayPath: string }) => item.displayPath === 'notes/' + path.basename(file));
    assert.ok(doc, path.basename(file));
    assert.equal(doc.toolId, 'workbuddy');
    assert.equal(doc.category, 'artifacts');
    assert.equal(doc.isWorkspaceFile, true);
    assert.equal(doc.path, undefined);
    const url = '/api/items/' + encodeURIComponent(doc.itemId);
    assert.equal((await api(url + '/preview')).content, content);
    assert.deepEqual(await api(url + '/open', {}), { ok: true });
  }
  assert.deepEqual(opened, [report, script]);
  const index = items.find((item: { displayPath: string }) => item.displayPath === 'artifact-index');
  assert.equal(index.riskTier, 'protected');
  await api('/api/items/' + index.itemId + '/preview', undefined, 403);
  const itemIds = docs.map((item: { itemId: string }) => item.itemId);
  const saved = await api('/api/archive', { projectId: docs[0].projectId, itemIds, targetDir, writeRedirectStub: false });
  assert.equal(saved.archivedCount, 2);
  assert.equal(await readFile(path.join(targetDir, path.basename(report)), 'utf8'), 'draft');
  const plan = await api('/api/dry-run', { itemIds: [...itemIds, index.itemId] });
  assert.equal(plan.items.at(-1).action, 'reject');
  assert.equal((await api('/api/clean', { planId: plan.planId })).trashedCount, 2);
  assert.deepEqual(trashed.sort(), [report, script].sort());

  // The trash spy leaves the files in place. Registering their folder must not duplicate them.
  const { dirs } = await api('/api/scan-dirs', { dirPath: project });
  assert.equal(dirs.length, 1);
  const registered = await api('/api/scan', {});
  assert.deepEqual(registered.sessions[0].projectIds, [registered.projects[0].projectId]);
  assert.equal(registered.projects[0].sessionCount, 1);
  for (const file of [report, script]) {
    const matches = registered.items.filter((item: { displayPath: string }) =>
      path.basename(item.displayPath) === path.basename(file));
    assert.equal(matches.length, 1);
    assert.equal(matches[0].toolId, 'workbuddy');
    assert.equal(matches[0].sessionId, sessionId);
  }
});

test('authenticated scan, search, preview and cleanup use server-side IDs', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-web-'));
  const rulesDir = path.join(homeDir, 'rules');
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  await mkdir(rulesDir);
  const rootOverrides: Record<string, string> = {};
  for (const toolId of ['antigravity', 'codex', 'workbuddy']) {
    const root = path.join(homeDir, toolId);
    rootOverrides[toolId] = root;
    await mkdir(path.join(root, 'cache'), { recursive: true });
    await writeFile(path.join(rulesDir, toolId + '.json'), JSON.stringify({
      toolId, displayName: toolId, roots: [root], lockPatterns: [],
      rules: [
        { pattern: 'cache/**', riskTier: 'safe', category: 'cache', description: 'Cache' },
        { pattern: 'cache/private', riskTier: 'protected', category: 'secret', description: 'Private' },
      ],
    }));
  }
  const source = path.join(rootOverrides.codex, 'cache', 'preview.bin');
  await writeFile(source, '12345');
  await writeFile(path.join(rootOverrides.antigravity, 'cache', 'private'), 'secret');
  await mkdir(path.join(rootOverrides.workbuddy, 'projects'));
  await writeFile(path.join(rootOverrides.workbuddy, 'projects', 'busy'), 'active');
  await writeFile(path.join(rootOverrides.workbuddy, 'workbuddy.db-wal'), 'wal');
  const trashed: string[] = [];
  const { app } = createServer({
    token, ledgerDbPath: ':memory:', homeDir, rulesDir, rootOverrides,
    trashFn: async paths => { trashed.push(...paths); },
  });
  t.after(() => app.close());

  const post = async (url: string, payload: Record<string, unknown>) => {
    const response = await app.inject({ method: 'POST', url, headers, payload });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const scan = await post('/api/scan', {});
  assert.equal(scan.overview.reclaimableBytes, 5);
  const search = await app.inject({ url: '/api/search?q=preview', headers });
  assert.equal(search.statusCode, 200);
  const { items } = search.json();
  assert.equal(items.length, 1);
  assert.equal(items[0].path, undefined);
  assert.match(items[0].displayPath, /preview\.bin$/);
  assert.ok(!JSON.stringify(scan).includes(JSON.stringify(homeDir).slice(1, -1)));
  const protectedItem = scan.items.find((item: { riskTier: string }) => item.riskTier === 'protected');
  const lockedItem = scan.items.find((item: { displayPath: string }) => item.displayPath === 'projects/busy');
  assert.equal(lockedItem.locked, true);
  const itemIds = [items[0].itemId, protectedItem.itemId, lockedItem.itemId];
  const forged = await app.inject({
    method: 'POST', url: '/api/dry-run', headers, payload: { itemIds: [source] },
  });
  assert.equal(forged.statusCode, 400);
  const plan = await post('/api/dry-run', { itemIds });
  assert.deepEqual(plan.items.map((item: { action: string }) => item.action), ['trash_clean', 'reject', 'skip']);
  assert.deepEqual(trashed, []);
  const result = await post('/api/clean', { planId: plan.planId });
  const replay = await app.inject({
    method: 'POST', url: '/api/clean', headers, payload: { planId: plan.planId },
  });
  assert.equal(replay.statusCode, 409);
  assert.deepEqual(trashed, [source]);
  assert.equal(result.skippedCount, 2);
  assert.equal((await app.inject({ url: '/api/overview', headers })).json().trashedBytes, 5);
  assert.equal(result.trashedBytes, 5);
  assert.equal(result.diskUnknown, false);
  assert.equal(result.diskDelta.totalChange, result.actualFreedBytes);
  assert.equal(result.diskDelta.unknown, false);
  assert.equal(result.diskDelta.knownChange, result.actualFreedBytes);
  assert.equal(result.diskRecords.length, 1);
  assert.equal(result.diskRecords[0].operation, 'recycle');
  assert.deepEqual(result.diskRecords[0].paths, [portablePath(source)]);
  assert.equal(result.diskRecords[0].actualFreedBytes, result.actualFreedBytes);
  assert.notEqual(result.actualFreedBytes, result.trashedBytes);
  for (const volume of result.diskDelta.volumes) {
    assert.equal(volume.unknown, false);
    assert.equal(volume.change, volume.after - volume.before);
  }
  assert.deepEqual(result.removedItemIds, [items[0].itemId]);
  const afterSearch = await app.inject({ url: '/api/search?q=preview', headers });
  assert.equal(afterSearch.statusCode, 200);
  assert.equal(afterSearch.json().items.length, 0);
  const afterPreview = await app.inject({
    url: '/api/items/' + encodeURIComponent(items[0].itemId) + '/preview', headers,
  });
  assert.equal(afterPreview.statusCode, 404);
});

test('project target, verified archive, history and rescan', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-archive-web-'));
  const rulesDir = path.join(homeDir, 'rules');
  const root = path.join(homeDir, 'workbuddy');
  const archiveTargetDir = path.join(homeDir, 'exports');
  const source = path.join(root, 'workspace', 'demo', 'sessions', '3f2a0c4e-1b7d-4a52-9c8e-2d5f6a7b8c9d', 'report.md');
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, 'report');
  await mkdir(rulesDir);
  const rootOverrides: Record<string, string> = {};
  for (const toolId of ['antigravity', 'codex', 'workbuddy']) {
    rootOverrides[toolId] = path.join(homeDir, toolId);
    await mkdir(rootOverrides[toolId], { recursive: true });
    await writeFile(path.join(rulesDir, toolId + '.json'), JSON.stringify({
      toolId, displayName: toolId, roots: [rootOverrides[toolId]], lockPatterns: [],
      rules: [{ pattern: 'workspace/**', riskTier: 'confirm', category: 'artifact', description: 'Report' }],
    }));
  }
  const opened: string[] = [];
  const { app } = createServer({
    openFileFn: async file => { opened.push(file); },
    token, homeDir, rulesDir, rootOverrides, allowedArchiveRoots: [homeDir], ledgerDbPath: ':memory:',
  });
  t.after(async () => {
    await app.close();
    await rm(homeDir, { recursive: true, force: true });
  });
  const api = async (url: string, payload?: Record<string, unknown>, status = 200) => {
    const response = await app.inject({ url, headers, method: payload ? 'POST' : 'GET', payload });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };
  const first = await api('/api/scan', {});
  const { projectId } = first.projects[0];
  const target = '/api/projects/' + projectId + '/target';
  const archive = { projectId, itemIds: [first.items[0].itemId] };
  assert.equal(first.items[0].unarchivedWarning, true);
  assert.equal((await app.inject({ method: 'POST', url: '/api/archive', headers: { host }, payload: archive })).statusCode, 401);
  await api('/api/archive', archive, 400);
  await api(target, { archiveTargetDir: path.dirname(homeDir) }, 400);
  await api(target, { archiveTargetDir: path.join(root, 'out') }, 400);
  const link = path.join(homeDir, 'alias');
  await symlink(rulesDir, link, 'junction');
  await api(target, { archiveTargetDir: path.join(link, 'out') }, 400);
  await api(target, { archiveTargetDir, name: 'Web demo' });
  await api('/api/archive', { ...archive, itemIds: [source] }, 400);
  await api('/api/archive', { ...archive, onConflict: 'overwrite' }, 400);
  const result = await api('/api/archive', archive);
  assert.equal(result.archivedCount, 1);
  assert.equal(result.trashedSourceCount, 0);
  assert.equal(result.failedCount, 0);
  assert.match(result.manifestPath, /manifest.json$/);
  assert.ok(result.handoffNoticeText);
  assert.equal(await readFile(source, 'utf8'), 'report');
  assert.equal(await readFile(path.join(archiveTargetDir, 'report.md'), 'utf8'), 'report');
  assert.match(await readFile(source + '.archived.md', 'utf8'), /report.md/);
  const manifest = JSON.parse(await readFile(path.join(archiveTargetDir, '.agentbay', 'manifest.json'), 'utf8'));
  assert.equal(manifest.projectId, projectId);
  assert.equal(manifest.entries.length, 1);
  const second = await api('/api/scan', {});
  assert.equal(second.archivedCount, 1);
  assert.equal(second.overview.archivedCount, 1);
  assert.equal(second.projects[0].name, 'Web demo');
  assert.ok(second.projects[0].archiveTargetDir);
  assert.equal(second.items[0].unarchivedWarning, false);
  assert.equal(second.items[0].archived, true);
  assert.deepEqual(await api('/api/archives'), { projectIds: [projectId] });
  const { archives } = await api('/api/archives?projectId=' + projectId);
  assert.equal(archives.length, 1);
  assert.equal(archives[0].sha256, manifest.entries[0].sha256);
  const { entries } = await api('/api/ledger');
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0], { opType: 'archive_copy', status: 'completed',
    sha256: archives[0].sha256, createdAt: entries[0].createdAt });
  assert.ok(entries[0].createdAt);
  const { sessionId } = second.sessions[0];
  for (const url of ['/api/rename/preview', '/api/rename/apply', '/api/handoff']) {
    const response = await app.inject({ method: 'POST', url, headers: { host }, payload: {} });
    assert.equal(response.statusCode, 401);
  }
  await api('/api/rename/preview', { overrides: { [sessionId]: { topic: 42 } } }, 400);
  await api('/api/rename/apply', { items: [{ sessionId, newTitle: 'A' }, { sessionId: 'unknown', newTitle: 'B' }] }, 400);
  await api('/api/handoff', { sessionId, decisions: [123] }, 400);
  const [preview] = await api('/api/rename/preview', {
    sessionIds: [sessionId], template: '{type}|{topic}',
    overrides: { [sessionId]: { type: '研究', topic: '报告' } },
  });
  assert.equal(preview.proposedTitle, '研究|报告');
  assert.equal(preview.willNativeRename, false);
  const renamed = await api('/api/rename/apply', { items: [{ sessionId, newTitle: preview.proposedTitle }] });
  assert.equal(renamed.localAliased, 1);
  assert.equal(renamed.failed, 0);
  assert.equal((await api('/api/search')).sessions[0].isLocalAlias, true);
  assert.equal((await api('/api/overview')).unnamedSessions, 0);
  const { card, markdown } = await api('/api/handoff', {
    sessionId, summary: '完成初稿', decisions: ['保留原文'], todos: ['复审'],
  });
  assert.equal(card.title, preview.proposedTitle);
  assert.equal(card.summary, '完成初稿');
  assert.deepEqual(card.decisions, ['保留原文']);
  assert.deepEqual(card.todos, ['复审']);
  assert.equal(card.archivedFiles[0].name, 'report.md');
  assert.match(markdown, /report\.md/);
  const itemUrl = '/api/items/' + second.items[0].itemId;
  await api(itemUrl + '/open', {});
  await rename(source, source + '.offline');
  await api(itemUrl + '/open', {}, 404);
  const missing = await api('/api/handoff', {sessionId:'workbuddy:'+sessionId});
  assert.match(missing.markdown, /原件缺失.*report\.md/);
  assert.equal(missing.card.originals[0].state, 'missing');
  await api(itemUrl + '/archive-open', {reveal:true});
  const copy = path.join(archiveTargetDir, 'report.md');
  await writeFile(copy, 'edited');
  await api(itemUrl + '/archive-open', {}, 409);
  const altered = await api('/api/handoff', {sessionId});
  assert.equal(altered.card.archivedFiles.length,0);
  assert.deepEqual(altered.card.unavailableArchives,['report.md']);
  assert.deepEqual(opened,[source,copy]);
  await writeFile(copy,'report');
  await rename(source+'.offline', source);
  await writeFile(source, 'edited report');
  const third = await api('/api/scan', {});
  assert.equal(third.items[0].staleArchive, true);
  assert.equal(third.sessions[0].canonicalTitle, preview.proposedTitle);

});

test('injected native rename keeps the original title searchable', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-rename-'));
  const root = path.join(homeDir, 'codex');
  const rootOverrides = { codex: root, workbuddy: path.join(homeDir, 'wb'), antigravity: path.join(homeDir, 'ag') };
  const calls: string[][] = [];
  const ledgerDbPath = path.join(homeDir, 'history.sqlite');
  const { app } = createServer({
    token, homeDir, rootOverrides, ledgerDbPath,
    codexRenameFn: async (id, title) => { calls.push([id, title]); },
  });
  t.after(async () => {
    await app.close();
    await rm(homeDir, { recursive: true, force: true });
  });
  await mkdir(path.join(root, 'sessions'), { recursive: true });
  await writeFile(path.join(root, 'sessions', 'demo.jsonl'), JSON.stringify({
    type: 'session_meta', title: 'Original', payload: { id: 'demo', timestamp: '2026-03-07T12:00:00Z' },
  }));
  const post = async (url: string, payload: Record<string, unknown>) => {
    const response = await app.inject({ method: 'POST', url, headers, payload });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  await post('/api/scan', {});
  const [row] = await post('/api/rename/preview', { overrides: { demo: { customTitle: 'Updated' } } });
  assert.equal(row.willNativeRename, true);
  assert.equal(row.dateSource, 'first-message');
  assert.deepEqual(calls, []);
  const source = path.join(root,'sessions','demo.jsonl');
  await writeFile(source, JSON.stringify({title:'External'}));
  const stale = await app.inject({method:'POST',url:'/api/rename/apply', headers,
    payload:{items:[{sessionId:row.sessionId,newTitle:'Changed',expectedTitle:row.currentCanonicalTitle}]}});
  assert.equal(stale.statusCode,409);
  assert.deepEqual(calls, []);
  await writeFile(source, JSON.stringify({title:'Original'}));
  const result = await post('/api/rename/apply', { items: [{ sessionId: row.sessionId, newTitle: row.proposedTitle }] });
  assert.equal(result.nativeRenamed, 1);
  assert.deepEqual(calls, [['demo', 'Updated']]);
  const [session] = (await app.inject({ url: '/api/search?q=Original', headers })).json().sessions;
  assert.equal(session.canonicalTitle, 'Updated');
  assert.equal(session.nativeTitle, 'Original');
  assert.equal(session.isLocalAlias, false);
  await writeFile(source, JSON.stringify({title:'Updated'}));
  const again = await post('/api/rename/apply', { items: [{ sessionId: row.sessionId, newTitle: 'Final' }] });
  assert.equal(again.nativeRenamed, 1);
  const db = new DatabaseSync(ledgerDbPath, { readOnly: true });
  try {
    const history = db.prepare("SELECT source_path, target_path FROM operation_ledger WHERE op_type = 'rename' ORDER BY rowid").all();
    assert.deepEqual(history.map(r => [r.source_path, r.target_path]), [['Original', 'Updated'], ['Updated', 'Final']]);
  } finally {
    db.close();
  }
  const [latest] = (await app.inject({ url: '/api/search?q=Original', headers })).json().sessions;
  assert.equal(latest.canonicalTitle, 'Final');
  await writeFile(source, JSON.stringify({title:'Final'}));
  const [recent, older] = await post('/api/rename/history',{});
  assert.equal(older.items[0].canUndo,false);
  const undo = recent.items[0];
  assert.equal(undo.canUndo,true);
  const restored = await post('/api/rename/apply',{items:[{
    toolId:undo.toolId,sessionId:undo.sessionId,newTitle:undo.before,expectedTitle:undo.after,willNativeRename:undo.native,
  }]});
  assert.equal(restored.nativeRenamed,1);
  assert.deepEqual(calls.at(-1),['demo','Updated']);
  await writeFile(source, JSON.stringify({title:'Updated'}));
  const second = path.join(root,'sessions','second.jsonl');
  await writeFile(second, JSON.stringify({title:'Before'}));
  await post('/api/scan',{});
  await writeFile(second, JSON.stringify({title:'External'}));
  const mixed = await post('/api/rename/apply',{items:[
    {sessionId:'second',expectedTitle:'Before',newTitle:'Skipped'},
    {sessionId:'demo',expectedTitle:'Updated',newTitle:'Kept'},
  ]});
  assert.equal(mixed.nativeRenamed,1);
  assert.equal(mixed.failed,1);
  assert.match(mixed.results.find(r=>r.sessionId==='second').error,/已跳过/);
  assert.deepEqual(calls.at(-1),['demo','Kept']);
  assert.equal(calls.length,4);
});

test('authenticated directory registration, verified archive cleanup and removal refresh the snapshot', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-dirs-'));
  const dirPath = path.join(homeDir, 'notes');
  const targetDir = path.join(homeDir, 'exports');
  const codex = path.join(homeDir, 'tools', 'codex');
  const file = path.join(dirPath, 'notes.md');
  const recycled = path.join(homeDir, 'recycled');
  let beginTrash!: () => void;
  let releaseTrash!: () => void;
  const started = new Promise<void>(resolve => { beginTrash = resolve; });
  const resume = new Promise<void>(resolve => { releaseTrash = resolve; });
  let calls = 0;
  const { app } = createServer({
    homeDir, token, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), allowedArchiveRoots: [homeDir],
    rootOverrides: { codex }, trashFn: async ([source]) => {
      calls++;
      beginTrash();
      await resume;
      await rename(source, recycled);
    },
  });
  t.after(async () => {
    await app.close();
    await rm(homeDir, { recursive: true, force: true });
  });
  await mkdir(dirPath);
  await mkdir(path.join(codex, 'sessions'), { recursive: true });
  await writeFile(path.join(codex, 'sessions', 'demo.jsonl'), '{}');
  const link = path.join(homeDir, 'link');
  await symlink(dirPath, link, 'junction');
  const dirs = '/api/scan-dirs';
  const api = async (url: string, payload?: Record<string, unknown>, status = 200, method: 'POST' | 'DELETE' = 'POST') => {
    const response = await app.inject({ url, headers, method: payload ? method : 'GET', payload });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };
  assert.equal((await app.inject({ url: dirs, headers: { host } })).statusCode, 401);
  assert.deepEqual((await api(dirs)).dirs, []);
  for (const invalid of [link, codex, path.dirname(codex), path.dirname(homeDir), file, 'relative']) {
    await api(dirs, { dirPath: invalid }, 400);
  }
  const registered = await api(dirs, { dirPath, name: 'Notes' });
  assert.equal(registered.dirs[0].name, 'Notes');
  assert.deepEqual(await api(dirs), registered);
  const first = await api('/api/scan', {});
  assert.ok(first.projects.some((p: { isScanDir: boolean; name: string }) => p.isScanDir && p.name === 'Notes'));
  const [row] = await api('/api/rename/preview', { sessionIds: ['demo'] });
  assert.equal(row.willNativeRename, true);
  const result = await api('/api/rename/apply', { items: [{ sessionId: 'demo', newTitle: 'New title' }] });
  assert.equal(result.nativeRenamed, 1);
  assert.equal(JSON.parse(await readFile(path.join(codex, 'session_index.jsonl'), 'utf8')).thread_name, 'New title');
  await writeFile(file, 'report');
  const scan = await api('/api/scan', {});
  const item = scan.items.find((i: { toolId: string }) => i.toolId === 'workspace');
  const archive = { projectId: item.projectId, itemIds: [item.itemId], targetDir };
  await api('/api/archive', { ...archive, trashSourceAfterVerify: 'true' }, 400);
  const saving = api('/api/archive', { ...archive, trashSourceAfterVerify: true });
  await started;
  const reload = api('/api/scan', {});
  await api('/api/archive', archive, 409);
  releaseTrash();
  const saved = await saving;
  assert.equal(saved.refreshed, true);
  const reloaded = await reload;
  assert.equal(reloaded.items.some((i: {displayPath:string}) => i.displayPath === 'notes.md'), false);
  assert.deepEqual((await api('/api/scan?reuse=1', {})).items, reloaded.items);
  assert.equal(calls, 1);
  const [left, right] = await Promise.all([api('/api/scan', {}), api('/api/scan', {})]);
  assert.ok(left.items.length);
  assert.deepEqual(left.items, right.items);
  assert.equal(saved.trashedSourceCount, 1);
  assert.equal(await readFile(recycled, 'utf8'), 'report');
  assert.equal(await readFile(path.join(targetDir, 'notes.md'), 'utf8'), 'report');
  assert.equal((await api('/api/search?q=notes.md')).items.length, 0);
  assert.equal((await api('/api/overview')).trashedBytes, 6);
  await writeFile(file, 'kept');
  assert.deepEqual((await api(dirs, { dirPath }, 200, 'DELETE')).dirs, []);
  assert.equal((await api('/api/search?q=notes.md')).items.length, 0);
  assert.equal(await readFile(file, 'utf8'), 'kept');
});

test('batch rename disambiguates matching session IDs across tools and rejects ambiguous requests', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-batch-'));
  const calls: string[] = [];
  const { app } = createServer({
    homeDir, token, ledgerDbPath: ':memory:',
    codexRenameFn: async (_, title) => { calls.push('codex:' + title); },
    workbuddyRenameFn: async (_, title) => { calls.push('workbuddy:' + title); },
  });
  t.after(async () => {
    await app.close();
    await rm(homeDir, { recursive: true, force: true });
  });
  const sharedId = '3f2a0c4e-1b7d-4a52-9c8e-2d5f6a7b8c9d';
  for (const tool of ['.codex', '.workbuddy']) {
    const dir = path.join(homeDir, tool, 'sessions');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, sharedId + '.jsonl'), '{}');
  }
  const post = (url: string, payload: Record<string, unknown>) =>
    app.inject({ url, headers, method: 'POST', payload });
  await post('/api/scan', {});
  const items = ['codex', 'workbuddy'].map(toolId => ({ toolId, sessionId: sharedId, newTitle: toolId }));
  const preview = await post('/api/rename/preview', { sessionIds: ['workbuddy:' + sharedId] });
  const previewRows = preview.json();
  assert.deepEqual(previewRows.map((r: { toolId: string }) => r.toolId), ['workbuddy']);
  assert.equal(previewRows[0].dateSource, 'unknown');
  for (const invalid of [[{ sessionId: sharedId, newTitle: 'ambiguous' }], [items[0], items[0]]]) {
    assert.equal((await post('/api/rename/apply', { items: invalid })).statusCode, 400);
  }
  assert.deepEqual(calls, []);
  assert.equal((await post('/api/rename/apply', { items })).json().nativeRenamed, 2);
  assert.deepEqual(calls, ['codex:codex', 'workbuddy:workbuddy']);
});

test('AI suggestions use scanned answers and documents only and never apply changes', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-ai-'));
  const root = path.join(homeDir, 'codex');
  const rootOverrides = { codex: root, workbuddy: path.join(homeDir, 'wb'), antigravity: path.join(homeDir, 'ag') };
  await mkdir(path.join(root, 'sessions'), { recursive: true });
  await writeFile(path.join(root, 'sessions', 'demo.jsonl'), [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'private question' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer example' }] } },
  ].map(r => JSON.stringify(r)).join('\n'));
  const dir = path.join(homeDir, 'project');
  await mkdir(dir);
  await writeFile(path.join(dir, 'report.md'), 'report example');
  await writeFile(path.join(dir, 'source.ts'), 'private code');
  const env = { AGENTBAY_AI_BASE_URL: 'http://127.0.0.1:12345/v1', AGENTBAY_AI_MODEL: 'fixture', AGENTBAY_AI_API_KEY: 'dummy' };
  const original = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
  const sent: string[] = [];
  let fault = '';
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    if (fault === 'offline') throw Error('offline');
    if (fault) return Response.json({choices:[{message:{content:fault}}]});
    const text = JSON.parse(String(init.body)).messages[1].content;
    sent.push(text);
    const result = text.includes('answer example') ? { type: '修复', topic: '连续改名' } : { decision: 'keep', reason: '完整报告' };
    return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
  });
  const { app } = createServer({ token, homeDir, rootOverrides, ledgerDbPath: ':memory:', allowedArchiveRoots: [homeDir] });
  t.after(async () => { await app.close(); await rm(homeDir, { recursive: true, force: true }); });
  const post = async (url: string, payload: Record<string, unknown>) => {
    const response = await app.inject({ method: 'POST', url, headers, payload });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  await post('/api/scan', {});
  await post('/api/scan-dirs', { dirPath: dir });
  const scan = await post('/api/scan', {});
  const files = scan.items.filter((i: {toolId: string}) => i.toolId === 'workspace');
  assert.equal(files.length, 2);
  assert.deepEqual(sent, []);
  const [row] = await post('/api/ai/suggest', { task: 'title', ids: ['codex:demo'] });
  assert.match(row.title, /修复\|连续改名$/);
  const suggestions = await post('/api/ai/suggest', { task: 'archive', ids: files.map((i: {itemId:string}) => i.itemId), projectId: files[0].projectIds[0] });
  assert.equal(suggestions.filter((r: {decision:string}) => r.decision === 'keep').length, 1);
  assert.equal(sent.length, 2);
  assert.doesNotMatch(sent.join(''), /private question|private code/);
  // AC20: unexpected model output and transport failures never mutate the local plan.
  const local = () => post('/api/rename/preview',{sessionIds:['codex:demo']});
  const baseline = await local();
  assert.equal(baseline.length,1);
  for (fault of ['{"decision":"remove"}','{"type":"","topic":false}','offline']) {
    const [failed] = await post('/api/ai/suggest',{task:'title',ids:['codex:demo']});
    assert.equal(failed.failed,true);
    assert.deepEqual(await local(),baseline);
  }
  assert.deepEqual((await app.inject({ url: '/api/ledger', headers })).json().entries, []);
});

test('project materials include inputs, deep files and code, protect originals and skip nested archives on rescan', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-materials-'));
  const dirPath = path.join(homeDir, 'project');
  const deep = path.join(dirPath, 'one/two/three/four/five/six/seven');
  const targetDir = path.join(dirPath, '11_归档');
  await mkdir(deep, { recursive: true });
  await mkdir(targetDir);
  await writeFile(path.join(deep, 'input.docx'), 'original');
  await writeFile(path.join(dirPath, 'source.ts'), 'code');
  await writeFile(path.join(dirPath, 'input.docx'), 'new');
  await writeFile(path.join(dirPath, '.env'), 'private');
  await writeFile(path.join(dirPath, 'passwords.txt'), 'private');
  const { app } = createServer({ homeDir, token, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'),
    allowedArchiveRoots: [homeDir], trashFn: async () => { throw new Error('unexpected trash'); } });
  t.after(async () => { await app.close(); await rm(homeDir, { recursive: true, force: true }); });
  const api = async (url: string, payload?: Record<string, unknown>, status = 200) => {
    const r = await app.inject({ url, headers, method: payload ? 'POST' : 'GET', payload });
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };
  await api('/api/scan-dirs', { dirPath });
  const { projectId } = (await api('/api/scan', {})).projects.find((p: {isScanDir: boolean}) => p.isScanDir);
  const route = '/api/projects/' + projectId;
  const { items } = await api(route + '/materials');
  assert.equal(items.length, 3);
  await api(route + '/target', { archiveTargetDir: dirPath }, 400);
  await api(route + '/target', { archiveTargetDir: targetDir });
  const body = { projectId, projectMaterials: true, itemIds: items.map((i: {itemId: string}) => i.itemId) };
  await api('/api/archive', { ...body, trashSourceAfterVerify: true }, 400);
  const saved = await api('/api/archive', body);
  assert.equal(saved.archivedCount, 3);
  assert.equal(saved.versionedCount, 1);
  assert.equal((await api('/api/archive', body)).skippedDedupeCount, 3);
  assert.equal(await readFile(path.join(deep, 'input.docx'), 'utf8'), 'original');
  await assert.rejects(readFile(path.join(deep, 'input.docx.archived.md')));
  const next = await api('/api/scan', {});
  assert.ok(!next.items.some((i: {displayPath: string}) => i.displayPath.includes('11_归档')));
  const before = await api(route + '/review', {});
  await writeFile(path.join(dirPath,'追加材料.md'),'additional');
  await api('/api/scan',{});
  assert.equal((await api(route+'/review')).index.files,6);
  const review = await api(route + '/review', {});
  assert.equal(before.dir,review.dir);
  assert.equal((await api(route+'/review')).index.files,7);
  const catalog = JSON.parse(await readFile(path.join(review.dir, 'catalog.json'), 'utf8'));
  assert.equal(catalog.materials.length, 7);
  assert.equal(catalog.materials.filter((m:{kind:string}) => m.kind === 'archive').length, 3);
  assert.doesNotMatch(JSON.stringify(catalog), /passwords|\.env/);
  assert.equal((await api(route + '/materials')).items.length, 4);
});
test('cleanup refuses unarchived documents, equal-length edits and replay without calling trash', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'ab-review-'));
  const root = path.join(homeDir, 'cx');
  const {app} = createServer({token, homeDir, ledgerDbPath:':memory:',rootOverrides:{codex:root},
    trashFn: async () => { calls++; throw Error('unexpected trash'); }});
  let calls = 0;
  t.after(async()=>{await app.close();await rm(homeDir,{recursive:true,force:true});});
  for(const name of ['plans','cache']) await mkdir(path.join(root,name),{recursive:true});
  const file = path.join(root,'cache','test.bin');
  await writeFile(file,'AAAA');
  await writeFile(path.join(root,'plans','report.md'),'report');
  const post = (route:string,payload:object) => app.inject({url:'/api/'+route,method:'POST',headers,payload});
  const scan = (await post('scan',{})).json();
  const items = scan.items.filter((r:any)=>/report.md|test.bin/.test(r.displayPath));
  assert.equal(items.length,2);
  const plan=(await post('dry-run',{itemIds:items.map((r:any)=>r.itemId),allowConfirmItems:true})).json();
  assert.deepEqual(plan.items.map((r:any)=>r.action).sort(),['skip','trash_clean']);
  await writeFile(file,'BBBB');
  const result=await post('clean',{planId:plan.planId,allowConfirmItems:true});
  assert.equal(result.json().skippedCount,2);
  assert.equal(calls,0);
  assert.equal((await post('clean',{planId:plan.planId})).statusCode,409);
  assert.equal(await readFile(file,'utf8'),'BBBB');
});

test('AI cleanup endpoint is retired',async t=>{
  const {app}=createServer({token,ledgerDbPath:':memory:'});
  t.after(()=>app.close());
  assert.equal((await app.inject({url:'/api/ai/conversations',method:'POST',headers,payload:{ids:['demo']}})).statusCode,410);
});


test('duplicate scan is read-only and does not return file content or digests', async t=>{
  const homeDir=await mkdtemp(path.join(await realpath(os.tmpdir()),'ab-dup-'));
  const root=path.join(homeDir,'cx');
  await mkdir(path.join(root,'plans'),{recursive:true});
  for(const [name,body] of [['a','hello'],['b','hello'],['c','other']])
    await writeFile(path.join(root,'plans',name+'.md'),body);
  const {app}=createServer({token,homeDir,ledgerDbPath:':memory:',rootOverrides:{codex:root}});
  t.after(async()=>{await app.close();await rm(homeDir,{recursive:true,force:true});});
  const post=(url:string)=>app.inject({method:'POST',headers,url,payload:{}});
  await post('/api/scan');
  const result=await post('/api/duplicates');
  assert.equal(result.statusCode,200,result.body);
  assert.equal(result.json().groups.length,1);
  assert.equal(result.json().groups[0].length,2);
  assert.doesNotMatch(result.body,/hello|ab-dup-|[a-f0-9]{64}/);
});

test('missing rules cannot silently report an empty scan',async t=>{
  const homeDir=await mkdtemp(path.join(await realpath(os.tmpdir()),'ab-rules-'));
  const {app}=createServer({token,homeDir,ledgerDbPath:':memory:',rulesDir:path.join(homeDir,'missing')});
  t.after(async()=>{await app.close();await rm(homeDir,{recursive:true,force:true});});
  const result=await app.inject({method:'POST',headers,url:'/api/scan',payload:{}});
  assert.equal(result.statusCode,503);
  assert.match(result.body,/rules/);
});

test('exclusion changes revoke old scans, jobs, previews and archives; corrupt policy blocks access', async t=>{
  const homeDir=await mkdtemp(path.join(await realpath(os.tmpdir()),'ab-policy-'));
  const dirPath=path.join(homeDir,'project'), hidden=path.join(dirPath,'hidden'), target=path.join(homeDir,'out');
  await mkdir(hidden,{recursive:true});await mkdir(target);
  await writeFile(path.join(hidden,'hidden.md'),'secret');await writeFile(path.join(dirPath,'public.md'),'public');
  const {app}=createServer({token,homeDir,ledgerDbPath:':memory:',allowedArchiveRoots:[homeDir]});
  t.after(async()=>{await app.close();await rm(homeDir,{recursive:true,force:true});});
  const api=async (url:string,payload?:object,status=200)=>{
    const res=await app.inject({url:'/api/'+url,headers,payload,method:payload?'POST':'GET'});
    assert.equal(res.statusCode,status,res.body);return res.json();
  };
  assert.equal((await api('privacy')).configured,false);
  await api('privacy',{excluded:[]});
  await api('scan-dirs',{dirPath});
  const s=await api('scan',{});
  const {itemId,projectId}=s.items.find((r:any)=>r.displayPath.endsWith('hidden.md'));
  await api('archive',{projectId,itemIds:[itemId],targetDir:target});
  assert.equal((await api('archives?projectId='+projectId)).archives.length,1);
  await api('privacy',{excluded:[hidden],revision:(await api('privacy')).revision});
  const after=await api('scan?reuse=1',{});
  assert.doesNotMatch(JSON.stringify(after),/hidden.md/);
  assert.match(JSON.stringify(after),/public.md/);
  await api('items/'+itemId+'/preview',undefined,404);
  assert.deepEqual((await api('archives?projectId='+projectId)).archives,[]);
  await api('projects/'+projectId+'/review',{},403);
  await api('ai/copy',{},403);
  await api('archive',{projectId,itemIds:[itemId],targetDir:hidden},403);
  await writeFile(path.join(homeDir,'.agentbay','privacy.json'),'{');
  for(const url of ['search','archives','archive-jobs','conversations/copies'])await api(url,undefined,409);
  await api('scan',{},409);
});

test('main menu exposes conversation management, migration and archive with clear boundaries', () => {
  const asset = (name: string) => readFileSync(new URL('../src/assets/' + name, import.meta.url), 'utf8');
  const html = asset('index.html');
  const app = asset('app.js');
  const cleanup = asset('sessionCleanup.js');
  const dialog = asset('archiveDialog.js');
  const relocate = asset('relocate.js');
  const organize = asset('organize.js');
  assert.match(html, /id="moreModes"/);
  assert.match(app, /sessions: '对话管理', migrate: '数据迁移', archive: '对话归档'/);
  assert.match(app, /const primaryModes = \['sessions', 'migrate', 'archive'\]/);
  assert.match(app, /mode = 'sessions'/);
  assert.match(app, /本机别名/);
  assert.match(cleanup, /获取三端对话/);
  assert.match(cleanup, /增量导出 Markdown/);
  assert.match(cleanup, /压缩副本/);
  assert.match(dialog, /预览归档/);
  assert.doesNotMatch(dialog, /确认复制/);
  assert.match(dialog, /当前分类或筛选外/);
  assert.match(organize, /项已选在当前筛选外/);
  assert.match(relocate, /仅支持真实归档库换盘或重新定位/);
  assert.match(relocate, /不改助手活动目录/);
});

test('archive staging auto-checks the stub, restores its prior state, and submits the live checkbox', () => {
  const asset = (name: string) => readFileSync(new URL('../src/assets/' + name, import.meta.url), 'utf8');
  const app = asset('app.js');
  const dialog = asset('archiveDialog.js');
  assert.match(dialog, /onConflict: 'version', writeRedirectStub: false, trashSourceAfterVerify: false/);
  assert.match(dialog, /const stagingPreviewWarning = '移走原件后，WorkBuddy、Codex、Antigravity 历史对话中的文件预览可能失效。搬家纸条仅记录新位置，无法修复旧链接。如需保留原预览，请使用默认复制归档。';/);
  assert.match(dialog, /const archiveOptionsRow = archiveOptions\(\);/);
  assert.match(dialog, /const stubToggle = archiveOptionsRow\.stubToggle;/);
  assert.match(dialog, /let stubBeforeTrash = stubToggle\.checked;/);
  assert.match(dialog, /if \(trashSource\.checked\) \{[\s\S]*?stubBeforeTrash = stubToggle\.checked;[\s\S]*?stubToggle\.checked = true;[\s\S]*?stub = true;[\s\S]*?\} else \{[\s\S]*?stubToggle\.checked = stubBeforeTrash;[\s\S]*?stub = stubBeforeTrash;[\s\S]*?\}/);
  assert.doesNotMatch(dialog, /stubToggle\.disabled\s*=/);
  assert.match(dialog, /writeRedirectStub: stubToggle\.checked, trashSourceAfterVerify: trashSource\.checked/);
  const hint = dialog.slice(dialog.indexOf('const advanced'), dialog.indexOf('const resultNote'));
  assert.match(hint, /同盘暂存 7 天后移入系统回收站/);
  assert.match(hint, /stagingPreviewWarning/);
  const confirm = dialog.slice(dialog.indexOf('if (trashSource.checked) {'), dialog.indexOf('if (path.value.trim() !== p.archiveTargetDir)'));
  assert.match(confirm, /同盘暂存 7 天后移入系统回收站/);
  assert.match(confirm, /stagingPreviewWarning/);
  assert.match(app, /function archiveOptions\(\) \{[\s\S]*?const stubToggle = check\('原处留搬家纸条', stub, v => \{ stub = v; \}\);/);
  assert.match(app, /const row = box\('line options', options, el\('label', '', stubToggle, '原处留搬家纸条'\)\);/);
  assert.match(app, /row\.stubToggle = stubToggle;/);
});

test('POST /api/scattered enforces consent, safety checks, and stays read-only outside scan registry', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-scattered-'));
  const root = path.join(homeDir, 'codex');
  const rootOverrides = { codex: root, workbuddy: path.join(homeDir, 'workbuddy'), antigravity: path.join(homeDir, 'antigravity') };
  for (const dir of Object.values(rootOverrides)) await mkdir(dir, { recursive: true });
  await mkdir(path.join(root, 'sessions'), { recursive: true });
  const { app } = createServer({ token, homeDir, rootOverrides, ledgerDbPath: ':memory:' });
  t.after(async () => { await app.close(); await rm(homeDir, { recursive: true, force: true }); });
  const desktop = path.join(homeDir, 'Desktop');
  const downloads = path.join(homeDir, 'Downloads');
  await mkdir(desktop, { recursive: true });
  await mkdir(downloads, { recursive: true });
  await writeFile(path.join(desktop, 'codex-report.md'), 'secret text');
  await writeFile(path.join(desktop, 'unrelated.txt'), 'ignore');
  await writeFile(path.join(downloads, 'workbuddy_export.zip'), 'zip');
  const outside = path.join(homeDir, 'outside-link-target');
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, 'antigravity-leak.txt'), 'leak');
  await symlink(outside, path.join(desktop, 'antigravity-link.txt'),
    process.platform === 'win32' ? 'junction' : 'dir');

  const post = (url: string, payload: unknown, code = 200) =>
    app.inject({ method: 'POST', url, headers, payload }).then(res => {
      assert.equal(res.statusCode, code, url + ' ' + res.body);
      return res.json();
    });

  await post('/api/scattered', { location: 'desktop', consent: false }, 400);
  await post('/api/scattered', { location: 'desktop' }, 400);
  await post('/api/scattered', { location: '../secret', consent: true }, 403);
  await post('/api/scattered', { location: 'temp', consent: true }, 403);

  const res = await post('/api/scattered', { location: 'desktop', consent: true });
  assert.equal(res.relative, 'Desktop');
  assert.deepEqual(res.rows.map((r: { name: string }) => r.name), ['codex-report.md']);
  assert.equal(res.partial, false);
  assert.doesNotMatch(JSON.stringify(res), /secret text|unrelated\.txt|antigravity-leak/);

  const scanRes = await post('/api/scan', {});
  assert.doesNotMatch(JSON.stringify(scanRes.items), /codex-report\.md/);
  await writeFile(path.join(root, 'sessions', 'keep.jsonl'), JSON.stringify({ title: 'Keep' }));
  const privacy = await app.inject({ url: '/api/privacy', headers }).then(r => r.json());
  await post('/api/privacy', { excluded: [downloads], revision: privacy.revision });
  await post('/api/scattered', { location: 'downloads', consent: true }, 403);
  assert.equal(await readFile(path.join(desktop, 'codex-report.md'), 'utf8'), 'secret text');
});
