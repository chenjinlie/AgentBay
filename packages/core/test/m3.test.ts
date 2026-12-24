import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  AgentBayLedger, antigravityPreviewBlockedReason, applyRenames, archiveItems, generateHandoffCard, previewTemplateRenames,
  scanAllTools, searchWorkspace, type SessionRecord,
} from '../dist/index.js';

const session: SessionRecord = {
  toolId: 'codex', sessionId: 'demo', nativeTitle: '修复搜索', canonicalTitle: '修复搜索',
  updatedAt: '2026-03-07T12:00:00', isLocalAlias: false, locked: false, projectIds: ['docs'],
};
const datedSession: SessionRecord = { ...session, createdAt: '2026-03-07T12:00:00' };

test('handoff includes canonical topic, project, decisions, todos and portable destinations', () => {
  const { card, markdown } = generateHandoffCard({
    session: { ...session, canonicalTitle: '索引' }, project: { projectId: 'docs', name: '文档' },
    summary: '已定位', decisions: ['重建'], todos: ['复测'],
    archivedEntries: [{
      ...session, projectId: 'docs', originalPath: 'note.md',
      archivedPath: path.join(os.homedir(), 'archive', 'note_v2.md'), sha256: 'abc', archivedAt: session.updatedAt,
    }],
  });
  assert.deepEqual(card.archivedFiles, [{ name: 'note.md', archivedPath: '~/archive/note_v2.md' }]);
  for (const value of ['索引', '文档', '已定位', '重建', '复测', '~/archive/note_v2.md', 'AgentBay MCP']) {
    assert.ok(markdown.includes(value));
  }
});

test('templates infer a type, strip boilerplate and allow partial or full overrides', () => {
  assert.equal(previewTemplateRenames([datedSession])[0].proposedTitle, '0307|修复|搜索');
  assert.equal(previewTemplateRenames([datedSession], {
    template: '{topic}-{type}', overrides: { demo: { type: '研究', topic: '性能' } },
  })[0].proposedTitle, '性能-研究');
  assert.equal(previewTemplateRenames([datedSession], {
    overrides: { demo: { customTitle: '自定义' } },
  })[0].proposedTitle, '自定义');
});

