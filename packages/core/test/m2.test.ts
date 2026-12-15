import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  AgentBayLedger, archiveItems, assertSafeArchiveTargetDir, scanAllTools, ScanRegistry,
  type ArchiveRequest, type LedgerEntry,
} from '../dist/index.js';

async function fixture(t: TestContext) {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-m2-'));
  const ledger = new AgentBayLedger(path.join(homeDir, 'db.sqlite'));
  t.after(async () => {
    ledger.close();
    await rm(homeDir, { recursive: true, force: true });
  });
  const folder = path.join(homeDir, '.gemini', 'antigravity', 'brain', 'session');
  const targetDir = path.join(homeDir, 'archive');
  const source = path.join(folder, 'report.md');
  const workspacePath = path.join(homeDir, 'workspace');
  const projectId = 'demo';
  await mkdir(folder, { recursive: true });
  await writeFile(source, 'first');
  await writeFile(path.join(folder, 'meta.json'), JSON.stringify({ cwd: workspacePath }));
  ledger.upsertProject({ projectId, name: 'Example', workspacePath, archiveTargetDir: targetDir });
  const scan = () => scanAllTools({ homeDir, ledger });
  const snapshot = await scan();
  const item = snapshot.items.find(i => i.path === source)!;
  assert.equal(item.projectId, projectId);
  assert.equal(item.unarchivedWarning, true);
  const archive = (changes: Partial<ArchiveRequest> = {}) => archiveItems({
    projectId, targetDir, itemIds: [item.itemId], ...changes,
  }, snapshot.registry, ledger, { allowedRoots: snapshot.allowedRoots, allowedArchiveRoots: [homeDir] });
  return { homeDir, source, targetDir, ledger, archive, scan, snapshot, folder };
}

test('verified copies, incremental versions, redirects, rescan and independent index recovery', async t => {
  const { homeDir, source, targetDir, ledger, archive, scan, folder } = await fixture(t);
  const first = await archive({ copyNotificationPrefix: 'Notice' });
  assert.equal(first.archivedCount, 1);
  assert.equal(first.failedCount, 0);
  assert.match(first.handoffNoticeText, /^Notice/);
  const copy = path.join(targetDir, 'report.md');
  assert.equal(await readFile(source, 'utf8'), 'first');
  assert.deepEqual(await readFile(copy), await readFile(source));
  const sha256 = createHash('sha256').update('first').digest('hex');
  assert.deepEqual(ledger.hasArchiveWithSha('demo', source), { sha256, archivedPath: copy });
  assert.equal(ledger.listLedgerEntries(1)[0].status, 'completed');
  assert.equal(first.manifestPath, path.join(targetDir, '.agentbay', 'manifest.json'));
  assert.deepEqual(first.stubPaths, [source + '.archived.md']);
  const stub = await readFile(first.stubPaths[0], 'utf8');
  for (const part of [sha256, 'demo', 'report.md', first.entries[0].archivedAt]) assert.ok(stub.includes(part));
  const again = await archive();
  assert.equal(again.skippedDedupeCount, 1);
  assert.equal(again.archivedCount, 0);
  assert.equal(ledger.countArchives(), 1);
  const rescan = await scan();
  assert.equal(rescan.overview.archivedCount, 1);
  assert.equal(rescan.items.find(i => i.path === source)?.unarchivedWarning, false);
  assert.equal(rescan.items.some(i => i.path.endsWith('.archived.md')), false);
  assert.equal(rescan.projects[0].archiveTargetDir, targetDir);
  assert.equal(rescan.projects[0].name, 'Example');

  await writeFile(source, 'second');
  assert.equal((await archive({ onConflict: 'skip' })).skippedConflictCount, 1);
  const version = await archive();
  assert.equal(version.versionedCount, 1);
  assert.equal(await readFile(copy, 'utf8'), 'first');
  assert.equal(await readFile(version.entries[0].archivedPath, 'utf8'), 'second');
  assert.equal((await archive()).skippedDedupeCount, 1);
  assert.equal(JSON.parse(await readFile(first.manifestPath, 'utf8')).entries.length, 2);
  assert.deepEqual(ledger.getPendingOrFailedLedger(), []);

  await rename(folder, path.join(homeDir, 'offline'));
  const fresh = new AgentBayLedger(path.join(homeDir, 'fresh.sqlite'));
  try {
    assert.equal(fresh.rebuildArchiveIndexFromManifests([targetDir, targetDir]), 2);
    assert.deepEqual(fresh.listProjectArchives('demo'), ledger.listProjectArchives('demo'));
    await rename(first.manifestPath, path.join(targetDir, 'manifest.json'));
    assert.equal(fresh.rebuildArchiveIndexFromManifests([targetDir]), 0);
  } finally {
    fresh.close();
  }
});

