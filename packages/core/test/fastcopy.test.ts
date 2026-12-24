import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { archiveItems, AgentBayLedger, ScanRegistry, removeManifestEntry } from '../dist/index.js';

test('batched archive tracks only new files, serializes collisions, and removes exact manifest rows', async t => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-batch-copy-'));
  const source = path.join(root, 'source'), targetDir = path.join(root, 'archive');
  const registry = new ScanRegistry(), ledger = new AgentBayLedger(':memory:');
  t.after(async () => { ledger.close(); await rm(root, { recursive: true, force: true }); });
  const itemIds: string[] = [];
  for (let i = 0; i < 36; i++) {
    const folder = path.join(source, String(i));
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, i < 3 ? 'same.txt' : 'file' + i);
    await writeFile(file, String(i === 2 ? 1 : i));
    itemIds.push(registry.register({ toolId: 'workspace', path: file, category: 'project_docs',
      riskTier: 'history', locked: false, sizeBytes: 1 }).itemId);
  }
  const prepared: string[] = [], copied: string[] = [], skipped: string[] = [];
  const run = () => archiveItems({ projectId: 'p', itemIds, targetDir, writeRedirectStub: false }, registry, ledger, {
    allowedRoots: [source], allowedArchiveRoots: [root],
    onPrepared(item, entry) {
      assert.ok(existsSync(entry.archivedPath));
      prepared.push(item.itemId);
    },
    onCopied(item, entry) {
      assert.ok(prepared.includes(item.itemId));
      assert.equal(ledger.hasArchiveWithSha('p', entry.originalPath)?.sha256, entry.sha256);
      copied.push(item.itemId);
    },
    onSkipped(_item, reason) { skipped.push(reason); },
  });
  const result = await run();
  assert.equal(result.failedCount, 0);
  assert.equal(result.archivedCount, 35);
  assert.equal(result.versionedCount, 1);
  assert.equal(result.entries[0].archivedPath, path.join(targetDir, 'same.txt'));
  assert.deepEqual(skipped, ['duplicate']);
  assert.equal((await run()).skippedDedupeCount, itemIds.length);
  assert.equal(prepared.length, 35);
  assert.equal(copied.length, 35);
  const rows = () => JSON.parse(readFileSync(result.manifestPath, 'utf8')).entries;
  assert.equal(rows().length, 36);
  const first = result.entries[0];
  assert.equal(removeManifestEntry(targetDir, { ...first, archivedAt: '2001-01-01T00:00:00Z' }), false);
  assert.equal(removeManifestEntry(targetDir, first), true);
  assert.equal(removeManifestEntry(targetDir, first), false);
  assert.equal(rows().length, 35);
});

test('AC09: ENOSPC before publication preserves the previous copy and never recycles the source', async t => {
  const {default:fs} = await import('node:fs/promises');
  const {syncBuiltinESMExports} = await import('node:module');
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-full-'));
  const folder = path.join(root,'work');
  await mkdir(folder);
  const source = path.join(folder, 'draft.md'), targetDir = path.join(root, 'archive');
  const registry = new ScanRegistry(), ledger = new AgentBayLedger(':memory:');
  t.after(async () => { ledger.close(); await rm(root, {recursive:true,force:true}); });
  await writeFile(source,'old');
  const item = registry.register({toolId:'workspace',path:source,category:'project_docs',riskTier:'history',locked:false,sizeBytes:3});
  const recycled: string[] = [];
  const run = (move:boolean) => archiveItems({projectId:'p',itemIds:[item.itemId],targetDir,
    writeRedirectStub:false,trashSourceAfterVerify:move},registry,ledger,{
    allowedRoots:[folder],allowedArchiveRoots:[root],trashFn:async paths=>{recycled.push(...paths);}
  });
  const initial = await run(false);
  assert.equal(initial.archivedCount,1);
  await writeFile(source,'new');
  const original=fs.link;
  let injected=false;
  try {
    fs.link=async () => { injected=true; throw Object.assign(Error('full'),{code:'ENOSPC'}); };
    syncBuiltinESMExports();
    const failed=await run(true);
    assert.equal(injected,true);
    assert.equal(failed.failedCount,1);
    assert.equal(failed.archivedCount,0);
  } finally { fs.link=original; syncBuiltinESMExports(); }
  assert.equal(ledger.countArchives(),1);
  assert.equal(readFileSync(initial.entries[0].archivedPath,'utf8'),'old');
  assert.equal(readFileSync(source,'utf8'),'new');
  assert.deepEqual(recycled,[]);
});

test('memory protection follows ancestors, excludes grouped sources and rechecks stale cleanup plans', async t => {
  const { archiveProtected, filesUnder, createDryRunPlan, executeTrashClean, stageOriginal, stagePath, digest } = await import('../dist/index.js');
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-guard-'));
  const source = path.join(root, 'work'), notes = path.join(source, 'custom'), nested = path.join(notes, 'nested');
  const file = path.join(nested, 'note.md'), sibling = path.join(source, 'public.md'), targetDir = path.join(root, 'archive');
  const registry = new ScanRegistry(), ledger = new AgentBayLedger(':memory:');
  t.after(async () => { ledger.close(); await rm(root, { recursive: true, force: true }); });
  await mkdir(nested, {recursive:true});
  await writeFile(file,'x');
  await writeFile(sibling,'x');
  const item = registry.register({toolId:'workspace', path:file, category:'project_docs',riskTier:'history',locked:false,sizeBytes:1});
  const plan = createDryRunPlan(registry,[item.itemId]);
  assert.equal(plan.items[0].action, 'trash_clean');
  await writeFile(path.join(notes,'.agentbay-protect'),'');
  for (const name of ['projects/记忆/a.md','projects/Memory/b.md','.memory-runtime/state.json','MEMORY.md']) {
    assert.equal(archiveProtected(path.join(root, name)), true);
  }
  assert.equal(archiveProtected(file),true);
  const visible = [];
  for await (const f of filesUnder(source,[source],true)) visible.push(f);
  assert.deepEqual(visible,[sibling]);
  const result = await archiveItems({projectId:'p',targetDir,itemIds:[item.itemId],writeRedirectStub:true},registry,ledger,
    {allowedRoots:[nested],allowedArchiveRoots:[root]});
  assert.equal(result.failedCount,1);
  assert.equal(result.archivedCount,0);
  const cleaned = await executeTrashClean(plan,registry,ledger,{allowedRoots:[nested],trashFn:async()=>{throw Error('unexpected trash');}});
  assert.equal(cleaned.skippedCount,1);
  await assert.rejects(stageOriginal({source:file,target:sibling,stage:stagePath(file,'job'),sha256:await digest(file)}),/Protected/);
  assert.equal(readFileSync(file,'utf8'),'x');
});
