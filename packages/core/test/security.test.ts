import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentBayLedger, assertPathWithinAllowedRoots, rejectSymlinkOrJunction } from '../dist/index.js';

test('root boundaries and traversal', () => {
  const root = path.join(os.tmpdir(), 'allowed');
  assert.equal(assertPathWithinAllowedRoots(path.join(root, 'file'), [root]), path.join(root, 'file'));
  for (const name of ['../outside', '../allowed-other/file']) {
    assert.throws(() => assertPathWithinAllowedRoots(root + '/' + name, [root]), /outside/);
  }
});

test('rejects links and linked ancestors', async t => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'dir');
  const link = path.join(root, 'link');
  await mkdir(dir);
  await writeFile(path.join(dir, 'file'), 'ok');
  await rejectSymlinkOrJunction(path.join(dir, 'file'));
  await assert.rejects(rejectSymlinkOrJunction(link), { code: 'ENOENT' });
  await symlink(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const target of [link, path.join(link, 'file')]) {
    await assert.rejects(rejectSymlinkOrJunction(target), /junction/);
  }
});

test('both tables accept writes and archive queries stay within a project', t => {
  const ledger = new AgentBayLedger(':memory:');
  t.after(() => ledger.close());
  const entry = {
    projectId: 'a', toolId: 'codex' as const, originalPath: 'notes.md',
    archivedPath: 'a/notes.md', sha256: '0'.repeat(64), archivedAt: new Date().toISOString(),
  };
  ledger.recordLedger({ id: '1', opType: 'archive_copy', sourcePath: entry.originalPath,
    status: 'completed', createdAt: entry.archivedAt });
  ledger.recordArchiveManifest(entry);
  ledger.recordArchiveManifest({ ...entry, projectId: 'b', archivedPath: 'b/notes.md' });
  assert.deepEqual(ledger.listAuthorizedProjects(), ['a', 'b']);
  assert.deepEqual(ledger.listProjectArchives('a'), [entry]);
  assert.deepEqual(ledger.lookupArchivedFile('a', 'notes'), [entry]);
  assert.deepEqual(ledger.lookupArchivedFile('a', 'b/'), []);
  assert.throws(() => ledger.listProjectArchives(' '), /projectId/);
  assert.throws(() => ledger.lookupArchivedFile('', 'notes'), /projectId/);
});