test('directory groups skip links, support disabling stubs and reject unsafe destinations', async t => {
  const { archive, folder, homeDir, source, snapshot, targetDir } = await fixture(t);
  const outside = path.join(homeDir, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'secret'), 'private');
  const link = path.join(folder, 'link');
  await symlink(outside, link, 'junction');
  assert.throws(() => assertSafeArchiveTargetDir(path.join(link, 'nested'), [homeDir]));
  for (const dir of ['~/.codex/output', '~/.workbuddy', '~/.gemini/antigravity/brain']) {
    assert.throws(() => assertSafeArchiveTargetDir(dir));
  }
  const group = snapshot.registry.register({
    toolId: 'antigravity', path: folder, isDirectoryGroup: true, category: 'artifacts',
    riskTier: 'history', sizeBytes: 0, locked: false,
  });
  const result = await archive({ itemIds: [group.itemId], writeRedirectStub: false });
  assert.equal(result.archivedCount, 2);
  assert.deepEqual(result.stubPaths, []);
  await assert.rejects(readFile(source + '.archived.md'), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(targetDir, 'secret')), { code: 'ENOENT' });
  await assert.rejects(archive({ targetDir: folder }));
});

test('source changes between hash and stream fail verification and only remove the incomplete copy', async t => {
  const { archive, ledger, source, targetDir } = await fixture(t);
  const record = ledger.recordLedger.bind(ledger);
  t.mock.method(ledger, 'recordLedger', (entry: LedgerEntry) => {
    record(entry);
    if (entry.status === 'pending' && entry.sha256) writeFileSync(source, 'changed');
  });
  const result = await archive();
  assert.equal(result.failedCount, 1);
  assert.equal(ledger.getPendingOrFailedLedger()[0].status, 'failed');
  assert.equal(ledger.countArchives(), 0);
  assert.equal(await readFile(source, 'utf8'), 'changed');
  await assert.rejects(readFile(path.join(targetDir, 'report.md')), { code: 'ENOENT' });
});

test('archive cleanup only trashes individually verified new copies, rechecking hashes and locks', async t => {
  const { homeDir, targetDir, ledger, folder } = await fixture(t);
  const registry = new ScanRegistry();
  await mkdir(targetDir);
  const names = ['new', 'duplicate', 'conflict', 'locked', 'busy', 'failed', 'changed', 'group'];
  for (const name of names) {
    const file = path.join(folder, name);
    if (name === 'group') {
      await mkdir(file);
      await writeFile(path.join(file, 'child'), 'data');
    } else {
      await writeFile(file, 'data');
    }
    registry.register({
      path: file, toolId: 'workspace', sizeBytes: 4, riskTier: name === 'failed' ? 'protected' : 'history',
      category: 'project_docs', locked: name === 'locked', isDirectoryGroup: name === 'group', fileCount: 1,
    }, async () => name === 'busy');
  }
  await writeFile(path.join(targetDir, 'duplicate'), 'data');
  await writeFile(path.join(targetDir, 'conflict'), 'other');
  const trashed: string[] = [];
  const result = await archiveItems({
    projectId: 'demo', targetDir, itemIds: registry.listAll().map(item => item.itemId),
    writeRedirectStub: false, trashSourceAfterVerify: true, onConflict: 'skip',
  }, registry, ledger, {
    allowedRoots: [folder], allowedArchiveRoots: [homeDir],
    trashFn: async paths => {
      trashed.push(...paths);
      await writeFile(path.join(folder, 'changed'), 'edit'); // Same size, different digest.
    },
  });
  assert.equal(result.trashedSourceCount, 1);
  assert.equal(result.skippedConflictCount, 1);
  assert.equal(result.skippedDedupeCount, 1);
  assert.equal(result.failedCount, 1);
  assert.deepEqual(trashed, [path.join(folder, 'new')]);
  assert.deepEqual(ledger.listLedgerEntries().filter(e => e.opType === 'trash_clean').map(e => e.status), ['completed']);
});

test('archive cleanup stops on trash failure and leaves originals and verified copies intact', async t => {
  const { homeDir, source, targetDir, snapshot, ledger } = await fixture(t);
  let attempts = 0;
  const result = await archiveItems({
    projectId: 'demo', targetDir, itemIds: snapshot.items.map(item => item.itemId),
    trashSourceAfterVerify: true,
  }, snapshot.registry, ledger, {
    allowedRoots: snapshot.allowedRoots, allowedArchiveRoots: [homeDir],
    trashFn: async () => { attempts++; throw new Error('Trash unavailable'); },
  });
  assert.equal(attempts, 1);
  assert.equal(result.trashedSourceCount, 0);
  assert.equal(result.trashFailedCount, 1);
  assert.equal(result.archivedCount, 2);
  assert.equal(await readFile(source, 'utf8'), 'first');
  assert.equal(await readFile(path.join(targetDir, 'report.md'), 'utf8'), 'first');
  assert.equal(ledger.getPendingOrFailedLedger()[0].opType, 'trash_clean');
});
