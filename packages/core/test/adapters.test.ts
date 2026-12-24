import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { AgentBayLedger, archiveItems, classifyProjectOutput, assertPathWithinAllowedRoots, scanAllTools } from '../dist/index.js';

async function fixture(t: TestContext) {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-adapters-'));
  const ledger = new AgentBayLedger(':memory:');
  t.after(async () => {
    ledger.close();
    await rm(homeDir, { recursive: true, force: true });
  });
  const rootOverrides = {
    antigravity: path.join(homeDir, 'ag'), codex: path.join(homeDir, 'cx'), workbuddy: path.join(homeDir, 'wb'),
  };
  for (const root of Object.values(rootOverrides)) await mkdir(root);
  async function add(relative: string, text = '') {
    const file = path.join(homeDir, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    return file;
  }
  function db(relative: string, sql: string) {
    const database = new DatabaseSync(path.join(homeDir, relative));
    try { database.exec(sql); } finally { database.close(); }
  }
  const scan = () => scanAllTools({ homeDir, rootOverrides, ledger, allowedArchiveRoots: [homeDir] });
  return { homeDir, rootOverrides, ledger, add, db, scan };
}

test('read-only references stay under review; shared file retains multiple sessions and tools after rebuild', async t => {
  const {homeDir, ledger, add, scan} = await fixture(t);
  const source = await add('project/report.md', 'final');
  const ref = await add('project/ref.md', 'reference');
  for (const [id, sourceTool] of [['a','Write'], ['b','Edit'], ['c','Read']]) {
    await add('wb/artifact-index/'+id+'.json', JSON.stringify({artifacts:[
      {uri:pathToFileURL(source).href, _meta:{sourceTool}},
      {uri:pathToFileURL(ref).href, _meta:{sourceTool:'ReadFile'}},
    ]}));
  }
  const {items, registry, allowedRoots} = await scan();
  const doc = items.find(i => i.path === source)!;
  assert.equal(classifyProjectOutput(items.find(i => i.path === ref)!).kind,'review');
  assert.deepEqual(doc.additionalSessionIds,['b']);
  const extra = registry.register({toolId:'codex', sessionId:'a', path:source, category:'artifacts',
    riskTier:'history', locked:false, sizeBytes:5});
  const targetDir = path.join(homeDir,'out');
  const run = () => archiveItems({projectId:'p',targetDir,itemIds:[doc.itemId,extra.itemId],writeRedirectStub:false},
    registry,ledger,{allowedRoots,allowedArchiveRoots:[homeDir]});
  assert.equal((await run()).archivedCount,1);
  assert.equal((await run()).skippedDedupeCount,2);
  const rebuilt = new AgentBayLedger(':memory:');
  t.after(()=>rebuilt.close());
  assert.equal(rebuilt.rebuildArchiveIndexFromManifests([targetDir]),3);
  assert.equal(rebuilt.rebuildArchiveIndexFromManifests([targetDir]),0);
  const rows = rebuilt.listProjectArchives('p');
  assert.deepEqual(rows.map(r => r.toolId+':'+r.sessionId).sort(), ['codex:a','workbuddy:a','workbuddy:b']);
  assert.ok(rebuilt.hasOtherArchiveSource(rows[0]));
  rebuilt.removeArchiveEntry(rows[0]);
  assert.equal(rebuilt.listProjectArchives('p').length,2);
});

test('a denied root and partial index leave the third tool usable',async t=>{
  const {scan,add,rootOverrides}=await fixture(t);
  await add('cx/session_index.jsonl','bad row');
  await add('ag/brain/id/subject.md','readable');
  const original=fsPromises.readdir;
  const mocked=t.mock.method(fsPromises,'readdir',async (dir:string,opts:object)=>{
    if (dir===rootOverrides.workbuddy) throw Object.assign(Error('denied'),{code:'EACCES'});
    return original(dir,opts);
  });
  syncBuiltinESMExports();
  try {
    const result=await scan();
    assert.deepEqual(result.toolStatus,{workbuddy:'denied',codex:'partial',antigravity:'available'});
    assert.ok(result.items.some(item=>item.displayPath?.endsWith('subject.md')));
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
});

test('same directories merge, equal basenames stay separate and one malformed index leaves other tools usable',async t=>{
  const {scan,add,db,rootOverrides}=await fixture(t);
  db('wb/workbuddy.db', "CREATE TABLE sessions(id,title,custom_title,cwd); INSERT INTO sessions VALUES('w','wb',null,'D:/north/Area/../Demo/')");
  await add('cx/sessions/one.jsonl',JSON.stringify({type:'session_meta',payload:{cwd:'D:/north/Demo',timestamp:'2025-04-05T06:00:00Z'}}));
  await add('cx/session_index.jsonl','bad');
  await add('ag/brain/other/meta.json',JSON.stringify({cwd:'D:/south/Demo'}));
  const first=await scan();
  assert.deepEqual(first.projects.map(p=>p.sessionCount).sort(),[1,2]);
  assert.equal(first.sessions.find(s=>s.sessionId==='one')?.createdAt,'2025-04-05T06:00:00.000Z');
  assert.deepEqual(first.toolStatus,{codex:'partial',workbuddy:'available',antigravity:'available'});
  await rm(rootOverrides.workbuddy,{recursive:true});
  await add('wb','wrong type');
  await rm(rootOverrides.antigravity,{recursive:true});
  const next=await scan();
  assert.deepEqual(next.toolStatus,{codex:'partial',workbuddy:'unsupported',antigravity:'missing'});
  assert.equal(next.sessions.length,1);
});

test('native indexes, annotations and workspace URIs resolve even without visible transcripts', async t => {
  const { scan, db, add, rootOverrides, ledger } = await fixture(t);
  db('ag/conversation_summaries.db', [
    'CREATE TABLE conversation_summaries(conversation_id, title, preview, workspace_uris)',
    'CREATE TABLE conversations_fts(conversation_id, title, workspace, project)',
    'INSERT INTO conversation_summaries VALUES (\'a\', \'old\', NULL, \'["file:///e%3A/Shared%20Folder"]\')',
    "INSERT INTO conversation_summaries VALUES ('p', '', '<USER_REQUEST>设计筛选</USER_REQUEST>', '')",
    "INSERT INTO conversations_fts VALUES ('f', 'FTS title', '', 'project')",
  ].join(';'));
  db('wb/workbuddy.db', [
    'CREATE TABLE sessions(id, title, custom_title, cwd)',
    "INSERT INTO sessions VALUES ('w', 'original', 'custom', 'e:/Shared Folder'), ('empty', '', '', 'workspace/tmp')",
  ].join(';'));
  await add('wb/workspace/sessions/w.json', '{"title":"older"}');
  await add('ag/annotations/a.pbtxt', 'title: "\\345\\212\\237能\\n\\"测试\\"\\\\完成"');
  await add('ag/annotations/oversize.pbtxt', 'title: "ignored"\n' + ' '.repeat(65536));
  await add('cx/session_index.jsonl', '{"id":"c","thread_name":"old"}\nbad\n{"id":"c","thread_name":"latest"}\n');
  await add('cx/sessions/c.jsonl', '{"title":"embedded"}');
  ledger.upsertSessionAlias({ toolId: 'codex', sessionId: 'c', canonicalTitle: 'old', nativeTitle: 'original',
    updatedAt: new Date().toISOString(), isLocalAlias: false });
  const snapshot = await scan();
  const sessions = new Map(snapshot.sessions.map(s => [s.sessionId, s]));
  assert.deepEqual(snapshot.toolRoots, rootOverrides);
  assert.equal(sessions.size, 6);
  assert.equal(sessions.get('c')?.canonicalTitle, 'latest');
  assert.equal(sessions.get('a')?.nativeTitle, '功能 "测试"\\完成');
  assert.equal(sessions.get('f')?.nativeTitle, 'FTS title');
  assert.equal(sessions.get('w')?.nativeTitle, 'custom');
  assert.equal(sessions.get('p')?.suggestedTopic, '设计筛选');
  assert.deepEqual(sessions.get('empty')?.projectIds, ['unclaimed']);
  assert.deepEqual(snapshot.projects.map(p => p.name).sort(), ['Shared Folder', 'project']);
  assert.equal(snapshot.projects.find(p => p.name === 'Shared Folder')?.sessionCount, 2);
});

test('WorkBuddy indexes link local artifacts to the latest session and preserve overlapping local scans', async t => {
  const { homeDir, db, add, scan, ledger } = await fixture(t);
  const cwd = path.join(homeDir, 'Project');
  const report = await add('Project/docs/报告 #1.md', 'report');
  const script = await add('External/code sample.py', 'print(1)');
  const other = await add('Project/other.md');
  db('wb/workbuddy.db', [
    'CREATE TABLE sessions(id, title, custom_title, cwd)',
    `INSERT INTO sessions VALUES ('current', '获取 workbuddy 所有对话文件', '', '${cwd.replaceAll("'", "''")}')`,
  ].join(';'));
  await add('wb/artifact-index/current.json', JSON.stringify({ artifacts: [
    { uri: pathToFileURL(report).href, updatedAt: '2026-02-01T00:00:00Z' },
    { uri: pathToFileURL(script).href, updatedAt: '2026-01-01T00:00:00Z' },
  ] }));
  const duplicate = process.platform === 'win32' ? report.toUpperCase() : report;
  await add('wb/artifact-index/other.json', JSON.stringify({ artifacts: [
    { uri: pathToFileURL(duplicate).href, createdAt: '2026-01-01T00:00:00Z' },
    { uri: 'file-changes://' + encodeURIComponent(script), createdAt: Date.parse('2026-02-01T00:00:00Z') },
  ] }));

  const { allowedRoots, items, sessions, projects, registry } = await scan();
  const docs = items.filter(i => i.category === 'artifacts');
  assert.equal(docs.length, 2);
  const doc = docs.find(i => i.path === report);
  const code = docs.find(i => i.path === script);
  assert.ok(doc && code);
  assert.equal(doc.displayPath, 'docs/报告 #1.md');
  assert.equal(doc.sizeBytes, 6);
  assert.equal(doc.sessionId, 'current');
  assert.deepEqual(doc.projectIds, [projects.find(p => p.name === 'Project')?.projectId]);
  assert.equal(code.displayPath, 'External/code sample.py');
  assert.equal(code.sessionId, 'other');
  assert.equal(sessions.find(s => s.sessionId === 'other')?.updatedAt, '2026-02-01T00:00:00.000Z');
  assert.ok(allowedRoots.includes(cwd));
  assert.ok(allowedRoots.includes(path.dirname(script)));
  assert.ok(!allowedRoots.includes(homeDir));
  for (const item of docs) {
    assert.equal(item.toolId, 'workbuddy');
    assert.equal(item.riskTier, 'history');
    assert.equal(item.locked, false);
    assert.equal(item.unarchivedWarning, true);
    assert.ok(item.modifiedAt && item.displayPath);
    assert.doesNotMatch(item.displayPath, /[a-z]:|^[/\\]/i);
    assert.equal(assertPathWithinAllowedRoots(item.path, allowedRoots), item.path);
    assert.equal(registry.getById(item.itemId), item);
    const session = sessions.find(s => s.toolId === item.toolId && s.sessionId === item.sessionId);
    assert.ok(session?.updatedAt);
    assert.deepEqual(session.projectIds, item.projectIds);
  }

  ledger.addScanDir(cwd, 'Local');
  const again = await scan();
  assert.deepEqual(again.items.filter(i => i.path === report).map(i => i.sessionId), ['current']);
  assert.ok(again.items.some(i => i.path === other && i.toolId === 'workspace'));
});

test('WorkBuddy protects its indexes and rejects invalid, internal, linked and watcher artifacts', async t => {
  const { homeDir, scan, add, rootOverrides } = await fixture(t);
  const target = await add('private/hidden.md');
  const link = path.join(homeDir, 'link');
  await symlink(path.dirname(target), link, process.platform === 'win32' ? 'junction' : 'dir');
  const ignored = [
    'wb/cache/internal.md', 'ag/cache/internal.md', 'cx/cache/internal.md',
    '.workbuddy/local.md', '.codex/local.md', '.gemini/antigravity/local.md',
    'project/.git/log', 'project/node_modules/entry.js', 'project/.workbuddy/local.md',
  ];
  const paths = await Promise.all(ignored.map(name => add(name)));
  paths.push(path.join(link, 'hidden.md'), path.join(homeDir, 'missing.md'),
    await add('project/old.archived.md', '<!-- AgentBay archive -->'));
  await add('wb/artifact-index/invalid.json', '{');
  await add('wb/changes-index/ignored.json', '{}');
  const uri = pathToFileURL(target).href;
  await add('wb/artifact-index/large.json', JSON.stringify({ artifacts: [{ uri }] }) + ' '.repeat(16 * 1024 * 1024));
  await add('wb/artifact-index/ignored.json', JSON.stringify({ artifacts: [
    null, { uri: 4 }, { uri: 'file:///%ZZ' }, { uri: 'file://remote' + new URL(uri).pathname },
    { uri: 'agent://' + target }, { uri: 'mcp-app://' + target },
    { uri, _meta: { sourceTool: 'WorkspaceWatcher' } },
    ...paths.map(file => ({ uri: pathToFileURL(file).href })),
  ] }));
  const { items, allowedRoots } = await scan();
  assert.deepEqual(new Set(allowedRoots), new Set(Object.values(rootOverrides)));
  assert.ok(!items.some(i => i.toolId === 'workbuddy' && i.category === 'artifacts'));
  for (const name of ['artifact-index', 'changes-index']) {
    const group = items.find(i => i.path === path.join(rootOverrides.workbuddy, name));
    assert.equal(group?.riskTier, 'protected');
    assert.equal(group.category, 'state');
    assert.equal(group.unarchivedWarning, false);
  }
});

test('WorkBuddy does not follow a linked artifact index directory', async t => {
  const { homeDir, scan, add, rootOverrides } = await fixture(t);
  const uri = pathToFileURL(await add('docs/private.md')).href;
  await add('indexes/session.json', JSON.stringify({ artifacts: [{ uri }] }));
  await symlink(path.join(homeDir, 'indexes'), path.join(rootOverrides.workbuddy, 'artifact-index'),
    process.platform === 'win32' ? 'junction' : 'dir');
  const { items, allowedRoots } = await scan();
  assert.deepEqual(items, []);
  assert.deepEqual(new Set(allowedRoots), new Set(Object.values(rootOverrides)));
});

test('Codex associates artifact folders only with known sessions', async t => {
  const { scan, add } = await fixture(t);
  const id = 'f5f528af-7955-417e-a2d0-a39b20df0b04';
  await add('cx/session_index.jsonl', JSON.stringify({ id, thread_name: 'Export' }));
  const image = await add(`cx/generated_images/${id}/image.png`);
  const plan = await add(`cx/plans/${id}/plan.md`);
  const attachment = await add('cx/attachments/b619211b-cf97-4c97-a13c-a39e610764dd/file.txt');
  await add('cx/sessions/other.jsonl', '{}');
  const data = await add('cx/visualizations/other/output.json', '{"title":"not a session title"}');
  const { items, sessions } = await scan();
  assert.deepEqual(sessions.map(s => s.sessionId).sort(), [id, 'other']);
  assert.equal(items.find(i => i.path === data)?.sessionId, 'other');
  assert.equal(sessions.find(s => s.sessionId === 'other')?.nativeTitle, '');
  assert.deepEqual(items.filter(i => i.sessionId === id).map(i => i.path).sort(), [image, plan].sort());
  assert.equal(items.find(i => i.path === attachment)?.sessionId, undefined);
});

test('Codex finds the first real user message after a large developer preamble', async t => {
  const { scan, add } = await fixture(t);
  const message = (role: string, text: string) => JSON.stringify({
    type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] },
  });
  await add('cx/sessions/rollout-long.jsonl', [
    '{"type":"session_meta","payload":{"cwd":"e:/LongProject"}}',
    message('developer', 'x'.repeat(96 * 1024)), message('user', '# AGENTS.md instructions'),
    message('user', '请帮我修复导出'), message('user', '后续请求'),
  ].join('\n'));
  const { sessions, projects } = await scan();
  assert.equal(sessions[0].suggestedTopic, '修复导出');
  assert.equal(projects[0].name, 'LongProject');
});