test('MMDD prefers message timestamps over created metadata, ignores updatedAt and stays on local calendar dates', () => {
  const base: SessionRecord = { ...session, sessionId: 'date', canonicalTitle: '日期', nativeTitle: '日期' };
  const first = '2026-01-02T03:04:05+00:00';
  const last = '2026-04-05T06:07:08+00:00';
  const created = '2026-07-08T09:10:11+00:00';
  const today = new Date().toISOString();
  const localMMDD = (value: string) => {
    const date = new Date(value);
    return [date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('');
  };
  const rows = previewTemplateRenames([
    { ...base, updatedAt: today, createdAt: created, lastMessageAt: last, firstMessageAt: first },
    { ...base, updatedAt: today, createdAt: created, lastMessageAt: last },
    { ...base, updatedAt: today, createdAt: created },
    { ...base, updatedAt: today },
  ]);
  assert.deepEqual(rows.map(r => r.dateSource), ['first-message', 'last-message', 'created-meta', 'unknown']);
  assert.deepEqual(rows.slice(0, 3).map(r => r.proposedTitle.slice(0, 4)),
    [localMMDD(first), localMMDD(last), localMMDD(created)]);
  assert.deepEqual(rows.map(r => r.needsConfirmation), [false, false, false, true]);
  assert.ok(rows[3].proposedTitle.startsWith('|'));
  assert.ok(!rows[3].proposedTitle.startsWith(today.slice(5, 7) + today.slice(8, 10)));

  const instant = '2026-03-07T23:30:00Z';
  const [converted] = previewTemplateRenames([{ ...base, sessionId: 'local', firstMessageAt: instant }]);
  assert.equal(converted.proposedTitle.slice(0, 4), localMMDD(instant));
});

test('preview ignores UUID placeholders and prefers canonical, native and then offline topics', () => {
  const id = '00000000-0000-0000-0000-000000000001';
  const row = { ...datedSession, sessionId: id, canonicalTitle: id, nativeTitle: id, suggestedTopic: '修复连接' };
  const titles = previewTemplateRenames([
    { ...row, canonicalTitle: '部署工具', nativeTitle: '分析速度' },
    { ...row, nativeTitle: '分析速度' }, row, { ...row, suggestedTopic: '' },
  ]).map(r => r.proposedTitle);
  assert.deepEqual(titles, ['0307|发布|部署工具', '0307|研究|速度', '0307|修复|连接', '']);
  assert.equal(previewTemplateRenames([row], { template: id })[0].proposedTitle, '');
});

test('preview reports real topic and formatted state without inventing placeholder topics', () => {
  const id = '00000000-0000-0000-0000-000000000001';
  const empty = { ...datedSession, sessionId: id, canonicalTitle: id, nativeTitle: id, suggestedTopic: '' };
  const blank = previewTemplateRenames([empty])[0];
  assert.equal(blank.proposedTitle, '');
  assert.equal(blank.hasRealTopic, false);
  assert.equal(blank.alreadyFormatted, false);
  assert.equal(previewTemplateRenames([empty], { template: '{MMDD}|{type}|{topic}' })[0].proposedTitle, '');

  const topicOverride = previewTemplateRenames([empty], { overrides: { [id]: { topic: '性能' } } })[0];
  assert.equal(topicOverride.hasRealTopic, true);
  assert.equal(topicOverride.proposedTitle, '0307|功能|性能');
  const titleOverride = previewTemplateRenames([empty], { overrides: { [id]: { customTitle: '自定义' } } })[0];
  assert.equal(titleOverride.hasRealTopic, true);
  assert.equal(titleOverride.proposedTitle, '自定义');

  const formatted = previewTemplateRenames([{
    ...empty, canonicalTitle: '0307|修复|搜索', suggestedTopic: '其他主题',
  }])[0];
  assert.equal(formatted.hasRealTopic, true);
  assert.equal(formatted.alreadyFormatted, true);
  assert.equal(formatted.proposedTitle, '0307|修复|搜索');
  const malformed = previewTemplateRenames([{ ...empty, canonicalTitle: '0307|修复|' }])[0];
  assert.equal(malformed.hasRealTopic, true);
  assert.equal(malformed.alreadyFormatted, false);
  const uuidOnly = previewTemplateRenames([{
    ...empty, canonicalTitle: id, nativeTitle: '修复搜索', suggestedTopic: '',
  }])[0];
  assert.equal(uuidOnly.hasRealTopic, true);
  assert.equal(uuidOnly.alreadyFormatted, false);
});

async function nativeFixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-native-'));
  const ledger = new AgentBayLedger(':memory:');
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  t.after(async () => {
    if (token !== undefined) process.env.ANTIGRAVITY_CSRF_TOKEN = token;
    ledger.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, ledger };
}

test('WorkBuddy sync updates title, custom_title and timestamp, and rejects missing sessions', async t => {
  const { root, ledger } = await nativeFixture(t);
  const request = { ...session, toolId: 'workbuddy' as const, newTitle: '更新标题' };
  const options = { toolRoots: { workbuddy: root } };
  assert.equal(previewTemplateRenames([request], options)[0].willNativeRename, false);
  const db = new DatabaseSync(path.join(root, 'workbuddy.db'));
  try {
    db.exec("CREATE TABLE sessions(id TEXT, title TEXT, custom_title TEXT, updated_at INTEGER); INSERT INTO sessions VALUES('demo', '旧标题', '', 0)");
    assert.equal(previewTemplateRenames([request], options)[0].willNativeRename, true);
    const result = await applyRenames([request, { ...request, sessionId: 'missing' }], ledger, options);
    assert.deepEqual([result.nativeRenamed, result.failed, result.localAliased], [1, 1, 0]);
    assert.equal(ledger.listSessionAliases().length, 1);
    const row = db.prepare('SELECT title, custom_title, updated_at FROM sessions').get()!;
    assert.equal(row.title, request.newTitle);
    assert.equal(row.custom_title, request.newTitle);
    assert.equal(Number(row.updated_at), 0);
    const calls: string[] = [];
    await applyRenames([request], ledger, {
      ...options, workbuddyRenameFn: async id => { calls.push(id); },
    });
    assert.deepEqual(calls, ['demo']);
  } finally { db.close(); }
});

test('Codex sync appends one timestamped JSON line per rename without truncating the index', async t => {
  const { root, ledger } = await nativeFixture(t);
  const file = path.join(root, 'session_index.jsonl');
  const options = { toolRoots: { codex: root } };
  assert.equal(previewTemplateRenames([session], options)[0].willNativeRename, true);
  const existing = JSON.stringify({ id: 'another' });
  await writeFile(file, existing);
  const titles = ['旧标题', '新"标题\n测试'];
  const result = await applyRenames(titles.map(newTitle => ({ ...session, newTitle })), ledger, options);
  assert.equal(result.nativeRenamed, 2);
  const lines = (await readFile(file, 'utf8')).split('\n');
  assert.equal(lines.shift(), existing);
  assert.equal(lines.pop(), '');
  assert.deepEqual(lines.map(line => {
    const record = JSON.parse(line);
    assert.equal(record.id, session.sessionId);
    assert.equal('updated_at' in record, false);
    return record.thread_name;
  }), titles);
});

test('offline Antigravity sync preserves annotation fields, escapes bytes and updates SQLite', async t => {
  const { root, ledger } = await nativeFixture(t);
  const request = { ...session, toolId: 'antigravity' as const, newTitle: '功"\\\n' };
  const options = { toolRoots: { antigravity: root } };
  const file = path.join(root, 'annotations', 'demo.pbtxt');
  assert.equal(previewTemplateRenames([request], options)[0].willNativeRename, true);
  assert.equal((await applyRenames([request], ledger, options)).nativeRenamed, 1);
  const field = 'title: "\\345\\212\\237\\"\\\\\\012"';
  assert.equal(await readFile(file, 'utf8'), field + '\n');
  await writeFile(file, 'pinned: true\r\ntitle: "old" # annotation\r\ncount: 3\r\n');
  const db = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  try {
    db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT); INSERT INTO conversation_summaries VALUES('demo', 'old')");
    assert.equal((await applyRenames([request], ledger, options)).nativeRenamed, 1);
    assert.equal(await readFile(file, 'utf8'), 'pinned: true\r\n' + field + ' # annotation\r\ncount: 3\r\n');
    assert.equal(db.prepare('SELECT title FROM conversation_summaries').get()?.title, request.newTitle);
    db.exec('DROP TABLE conversation_summaries');
    assert.equal((await applyRenames([{ ...request, newTitle: 'failed' }], ledger, options)).failed, 1);
    assert.ok((await readFile(file, 'utf8')).includes(field));
    assert.deepEqual(await readdir(path.dirname(file)), ['demo.pbtxt']);
  } finally { db.close(); }
});

