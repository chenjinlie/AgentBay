import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createServer } from '../dist/server.js';

const token = 'p0-clients-token';
const headers = { host: '127.0.0.1:4318', 'x-agentbay-token': token };
const tools = ['antigravity', 'codex', 'workbuddy'] as const;
type ToolId = typeof tools[number];

interface Sample {
  toolId: ToolId; sessionId: string; workspace: string;
  oldTitle: string; newTitle: string; question: string; answer: string;
}

const ids: Record<ToolId, string> = {
  antigravity: 'a1111111-1111-4111-8111-111111111111',
  codex: 'c2222222-2222-4222-8222-222222222222',
  workbuddy: 'd3333333-3333-4333-8333-333333333333',
};
const brokenIds: Record<ToolId, string> = {
  antigravity: 'a4444444-4444-4444-8444-444444444444',
  codex: 'c5555555-5555-4555-8555-555555555555',
  workbuddy: 'd6666666-6666-4666-8666-666666666666',
};

function samples(source: Record<ToolId, string>, tag: string): Sample[] {
  return tools.map(toolId => ({
    toolId, sessionId: source[toolId], workspace: `demo-${tag}-${toolId}`,
    oldTitle: `${toolId} 原题 ${tag}`, newTitle: `0815|文档|${toolId} 新题 ${tag}`,
    question: `question-${toolId}-${tag}`, answer: `answer-${toolId}-${tag}`,
  }));
}

const keyOf = (sample: Sample) => `${sample.toolId}:${sample.sessionId}`;

function transcriptRel(sample: Sample) {
  if (sample.toolId === 'antigravity') return `brain/${sample.sessionId}/.system_generated/logs/transcript.jsonl`;
  if (sample.toolId === 'codex') return `sessions/${sample.sessionId}.jsonl`;
  return `projects/${sample.workspace}/${sample.sessionId}.jsonl`;
}

function transcriptRows(sample: Sample) {
  if (sample.toolId === 'codex') return [
    { type: 'session_meta', payload: { id: sample.sessionId, cwd: sample.workspace, title: sample.oldTitle } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: sample.question }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: sample.answer }] } },
  ];
  if (sample.toolId === 'antigravity') return [
    { type: 'USER_INPUT', content: sample.question },
    { type: 'PLANNER_RESPONSE', content: sample.answer },
  ];
  return [
    { type: 'message', role: 'user', content: sample.question },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: sample.answer }] },
  ];
}

async function writeTranscript(root: string, sample: Sample) {
  const file = path.join(root, ...transcriptRel(sample).split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, transcriptRows(sample).map(row => JSON.stringify(row)).join('\n') + '\n');
}

async function writeMalformed(root: string, sample: Sample) {
  const file = path.join(root, ...transcriptRel(sample).split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  const lines = sample.toolId === 'codex' ? [
    JSON.stringify({ type: 'session_meta', payload: { id: sample.sessionId, cwd: sample.workspace, title: sample.oldTitle } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: sample.question }] } }),
    '{"type":"response_item","payload":',
  ] : sample.toolId === 'antigravity' ? [
    JSON.stringify({ type: 'USER_INPUT', content: sample.question }),
    '[]',
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: sample.answer }),
  ] : [
    JSON.stringify({ type: 'message', role: 'user', content: sample.question, sessionId: 'not-' + sample.sessionId }),
    JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: sample.answer }] }),
  ];
  await writeFile(file, lines.join('\n') + '\n');
}

async function seedIndexes(roots: Record<ToolId, string>, cases: Sample[]) {
  const wb = new DatabaseSync(path.join(roots.workbuddy, 'workbuddy.db'));
  try {
    wb.exec('CREATE TABLE sessions(id,title,custom_title,cwd,deleted_at,status,last_activity_at,updated_at)');
    const insert = wb.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?)');
    for (const sample of cases.filter(entry => entry.toolId === 'workbuddy')) {
      insert.run(sample.sessionId, sample.oldTitle, null, sample.workspace, null, 'completed', 0, 0);
    }
  } finally { wb.close(); }
  const ag = new DatabaseSync(path.join(roots.antigravity, 'conversation_summaries.db'));
  try {
    ag.exec('CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,preview TEXT,workspace_uris TEXT)');
    const insert = ag.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?)');
    for (const sample of cases.filter(entry => entry.toolId === 'antigravity')) {
      insert.run(sample.sessionId, sample.oldTitle, sample.question, JSON.stringify([sample.workspace]));
    }
  } finally { ag.close(); }
}

