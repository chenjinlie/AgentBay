import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AgentBayLedger, applyRenames, previewTemplateRenames, scanAllTools } from '../dist/index.js';

test('rename intent survives a ledger failure and a failed prewrite prevents native changes', async () => {
  const ledger = new AgentBayLedger(':memory:');
  const requests = [{toolId:'codex' as const, sessionId:'demo',nativeTitle:'old',newTitle:'next'}];
  let writes = 0;
  const bridge = {codexRenameFn: async () => { writes++; }};
  ledger.applySessionRenames = () => {throw Error('full');};
  const result = await applyRenames(requests,ledger,bridge);
  assert.equal(result.unverified,1);
  const [item] = ledger.renameHistory()[0].items;
  assert.equal(item.before,'old');
  assert.equal(item.confirmed,false);
  ledger.prepareRenameBatch = () => {throw Error('full');};
  await assert.rejects(applyRenames(requests,ledger,bridge),/full/);
  assert.equal(writes,1);
  ledger.close();
});

test('Antigravity restores a replaced annotation and database when its post-write check fails', async t => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-renamer-'));
  const ledger = new AgentBayLedger(':memory:');
  const env = { ...process.env };
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  t.after(async () => {
    if (env.ANTIGRAVITY_LS_ADDRESS === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = env.ANTIGRAVITY_LS_ADDRESS;
    if (env.ANTIGRAVITY_CSRF_TOKEN === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = env.ANTIGRAVITY_CSRF_TOKEN;
    ledger.close();
    await rm(root, { recursive: true, force: true });
  });

  const dir = path.join(root, 'annotations');
  const first = path.join(dir, 'first.pbtxt');
  const original = 'pinned: true\ntitle: "old"\n';
  await mkdir(dir);
  await writeFile(first, original);
  const db = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  try {
    db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT);" +
      "INSERT INTO conversation_summaries VALUES('first', 'old'), ('second', 'old')");
  } finally { db.close(); }

  const fsPromises = createRequire(import.meta.url)('node:fs/promises') as typeof import('node:fs/promises');
  const realReadFile = fsPromises.readFile;
  let reads = 0;
  fsPromises.readFile = async (file, ...args) => {
    if (path.resolve(String(file)) === path.resolve(first) && ++reads === 3) {
      throw new Error('injected annotation read failure');
    }
    return realReadFile(file, ...args);
  };
  syncBuiltinESMExports();

  let result;
  try {
    result = await applyRenames([
      { toolId: 'antigravity', sessionId: 'first', nativeTitle: 'old', newTitle: 'first new' },
      { toolId: 'antigravity', sessionId: 'second', nativeTitle: 'old', newTitle: 'second new' },
    ], ledger, { toolRoots: { antigravity: root } });
  } finally {
    fsPromises.readFile = realReadFile;
    syncBuiltinESMExports();
  }

  assert.deepEqual([result.nativeRenamed, result.failed, result.unverified], [0, 2, 0]);
  assert.equal(result.results[0].error, 'injected annotation read failure');
  assert.equal(await readFile(first, 'utf8'), original);
  assert.deepEqual(await readdir(dir), ['first.pbtxt']);
  const check = new DatabaseSync(path.join(root, 'conversation_summaries.db'), { readOnly: true });
  try {
    assert.deepEqual(check.prepare('SELECT conversation_id, title FROM conversation_summaries ORDER BY conversation_id').all()
      .map(row => [row.conversation_id, row.title]), [['first', 'old'], ['second', 'old']]);
  } finally { check.close(); }
  assert.deepEqual(ledger.listSessionAliases(), []);
});

test('WorkBuddy and Codex renames preserve updated_at and keep the rescan date stable', async t => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-rename-date-'));
  const ledger = new AgentBayLedger(':memory:');
  const wbRoot = path.join(root, 'workbuddy');
  const cxRoot = path.join(root, 'codex');
  t.after(async () => {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(wbRoot, { recursive: true });
  await mkdir(path.join(cxRoot, 'sessions'), { recursive: true });

  const wb = new DatabaseSync(path.join(wbRoot, 'workbuddy.db'));
  try {
    wb.exec("CREATE TABLE sessions(id TEXT, title TEXT, custom_title TEXT, cwd TEXT, created_at TEXT, updated_at INTEGER);" +
      "INSERT INTO sessions VALUES('demo', '旧标题', '', '', '2026-03-07T12:00:00.000Z', 1741348800000)");
  } finally { wb.close(); }
  await writeFile(path.join(cxRoot, 'sessions', 'demo.jsonl'), JSON.stringify({
    type: 'session_meta', title: '旧标题', payload: { id: 'demo', timestamp: '2026-03-07T12:00:00.000Z' },
  }));
  const existing = JSON.stringify({ id: 'demo', thread_name: '旧标题', updated_at: '2026-03-07T12:00:00.000Z' });
  await writeFile(path.join(cxRoot, 'session_index.jsonl'), existing + '\n');

  const options = { toolRoots: { workbuddy: wbRoot, codex: cxRoot } };
  const previewDates = async () => {
    const { sessions } = await scanAllTools({
      homeDir: root, ledger,
      rootOverrides: { workbuddy: wbRoot, codex: cxRoot, antigravity: path.join(root, 'antigravity') },
      allowedArchiveRoots: [root],
    });
    return Object.fromEntries(previewTemplateRenames(sessions)
      .map(row => [row.toolId + ':' + row.sessionId, row]));
  };
  const before = await previewDates();
  assert.equal(before['workbuddy:demo'].proposedTitle.slice(0, 4), '0307');
  assert.equal(before['codex:demo'].proposedTitle.slice(0, 4), '0307');

  const result = await applyRenames([
    { toolId: 'workbuddy', sessionId: 'demo', nativeTitle: '旧标题', newTitle: '新标题' },
    { toolId: 'codex', sessionId: 'demo', nativeTitle: '旧标题', newTitle: '新标题' },
  ], ledger, options);
  assert.deepEqual([result.nativeRenamed, result.failed], [2, 0]);

  const check = new DatabaseSync(path.join(wbRoot, 'workbuddy.db'), { readOnly: true });
  try {
    const row = check.prepare('SELECT title, custom_title, updated_at FROM sessions').get()!;
    assert.equal(row.title, '新标题');
    assert.equal(row.custom_title, '新标题');
    assert.equal(Number(row.updated_at), 1741348800000);
  } finally { check.close(); }
  const lines = (await readFile(path.join(cxRoot, 'session_index.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(lines[0], existing);
  const appended = JSON.parse(lines[1]);
  assert.equal(appended.thread_name, '新标题');
  assert.equal(appended.updated_at, '2026-03-07T12:00:00.000Z');

  const after = await previewDates();
  assert.equal(after['workbuddy:demo'].proposedTitle.slice(0, 4), '0307');
  assert.equal(after['codex:demo'].proposedTitle.slice(0, 4), '0307');
});