test('Antigravity deferred commit failure restores existing annotations and removes new ones', async t => {
  const { root, ledger } = await nativeFixture(t);
  const dir = path.join(root, 'annotations');
  await mkdir(dir);
  const original = 'pinned: true\r\ntitle: "old"\r\n';
  await writeFile(path.join(dir, 'demo.pbtxt'), original);
  const db = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  try {
    // Both UPDATEs and savepoints succeed. The foreign key is checked only at COMMIT.
    db.exec("CREATE TABLE titles(value TEXT PRIMARY KEY); INSERT INTO titles VALUES('old');" +
      "CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT REFERENCES titles(value) DEFERRABLE INITIALLY DEFERRED);" +
      "INSERT INTO conversation_summaries VALUES('demo','old'),('second','old')");
    const request = { ...session, toolId: 'antigravity' as const, newTitle: 'new' };
    const result = await applyRenames([request, { ...request, sessionId: 'second' }], ledger,
      { toolRoots: { antigravity: root } });
    assert.equal(result.failed, 2);
    assert.match(result.results[0].error!, /FOREIGN KEY/i);
    assert.equal(await readFile(path.join(dir, 'demo.pbtxt'), 'utf8'), original);
    assert.deepEqual(await readdir(dir), ['demo.pbtxt']);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conversation_summaries WHERE title='old'").get()?.n, 2);
    assert.deepEqual(ledger.listSessionAliases(), []);
  } finally { db.close(); }
});

