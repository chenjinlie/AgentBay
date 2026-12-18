import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { portablePath } from '@agentbay/core';
import { createServer } from '../dist/server.js';

const token = 'phase2-api-token';
const headers = { host: '127.0.0.1:4318', 'x-agentbay-token': token };

async function isolatedHome(t: test.TestContext, prefix: string) {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), prefix));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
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
  return { homeDir, rulesDir, rootOverrides };
}

test('session responses expose originalTitles and search still finds the original title after a native rename', async t => {
  const { homeDir, rootOverrides } = await isolatedHome(t, 'agentbay-phase2-titles-');
  const calls: string[][] = [];
  const sessionsDir = path.join(rootOverrides.codex, 'sessions');
  const { app } = createServer({
    token, homeDir, rootOverrides, ledgerDbPath: ':memory:',
    codexRenameFn: async (id, title) => {
      calls.push([id, title]);
      // The injected bridge stands in for Codex rewriting its own native title.
      await writeFile(path.join(sessionsDir, id + '.jsonl'), JSON.stringify({ title }));
    },
  });
  t.after(() => app.close());
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(path.join(sessionsDir, 'original-demo.jsonl'), JSON.stringify({ title: '原始标题 Alpha' }));
  const post = async (url: string, payload: Record<string, unknown>, status = 200) => {
    const response = await app.inject({ method: 'POST', url, headers, payload });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };
  const get = async (url: string, status = 200) => {
    const response = await app.inject({ method: 'GET', url, headers });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };

  const before = await post('/api/scan', {});
  assert.equal(before.sessions.length, 1);
  assert.deepEqual(before.sessions[0].originalTitles, []);
  const [preview] = await post('/api/rename/preview', {
    sessionIds: [before.sessions[0].sessionId], overrides: { 'original-demo': { customTitle: '新的标题 Beta' } },
  });
  assert.equal(preview.willNativeRename, true);
  const applied = await post('/api/rename/apply', { items: [{ sessionId: preview.sessionId, newTitle: preview.proposedTitle }] });
  assert.equal(applied.nativeRenamed, 1);
  assert.deepEqual(calls, [['original-demo', '新的标题 Beta']]);

  const rescanned = await post('/api/scan', {});
  assert.equal(rescanned.sessions.length, 1);
  assert.equal(rescanned.sessions[0].canonicalTitle, '新的标题 Beta');
  assert.equal(rescanned.sessions[0].nativeTitle, '原始标题 Alpha');
  assert.deepEqual(rescanned.sessions[0].originalTitles, ['原始标题 Alpha']);
  for (const q of ['原始标题', 'Alpha']) {
    const found = await get('/api/search?q=' + encodeURIComponent(q));
    assert.equal(found.sessions.length, 1, q);
    assert.equal(found.sessions[0].sessionId, preview.sessionId);
    assert.deepEqual(found.sessions[0].originalTitles, ['原始标题 Alpha']);
  }
  const current = await get('/api/search?q=' + encodeURIComponent('新的标题'));
  assert.equal(current.sessions.length, 1);
  assert.deepEqual(current.sessions[0].originalTitles, ['原始标题 Alpha']);
  assert.equal((await app.inject({ method: 'POST', url: '/api/scan', payload: {} })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/search?q=Alpha' })).statusCode, 403);
});

async function materialProject(t: test.TestContext) {
  const isolated = await isolatedHome(t, 'agentbay-phase2-material-');
  const { homeDir, rulesDir, rootOverrides } = isolated;
  const workRoot = rootOverrides.workbuddy;
  const source = path.join(workRoot, 'workspace', 'demo', 'sessions',
    '3f2a0c4e-1b7d-4a52-9c8e-2d5f6a7b8c9d', 'report.md');
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, '# 项目报告\n\n原始正文 old body\n');
  const { app } = createServer({
    token, homeDir, rulesDir, rootOverrides, allowedArchiveRoots: [homeDir], ledgerDbPath: ':memory:',
  });
  t.after(() => app.close());
  const api = async (url: string, payload?: Record<string, unknown>, status = 200) => {
    const response = await app.inject({
      url: url.startsWith('/api/') ? url : '/api/' + url,
      method: payload === undefined ? 'GET' : 'POST', headers, payload,
    });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };
  const request = (url: string, payload: Record<string, unknown>, requestHeaders: Record<string, string> = headers) =>
    app.inject({ method: 'POST', url: url.startsWith('/api/') ? url : '/api/' + url, headers: requestHeaders, payload });
  return { ...isolated, app, api, request, source };
}

test('project versions, compare and handoff work on selected materials and reject missing, cross-project or changed files', async t => {
  const { homeDir, api, request, app, source } = await materialProject(t);
  const first = await api('scan', {});
  assert.equal(first.projects.length, 1);
  const { projectId } = first.projects[0];
  const report = first.items.find((item: any) => item.displayPath.endsWith('report.md'));
  assert.ok(report, JSON.stringify(first.items));
  const oldTarget = path.join(homeDir, 'old-archive');
  await mkdir(oldTarget);
  await api('projects/' + projectId + '/target', { archiveTargetDir: oldTarget });
  const archived = await api('archive', { projectId, itemIds: [report.itemId] });
  assert.equal(archived.archivedCount, 1);
  assert.equal(await readFile(source, 'utf8'), '# 项目报告\n\n原始正文 old body\n');
  assert.equal(await readFile(path.join(oldTarget, 'report.md'), 'utf8'), '# 项目报告\n\n原始正文 old body\n');

  const originalText = '# 项目报告\n\n原始正文 old body\n';
  const revisedText = '# 项目报告\n\n修订正文 revised body\n补充一行\n';
  await writeFile(source, revisedText);
  const second = await api('scan', {});
  assert.equal(second.items.find((item: any) => item.displayPath.endsWith('report.md')).staleArchive, true);
  const versions = await api('projects/' + projectId + '/versions');
  assert.equal(versions.files.length, 2, JSON.stringify(versions));
  const oldVersion = versions.files.find((file: any) => file.kind === 'archive');
  const currentVersion = versions.files.find((file: any) => file.kind === 'source');
  assert.ok(oldVersion && currentVersion);
  assert.equal(oldVersion.name, 'report.md');
  assert.equal(oldVersion.sha256.length, 64);
  assert.equal(oldVersion.toolId, 'workbuddy');
  assert.equal(currentVersion.name, 'report.md');
  assert.equal(currentVersion.sha256, '');
  assert.notEqual(oldVersion.id, currentVersion.id);

  const comparison = await api('projects/' + projectId + '/compare', { ids: [oldVersion.id, currentVersion.id] });
  assert.ok(Array.isArray(comparison.lines));
  assert.ok(comparison.lines.some((line: any) => line.type === 'remove' && line.text === '原始正文 old body'));
  assert.ok(comparison.lines.some((line: any) => line.type === 'add' && line.text === '修订正文 revised body'));
  assert.ok(comparison.lines.some((line: any) => line.type === 'add' && line.text === '补充一行'));
  assert.ok(comparison.lines.some((line: any) => line.type === 'same' && line.text === '# 项目报告'));

  const handoff = await api('projects/' + projectId + '/handoff', {
    ids: [oldVersion.id, currentVersion.id], sessionIds: [], goal: '完成交接', constraints: '仅限本地',
    summary: '两份报告', decisions: '保留旧版', todos: '- 复核新版',
  });
  assert.equal(handoff.packet.schema, 'agentbay.packet/v1');
  assert.equal(handoff.packet.project, first.projects[0].name);
  assert.equal(handoff.packet.policy.deterministic, true);
  assert.equal(handoff.packet.policy.readsDisk, false);
  assert.equal(handoff.packet.policy.autoSelectCurrentVersion, false);
  assert.equal(handoff.packet.generatedAt, null);
  assert.deepEqual(handoff.packet.files.map((file: any) => file.kind).sort(), ['archive', 'source']);
  const evidence = handoff.packet.evidence.files.find((file: any) => file.kind === undefined || file.name === 'report.md');
  assert.ok(evidence);
  assert.equal(evidence.sha256.length, 64);
  assert.equal(handoff.packet.notes.goal[0], '完成交接');
  assert.deepEqual(handoff.packet.notes.decisions, ['保留旧版']);
  assert.match(handoff.markdown, /完成交接/);
  assert.match(handoff.markdown, /复核新版/);
  assert.ok(!handoff.markdown.includes(homeDir), '交接文档不应泄露本机临时目录');

  // Authentication is checked before any version operation.
  assert.equal((await request('/api/projects/' + projectId + '/compare', { ids: [oldVersion.id, currentVersion.id] }, {})).statusCode, 403);
  assert.equal((await request('/api/projects/' + projectId + '/handoff', { ids: [oldVersion.id], sessionIds: [] }, {})).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/projects/' + projectId + '/versions', headers: {} })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/projects/' + projectId + '/versions', headers: { host: headers.host, 'x-agentbay-token': 'wrong' } })).statusCode, 401);

  // Register an unrelated project so the tests exercise a real cross-project selection.
  const otherDir = path.join(homeDir, 'other-notes');
  await mkdir(otherDir);
  await writeFile(path.join(otherDir, 'other.md'), 'unrelated');
  await api('scan-dirs', { dirPath: otherDir });
  const withOther = await api('scan', {});
  const other = withOther.projects.find((project: any) => project.projectId !== projectId);
  assert.ok(other);
  for (const [op, payload] of [
    ['compare', { ids: [oldVersion.id, currentVersion.id] }],
    ['handoff', { ids: [oldVersion.id, currentVersion.id], sessionIds: [] }],
  ] as const) {
    await api('projects/' + other.projectId + '/' + op, payload, 409);
    await api('projects/' + projectId + '/' + op,
      op === 'compare' ? { ids: [oldVersion.id, 'unknown-version'] } : { ...payload, ids: [oldVersion.id, 'unknown-version'] }, 409);
  }
  await api('projects/missing-project/versions', undefined, 409);
  await api('projects/' + projectId + '/compare', { ids: [oldVersion.id] }, 400);
  await api('projects/' + projectId + '/handoff', { ids: [oldVersion.id] }, 400);
  await api('projects/' + projectId + '/handoff', { ids: [oldVersion.id], sessionIds: ['not-a-session'] }, 409);

  // A post-scan change invalidates both source selections without touching either report.
  await writeFile(source, revisedText + '扫描后又变化\n');
  await api('projects/' + projectId + '/compare', { ids: [oldVersion.id, currentVersion.id] }, 409);
  await api('projects/' + projectId + '/handoff', { ids: [oldVersion.id, currentVersion.id], sessionIds: [] }, 409);
  assert.equal(await readFile(source, 'utf8'), revisedText + '扫描后又变化\n');
  assert.equal(await readFile(path.join(oldTarget, 'report.md'), 'utf8'), originalText);

  // Scanning again yields fresh IDs and the same selection can be compared and handed off.
  await api('scan', {});
  const refreshed = await api('projects/' + projectId + '/versions');
  const freshCurrent = refreshed.files.find((file: any) => file.kind === 'source');
  assert.notEqual(freshCurrent.id, currentVersion.id);
  const again = await api('projects/' + projectId + '/compare', { ids: [oldVersion.id, freshCurrent.id] });
  assert.ok(again.lines.some((line: any) => line.type === 'add' && line.text === '扫描后又变化'));
  const freshHandoff = await api('projects/' + projectId + '/handoff', { ids: [freshCurrent.id], sessionIds: [] });
  assert.equal(freshHandoff.packet.files.length, 1);
  assert.equal(freshHandoff.packet.files[0].kind, 'source');
});

