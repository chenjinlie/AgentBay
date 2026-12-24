import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  AgentBayLedger, classifyRelativePath, createDryRunPlan, executeTrashClean,
  loadToolRules, scanAllTools, searchWorkspace,
} from '../dist/index.js';

const tools = ['antigravity', 'codex', 'workbuddy'] as const;
const lockPatterns = {
  antigravity: ['presence/*.lock'],
  codex: ['thread-writer-locks/**'],
  workbuddy: ['workbuddy.db-wal'],
};

async function fixture(t: TestContext) {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-test-'));
  const dbPath = path.join(homeDir, 'ledger.sqlite');
  const ledger = new AgentBayLedger(dbPath);
  function statuses() {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db.prepare("SELECT status FROM operation_ledger WHERE op_type = 'trash_clean'").all().map(row => row.status);
    } finally {
      db.close();
    }
  }
  t.after(async () => {
    ledger.close();
    await rm(homeDir, { recursive: true, force: true });
  });
  const rulesDir = path.join(homeDir, 'rules');
  await mkdir(rulesDir);
  const rootOverrides = Object.fromEntries(tools.map(id => [id, path.join(homeDir, id)]));
  for (const toolId of tools) {
    await mkdir(rootOverrides[toolId]);
    const rules = [
      ['cache/**', 'safe', 'cache'],
      ['backups/**', 'confirm', 'backup'],
      ['legacy/**', 'safe', 'backup'],
      ['brain/**', 'history', 'artifact'],
      ['sessions/**', 'history', 'session'],
      ['workspace/**', 'history', 'session'],
      ['credentials.json', 'protected', 'credentials'],
      ['projects/**', 'history', 'project'],
    ].map(([pattern, riskTier, category]) => ({ pattern, riskTier, category, description: category }));
    await writeFile(path.join(rulesDir, toolId + '.json'), JSON.stringify({
      toolId, displayName: toolId, roots: ['~/' + toolId], lockPatterns: lockPatterns[toolId], rules,
    }));
  }
  async function add(relative: string, data = '{}') {
    const file = path.join(homeDir, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
    return file;
  }
  const scan = () => scanAllTools({ rulesDir, homeDir, rootOverrides, ledger });
  return { homeDir, rulesDir, ledger, add, scan, statuses };
}

test('scan skips linked directories and honors archive records when warning about artifacts', async t => {
  const { add, scan, ledger, homeDir } = await fixture(t);
  const artifact = await add('antigravity/brain/alpha/task.md', 'notes');
  await add('codex/sessions/bravo.jsonl');
  await add('workbuddy/workspace/example/sessions/3f2a0c4e-1b7d-4a52-9c8e-2d5f6a7b8c9d.json');
  await add('outside/private.txt');
  await symlink(path.join(homeDir, 'outside'), path.join(homeDir, 'codex', 'cache'),
    process.platform === 'win32' ? 'junction' : 'dir');

  const snapshot = await scan();
  assert.equal(snapshot.items.length, 3);
  assert.equal(snapshot.items.find(item => item.path === artifact)?.unarchivedWarning, true);
  assert.deepEqual(new Set(snapshot.sessions.map(session => session.toolId)), new Set(tools));
  const matches = searchWorkspace(snapshot, 'ALPHA');
  assert.equal(matches.items.length, 1);
  assert.match(matches.items[0].displayPath, /brain\/alpha\/task\.md$/);
  assert.ok(!('path' in matches.items[0]));
  assert.deepEqual(matches.sessions.map(session => session.sessionId), ['alpha']);

  ledger.recordArchiveManifest({
    originalPath: artifact, archivedPath: path.join(homeDir, 'archive', 'task.md'),
    projectId: 'example', toolId: 'antigravity', sha256: '0'.repeat(64), archivedAt: new Date().toISOString(),
  });
  const archived = (await scan()).items.find(item => item.path === artifact);
  assert.ok(archived);
  assert.ok(!archived.unarchivedWarning);
});

