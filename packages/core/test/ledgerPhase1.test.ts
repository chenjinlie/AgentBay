import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import { AgentBayLedger, type ArchiveManifestEntry, type LedgerEntry, type SessionAliasRecord } from '../dist/index.js';

async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-ledger-phase1-'));
  const file = path.join(dir, 'ledger.sqlite');
  let ledger = new AgentBayLedger(file);
  t.after(async () => {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir,
    reopen() {
      ledger.close();
      ledger = new AgentBayLedger(file);
      return ledger;
    },
    get ledger() { return ledger; },
  };
}

const archive = (overrides: Partial<ArchiveManifestEntry> = {}): ArchiveManifestEntry => ({
  projectId: 'demo', toolId: 'codex', sessionId: 'session-a',
  originalPath: '/synthetic/work/report.md', archivedPath: '/synthetic/old/report.md',
  sha256: 'a'.repeat(64), archivedAt: '2026-01-02T03:04:05.000Z', ...overrides,
});

function rename(itemKey: string, sourcePath: string, targetPath: string, status: LedgerEntry['status'] = 'completed', opType: LedgerEntry['opType'] = 'rename') {
  const alias: SessionAliasRecord = {
    toolId: 'codex', sessionId: 'session-a', nativeTitle: 'Native title',
    canonicalTitle: targetPath, isLocalAlias: false, updatedAt: '2026-01-02T03:04:05.000Z',
  };
  const entry: LedgerEntry = {
    id: `${itemKey}:${status}:${opType}:${sourcePath}`, opType, itemId: itemKey,
    sourcePath, targetPath, status, createdAt: '2026-01-02T03:04:05.000Z',
  };
  return { alias: { ...alias, canonicalTitle: targetPath, sessionId: itemKey.split(':').pop()! }, entry };
}

test('titleHistory returns only completed rename titles, grouped by session and deduplicated', async t => {
  const f = await fixture(t);
  const records = [
    rename('codex:s1', '旧标题', '第一次改名'),
    rename('codex:s1', '旧标题', '重复旧标题'),
    rename('codex:s1', '第一次改名', '第二次改名'),
    rename('workbuddy:s2', 'Original English', '中文｜归档'),
    rename('codex:s3', '仍在等待', '不应出现', 'pending'),
    rename('codex:s3', '清理来源', '不应出现', 'completed', 'trash_clean'),
    rename('codex:s3', '失败来源', '不应出现', 'failed'),
  ];
  f.ledger.applySessionRenames(records);
  const history = f.ledger.titleHistory();
  assert.deepEqual(history.get('codex:s1'), new Set(['旧标题', '第一次改名']));
  assert.deepEqual(history.get('workbuddy:s2'), new Set(['Original English']));
  assert.equal(history.has('codex:s3'), false, 'non-completed and non-rename operations are not title history');
  assert.deepEqual([...history.keys()], ['codex:s1', 'workbuddy:s2']);
  const reopened = f.reopen().titleHistory();
  assert.deepEqual([...reopened.get('codex:s1') ?? []], ['旧标题', '第一次改名']);
  assert.equal(reopened.has('codex:s3'), false);
});

function addJob(ledger: AgentBayLedger, id: string, projectId: string, targetDir: string, status: string, files: Array<{ itemId: string } & Record<string, unknown>>) {
  ledger.saveArchiveJob(id, JSON.stringify({ id, projectId, targetDir, status, updatedAt: 'before' }),
    files.map(file => ({ itemId: file.itemId, data: JSON.stringify(file) })));
}

function jobData(ledger: AgentBayLedger, id: string) {
  return ledger.archiveJobs().find(job => job.data.includes(`"id":"${id}"`))!;
}