test('relocate copies, locates from a moved tree and undoes while preserving both locations and refusing missing or conflicting files', async t => {
  const { homeDir, api, app, source } = await materialProject(t);
  const originalText = await readFile(source, 'utf8');
  const snapshot = await api('scan', {});
  const { projectId } = snapshot.projects[0];
  const report = snapshot.items.find((item: any) => item.displayPath.endsWith('report.md'));
  const from = path.join(homeDir, 'archive-a');
  const copiedTo = path.join(homeDir, 'archive-b');
  const locatedAt = path.join(homeDir, 'archive-c');
  await mkdir(from);
  await api('projects/' + projectId + '/target', { archiveTargetDir: from });
  assert.equal((await api('archive', { projectId, itemIds: [report.itemId] })).archivedCount, 1);
  const oldFile = path.join(from, 'report.md');
  assert.equal(await readFile(oldFile, 'utf8'), originalText);
  assert.equal((await api('projects/' + projectId + '/relocate')).undo, null);

  // Copy refuses an existing destination without overwriting or deleting the old archive.
  await mkdir(copiedTo);
  const existing = path.join(copiedTo, 'report.md');
  await writeFile(existing, 'pre-existing destination');
  const conflictPreview = await api('projects/' + projectId + '/relocate', {
    action: 'preview', mode: 'copy', from, to: copiedTo,
  });
  assert.equal(conflictPreview.mode, 'copy');
  assert.equal(conflictPreview.stats.conflict, 1);
  assert.equal(conflictPreview.canApply, false);
  assert.equal(conflictPreview.token, undefined);
  assert.equal((await api('projects/' + projectId + '/relocate', { action: 'apply', token: '0'.repeat(48) }, 409)).error.length > 0, true);
  assert.equal(await readFile(existing, 'utf8'), 'pre-existing destination');
  assert.equal(await readFile(oldFile, 'utf8'), originalText);

  // Copy also refuses a missing or modified old archive.
  const backup = path.join(homeDir, 'old-report-backup.md');
  await rename(oldFile, backup);
  const missingPreview = await api('projects/' + projectId + '/relocate', {
    action: 'preview', mode: 'copy', from, to: copiedTo,
  });
  assert.equal(missingPreview.stats.missing, 1);
  assert.equal(missingPreview.canApply, false);
  assert.equal(missingPreview.token, undefined);
  assert.equal(await readFile(backup, 'utf8'), originalText);
  await rename(backup, oldFile);
  await writeFile(oldFile, 'tampered old archive');
  const changedPreview = await api('projects/' + projectId + '/relocate', {
    action: 'preview', mode: 'copy', from, to: copiedTo,
  });
  assert.equal(changedPreview.stats.conflict, 1);
  assert.equal(changedPreview.canApply, false);
  assert.equal(changedPreview.token, undefined);
  await writeFile(oldFile, originalText);
  await rm(existing);

  const copyPreview = await api('projects/' + projectId + '/relocate', {
    action: 'preview', mode: 'copy', from, to: copiedTo,
  });
  assert.equal(copyPreview.stats.copy, 1);
  assert.equal(copyPreview.stats.missing, 0);
  assert.equal(copyPreview.stats.conflict, 0);
  assert.equal(copyPreview.canApply, true);
  const copyToken = copyPreview.token;
  assert.match(copyToken, /^[a-f0-9]{48}$/);
  // A target change after preview invalidates the confirmation instead of partially applying it.
  await writeFile(path.join(copiedTo, 'report.md'), 'arrived after preview');
  const staleCopy = await api('projects/' + projectId + '/relocate', { action: 'apply', token: copyToken }, 409);
  assert.match(staleCopy.error, /状态已变化/);
  assert.equal(await readFile(oldFile, 'utf8'), originalText);
  assert.equal(await readFile(path.join(copiedTo, 'report.md'), 'utf8'), 'arrived after preview');
  await rm(path.join(copiedTo, 'report.md'));

  const copiedPlan = await api('projects/' + projectId + '/relocate', {
    action: 'preview', mode: 'copy', from, to: copiedTo,
  });
  const copied = await api('projects/' + projectId + '/relocate', { action: 'apply', token: copiedPlan.token });
  assert.equal(copied.ok, true);
  assert.equal(copied.mode, 'copy');
  assert.equal(copied.copied, 1);
  assert.equal(copied.moved, 1);
  assert.deepEqual(copied.undo, { from, to: copiedTo });
  assert.equal(await readFile(oldFile, 'utf8'), originalText);
  assert.equal(await readFile(path.join(copiedTo, 'report.md'), 'utf8'), originalText);
  assert.deepEqual((await api('projects/' + projectId + '/relocate')).undo, { from, to: copiedTo });
  await api('projects/' + projectId + '/relocate', { action: 'apply', token: copiedPlan.token }, 409);
  const afterCopy = await api('scan', {});
  assert.equal(afterCopy.items.find((item: any) => item.displayPath.endsWith('report.md')).staleArchive, undefined);
  const newTarget = afterCopy.projects.find((project: any) => project.projectId === projectId).archiveTargetDir;
  assert.equal(newTarget, portablePath(copiedTo));

  // Locate expects the manually moved tree at the destination. Missing and conflicting destinations are refused.
  await mkdir(locatedAt);
  const locatedFile = path.join(locatedAt, 'report.md');
  const missingLocate = await api('projects/' + projectId + '/relocate', {
    action: 'preview', mode: 'locate', from: copiedTo, to: locatedAt,
  });
  assert.equal(missingLocate.stats.missing, 1);
  assert.equal(missingLocate.canApply, false);
  assert.equal(missingLocate.token, undefined);
  await writeFile(locatedFile, 'wrong destination content');
  const conflictLocate = await api('projects/' + projectId + '/relocate', {
    action: 'preview', mode: 'locate', from: copiedTo, to: locatedAt,
  });
  assert.equal(conflictLocate.stats.conflict, 1);
  assert.equal(conflictLocate.canApply, false);
  assert.equal(conflictLocate.token, undefined);
  assert.equal(await readFile(path.join(copiedTo, 'report.md'), 'utf8'), originalText);
  assert.deepEqual((await api('projects/' + projectId + '/relocate')).undo, { from, to: copiedTo });

  await writeFile(locatedFile, originalText);
  const locatePlan = await api('projects/' + projectId + '/relocate', {
    action: 'preview', mode: 'locate', from: copiedTo, to: locatedAt,
  });
  assert.equal(locatePlan.stats.match, 1);
  assert.equal(locatePlan.canApply, true);
  assert.match(locatePlan.token, /^[a-f0-9]{48}$/);
  await writeFile(locatedFile, 'changed after locate preview');
  const staleLocate = await api('projects/' + projectId + '/relocate', { action: 'apply', token: locatePlan.token }, 409);
  assert.match(staleLocate.error, /文件已变化/);
  assert.deepEqual((await api('projects/' + projectId + '/relocate')).undo, { from, to: copiedTo });
  assert.equal(await readFile(path.join(copiedTo, 'report.md'), 'utf8'), originalText);
  await writeFile(locatedFile, originalText);

  const locateReady = await api('projects/' + projectId + '/relocate', {
    action: 'preview', mode: 'locate', from: copiedTo, to: locatedAt,
  });
  const located = await api('projects/' + projectId + '/relocate', { action: 'apply', token: locateReady.token });
  assert.equal(located.ok, true);
  assert.equal(located.mode, 'locate');
  assert.equal(located.copied, 0);
  assert.equal(located.moved, 1);
  assert.deepEqual(located.undo, { from: copiedTo, to: locatedAt });
  assert.equal(await readFile(path.join(copiedTo, 'report.md'), 'utf8'), originalText);
  assert.equal(await readFile(locatedFile, 'utf8'), originalText);
  const afterLocate = await api('scan', {});
  assert.equal(afterLocate.projects.find((project: any) => project.projectId === projectId).archiveTargetDir, portablePath(locatedAt));

  // Undo is atomic: a missing mapped-back file leaves the latest mapping in place.
  const retainedCopy = path.join(copiedTo, 'report.md');
  const undoBackup = path.join(homeDir, 'mapped-back-backup.md');
  await rename(retainedCopy, undoBackup);
  const refusedUndo = await api('projects/' + projectId + '/relocate', { action: 'undo' }, 409);
  assert.match(refusedUndo.error, /未删除任何文件/);
  assert.deepEqual((await api('projects/' + projectId + '/relocate')).undo, { from: copiedTo, to: locatedAt });
  assert.equal(await readFile(undoBackup, 'utf8'), originalText);
  assert.equal(await readFile(locatedFile, 'utf8'), originalText);
  await rename(undoBackup, retainedCopy);

  const undone = await api('projects/' + projectId + '/relocate', { action: 'undo' });
  assert.equal(undone.ok, true);
  assert.equal(undone.restored, portablePath(copiedTo));
  assert.equal(undone.retained, portablePath(locatedAt));
  assert.deepEqual(undone.undo, { from, to: copiedTo });
  assert.deepEqual((await api('projects/' + projectId + '/relocate')).undo, { from, to: copiedTo });
  assert.equal(await readFile(retainedCopy, 'utf8'), originalText);
  assert.equal(await readFile(locatedFile, 'utf8'), originalText);
  assert.equal(await readFile(oldFile, 'utf8'), originalText);

  // The earlier copy is a separate undo entry; undoing it returns to the first target.
  const undoneCopy = await api('projects/' + projectId + '/relocate', { action: 'undo' });
  assert.equal(undoneCopy.ok, true);
  assert.equal(undoneCopy.restored, portablePath(from));
  assert.equal(undoneCopy.retained, portablePath(copiedTo));
  assert.equal(undoneCopy.undo, null);
  assert.deepEqual((await api('projects/' + projectId + '/relocate')).undo, null);
  assert.equal(await readFile(oldFile, 'utf8'), originalText);
  assert.equal(await readFile(retainedCopy, 'utf8'), originalText);
  assert.equal(await readFile(locatedFile, 'utf8'), originalText);
  await api('projects/' + projectId + '/relocate', { action: 'undo' }, 409);
  const afterUndo = await api('scan', {});
  assert.equal(afterUndo.projects.find((project: any) => project.projectId === projectId).archiveTargetDir, portablePath(from));
  assert.equal((await app.inject({ method: 'POST', url: '/api/projects/' + projectId + '/relocate', payload: { action: 'undo' } })).statusCode, 403);
});