test('native rename rejects traversal and linked destinations', async t => {
  const { root, ledger } = await nativeFixture(t);
  const outside = path.join(root, 'outside');
  const linked = path.join(root, 'linked');
  await mkdir(outside);
  await symlink(outside, linked, 'junction');
  const request = { ...session, toolId: 'antigravity' as const, newTitle: 'title' };
  const result = await applyRenames([request, { ...request, sessionId: '../escape' },
    { ...request, toolId: 'codex' }], ledger, { toolRoots: { antigravity: linked, codex: linked } });
  assert.equal(result.failed, 3);
  assert.match(result.results[1].error!, /Invalid Antigravity session ID/);
  assert.deepEqual(await readdir(outside), []);
  assert.equal(ledger.listSessionAliases().length, 0);
});

test('bridges, per-tool alias keys, fallback and rename audit', async t => {
  const ledger = new AgentBayLedger(':memory:');
  t.after(() => ledger.close());
  const requests = (['antigravity', 'codex', 'workbuddy'] as const)
    .map(toolId => ({ ...session, toolId, newTitle: toolId }));
  const calls: string[] = [];
  const bridge = async (id: string, title: string) => { calls.push(id + ':' + title); };
  const native = await applyRenames(requests, ledger, { antigravityRenameFn: bridge, codexRenameFn: bridge });
  assert.deepEqual(calls, ['demo:antigravity', 'demo:codex']);
  assert.deepEqual([native.nativeRenamed, native.localAliased, native.failed], [2, 1, 0]);
  assert.equal(ledger.getSessionAlias('codex', 'demo')?.isLocalAlias, false);
  assert.equal(ledger.getSessionAlias('workbuddy', 'demo')?.isLocalAlias, true);
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  try {
    const local = await applyRenames(requests, ledger);
    assert.equal(local.localAliased, 3);
    assert.equal(ledger.listSessionAliases().filter(a => a.isLocalAlias).length, 3);
    assert.equal(ledger.listLedgerEntries().filter(e => e.opType === 'rename').length, 6);
  } finally {
    if (token !== undefined) process.env.ANTIGRAVITY_CSRF_TOKEN = token;
  }
});

test('rescans retain both titles and compare source against the newest copy', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-m3-'));
  const ledger = new AgentBayLedger(path.join(homeDir, 'ledger.sqlite'));
  t.after(async () => {
    ledger.close();
    await rm(homeDir, { recursive: true, force: true });
  });
  const folder = path.join(homeDir, '.codex', 'sessions', 'demo');
  const source = path.join(folder, 'meta.json');
  await mkdir(folder, { recursive: true });
  const update = (version: number) => writeFile(source, JSON.stringify({ title: session.nativeTitle, version }));
  await update(1);
  const scan = () => scanAllTools({ homeDir, ledger });
  await applyRenames([{ ...session, newTitle: '本地主题' }], ledger);
  const snapshot = await scan();
  for (const query of ['本地主题', '修复搜索']) {
    assert.equal(searchWorkspace(snapshot, query).sessions[0].sessionId, 'demo');
  }
  const archive = () => archiveItems({
    itemIds: [snapshot.items.find(i => i.path === source)!.itemId],
    targetDir: path.join(homeDir, 'archive'), projectId: 'docs',
  }, snapshot.registry, ledger, { allowedRoots: snapshot.allowedRoots, allowedArchiveRoots: [homeDir] });
  const stale = async () => (await scan()).items.find(i => i.path === source)!.staleArchive;
  assert.equal((await archive()).archivedCount, 1);
  assert.ok(!await stale());
  await update(2);
  assert.equal(await stale(), true);
  assert.equal((await archive()).archivedCount, 1);
  assert.ok(!await stale());
});