test('tool locks exclude active sessions from cleaning', async t => {
  const { add, scan } = await fixture(t);
  const active = [
    await add('antigravity/brain/alpha/task.md'),
    await add('codex/sessions/bravo.jsonl'),
    await add('workbuddy/workspace/example/sessions/charlie.json'),
  ];
  await add('antigravity/presence/alpha.lock');
  await add('codex/thread-writer-locks/bravo.lock');
  await add('workbuddy/workbuddy.db-wal');
  const { items, registry } = await scan();
  const ids = active.map(file => {
    const item = items.find(entry => entry.path === file);
    assert.ok(item?.locked, file);
    return item.itemId;
  });
  const plan = createDryRunPlan(registry, ids, { allowConfirmItems: true });
  assert.equal(plan.items.length, ids.length);
  assert.ok(plan.items.every(item => item.action !== 'trash_clean'));
});

test('classification and dry-run protect secrets and gate backup cleanup on confirmation', async t => {
  const { add, scan, rulesDir, homeDir, ledger, statuses } = await fixture(t);
  const configs = await loadToolRules(rulesDir, homeDir);
  assert.deepEqual(new Set(configs.map(config => config.toolId)), new Set(tools));
  assert.deepEqual(await loadToolRules(path.join(homeDir, 'missing')), []);
  assert.equal(configs[0].roots[0], path.join(homeDir, configs[0].toolId));
  const { rules } = configs[0];
  const overlapping = [
    ...rules,
    { ...rules[3], pattern: 'cache/*/trace-*' },
    { ...rules[1], pattern: '**/*.bak' },
    { ...rules[6], pattern: 'cache/private' },
  ];
  assert.equal(classifyRelativePath('cache/x/trace-log', overlapping).riskTier, 'history');
  assert.equal(classifyRelativePath('cache/x/trace-log.bak', overlapping).riskTier, 'confirm');
  assert.equal(classifyRelativePath('cache/private/trace-log.bak', overlapping).riskTier, 'protected');
  assert.equal(classifyRelativePath('cache/a/b/trace-log', overlapping).riskTier, 'safe');
  assert.equal(classifyRelativePath('unknown', rules).riskTier, 'confirm');
  assert.equal(classifyRelativePath('cache/nested/blob', rules).riskTier, 'safe');
  assert.equal(classifyRelativePath('backups/state.bak', rules).category, 'backup');
  assert.equal(classifyRelativePath('credentials.json', rules).riskTier, 'protected');

  const cache = await add('codex/cache/nested/blob', '123');
  const backup = await add('codex/backups/state.bak', '4567');
  const secret = await add('codex/credentials.json');
  const { items, registry, allowedRoots } = await scan();
  const ids = [cache, backup, secret].map(file => {
    const item = items.find(entry => entry.path === file);
    assert.ok(item?.displayPath);
    return item.itemId;
  });
  const plan = createDryRunPlan(registry, ids);
  const actions = new Map(plan.items.map(item => [item.itemId, item.action]));
  assert.deepEqual(ids.map(id => actions.get(id)), ['trash_clean', 'skip', 'reject']);
  const confirmed = createDryRunPlan(registry, ids.slice(0, 2), { allowConfirmItems: true });
  assert.equal(confirmed.items.length, 2);
  assert.ok(confirmed.items.every(item => item.action === 'trash_clean'));
  assert.equal(await readFile(backup, 'utf8'), '4567');
  const trashed: string[] = [];
  const result = await executeTrashClean(confirmed, registry, ledger, {
    allowedRoots, allowConfirmItems: true, trashFn: async paths => { trashed.push(...paths); },
  });
  assert.deepEqual(trashed.sort(), [cache, backup].sort());
  assert.deepEqual(statuses(), ['completed', 'completed']);
  assert.equal(result.trashedCount, 2);
  assert.equal(result.trashedBytes, 7);
  assert.equal(result.actualFreedBytes, 0);
  assert.equal(await readFile(secret, 'utf8'), '{}');
});

test('trash failure stops the batch without deleting any source', async t => {
  const { add, scan, ledger, statuses } = await fixture(t);
  const files = [await add('codex/cache/a'), await add('workbuddy/cache/b')];
  const { items, registry, allowedRoots } = await scan();
  const plan = createDryRunPlan(registry, items.map(item => item.itemId));
  const calls: string[][] = [];
  const result = await executeTrashClean(plan, registry, ledger, {
    allowedRoots, trashFn: async paths => {
      calls.push(paths);
      throw new Error('trash unavailable');
    },
  });
  assert.deepEqual(statuses(), ['failed', 'failed']);
  assert.deepEqual(calls.map(paths => paths.length), [2]);
  assert.equal(result.failedCount, 2);
  assert.equal(result.skippedCount, 0);
  assert.equal(result.trashedBytes, 0);
  assert.equal(result.actualFreedBytes, 0);
  assert.ok(result.errors.length);
  for (const file of files) assert.equal(await readFile(file, 'utf8'), '{}');
});