test('Antigravity uses FTS user_body for untitled conversations', async t => {
  const { scan, db } = await fixture(t);
  db('ag/conversation_summaries.db', [
    'CREATE TABLE conversations_fts(conversation_id, title, workspace, project, user_body)',
    'CREATE TABLE conversation_summaries(conversation_id, title, preview, workspace_uris)',
    "INSERT INTO conversation_summaries VALUES ('untitled', '', '自动摘要', '')",
    "INSERT INTO conversations_fts VALUES ('untitled', '', '', '', '<USER_REQUEST>请帮我整理订单</USER_REQUEST>')",
    "INSERT INTO conversations_fts VALUES ('named', '现有标题', '', '', '其他请求')",
  ].join(';'));
  const { sessions } = await scan();
  assert.deepEqual(Object.fromEntries(sessions.map(s => [s.sessionId, s.suggestedTopic])), {
    untitled: '整理订单', named: undefined,
  });
});

test('Antigravity prefers late user input and only uses planner thinking with task context', async t => {
  const { scan, add } = await fixture(t);
  const boilerplate = 'The following is a <SYSTEM_MESSAGE>\nPlan mode is enabled.';
  const task = JSON.stringify({ type: 'SYSTEM_MESSAGE', content: boilerplate + '\n<task>检查导入流程</task>' });
  const planner = JSON.stringify({ type: 'PLANNER_RESPONSE', thinking: '排查导入错误' });
  const user = JSON.stringify({ type: 'USER_INPUT', content: '修复表头匹配' });
  await add('ag/brain/late/.system_generated/logs/transcript.jsonl', [
    task, planner, JSON.stringify({ type: 'TOOL_RESULT', content: 'x'.repeat(32 * 1024) }), user,
  ].join('\n'));
  await add('ag/brain/plan/.system_generated/logs/transcript.jsonl', [task, planner].join('\n'));
  await add('ag/brain/plain/.system_generated/logs/transcript.jsonl', [
    JSON.stringify({ type: 'SYSTEM_MESSAGE', content: boilerplate + '\n请检查导入失败原因' }), planner,
  ].join('\n'));
  await add('ag/brain/artifact/.system_generated/logs/transcript.jsonl', [
    JSON.stringify({ type: 'SYSTEM_MESSAGE', content: boilerplate }), planner,
  ].join('\n'));
  await add('ag/brain/artifact/task.md', '# 导入说明');
  const { sessions } = await scan();
  assert.deepEqual(Object.fromEntries(sessions.map(s => [s.sessionId, s.suggestedTopic])), {
    late: '修复表头匹配', plan: '排查导入错误', plain: '排查导入错误', artifact: '导入说明',
  });
});

