import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentBayLedger } from '@agentbay/core';
import { listArchives, lookupFile, rebuildProjectIndex } from '../dist/tools.js';

test('discovery hides paths and lookup is scoped', t => {
  const ledger = new AgentBayLedger(':memory:');
  t.after(() => ledger.close());
  const entry = {
    projectId: 'a', toolId: 'codex' as const, originalPath: 'private.md',
    archivedPath: 'archive/private.md', archivedAt: new Date().toISOString(), sha256: '0'.repeat(64),
  };
  ledger.recordArchiveManifest(entry);
  const discovery = listArchives(ledger);
  assert.ok(!Array.isArray(discovery));
  assert.deepEqual(discovery.projectIds, ['a']);
  assert.match(discovery.message, /projectId/);
  assert.doesNotMatch(JSON.stringify(discovery), /private\.md/);
  assert.deepEqual(listArchives(ledger, 'a'), [entry]);
  assert.deepEqual(lookupFile(ledger, 'b', 'private'), []);
  assert.throws(() => lookupFile(ledger, '', 'private'), /projectId/);
});

test('rebuild requires explicit directories and keeps recovered paths scoped', t => {
  const root = mkdtempSync(join(tmpdir(), 'agentbay-mcp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = new AgentBayLedger(':memory:');
  t.after(() => ledger.close());
  const updatedAt = new Date().toISOString();
  const entries = ['a', 'b', 'excluded'].map(projectId => {
    const dir = join(root, projectId);
    mkdirSync(join(dir, '.agentbay'), { recursive: true });
    const entry = {
      projectId, toolId: 'codex' as const, originalPath: join(root, projectId + '-private.md'),
      archivedPath: join(dir, 'private.md'), archivedAt: updatedAt,
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    };
    writeFileSync(entry.archivedPath, '');
    writeFileSync(join(dir, '.agentbay', 'manifest.json'), JSON.stringify({
      version: 1, projectId, updatedAt, entries: [entry],
    }));
    return entry;
  });

  assert.throws(() => rebuildProjectIndex(ledger, []), /manifestDirs/);
  assert.throws(() => rebuildProjectIndex(ledger, [join(root, 'a'), '  ']), /manifestDirs/);
  assert.equal(ledger.countArchives(), 0);
  assert.equal(rebuildProjectIndex(ledger, [join(root, 'a'), join(root, 'b')]), 2);
  const discovery = listArchives(ledger);
  assert.ok(!Array.isArray(discovery));
  assert.deepEqual(discovery.projectIds, ['a', 'b']);
  assert.doesNotMatch(JSON.stringify(discovery), /private|agentbay-mcp-/);
  assert.deepEqual(lookupFile(ledger, 'a', 'private'), [entries[0]]);
  assert.deepEqual(listArchives(ledger, 'b'), [entries[1]]);
  assert.deepEqual(listArchives(ledger, 'excluded'), []);
  assert.throws(() => lookupFile(ledger, ' ', 'private'), /projectId/);
});

test('MCP hides previously indexed paths and fails closed if the saved scope is corrupt', async t => {
  const {ScopedLedger,savePrivacy,readPrivacy}=await import('@agentbay/core');
  const home=mkdtempSync(join(tmpdir(),'ab-scope-'));
  const ledger=new ScopedLedger(':memory:',readPrivacy(home));
  t.after(()=>{ledger.close();rmSync(home,{recursive:true,force:true});});
  const secret=join(home,'secret'), out=join(home,'out');
  const entry={projectId:'old',toolId:'codex' as const,originalPath:join(secret,'hidden.md'),
    archivedPath:join(out,'hidden.md'),archivedAt:new Date().toISOString(),sha256:'0'.repeat(64)};
  ledger.recordArchiveManifest(entry);
  assert.deepEqual(lookupFile(ledger,'old','hidden'),[entry]);
  savePrivacy(home,[secret]);
  ledger.changeScope(readPrivacy(home));
  assert.deepEqual(lookupFile(ledger,'old','hidden'),[]);
  assert.deepEqual(listArchives(ledger,'old'),[]);
  assert.deepEqual(ledger.listAuthorizedProjects(),[]);
  assert.throws(()=>rebuildProjectIndex(ledger,[secret]),/排除/);
  writeFileSync(join(home,'.agentbay','privacy.json'),'{"version":1,"excluded":[]}');
  assert.throws(()=>readPrivacy(home));
});