test('partial trash failure reconciles the entire batch without retrying replacement files', async t => {
  const { add, scan, ledger, statuses } = await fixture(t);
  const a = await add('codex/cache/a');
  const b = await add('workbuddy/cache/b', 'moved');
  const secret = await add('codex/credentials.json');
  const { items, registry, allowedRoots } = await scan();
  const ids = [a, b, secret].map(file => items.find(item => item.path === file)!.itemId);
  const plan = createDryRunPlan(registry, ids);
  const calls: string[][] = [];
  const result = await executeTrashClean(plan, registry, ledger, {
    allowedRoots, trashFn: async paths => {
      calls.push(paths);
      await rename(b, b + '.moved');
      await rename(a, a + '.moved');
      await writeFile(a, 'replacement');
      throw new Error('partial failure');
    },
  });
  assert.deepEqual(calls, [[a, b]]);
  assert.equal(await readFile(a, 'utf8'), 'replacement');
  assert.deepEqual(result.trashedItemIds, [ids[1]]);
  assert.equal(result.trashedBytes, 5);
  assert.equal(result.trashedCount, 1);
  assert.equal(result.failedCount, 1);
  assert.equal(result.skippedCount, 1);
  assert.deepEqual(statuses().sort(), ['completed', 'failed']);
});

test('successful cleanup sends all paths in one recycle call and records them together', async t => {
  const { add, scan, ledger, statuses } = await fixture(t);
  await add('codex/cache/a', '123');
  await add('workbuddy/cache/b', '4567');
  const { items, registry, allowedRoots } = await scan();
  const plan = createDryRunPlan(registry, items.map(item => item.itemId));
  const calls: string[][] = [];
  const result = await executeTrashClean(plan, registry, ledger, {
    allowedRoots, trashFn: async paths => { calls.push(paths); },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 2);
  assert.equal(result.trashedCount, 2);
  assert.equal(result.trashedItemIds.length, 2);
  assert.deepEqual(statuses(), ['completed', 'completed']);
});

test('execution rechecks consent and newly acquired locks after preview', async t => {
  const { add, scan, ledger } = await fixture(t);
  await add('codex/legacy/copy.bak');
  await add('workbuddy/projects/entry');
  const { items, registry, allowedRoots } = await scan();
  const plan = createDryRunPlan(registry, items.map(item => item.itemId), { allowConfirmItems: true });
  assert.deepEqual(plan.items.map(entry => entry.action), ['trash_clean', 'trash_clean']);
  await add('workbuddy/workbuddy.db-wal');
  const result = await executeTrashClean(plan, registry, ledger, {
    allowedRoots, trashFn: async () => { assert.fail('unexpected trash'); },
  });
  assert.equal(result.skippedCount, 2);
  assert.equal(result.failedCount, 0);
});

test('execution rejects a directory replaced by a link after preview', async t => {
  const { add, scan, homeDir, ledger } = await fixture(t);
  const source = await add('codex/cache/file', 'abc');
  const outside = await add('outside/file', 'xyz');
  const { registry, items, allowedRoots } = await scan();
  const plan = createDryRunPlan(registry, [items[0].itemId]);
  await rename(path.dirname(source), path.join(homeDir, 'original'));
  await symlink(path.dirname(outside), path.dirname(source), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await executeTrashClean(plan, registry, ledger, {
    allowedRoots, trashFn: async () => { assert.fail('unexpected trash'); },
  });
  assert.equal(result.skippedCount, 1);
  assert.equal(result.failedCount, 0);
  assert.equal(await readFile(outside, 'utf8'), 'xyz');
});

test('project and title search span tools without exposing workspace paths', async t => {
  const { add, scan, homeDir } = await fixture(t);
  const workspaces = ['shared', 'second'].map(name => path.join(homeDir, name));
  for (const tool of tools) {
    await add(tool + '/sessions/3f2a0c4e-1b7d-4a52-9c8e-2d5f6a7b8c9d.json',
      JSON.stringify({ workspaces, nativeTitle: 'Release notes', canonicalTitle: 'Milestone' }));
  }
  const snapshot = await scan();
  assert.equal(snapshot.projects.length, 2);
  assert.ok(snapshot.sessions.every(s => s.projectIds.length === 2));
  for (const query of ['shared', 'Release', 'Milestone', 'session']) {
    const result = searchWorkspace(snapshot, query);
    assert.equal(result.items.length, 3);
    assert.ok(!JSON.stringify(result).includes(path.basename(homeDir)));
  }
  const plan = createDryRunPlan(snapshot.registry, snapshot.items.map(item => item.itemId));
  assert.ok(plan.items.every(entry => entry.reason.includes('存在未归档成果')));
  const next = await scan();
  assert.equal(next.registry.getById(snapshot.items[0].itemId), undefined);
  snapshot.registry.clear();
  assert.deepEqual(snapshot.registry.listAll(), []);
});

test('unrelated tool locks leave grouped caches reclaimable and cleanup rechecks links', async t => {
  const { add, scan, ledger, homeDir } = await fixture(t);
  await add('antigravity/presence/active.lock');
  await add('codex/thread-writer-locks/active.lock');
  await add('codex/project-metadata-locks/active.lock');
  await add('workbuddy/workbuddy.db-wal');
  for (const tool of tools) {
    await add(tool + '/cache/a', '123');
    await add(tool + '/cache/nested/b', '45');
  }
  const { items, registry, allowedRoots, overview } = await scan();
  const caches = items.filter(item => item.riskTier === 'safe');
  assert.equal(caches.length, 3);
  assert.ok(caches.every(item => !item.locked && !item.sessionId && item.isDirectoryGroup &&
    item.fileCount === 2 && item.sizeBytes === 5));
  assert.equal(overview.reclaimableBytes, 15);
  const plan = createDryRunPlan(registry, caches.map(item => item.itemId));
  assert.ok(plan.items.every(item => item.action === 'trash_clean'));
  await add('outside/private');
  await symlink(path.join(homeDir, 'outside'), path.join(homeDir, 'codex/cache/link'),
    process.platform === 'win32' ? 'junction' : 'dir');
  const trashed: string[] = [];
  const result = await executeTrashClean(plan, registry, ledger, {
    allowedRoots, trashFn: async paths => { trashed.push(...paths); },
  });
  assert.deepEqual(trashed, caches.filter(item => item.toolId !== 'codex').map(item => item.path));
  assert.equal(result.trashedBytes, 10);
  assert.equal(result.skippedCount, 1);
});

test('real codex and workbuddy rules protect temp dirs and sensitive cache filenames', async () => {
  const repoRulesDir = path.resolve(import.meta.dirname, '..', '..', '..', 'rules');
  const configs = await loadToolRules(repoRulesDir, path.join(os.tmpdir(), 'agentbay-rules-home'));
  const byTool = new Map(configs.map(c => [c.toolId, c.rules]));
  const codexRules = byTool.get('codex');
  const wbRules = byTool.get('workbuddy');
  assert.ok(codexRules && wbRules);

  for (const rel of [
    'tmp/notes.txt',
    'tmp/report.docx',
    '.tmp/draft.md',
    '..codex-global-state.json.bak.tmp-123',
  ]) {
    assert.notEqual(classifyRelativePath(rel, codexRules).riskTier, 'safe', 'codex ' + rel);
  }
  for (const rel of [
    'tmp/notes.txt',
    'knowledge-upload-tmp/spec.xlsx',
    'usage-archive/2026-12.json',
  ]) {
    assert.notEqual(classifyRelativePath(rel, wbRules).riskTier, 'safe', 'workbuddy ' + rel);
  }
  for (const sensitive of [
    'cache/report.docx',
    'cache/budget.xlsx',
    'cache/notes.md',
    'cache/state.db',
    'cache/writer.lock',
    'cache/.env',
    'cache/private.key',
    'cache/tool.py',
    'cache/run.ps1',
  ]) {
    assert.equal(classifyRelativePath(sensitive, codexRules).riskTier, 'protected', 'codex ' + sensitive);
    assert.equal(classifyRelativePath(sensitive, wbRules).riskTier, 'protected', 'workbuddy ' + sensitive);
  }
  assert.equal(classifyRelativePath('cache/normal-blob.bin', codexRules).riskTier, 'safe');
});