test('Antigravity flags brain sessions with agent-only transcripts as subagents', async t => {
  const { scan, add, db } = await fixture(t);
  const system = JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'Plan mode is enabled.' });
  const planner = JSON.stringify({ type: 'PLANNER_RESPONSE', thinking: '规划导入步骤' });
  const user = JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>帮我检查导入</USER_REQUEST>' });
  const transcript = (id: string, lines: string[]) =>
    add(`ag/brain/${id}/.system_generated/logs/transcript.jsonl`, lines.join('\n'));
  await transcript('sub', [system, planner]);
  await transcript('planner', [planner]);
  await transcript('userfirst', [user, system]);
  await transcript('hasuser', [system, user]);
  await transcript('exact-limit', [system.padEnd(64 * 1024)]);
  await transcript('past-limit', [system.padEnd(64 * 1024), user]);
  await transcript('padded', [
    system, JSON.stringify({ type: 'TOOL_RESULT', content: 'x'.repeat(64 * 1024) }), user,
  ]);
  await transcript('with-md', [system, planner]);
  await add('ag/brain/with-md/task.md', '# 用户文档');
  await transcript('with-meta', [system, planner]);
  await add('ag/brain/with-meta/task.md.metadata.json', JSON.stringify({ summary: '摘要' }));
  await transcript('annotated', [system, planner]);
  await add('ag/annotations/annotated.pbtxt', 'title: "现有标题"');
  await transcript('indexed', [system, planner]);
  db('ag/conversation_summaries.db', [
    'CREATE TABLE conversation_summaries(conversation_id, title, preview, workspace_uris)',
    "INSERT INTO conversation_summaries VALUES ('indexed', '索引标题', NULL, '')",
  ].join(';'));
  const { sessions } = await scan();
  const byId = new Map(sessions.map(s => [s.sessionId, s]));
  assert.equal(byId.get('sub')?.isSubagent, true);
  assert.equal(byId.get('planner')?.isSubagent, true);
  assert.equal(byId.get('exact-limit')?.isSubagent, true);
  for (const id of ['padded', 'past-limit']) {
    assert.ok(byId.has(id), id);
    assert.notEqual(byId.get(id)?.isSubagent, true, id);
  }
  for (const id of ['userfirst', 'hasuser', 'with-md', 'with-meta', 'annotated', 'indexed']) {
    assert.notEqual(byId.get(id)?.isSubagent, true, id);
  }
});