async function isolatedHome(t: test.TestContext, label: string) {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), `agentbay-p0-${label}-`));

  const rulesDir = path.join(homeDir, 'rules');
  await mkdir(rulesDir);
  const rootOverrides = {} as Record<ToolId, string>;
  for (const toolId of tools) {
    const root = path.join(homeDir, toolId);
    rootOverrides[toolId] = root;
    await mkdir(root, { recursive: true });
    await writeFile(path.join(rulesDir, toolId + '.json'), JSON.stringify({
      toolId, displayName: toolId, roots: [root], lockPatterns: [],
      rules: [
        { pattern: '**', riskTier: 'history', category: 'sessions', description: 'Synthetic history' },
        { pattern: 'brain/**', riskTier: 'history', category: 'sessions', description: 'Synthetic transcript' },
      ],
    }));
  }
  return { homeDir, rulesDir, rootOverrides };
}

// Only exercise the offline adapters in this isolated test process.
delete process.env.ANTIGRAVITY_LS_ADDRESS;
delete process.env.ANTIGRAVITY_CSRF_TOKEN;

function startServer(options: Parameters<typeof createServer>[0]) {
  let current = createServer(options);
  return {
    async api(route: string, payload?: Record<string, unknown>, status = 200) {
      const base = { url: '/api/' + route, headers };
      const response = payload === undefined
        ? await current.app.inject({ ...base, method: 'GET' })
        : await current.app.inject({ ...base, method: 'POST', payload });
      assert.equal(response.statusCode, status, response.body);
      return response.json();
    },
    async close() { await current.app.close(); },
    async restart() { await current.app.close(); current = createServer(options); },
  };
}

function serverOptions(homeDir: string, rulesDir: string, roots: Record<ToolId, string>) {
  return {
    token, homeDir, rulesDir, rootOverrides: roots, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'),
  };
}

