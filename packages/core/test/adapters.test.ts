import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AgentBayLedger, scanAllTools } from '../dist/index.js';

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

test('local scans ignore tool roots, linked directories, dotfiles, generated trees and excessive depth', async t => {
  const { scan, add, ledger, homeDir, rootOverrides } = await fixture(t);
  const dir = path.join(homeDir, 'local');
  const doc = await add('local/docs/notes.md', 'notes');
  for (const ignored of ['.git', '.next', '.venv', '__pycache__', 'node_modules', 'dist', 'build', 'target', 'vendor']) {
    await add('local/' + ignored + '/skip.txt');
  }
  await add('local/.env');
  await add('local/a/b/c/d/e/f/g/deep.md');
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
  assert.deepEqual(items.map(i => i.path), [doc]);
  assert.deepEqual(items[0].projectIds, [projects[0].projectId]);
  assert.equal(items[0].category, 'project_docs');
  assert.equal(items[0].toolId, 'workspace');
  assert.equal(items[0].riskTier, 'history');
  assert.equal(items[0].locked, false);
  assert.ok(items[0].modifiedAt);
  ledger.removeScanDir(dir);
  assert.equal((await scan()).items.length, 0);
});