test('offline topics prefer real user input, obey read limits and leave sessions unnamed', async t => {
  const { scan, add } = await fixture(t);
  const user = (text: string) => JSON.stringify({ payload: { role: 'user', content: [{ text }] } });
  await add('cx/sessions/rollout-demo.jsonl', [
    '{"type":"session_meta"}', user('# AGENTS.md instructions'), user('<environment_context>private'),
    user('<INSTRUCTIONS>internal'), user('<USER_REQUEST>请帮我修复列表</USER_REQUEST>'),
  ].join('\n'));
  await add('cx/sessions/rollout-blank.jsonl', ' '.repeat(512 * 1024) + '\n' + user('ignored'));
  const transcript = JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>整理资料</USER_REQUEST>' });
  await add('ag/brain/transcript/.system_generated/logs/transcript.jsonl', transcript);
  await add('ag/brain/transcript/task.md', '# fallback');
  await add('ag/brain/heading/.system_generated/logs/transcript.jsonl', ' '.repeat(128 * 1024) + '\n' + transcript);
  await add('ag/brain/heading/task.md', '# heading');
  await add('ag/brain/summary/task.md.metadata.json', JSON.stringify({ summary: '长'.repeat(90) }));
  const { sessions, overview } = await scan();
  assert.equal(overview.unnamedSessions, 5);
  assert.deepEqual(Object.fromEntries(sessions.map(s => [s.sessionId, s.suggestedTopic])), {
    'rollout-demo': '修复列表', 'rollout-blank': undefined, transcript: '整理资料', heading: 'heading', summary: '长'.repeat(36),
  });
});