test('native renames keep the original title searchable and yield to later external renames', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-m3-native-'));
  const ledger = new AgentBayLedger(path.join(homeDir, 'ledger.sqlite'));
  t.after(async () => {
    ledger.close();
    await rm(homeDir, { recursive: true, force: true });
  });
  const folder = path.join(homeDir, '.codex', 'sessions', 'demo');
  const source = path.join(folder, 'meta.json');
  await mkdir(folder, { recursive: true });
  await writeFile(source, JSON.stringify({ title: session.nativeTitle }));
  await applyRenames([{ ...session, newTitle: '人工自定义名称' }], ledger, {
    codexRenameFn: async (_id, title) => { await writeFile(source, JSON.stringify({ title })); },
  });
  const snapshot = await scanAllTools({ homeDir, ledger });
  const scanned = snapshot.sessions.find(s => s.sessionId === 'demo')!;
  assert.equal(scanned.canonicalTitle, '人工自定义名称');
  assert.equal(scanned.nativeTitle, session.nativeTitle);
  assert.equal(scanned.titleConfirmed, true);
  assert.equal(scanned.isLocalAlias, false);
  assert.equal(searchWorkspace(snapshot, session.nativeTitle).sessions[0].sessionId, 'demo');
  const [preview] = previewTemplateRenames([{...scanned, createdAt:session.updatedAt}]);
  assert.equal(preview.titleConfirmed, true);
  assert.equal(preview.alreadyFormatted, true);
  assert.equal(preview.proposedTitle, '0307|功能|人工自定义名称');

  await writeFile(source, JSON.stringify({ title: session.nativeTitle }));
  const external = await scanAllTools({ homeDir, ledger });
  const renamed = external.sessions.find(s => s.sessionId === 'demo')!;
  assert.equal(renamed.canonicalTitle, session.nativeTitle);
  assert.equal(renamed.nativeTitle, session.nativeTitle);
  assert.ok(!renamed.titleConfirmed);
});

