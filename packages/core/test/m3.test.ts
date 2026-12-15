import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AgentBayLedger, applyRenames, archiveItems, generateHandoffCard, previewTemplateRenames,
  scanAllTools, searchWorkspace, type SessionRecord,
} from '../dist/index.js';

const session: SessionRecord = {
  toolId: 'codex', sessionId: 'demo', nativeTitle: '修复搜索', canonicalTitle: '修复搜索',
  updatedAt: '2026-03-07T12:00:00', isLocalAlias: false, locked: false, projectIds: ['docs'],
};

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
  assert.equal(previewTemplateRenames([session])[0].proposedTitle, '0307|修复|搜索');
  assert.equal(previewTemplateRenames([session], {
    template: '{topic}-{type}', overrides: { demo: { type: '研究', topic: '性能' } },
  })[0].proposedTitle, '性能-研究');
  assert.equal(previewTemplateRenames([session], {
    overrides: { demo: { customTitle: '自定义' } },
  })[0].proposedTitle, '自定义');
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

test('Antigravity environment bridge updates annotations and reports HTTP failures', async t => {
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
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));
  const request = { ...session, toolId: 'antigravity' as const, newTitle: '新标题' };
  assert.equal(previewTemplateRenames([request])[0].willNativeRename, true);
  assert.equal((await applyRenames([request], ledger)).nativeRenamed, 1);
  const [url, init] = mock.mock.calls[0].arguments;
  assert.equal(url, 'http://localhost:12345/product.v1.ConversationService/UpdateConversation');
  assert.equal(init.method, 'POST');
  assert.equal(new Headers(init.headers).get('X-Codeium-Csrf-Token'), 'fixture');
  assert.deepEqual(JSON.parse(init.body), { conversationId: 'demo', annotations: { title: '新标题' } });
  mock.mock.mockImplementation(async () => new Response(null, { status: 403 }));
  assert.equal((await applyRenames([{ ...request, newTitle: '失败' }], ledger)).failed, 1);
  assert.equal(ledger.getSessionAlias('antigravity', 'demo')?.canonicalTitle, '新标题');
});