test('local scans include deep documents but ignore tool roots, linked directories, dotfiles and generated trees', async t => {
  const { scan, add, ledger, homeDir, rootOverrides } = await fixture(t);
  const dir = path.join(homeDir, 'local');
  const doc = await add('local/docs/notes.md', 'notes');
  for (const ignored of ['.git', '.next', '.venv', '__pycache__', 'node_modules', 'dist', 'build', 'target', 'vendor']) {
    await add('local/' + ignored + '/skip.txt');
  }
  await add('local/.env');
  const deep = await add('local/a/b/c/d/e/f/g/deep.md');
  await add('outside/private.md');
  await symlink(path.join(homeDir, 'outside'), path.join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  ledger.addScanDir(dir, 'Local');
  ledger.addScanDir(rootOverrides.antigravity, 'Unsafe');
  ledger.addScanDir(homeDir, 'Overlapping');
  ledger.addScanDir(path.join(dir, 'link'), 'Linked');
  const { items, projects, allowedRoots } = await scan();
  assert.equal(projects.length, 1);
  assert.equal(projects[0].isScanDir, true);
  assert.equal(projects[0].name, 'Local');
  assert.ok(allowedRoots.includes(dir));
  assert.deepEqual(items.map(i => i.path).sort(), [doc, deep].sort());
  assert.deepEqual(items[0].projectIds, [projects[0].projectId]);
  assert.equal(items[0].category, 'project_docs');
  assert.equal(items[0].toolId, 'workspace');
  assert.equal(items[0].riskTier, 'history');
  assert.equal(items[0].locked, false);
  assert.ok(items[0].modifiedAt);
  ledger.removeScanDir(dir);
  assert.equal((await scan()).items.length, 0);
});

test('Antigravity groups a conversation database with its sidecars under one session', async t => {
  const { scan, add, db } = await fixture(t);
  const id = '01e931a2-b08d-46f0-8d2f-48bac93d3806';
  await add(`ag/conversations/${id}.db`, '');
  await add(`ag/conversations/${id}.db-shm`, '');
  await add(`ag/conversations/${id}.db-wal`, '');
  db('ag/conversation_summaries.db', [
    'CREATE TABLE conversation_summaries(conversation_id, title, preview, workspace_uris)',
    'CREATE TABLE conversations_fts(conversation_id, title, workspace, project)',
    `INSERT INTO conversations_fts VALUES ('${id}', '索引标题', '', '')`,
  ].join(';'));
  const { sessions, items } = await scan();
  assert.deepEqual(sessions.map(s => s.sessionId), [id]);
  assert.equal(sessions[0].nativeTitle, '索引标题');
  assert.equal(items.filter(item => item.sessionId === id).length, 3);
});

test('other tools keep their session identity when a name ends in a database suffix', async t => {
  const { scan, add } = await fixture(t);
  await add('cx/sessions/rollout-demo.db', '{"type":"session_meta"}');
  const { sessions } = await scan();
  assert.deepEqual(sessions.map(s => s.sessionId), ['rollout-demo.db']);
});

test('WorkBuddy ignores loose files under sessions folders and only derives UUID sessions', async t => {
  const { scan, add, db } = await fixture(t);
  const id = '01e931a2-b08d-46f0-8d2f-48bac93d3806';
  db('wb/workbuddy.db', [
    'CREATE TABLE sessions(id, title, custom_title, cwd)',
    `INSERT INTO sessions VALUES ('${id}', '真实会话', '', '')`,
  ].join(';'));
  await add('wb/sessions/12232.json', '{"title":"loose"}');
  await add('wb/workspace/sessions/gc_config.json', '{}');
  await add('wb/workspace/sessions/gc_index.sqlite-wal', '');
  await add(`wb/workspace/sessions/${id}/notes.md`, '# 会话工作区');
  const { sessions, items } = await scan();
  assert.deepEqual(sessions.map(s => s.sessionId), [id]);
  assert.equal(sessions[0].nativeTitle, '真实会话');
  assert.equal(items.find(i => i.displayPath === 'sessions/12232.json')?.sessionId, undefined);
});

test('project outputs use origin evidence and keep source, inputs and internal files separate', async () => {
  const { classifyProjectOutput } = await import('../dist/index.js');
  const classify = (displayPath: string, overrides: Partial<import('../dist/index.js').ScanItem> = {}) =>
    classifyProjectOutput({
      itemId: 'sample', path: displayPath, displayPath, toolId: 'workbuddy', sessionId: 'demo',
      sizeBytes: 1, riskTier: 'history', category: 'artifacts', locked: false, ...overrides,
    }).kind;
  const indexed = { isWorkspaceFile: true };
  assert.equal(classify('deliverables/report.docx', indexed), 'output');
  assert.equal(classify('generated_images/demo/example.png', { toolId: 'codex' }), 'output');
  assert.equal(classify('brain/demo/report.md', { toolId: 'antigravity' }), 'output');
  assert.equal(classify('attachments/demo/input.pdf', { toolId: 'codex' }), 'review');
  assert.equal(classify('workspace/sessions/demo/.user_uploaded/input.pdf'), 'review');
  assert.equal(classify('report.docx', { toolId: 'workspace', category: 'project_docs' }), 'review');
  assert.equal(classify('projects/old.md'), 'review');
  for (const name of ['app.ts', 'settings.yaml', 'src/icon.svg', 'README.md']) {
    assert.equal(classify(name, indexed), 'source', name);
  }
  for (const name of ['.env.local', 'credentials.json', 'logs/run.txt', 'transcript.jsonl', 'file-history/report.md']) {
    assert.equal(classify(name, indexed), 'excluded', name);
  }
  assert.equal(classify('report.pdf', { ...indexed, riskTier: 'protected' }), 'excluded');
  assert.equal(classify('report.pdf', { ...indexed, locked: true }), 'excluded');
  assert.equal(classify('reports', { isDirectoryGroup: true }), 'excluded');
});

test('input attachments and project drafts stay review while explicit session outputs remain', async () => {
  const { classifyProjectOutput } = await import('../dist/index.js');
  const classify = (displayPath: string, overrides: Partial<import('../dist/index.js').ScanItem> = {}) =>
    classifyProjectOutput({
      itemId: 'sample', path: displayPath, displayPath, toolId: 'workbuddy', sessionId: 'demo',
      sizeBytes: 1, riskTier: 'history', category: 'artifacts', locked: false, ...overrides,
    }).kind;
  const indexed = { isWorkspaceFile: true };
  assert.equal(classify('deliverables/report.docx', indexed), 'output');
  assert.equal(classify('generated_images/demo/example.png', { toolId: 'codex' }), 'output');
  assert.equal(classify('plans/demo/plan.md', { toolId: 'codex' }), 'output');
  assert.equal(classify('plans/demo/plan.md'), 'output');
  assert.equal(classify('workspace/sessions/demo/report.md', { isWorkspaceFile: false }), 'output');
  assert.equal(classify('brain/demo/report.md', { toolId: 'antigravity' }), 'output');
  for (const rel of [
    'attachments/demo/input.pdf', 'attachment/input.pdf', 'clipboard/image.png',
    'uploads/report.pdf', 'input/spec.pdf', 'inbox/report.pdf', 'imports/demo/report.docx',
    'workspace/sessions/demo/.user_uploaded/input.pdf', 'deliverables/input-final.pdf',
  ]) {
    assert.equal(classify(rel, indexed), 'review', rel);
  }
  for (const rel of [
    'drafts/report.docx', 'draft/report.docx', 'wip/notes.md', 'scratch/plan.md',
    'deliverables/report.draft.docx', 'deliverables/report_草稿.docx', 'deliverables/draft-plan.md',
    'workspace/sessions/demo/scratch/notes.md', 'brain/demo/drafts/outline.md',
  ]) {
    assert.equal(classify(rel, rel.startsWith('brain/') ? { toolId: 'antigravity' } : indexed), 'review', rel);
  }
  assert.equal(classify('src/app.ts', indexed), 'source');
  assert.equal(classify('attachments/config.json', indexed), 'review');
  assert.equal(classify('logs/report.md', indexed), 'excluded');
});

test('only WorkBuddy timestamp workspaces are temporary; explicit project choices win', async t => {
  const { db, scan, ledger } = await fixture(t);
  db('wb/workbuddy.db', `
    CREATE TABLE sessions(id, title, custom_title, cwd);
    INSERT INTO sessions VALUES
      ('a', 'a', '', 'D:/WorkBuddy/2026-08-30-23-55-08'),
      ('b', 'b', '', 'D:/WorkBuddy AI/2026-09-17-17-19-41/'),
      ('c', 'c', '', 'D:/Reports/2026-08-30-23-55-08'),
      ('d', 'd', '', 'D:/WorkBuddy/2026-08-30-23-55-08-report');
  `);
  const first = await scan();
  assert.equal(first.sessions.length, 4);
  assert.equal(first.projects.length, 4);
  const temporary = first.projects.filter(p => p.isTemporary);
  assert.equal(temporary.length, 2);
  const { projectId, name } = temporary[0];
  ledger.upsertProject({ projectId, name });
  assert.equal((await scan()).projects.filter(p => p.isTemporary).length, 1);
});

test('Codex desktop names supersede stale JSONL without importing unrelated state rows', async t => {
  const { scan, db, add } = await fixture(t);
  db('cx/state_5.sqlite', "CREATE TABLE threads(id, name, title); INSERT INTO threads VALUES ('c','current','prompt'),('hidden','other','text')");
  await add('cx/session_index.jsonl', '{"id":"c","thread_name":"stale"}');
  const snapshot = await scan();
  assert.deepEqual(snapshot.sessions.map(s => s.canonicalTitle), ['current']);
});

test('Antigravity dates parse spaced, fractional and offset timestamps and merge transcript first messages', async t => {
  const { scan, db, add } = await fixture(t);
  db('ag/conversation_summaries.db', [
    'CREATE TABLE conversation_summaries(conversation_id, title, preview, workspace_uris, last_modified_time, last_user_input_time)',
    "INSERT INTO conversation_summaries VALUES ('a', '甲', '', '', '2026-02-03 04:05:06.1234567+00:00', '2026-02-04T05:06:07+00:00')",
    "INSERT INTO conversation_summaries VALUES ('b', '乙', '', '', '2026-02-05 06:07:08+00:00', NULL)",
  ].join(';'));
  await add('ag/brain/a/.system_generated/logs/transcript.jsonl', JSON.stringify({
    type: 'USER_INPUT', content: '早', created_at: '2026-02-01 02:03:04.7654321+00:00',
  }));
  const { sessions } = await scan();
  const byId = new Map(sessions.map(s => [s.sessionId, s]));
  const a = byId.get('a')!;
  assert.equal(a.firstMessageAt, '2026-02-01T02:03:04.765Z');
  assert.equal(a.lastMessageAt, '2026-02-04T05:06:07.000Z');
  assert.equal(a.dateSource, 'first-message');
  const b = byId.get('b')!;
  assert.equal(b.firstMessageAt, undefined);
  assert.equal(b.lastMessageAt, '2026-02-05T06:07:08.000Z');
  assert.equal(b.dateSource, 'last-message');
});

test('Codex threads created_at_ms and compressed transcript metadata supply dates', async t => {
  const { scan, db, homeDir } = await fixture(t);
  const id = '11111111-1111-4111-8111-111111111111';
  db('cx/state_5.sqlite', [
    'CREATE TABLE threads(id, title, created_at_ms, updated_at_ms, recency_at_ms)',
    `INSERT INTO threads VALUES ('${id}', '压缩索引', ${Date.parse('2026-01-02T03:04:05Z')}, ` +
      `${Date.parse('2026-01-05T06:07:08Z')}, 0)`,
  ].join(';'));
  const meta = JSON.stringify({
    type: 'session_meta', payload: { id, timestamp: '2026-01-01T00:00:00Z' },
  });
  const file = path.join(homeDir, 'cx', 'sessions', id + '.jsonl.zst');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, zstdCompressSync(Buffer.from(meta + '\n')));
  const { sessions } = await scan();
  const session = sessions.find(s => s.sessionId === id)!;
  assert.equal(session.createdAt, '2026-01-02T03:04:05.000Z');
  assert.equal(session.firstMessageAt, '2026-01-01T00:00:00.000Z');
  assert.equal(session.lastMessageAt, '2026-01-05T06:07:08.000Z');
  assert.equal(session.dateSource, 'first-message');
});