test('P0 clients matrix: all three tools scan, read, resolve source, rename and survive restart', async t => {
  const { homeDir, rulesDir, rootOverrides } = await isolatedHome(t, 'matrix');
  const cases = samples(ids, 'ok');
  await seedIndexes(rootOverrides, cases);
  for (const sample of cases) await writeTranscript(rootOverrides[sample.toolId], sample);
  const server = startServer(serverOptions(homeDir, rulesDir, rootOverrides));
  t.after(async () => { await server.close(); await rm(homeDir, {recursive:true,force:true}); });

  let scan = await server.api('scan', {});
  assert.equal(scan.sessions.length, 3);
  for (const sample of cases) {
    const session = scan.sessions.find((row: any) => row.toolId === sample.toolId && row.sessionId === sample.sessionId);
    assert.ok(session, sample.toolId);
    assert.equal(session.canonicalTitle, sample.oldTitle);
    assert.deepEqual(session.originalTitles, []);
    const source = scan.items.find((item: any) => item.toolId === sample.toolId &&
      item.displayPath === transcriptRel(sample));
    assert.ok(source, sample.toolId + ' transcript missing');
    const read = await server.api('conversations/read', { ids: [keyOf(sample)] });
    assert.ok(read.text.includes(sample.question) && read.text.includes(sample.answer), sample.toolId);
    const byTool = await server.api('search?q=' + encodeURIComponent(sample.toolId));
    assert.ok(byTool.sessions.some((row: any) => row.toolId === sample.toolId && row.sessionId === sample.sessionId));
    const bySource = await server.api('search?q=' + encodeURIComponent(sample.sessionId));
    assert.ok(bySource.sessions.some((row: any) => row.toolId === sample.toolId && row.sessionId === sample.sessionId));
    assert.ok(bySource.items.some((item: any) => item.toolId === sample.toolId &&
      item.displayPath === transcriptRel(sample)));
  }

  const preview = await server.api('rename/preview', {
    sessionIds: cases.map(keyOf),
    overrides: Object.fromEntries(cases.map(sample => [keyOf(sample), { customTitle: sample.newTitle }])),
  });
  assert.equal(preview.length, 3);
  for (const sample of cases) {
    const row = preview.find((entry: any) => entry.toolId === sample.toolId && entry.sessionId === sample.sessionId);
    assert.ok(row, sample.toolId);
    assert.equal(row.proposedTitle, sample.newTitle);
    assert.equal(row.willNativeRename, true);
  }
  const applied = await server.api('rename/apply', {
    items: preview.map((row: any) => ({
      toolId: row.toolId, sessionId: row.sessionId,
      newTitle: row.proposedTitle, willNativeRename: row.willNativeRename,
    })),
  });
  assert.equal(applied.nativeRenamed, 3);
  assert.equal(applied.failed, 0);
  assert.equal(applied.unverified, 0);
  for (const sample of cases) {
    const root=rootOverrides[sample.toolId];
    if(sample.toolId==='codex') {
      const raw=await readFile(path.join(root,'session_index.jsonl'),'utf8');
      assert.equal(JSON.parse(raw.trim().split('\n').at(-1)!).thread_name,sample.newTitle);
    } else {
      const wb=sample.toolId==='workbuddy';
      const db=new DatabaseSync(path.join(root,wb?'workbuddy.db':'conversation_summaries.db'),{readOnly:true});
      try {
        const query=wb?'SELECT custom_title AS title FROM sessions WHERE id=?':'SELECT title FROM conversation_summaries WHERE conversation_id=?';
        assert.equal(db.prepare(query).get(sample.sessionId)?.title,sample.newTitle);
      } finally {db.close();}
    }
  }
  scan = await server.api('scan', {});
  for (const sample of cases) {
    const session = scan.sessions.find((row: any) => row.toolId === sample.toolId && row.sessionId === sample.sessionId);
    assert.ok(session, sample.toolId);
    assert.equal(session.canonicalTitle, sample.newTitle);
    assert.equal(session.nativeTitle, sample.oldTitle);
    assert.ok(session.originalTitles.includes(sample.oldTitle));
    const oldSearch = await server.api('search?q=' + encodeURIComponent(sample.oldTitle));
    assert.ok(oldSearch.sessions.some((row: any) => row.toolId === sample.toolId &&
      row.sessionId === sample.sessionId && row.originalTitles.includes(sample.oldTitle)));
    const newSearch = await server.api('search?q=' + encodeURIComponent(sample.newTitle));
    assert.ok(newSearch.sessions.some((row: any) => row.toolId === sample.toolId && row.sessionId === sample.sessionId));
    const read = await server.api('conversations/read', { ids: [keyOf(sample)] });
    assert.ok(read.text.includes(sample.question) && read.text.includes(sample.answer), sample.toolId);
  }

  await server.restart();
  scan = await server.api('scan', {});
  for (const sample of cases) {
    const session = scan.sessions.find((row: any) => row.toolId === sample.toolId && row.sessionId === sample.sessionId);
    assert.ok(session, sample.toolId);
    assert.equal(session.canonicalTitle, sample.newTitle);
    assert.equal(session.nativeTitle, sample.oldTitle);
    assert.ok(session.originalTitles.includes(sample.oldTitle));
    const read = await server.api('conversations/read', { ids: [keyOf(sample)] });
    assert.ok(read.text.includes(sample.question) && read.text.includes(sample.answer), sample.toolId);
    const oldSearch = await server.api('search?q=' + encodeURIComponent(sample.oldTitle));
    assert.ok(oldSearch.sessions.some((row: any) => row.toolId === sample.toolId && row.sessionId === sample.sessionId));
  }
});