test('Antigravity environment bridge acknowledgement without readback is unverified', async t => {
  const ledger = new AgentBayLedger(':memory:');
  const env = { ...process.env };
  t.after(() => {
    ledger.close();
    for (const key of ['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN']) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:12345';
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'fixture';
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const request = { ...session, toolId: 'antigravity' as const, newTitle: '新标题' };
  assert.equal(previewTemplateRenames([request])[0].willNativeRename, true);
  const result = await applyRenames([request], ledger);
  assert.equal(result.nativeRenamed, 0);
  assert.equal(result.unverified, 1);
  const [url, init] = mock.mock.calls[0].arguments;
  assert.equal(url, 'http://localhost:12345/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations');
  assert.equal(init.method, 'POST');
  assert.equal(new Headers(init.headers).get('X-Codeium-Csrf-Token'), 'fixture');
  assert.deepEqual(JSON.parse(init.body), { cascadeIds: ['demo'], annotations: { title: '新标题' }, mergeAnnotations: true });
  mock.mock.mockImplementation(async () => new Response('<html>fallback</html>'));
  assert.equal((await applyRenames([{ ...request, newTitle: '失败' }], ledger)).failed, 1);
  mock.mock.mockImplementation(async () => new Response(null, { status: 403 }));
  assert.equal((await applyRenames([{ ...request, newTitle: '失败' }], ledger)).failed, 1);
  assert.ok(!ledger.getSessionAlias('antigravity', 'demo'));
});

test('Codex updates current state, preserves prompts and excludes missing threads from JSONL', async t => {
  const { root, ledger } = await nativeFixture(t);
  const db = new DatabaseSync(path.join(root, 'state_5.sqlite'));
  try {
    db.exec("CREATE TABLE threads(id PRIMARY KEY, name, title); INSERT INTO threads VALUES ('demo','old','old'),('other',NULL,'prompt')");
    const result = await applyRenames(['demo', 'other', 'missing'].map(sessionId =>
      ({ ...session, sessionId, newTitle: '新标题' })), ledger, { toolRoots: { codex: root } });
    assert.equal(result.nativeRenamed, 2);
    assert.equal(result.failed, 1);
    assert.deepEqual(db.prepare('SELECT name,title FROM threads ORDER BY id').all().map(r => [r.name,r.title]),
      [['新标题','新标题'],['新标题','prompt']]);
    assert.doesNotMatch(await readFile(path.join(root, 'session_index.jsonl'), 'utf8'), /missing/);
  } finally { db.close(); }
});

test('Codex rolls back the appended index if the state database cannot commit', async t => {
  const { root, ledger } = await nativeFixture(t);
  const db = new DatabaseSync(path.join(root, 'state_5.sqlite'));
  try {
    db.exec("CREATE TABLE allowed(title PRIMARY KEY); INSERT INTO allowed VALUES ('old');" +
      "CREATE TABLE threads(id PRIMARY KEY, title REFERENCES allowed(title) DEFERRABLE INITIALLY DEFERRED);" +
      "INSERT INTO threads VALUES ('demo','old')");
    const file = path.join(root, 'session_index.jsonl');
    await writeFile(file, 'original');
    const result = await applyRenames([{ ...session, newTitle: 'invalid' }], ledger, { toolRoots: { codex: root } });
    assert.equal(result.failed, 1);
    assert.equal(db.prepare('SELECT title FROM threads').get()?.title, 'old');
    assert.equal(await readFile(file, 'utf8'), 'original');
  } finally { db.close(); }
});

test('modern Antigravity requires a running native service instead of reporting offline success', async t => {
  const { root, ledger } = await nativeFixture(t);
  const db = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries(conversation_id, title, raw_summary)');
  db.close();
  const result = await applyRenames([{ ...session, toolId: 'antigravity', newTitle: 'test' }], ledger,
    { toolRoots: { antigravity: root } });
  assert.equal(result.failed, 1);
  assert.equal(result.results[0].error, 'Antigravity service required');
  assert.deepEqual(await readdir(path.join(root, 'annotations')), []);
});

test('Antigravity preview precheck is read-only and reports modern raw_summary only when no bridge is available', async t => {
  const env = { ...process.env };
  const { root, ledger } = await nativeFixture(t);
  t.after(() => {
    for (const key of ['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN']) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  const request = { ...session, toolId: 'antigravity' as const, newTitle: '新标题' };
  const options = { toolRoots: { antigravity: root } };
  const dbPath = path.join(root, 'conversation_summaries.db');
  let db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id, title)');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('demo', '旧标题');
  } finally { db.close(); }
  assert.equal(await antigravityPreviewBlockedReason(options), undefined);
  assert.equal(previewTemplateRenames([request], options)[0].willNativeRename, true);

  db = new DatabaseSync(dbPath);
  try { db.exec('ALTER TABLE conversation_summaries ADD COLUMN raw_summary TEXT'); }
  finally { db.close(); }
  const before = await readFile(dbPath);
  assert.equal(await antigravityPreviewBlockedReason(options), '请打开反重力等待连接后重试');
  assert.deepEqual(await readFile(dbPath), before);
  assert.deepEqual((await readdir(root)).filter(name => name.includes('conversation_summaries')),
    ['conversation_summaries.db']);
  assert.deepEqual(await readdir(path.join(root, 'annotations')).catch(() => []), []);
  assert.equal(await antigravityPreviewBlockedReason({
    ...options, antigravityRenameFn: async () => {},
  }), undefined);
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:12345';
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'fixture';
  assert.equal(await antigravityPreviewBlockedReason(options), undefined);
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;

  // The advisory preview precheck never relaxes the existing write validation.
  const result = await applyRenames([request], ledger, options);
  assert.equal(result.failed, 1);
  assert.equal(result.results[0].error, 'Antigravity service required');
  db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get('demo')?.title, '旧标题');
  } finally { db.close(); }
});