test('moveArchive moves only the source mapping, job receipts and manifest paths; undo reverses the newest move', async t => {
  const f = await fixture(t);
  const from = path.join(f.dir, 'archive-a');
  const to = path.join(f.dir, 'archive-b');
  const otherProject = path.join(f.dir, 'other-project');
  const ledger = f.ledger;
  ledger.upsertProject({ projectId: 'demo', name: 'Demo', workspacePath: path.join(f.dir, 'work'), archiveTargetDir: from });
  ledger.upsertProject({ projectId: 'other', name: 'Other', archiveTargetDir: otherProject });
  const moved = archive({ archivedPath: path.join(from, 'report.md') });
  const outside = archive({ originalPath: '/synthetic/work/keep.md', archivedPath: path.join(from, '..', 'elsewhere', 'keep.md'), sha256: 'b'.repeat(64) });
  const foreign = archive({ projectId: 'other', archivedPath: path.join(otherProject, 'foreign.md'), sha256: 'c'.repeat(64) });
  for (const entry of [moved, outside, foreign]) ledger.recordArchiveManifest(entry);
  addJob(ledger, 'job-demo', 'demo', path.join(from, 'nested', 'batch'), 'completed', [
    { itemId: 'item-1', status: 'confirmed', entry: { ...moved } },
  ]);
  addJob(ledger, 'job-other', 'other', path.join(otherProject, 'batch'), 'completed', [{ itemId: 'item-x', status: 'confirmed' }]);
  const beforeJobs = ledger.archiveJobs();
  const digest = 'd'.repeat(64);

  const atSource = ledger.listProjectArchives('demo').filter(row => row.archivedPath.startsWith(from + path.sep));
  ledger.moveArchive('demo', from, to, digest, false, atSource);
  assert.equal(ledger.getProject('demo')?.archiveTargetDir, to);
  assert.deepEqual(ledger.lastMove('demo'), { from, to, digest, previous: from });
  const rows = ledger.listProjectArchives('demo');
  const movedRow = rows.find(row => row.sha256 === moved.sha256)!;
  const outsideRow = rows.find(row => row.sha256 === outside.sha256)!;
  assert.equal(movedRow.archivedPath, path.join(to, 'report.md'));
  assert.equal(outsideRow.archivedPath, outside.archivedPath, 'paths outside the source root stay unchanged');
  assert.equal(movedRow.originalPath, moved.originalPath);
  assert.equal(movedRow.sha256, moved.sha256);
  assert.equal(ledger.listProjectArchives('other')[0].archivedPath, foreign.archivedPath);
  const afterJobs = ledger.archiveJobs();
  const demoJob = afterJobs.find(job => job.data.includes('"id":"job-demo"'))!;
  assert.equal(JSON.parse(demoJob.data).targetDir, path.join(to, 'nested', 'batch'));
  assert.deepEqual(JSON.parse(demoJob.files[0]).entry, { ...moved, archivedPath: path.join(to, 'report.md') });
  assert.deepEqual(afterJobs.find(job => job.data.includes('"id":"job-other"')), beforeJobs.find(job => job.data.includes('"id":"job-other"')));
  assert.ok(ledger.archiveRoots().includes(from));
  assert.ok(ledger.archiveRoots().includes(to));
  assert.equal(ledger.lastMove('missing-project'), undefined);

  const current = ledger.listProjectArchives('demo').filter(row => row.archivedPath.startsWith(to + path.sep));
  assert.deepEqual(current, [movedRow]);
  ledger.moveArchive('demo', to, from, digest, true, current);
  assert.equal(ledger.getProject('demo')?.archiveTargetDir, from);
  assert.equal(ledger.lastMove('demo'), undefined);
  assert.deepEqual(ledger.listProjectArchives('demo'), rows.map(row => row.sha256 === moved.sha256 ? { ...row, archivedPath: moved.archivedPath } : row));

  const reopened = f.reopen();
  assert.equal(reopened.getProject('demo')?.archiveTargetDir, from);
  assert.equal(reopened.listProjectArchives('demo').find(row => row.sha256 === moved.sha256)?.archivedPath, moved.archivedPath);
});

test('moveArchive rejects missing projects, an unregistered source and mismatched manifests without changing any state', async t => {
  const f = await fixture(t);
  const from = path.join(f.dir, 'old');
  const to = path.join(f.dir, 'new');
  const ledger = f.ledger;
  assert.throws(() => ledger.moveArchive('missing', from, to, 'digest', false, []));
  ledger.upsertProject({ projectId: 'unconfigured', name: 'Unconfigured' });
  assert.throws(() => ledger.moveArchive('unconfigured', from, to, 'digest', false, []));

  ledger.upsertProject({ projectId: 'demo', name: 'Demo', archiveTargetDir: from });
  const entry = archive({ archivedPath: path.join(from, 'report.md') });
  ledger.recordArchiveManifest(entry);
  const beforeEntries = ledger.listProjectArchives('demo');
  const snapshot = () => ({
    project: ledger.getProject('demo'), entries: ledger.listProjectArchives('demo'),
    last: ledger.lastMove('demo'), roots: ledger.archiveRoots(), jobs: ledger.archiveJobs(),
  });

  for (const wrong of [[], [{ ...entry, sha256: 'f'.repeat(64) }], [{ ...entry, originalPath: '/wrong' }], [{ ...entry }, { ...entry, originalPath: '/extra' }]]) {
    const before = snapshot();
    assert.throws(() => ledger.moveArchive('demo', from, to, 'digest', false, wrong));
    assert.deepEqual(snapshot(), before);
  }
  const beforeWrongSource = snapshot();
  assert.throws(() => ledger.moveArchive('demo', path.join(f.dir, 'not-current'), to, 'digest', false, beforeEntries));
  assert.deepEqual(snapshot(), beforeWrongSource);

  // An undo cannot borrow another digest, a forged direction, or an arbitrary previous target.
  ledger.moveArchive('demo', from, to, 'digest', false, beforeEntries);
  const afterMove = snapshot();
  for (const args of [['digest-wrong', from, to], ['digest', from, path.join(f.dir, 'forged')]]) {
    assert.throws(() => ledger.moveArchive('demo', args[1], args[2], args[0], true, ledger.listProjectArchives('demo')));
    assert.deepEqual(snapshot(), afterMove);
  }
  assert.deepEqual(beforeEntries, [{ ...entry }]);
});

