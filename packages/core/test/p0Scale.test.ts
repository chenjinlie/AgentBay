import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { AgentBayLedger, scanAllTools, searchWorkspace } from '../dist/index.js';

const SESSIONS = 3_000;
const PER_PROJECT = [4_000, 4_000, 4_000, 4_000, 5_001];
const SCAN_CAP = 5_000;
const MAX_SCAN_MS = 90_000;
const MAX_RSS_BYTES = 2 * 1024 ** 3;
const MAX_HEAP_GROWTH_BYTES = 512 * 1024 ** 2;

function inside(root: string, target: string) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function inBatches(count: number, run: (index: number) => Promise<unknown>) {
  for (let start = 0; start < count; start += 64) {
    await Promise.all(Array.from({ length: Math.min(64, count - start) }, (_, offset) => run(start + offset)));
  }
}

test('real scan benchmark scales to 3000 conversations and 20000+ project files within limits', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-p0-scale-'));
  const ledger = new AgentBayLedger(':memory:');
  t.after(async () => {
    ledger.close();
    await rm(homeDir, { recursive: true, force: true });
  });

  const rootOverrides = {
    antigravity: path.join(homeDir, 'ag'),
    codex: path.join(homeDir, 'cx'),
    workbuddy: path.join(homeDir, 'wb'),
  };
  await Promise.all(Object.values(rootOverrides).map(root => mkdir(root, { recursive: true })));

  const projects = Array.from({ length: PER_PROJECT.length }, (_, index) =>
    path.join(homeDir, 'projects', `Project-${String(index + 1).padStart(2, '0')}`));
  for (const [index, dir] of projects.entries()) {
    await mkdir(dir, { recursive: true });
    await inBatches(PER_PROJECT[index], file =>
      writeFile(path.join(dir, `p${index}-doc-${String(file).padStart(4, '0')}.md`), `synthetic ${index}-${file}\n`));
    ledger.addScanDir(dir, path.basename(dir));
  }
  const totalProjectFiles = PER_PROJECT.reduce((sum, count) => sum + count, 0);
  assert.ok(totalProjectFiles >= 20_000);

  const sessionsDir = path.join(rootOverrides.codex, 'sessions');
  await mkdir(sessionsDir, { recursive: true });
  await inBatches(SESSIONS, index => writeFile(
    path.join(sessionsDir, `s${String(index).padStart(4, '0')}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: {
      cwd: projects[index % projects.length],
      timestamp: '2026-01-01T00:00:00.000Z',
      title: `规模会话-${index}`,
    } }) + '\n'));

  const scan = () => scanAllTools({
    homeDir, rootOverrides, ledger, allowedArchiveRoots: [homeDir],
  });
  const runs = [];
  for (let run = 1; run <= 2; run++) {
    const before = process.memoryUsage();
    const started = performance.now();
    const snapshot = await scan();
    const elapsedMs = performance.now() - started;
    const after = process.memoryUsage();
    runs.push({
      snapshot, elapsedMs, rssBytes: after.rss, heapUsedBytes: after.heapUsed,
      heapDeltaBytes: after.heapUsed - before.heapUsed,
    });
    const mib = (bytes: number) => (bytes / 1024 ** 2).toFixed(1);
    t.diagnostic(`scan #${run}: ${elapsedMs.toFixed(1)} ms, rss ${mib(after.rss)} MiB, ` +
      `heap ${mib(after.heapUsed)} MiB, heap delta ${mib(after.heapUsed - before.heapUsed)} MiB`);
  }

  const acceptedFiles = PER_PROJECT.reduce((sum, count) => sum + Math.min(count, SCAN_CAP), 0);
  const expectedRoots = [...Object.values(rootOverrides), ...projects].sort();
  const projectNames = projects.map(dir => path.basename(dir));
  for (const [index, run] of runs.entries()) {
    const label = `scan #${index + 1}`;
    const { snapshot, elapsedMs, rssBytes, heapUsedBytes, heapDeltaBytes } = run;
    assert.equal(runs.length, 2);
    assert.ok(Number.isFinite(elapsedMs) && elapsedMs > 0 && elapsedMs < MAX_SCAN_MS, `${label} time limit`);
    assert.ok(rssBytes > 0 && rssBytes < MAX_RSS_BYTES, `${label} RSS limit`);
    assert.ok(heapUsedBytes > 0 && heapUsedBytes < MAX_RSS_BYTES, `${label} heap limit`);
    assert.ok(heapDeltaBytes < MAX_HEAP_GROWTH_BYTES, `${label} heap growth limit`);

    assert.deepEqual(snapshot.toolStatus, { antigravity: 'available', codex: 'available', workbuddy: 'available' });
    assert.equal(snapshot.sessions.length, SESSIONS);
    assert.equal(snapshot.projects.length, projects.length);
    assert.equal(snapshot.items.filter(item => item.toolId === 'codex').length, SESSIONS);
    assert.equal(snapshot.items.filter(item => item.toolId === 'workspace').length, acceptedFiles);
    assert.equal(snapshot.items.length, acceptedFiles + SESSIONS);
    assert.deepEqual([...snapshot.scanRoots].sort(), expectedRoots);
    assert.ok(snapshot.allowedRoots.every(root => inside(homeDir, root)));
    assert.ok(snapshot.items.every(item => inside(homeDir, item.path) && item.path !== homeDir));

    const byName = new Map(snapshot.projects.map(project => [project.name, project]));
    assert.deepEqual([...byName.keys()].sort(), [...projectNames].sort());
    for (const [projectIndex, name] of projectNames.entries()) {
      const project = byName.get(name);
      assert.ok(project);
      assert.equal(project.sessionCount, SESSIONS / projects.length);
      assert.equal(project.itemCount, Math.min(PER_PROJECT[projectIndex], SCAN_CAP) + SESSIONS / projects.length);
      assert.equal(snapshot.partialProjects.has(project.projectId), PER_PROJECT[projectIndex] > SCAN_CAP);
    }
    assert.equal(snapshot.partialProjects.size, 1);

    const normalName = projectNames[0];
    const normal = searchWorkspace(snapshot, normalName);
    assert.equal(normal.sessions.length, 600);
    assert.equal(normal.items.length, 4_600);

    const overflowName = projectNames.at(-1)!;
    const overflowId = byName.get(overflowName)!.projectId;
    const overflow = searchWorkspace(snapshot, overflowName);
    assert.equal(overflow.sessions.length, 600);
    assert.equal(overflow.items.length, 5_600);
    assert.ok(overflow.items.every(item => item.projectIds?.includes(overflowId)));
    assert.equal(snapshot.items.filter(item =>
      item.toolId === 'workspace' && item.projectId === overflowId).length, SCAN_CAP);
    const exposedItems = [...normal.items, ...overflow.items];
    assert.ok(exposedItems.every(item => !('path' in item)));
    assert.ok(exposedItems.every(item => item.displayPath &&
      !path.isAbsolute(item.displayPath) && !path.win32.isAbsolute(item.displayPath) &&
      !item.displayPath.includes(homeDir)));

    const byTitle = searchWorkspace(snapshot, '规模会话-2999');
    assert.equal(byTitle.sessions.length, 1);
    assert.equal(byTitle.sessions[0].sessionId, 's2999');
    assert.equal(byTitle.items.length, 1);
    assert.equal(byTitle.items[0].sessionId, 's2999');

    const byFile = searchWorkspace(snapshot, 'p0-doc-3999.md');
    assert.equal(byFile.sessions.length, 0);
    assert.equal(byFile.items.length, 1);
    assert.equal(byFile.items[0].displayPath, 'p0-doc-3999.md');
    assert.equal(byFile.items[0].projectId, byName.get(normalName)!.projectId);
  }
});