test('WorkBuddy artifact-only and transcript sessions use stored dates instead of file mtime', async t => {
  const { scan, db, add } = await fixture(t);
  const artifactId = '22222222-2222-4222-8222-222222222222';
  const messageId = '33333333-3333-4333-8333-333333333333';
  const report = await add('Project/report.md', 'x');
  await add('wb/artifact-index/' + artifactId + '.json', JSON.stringify({
    artifacts: [{ uri: pathToFileURL(report).href, createdAt: '2026-03-04T05:06:07Z' }],
  }));
  db('wb/workbuddy.db', [
    'CREATE TABLE sessions(id, title, custom_title, cwd, created_at, last_activity_at, updated_at)',
    `INSERT INTO sessions VALUES ('${artifactId}', '仅附件', '', '', '2026-03-04T05:06:07Z', NULL, NULL)`,
    `INSERT INTO sessions VALUES ('${messageId}', '消息', '', '', '2026-04-01T00:00:00Z', ` +
      "'2026-04-03T00:00:00Z', '2026-04-03T00:00:00Z')",
  ].join(';'));
  const transcript = await add(`wb/projects/demo/${messageId}.jsonl`, [
    JSON.stringify({ role: 'user', timestamp: '2026-04-02T01:02:03Z', content: '第一句' }),
    JSON.stringify({ type: 'message', createdAt: '2026-04-05T04:05:06Z', message: { role: 'assistant' } }),
  ].join('\n'));
  const future = new Date('2030-01-01T00:00:00Z');
  await utimes(transcript, future, future);

  const { sessions } = await scan();
  const byId = new Map(sessions.map(s => [s.sessionId, s]));
  const artifact = byId.get(artifactId)!;
  assert.equal(artifact.createdAt, '2026-03-04T05:06:07.000Z');
  assert.equal(artifact.firstMessageAt, undefined);
  assert.equal(artifact.lastMessageAt, undefined);
  assert.equal(artifact.dateSource, 'created-meta');
  const message = byId.get(messageId)!;
  assert.equal(message.createdAt, '2026-04-01T00:00:00.000Z');
  assert.equal(message.firstMessageAt, '2026-04-02T01:02:03.000Z');
  assert.equal(message.lastMessageAt, '2026-04-05T04:05:06.000Z');
  assert.equal(message.dateSource, 'first-message');
});