test('cleanup reports measured volume deltas instead of treating file sizes as reclaimed disk space', async t => {
  const { homeDir, rulesDir, rootOverrides } = await isolatedHome(t, 'agentbay-phase2-disk-');
  const notes = path.join(rootOverrides.codex, 'cache');
  await mkdir(notes, { recursive: true });
  const source = path.join(notes, 'large-notes.bin');
  const content = Buffer.alloc(128 * 1024, 0x5a);
  await writeFile(source, content);
  const recycled: string[] = [];
  // Simulated trash deliberately keeps the file on disk. Its logical size is
  // still counted as trashed, while the measured volume must not claim it was freed.
  const { app } = createServer({
    token, homeDir, rulesDir, rootOverrides, ledgerDbPath: ':memory:',
    trashFn: async paths => { recycled.push(...paths); },
  });
  t.after(() => app.close());
  const api = async (url: string, payload?: Record<string, unknown>, status = 200) => {
    const response = await app.inject({
      url: url.startsWith('/api/') ? url : '/api/' + url,
      method: payload === undefined ? 'GET' : 'POST', headers, payload,
    });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };
  const scan = await api('scan', {});
  const item = scan.items.find((entry: any) => entry.displayPath.endsWith('large-notes.bin'));
  assert.ok(item);
  const plan = await api('dry-run', { itemIds: [item.itemId], allowConfirmItems: true });
  assert.equal(plan.items[0].action, 'trash_clean');
  const result = await api('clean', { planId: plan.planId });
  assert.equal(result.trashedBytes, content.length);
  assert.deepEqual(recycled, [source]);
  assert.equal(result.diskUnknown, false);
  assert.equal(result.actualFreedBytes, result.diskDelta.totalChange);
  assert.equal(result.diskDelta.unknown, false);
  assert.equal(result.diskDelta.knownChange, result.actualFreedBytes);
  // The measured delta may include unrelated activity on the shared temp volume,
  // but it is the volume measurement rather than the simulated file's size.
  assert.notEqual(result.actualFreedBytes, result.trashedBytes);
  assert.equal(result.diskRecords.length, 1);
  const [record] = result.diskRecords;
  assert.equal(record.operation, 'recycle');
  assert.deepEqual(record.paths, [portablePath(source)]);
  assert.equal(record.actualFreedBytes, record.delta.totalChange);
  assert.equal(record.unknown, false);
  assert.ok(record.delta.volumes.length >= 1);
  for (const volume of record.delta.volumes) {
    assert.equal(volume.unknown, false);
    assert.equal(volume.before !== null && volume.after !== null, true);
    assert.equal(volume.change, volume.after - volume.before);
  }
  assert.equal(record.delta.totalChange, record.delta.volumes.reduce((sum: number, volume: any) => sum + volume.change, 0));
  assert.equal(await readFile(source).then(file => file.equals(content)), true, 'simulated trash left the source intact');
  const overview = await api('overview');
  assert.equal(overview.trashedBytes, content.length);
  assert.equal(overview.actualFreedBytes, result.actualFreedBytes);
});