test('undo failure after manifest and job writes rolls back the entire move atomically', async t => {
  const f = await fixture(t);
  const from = path.join(f.dir, 'old');
  const to = path.join(f.dir, 'new');
  const ledger = f.ledger;
  ledger.upsertProject({ projectId: 'demo', name: 'Demo', archiveTargetDir: from });
  const original = archive({ archivedPath: path.join(from, 'report.md') });
  ledger.recordArchiveManifest(original);
  ledger.moveArchive('demo', from, to, 'digest', false, ledger.listProjectArchives('demo'));
  const atNew = { ...original, archivedPath: path.join(to, 'report.md') };
  // This first job is updated before the deliberately incompatible pending job is seen.
  addJob(ledger, 'completed-first', 'demo', path.join(to, 'batch'), 'completed', [
    { itemId: 'item-1', status: 'confirmed', entry: { ...atNew } },
  ]);
  addJob(ledger, 'pending-second', 'demo', path.join(to, 'other'), 'completed', [
    { itemId: 'item-2', status: 'staged' },
  ]);
  const before = {
    project: ledger.getProject('demo'), entries: ledger.listProjectArchives('demo'), last: ledger.lastMove('demo'),
    roots: ledger.archiveRoots(), jobs: ledger.archiveJobs(),
  };
  const current = ledger.listProjectArchives('demo');
  assert.throws(() => ledger.moveArchive('demo', to, from, 'digest', true, current));
  assert.deepEqual({
    project: ledger.getProject('demo'), entries: ledger.listProjectArchives('demo'), last: ledger.lastMove('demo'),
    roots: ledger.archiveRoots(), jobs: ledger.archiveJobs(),
  }, before);
  assert.equal(ledger.getProject('demo')?.archiveTargetDir, to);
  assert.equal(ledger.lastMove('demo')?.from, from);
  assert.equal(ledger.lastMove('demo')?.to, to);
  assert.equal(ledger.listProjectArchives('demo')[0].archivedPath, atNew.archivedPath);
  const firstJob = ledger.archiveJobs().find(job => job.data.includes('"id":"completed-first"'))!;
  assert.equal(JSON.parse(firstJob.files[0]).entry.archivedPath, atNew.archivedPath);
  assert.equal(jobData(ledger, 'pending-second').files.length, 1);
});

test('move failure after a completed job receipt was updated also restores that receipt and all manifests', async t => {
  const f = await fixture(t);
  const from = path.join(f.dir, 'old');
  const to = path.join(f.dir, 'new');
  const ledger = f.ledger;
  ledger.upsertProject({ projectId: 'demo', name: 'Demo', archiveTargetDir: from });
  const original = archive({ archivedPath: path.join(from, 'report.md') });
  ledger.recordArchiveManifest(original);
  addJob(ledger, 'completed-first', 'demo', path.join(from, 'batch'), 'completed', [
    { itemId: 'item-1', status: 'confirmed', entry: { ...original } },
  ]);
  addJob(ledger, 'incompatible-second', 'demo', path.join(from, 'other'), 'running', []);
  const before = {
    project: ledger.getProject('demo'), entries: ledger.listProjectArchives('demo'), last: ledger.lastMove('demo'),
    roots: ledger.archiveRoots(), jobs: ledger.archiveJobs(),
  };
  assert.throws(() => ledger.moveArchive('demo', from, to, 'digest', false, ledger.listProjectArchives('demo')));
  assert.deepEqual({
    project: ledger.getProject('demo'), entries: ledger.listProjectArchives('demo'), last: ledger.lastMove('demo'),
    roots: ledger.archiveRoots(), jobs: ledger.archiveJobs(),
  }, before);
  assert.equal(ledger.archiveRoots().includes(to), false, 'root registration is part of the transaction');
});