test('P0 clients matrix: malformed transcripts degrade safely without hiding sessions, sources or healthy operations', async t => {
  const { homeDir, rulesDir, rootOverrides } = await isolatedHome(t, 'malformed');
  const healthy = samples(ids, 'healthy');
  const broken = samples(brokenIds, 'broken');
  await seedIndexes(rootOverrides, [...healthy, ...broken]);
  for (const sample of healthy) await writeTranscript(rootOverrides[sample.toolId], sample);
  for (const sample of broken) await writeMalformed(rootOverrides[sample.toolId], sample);
  const server = startServer(serverOptions(homeDir, rulesDir, rootOverrides));
  t.after(async () => { await server.close(); await rm(homeDir, {recursive:true,force:true}); });

  let scan = await server.api('scan', {});
  assert.equal(scan.sessions.length, 6);
  for (const sample of healthy) {
    const read = await server.api('conversations/read', { ids: [keyOf(sample)] });
    assert.ok(read.text.includes(sample.question) && read.text.includes(sample.answer), sample.toolId);
  }
  for (const sample of broken) {
    const session = scan.sessions.find((row: any) => row.toolId === sample.toolId && row.sessionId === sample.sessionId);
    assert.ok(session, sample.toolId);
    assert.equal(session.canonicalTitle, sample.oldTitle);
    const source = scan.items.find((item: any) => item.toolId === sample.toolId &&
      item.displayPath === transcriptRel(sample));
    assert.ok(source, sample.toolId + ' malformed transcript missing');
    const denied = await server.api('conversations/read', { ids: [keyOf(sample)] }, 409);
    assert.equal(denied.error, '无法完整读取问答，请检查来源或占用状态');
    assert.ok(!denied.error.includes(homeDir));
    const found = await server.api('search?q=' + encodeURIComponent(sample.sessionId));
    assert.ok(found.sessions.some((row: any) => row.toolId === sample.toolId && row.sessionId === sample.sessionId));
    assert.ok(found.items.some((item: any) => item.toolId === sample.toolId &&
      item.displayPath === transcriptRel(sample)));
  }

  const preview = await server.api('rename/preview', {
    sessionIds: healthy.map(keyOf),
    overrides: Object.fromEntries(healthy.map(sample => [keyOf(sample), { customTitle: sample.newTitle }])),
  });
  const applied = await server.api('rename/apply', {
    items: preview.map((row: any) => ({
      toolId: row.toolId, sessionId: row.sessionId,
      newTitle: row.proposedTitle, willNativeRename: row.willNativeRename,
    })),
  });
  assert.equal(applied.nativeRenamed, 3);

  await server.restart();
  scan = await server.api('scan', {});
  assert.equal(scan.sessions.length, 6);
  for (const sample of healthy) {
    const session = scan.sessions.find((row: any) => row.toolId === sample.toolId && row.sessionId === sample.sessionId);
    assert.equal(session?.canonicalTitle, sample.newTitle);
    const read = await server.api('conversations/read', { ids: [keyOf(sample)] });
    assert.ok(read.text.includes(sample.question) && read.text.includes(sample.answer), sample.toolId);
  }
  for (const sample of broken) {
    const session = scan.sessions.find((row: any) => row.toolId === sample.toolId && row.sessionId === sample.sessionId);
    assert.ok(session, sample.toolId);
    assert.equal(session.canonicalTitle, sample.oldTitle);
    await server.api('conversations/read', { ids: [keyOf(sample)] }, 409);
  }
});

test('modern Antigravity raw_summary preview reports blockedReason read-only and leaves other tools unchanged', async t => {
  const { homeDir, rulesDir, rootOverrides } = await isolatedHome(t, 'ag-preview-blocked');
  const cases = samples(ids, 'blocked');
  await seedIndexes(rootOverrides, cases);
  for (const sample of cases) await writeTranscript(rootOverrides[sample.toolId], sample);
  const dbPath = path.join(rootOverrides.antigravity, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  try { db.exec('ALTER TABLE conversation_summaries ADD COLUMN raw_summary TEXT'); }
  finally { db.close(); }
  const before = await readFile(dbPath);
  const server = startServer(serverOptions(homeDir, rulesDir, rootOverrides));
  t.after(async () => { await server.close(); await rm(homeDir, { recursive: true, force: true }); });

  await server.api('scan', {});
  const preview = await server.api('rename/preview', {
    sessionIds: cases.map(keyOf),
    overrides: Object.fromEntries(cases.map(sample => [keyOf(sample), { customTitle: sample.newTitle }])),
  });
  assert.equal(Array.isArray(preview), true);
  assert.equal(preview.length, 3);
  const blockedReason = '请打开反重力等待连接后重试';
  for (const sample of cases) {
    const entry = preview.find((row: any) => row.toolId === sample.toolId && row.sessionId === sample.sessionId);
    assert.ok(entry, sample.toolId);
    assert.equal(entry.proposedTitle, sample.newTitle);
    assert.equal(entry.willNativeRename, true);
    if (sample.toolId === 'antigravity') assert.equal(entry.blockedReason, blockedReason);
    else assert.equal('blockedReason' in entry, false);
  }
  assert.deepEqual(await readFile(dbPath), before);
  assert.deepEqual((await readdir(rootOverrides.antigravity)).filter(name => name.includes('conversation_summaries')),
    ['conversation_summaries.db']);
  assert.deepEqual(await readdir(path.join(rootOverrides.antigravity, 'annotations')).catch(() => []), []);

  const ag = cases.find(sample => sample.toolId === 'antigravity')!;
  const agRow = preview.find((row: any) => row.toolId === ag.toolId);
  const applied = await server.api('rename/apply', {
    items: [{ toolId: ag.toolId, sessionId: ag.sessionId, newTitle: agRow.proposedTitle, willNativeRename: agRow.willNativeRename }],
  });
  assert.equal(applied.failed, 1);
  assert.equal(applied.results[0].error, '请打开 Antigravity 后重试');
});
