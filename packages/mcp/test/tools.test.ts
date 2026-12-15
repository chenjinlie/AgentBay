import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentBayLedger } from '@agentbay/core';
import { listArchives, lookupFile } from '../dist/tools.js';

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
