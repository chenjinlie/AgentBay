import { portablePath } from '@agentbay/core';
import assert from 'node:assert/strict';
import { mkdtemp, rename, utimes, mkdir, writeFile, readFile, rm, realpath, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from '../dist/server.js';

async function fixture(t: test.TestContext, n = 1) {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-queue-'));
  const dir = path.join(homeDir, 'notes'), target = path.join(homeDir, 'out');
  await mkdir(dir);
  for (let i = 0; i < n; i++) await writeFile(path.join(dir, i + '.md'), 'file' + i);
  const recycled: string[] = [];
  const options = { trashFn: async (files: string[]) => {
    for (const file of files) {
      await rename(file, path.join(homeDir, path.basename(file)));
      recycled.push(file);
    }
  }, token:'qtest', ledgerDbPath: path.join(homeDir, 'ledger.sqlite'), homeDir, allowedArchiveRoots: [homeDir] };
  let { app } = createServer(options);
  const restart = async () => { await app.close(); app = createServer(options).app; };
  t.after(async () => { await app.close(); await rm(homeDir, {recursive:true,force:true}); });
  async function api(url: string, payload?: object, status = 200) {
    const res = await app.inject({ url: '/api/' + url, method: payload ? 'POST' : 'GET', payload,
      headers: { host:'127.0.0.1:4318', 'x-agentbay-token':options.token } });
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  }
  await api('scan-dirs', {dirPath:dir});
  const snapshot = await api('scan', {});
  const body = {projectId:snapshot.projects[0].projectId, targetDir:target,
    itemIds:snapshot.items.map((item:{itemId:string})=>item.itemId)};
  const submit = async (stage = false) => (await api('archive-jobs', {...body,trashSourceAfterVerify:stage},202)).job;
  const action = async (id:string, name:string) => (await api('archive-jobs/' + id + '/' + name, {})).job;
  async function wait(id:string) {
    for (let i=0;i<500;i++) {
      const j = (await api('archive-jobs')).jobs.find((j:{id:string})=>j.id===id);
      if (!['queued','running','undoing'].includes(j.status)) return j;
      await delay(20);
    }
    throw Error('timeout');
  }
  return {submit,action,wait,api,dir,target,body,restart,recycled,options};
}

test('different names with identical content are flagged in preview and preserved after repeat jobs', async t => {
  const {dir,target,api,body,wait} = await fixture(t,2);
  await writeFile(path.join(dir,'1.md'),'file0');
  const snapshot = await api('scan',{});
  const params = {...body,itemIds:snapshot.items.map((i:{itemId:string})=>i.itemId)};
  const preview = await api('archive-preview',params);
  assert.match(preview.files[1].sameContentName,/^[01]\.md$/);
  const run = async () => wait((await api('archive-jobs',params,202)).job.id);
  assert.equal((await run()).copied,2);
  assert.equal((await run()).skipped,2);
  for (const name of ['0.md','1.md']) assert.equal(await readFile(path.join(target,name),'utf8'),'file0');
  const after = await api('archive-preview',{...params,itemIds:[params.itemIds[0]]});
  assert.ok(after.files[0].sameContentName);
});

test('queued archive is nonblocking, resumable, deduplicated and undo restores originals after restart', async t => {
  const {submit, action,wait,api,body,dir,target,restart} = await fixture(t, 24);
  const j = await submit(true);
  assert.equal(j.status,'queued');
  await api('archive-jobs',body,409);
  await action(j.id,'pause');
  await restart();
  assert.equal((await wait(j.id)).status,'paused');
  await api('scan',{});
  await action(j.id,'resume');
  const done = await wait(j.id);
  assert.equal(done.staged,24,JSON.stringify(done));
  assert.equal(done.status,'completed');
  assert.equal((await readdir(dir)).length,1);
  assert.equal((await api('scan',{})).items.length,0);
  await restart();
  await api('archive-jobs/'+j.id+'/undo',{itemId:'invalid'},409);
  await api('archive-jobs/'+j.id+'/undo',{itemId:done.files[0].itemId});
  const partial = await wait(j.id);
  assert.equal(partial.staged,23);
  assert.equal(partial.canUndo,true);
  await action(j.id,'undo');
  assert.equal((await wait(j.id)).status,'undone');
  assert.equal((await readdir(dir)).length,24);
  assert.equal(await readFile(path.join(dir,'0.md'),'utf8'),'file0');
  await assert.rejects(readFile(path.join(target,'0.md')));
  assert.equal((await api('scan',{})).archivedCount,0);
});

test('undo after restart preserves a second source committed to the manifest before indexing', async t => {
  const {submit,action,wait,target,restart,dir} = await fixture(t);
  const first = await submit();
  assert.equal((await wait(first.id)).copied,1);
  const {manifestPathFor}=await import('../../core/dist/manifest.js');
  const file = manifestPathFor(target);
  const manifest = JSON.parse(await readFile(file,'utf8'));
  manifest.entries.push({...manifest.entries[0],toolId:'codex',sessionId:'second'});
  await writeFile(file,JSON.stringify(manifest));
  await restart();
  await action(first.id,'undo');
  const result = await wait(first.id);
  assert.equal(result.status,'undone');
  assert.equal(result.files[0].error,'共用副本已保留');
  assert.equal(await readFile(path.join(target,'0.md'),'utf8'),'file0');
  assert.equal(await readFile(path.join(dir,'0.md'),'utf8'),'file0');
  const entries = JSON.parse(await readFile(file,'utf8')).entries;
  assert.equal(entries.length,1);
  assert.equal(entries[0].sessionId,'second');
});

test('copy-only job preserves later edits, retries conflicts and never deletes preexisting duplicates', async t => {
  const {submit,action,wait,dir,target} = await fixture(t,2);
  await mkdir(target);
  await writeFile(path.join(target,'1.md'),'file1');
  const j = await submit();
  const done = await wait(j.id);
  assert.equal(done.skipped,1);
  assert.equal(done.copied,1);
  await writeFile(path.join(target,'0.md'),'edited');
  await action(j.id,'undo');
  assert.equal((await wait(j.id)).status,'partial');
  assert.equal(await readFile(path.join(target,'0.md'),'utf8'),'edited');
  await writeFile(path.join(target,'0.md'),'file0');
  await action(j.id,'retry');
  assert.equal((await wait(j.id)).status,'undone');
  assert.equal(await readFile(path.join(target,'1.md'),'utf8'),'file1');
  assert.equal(await readFile(path.join(dir,'0.md'),'utf8'),'file0');
});

test('a same-size replacement with restored mtime cannot be staged under the old selection', async t => {
  const {dir, target, api, body, wait, recycled} = await fixture(t);
  const file = path.join(dir, '0.md');
  await utimes(file, 100, 100);
  const scan = await api('scan', {});
  await rename(file, path.join(dir, 'saved.md'));
  await writeFile(file, 'other');
  await utimes(file, 100, 100);
  const selected = {...body, itemIds:[scan.items[0].itemId], trashSourceAfterVerify:true};
  const direct = await api('archive', selected);
  assert.equal(direct.failedCount, 1);
  assert.equal(direct.trashedSourceCount, 0);
  const {job} = await api('archive-jobs', selected, 202);
  const done = await wait(job.id);
  assert.equal(done.status, 'failed');
  assert.equal(done.staged, 0);
  assert.equal(await readFile(file, 'utf8'), 'other');
  assert.equal(await readFile(path.join(dir, 'saved.md'), 'utf8'), 'file0');
  await assert.rejects(readFile(path.join(target, '0.md')), {code:'ENOENT'});
  assert.deepEqual(recycled, []);
});

test('cancel stops pending batches and an unrelated scan remains available', async t => {
  const {submit,action,api,wait} = await fixture(t,32);
  const j = await submit();
  await action(j.id,'cancel');
  const scan = await api('scan',{});
  assert.equal(scan.items.length,32);
  assert.equal((await wait(j.id)).status,'cancelled');
});

test('partial expiry is not replayed on restart and both archive copies survive', async t => {
  const {submit,wait,restart,api,options,target} = await fixture(t,2);
  const job = await submit(true);
  assert.equal((await wait(job.id)).staged,2);
  let calls = 0;
  const recycle = options.trashFn;
  options.trashFn = async paths => {
    calls++;
    await recycle([paths[0]]);
    throw Error('interrupted after first move');
  };
  const now = Date.now();
  t.mock.method(Date,'now',()=>now + 8*86400000);
  await restart();
  for (let i=0;i<100 && !calls;i++) { await api('archive-jobs'); await delay(20); }
  assert.equal(calls,1);
  await restart();
  const [current] = (await api('archive-jobs')).jobs;
  assert.equal(current.unconfirmed,2);
  assert.equal(current.canUndo,false);
  assert.equal(current.staged,0);
  assert.equal(calls,1);
  for (const i of [0,1]) assert.equal(await readFile(path.join(target,i+'.md'),'utf8'),'file'+i);
});

test('only expired and verified staged originals reach the recycler on service startup', async t => {
  const {submit,wait,restart,api,recycled,target} = await fixture(t,2);
  const job = await submit(true);
  assert.equal((await wait(job.id)).staged,2);
  await restart();
  await api('archive-jobs');
  assert.equal(recycled.length,0);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 8 * 86400000);
  await writeFile(path.join(target, '1.md'), 'edited');
  await restart();
  await api('archive-jobs');
  await delay(100);
  assert.ok(!recycled.some(file => path.basename(file)==='1.md'));
  await writeFile(path.join(target, '1.md'), 'file1');
  await restart();
  for (let n=0;n<100;n++) {
    const [current] = (await api('archive-jobs')).jobs;
    // Expiry persists 'unconfirmed' before crossing the OS boundary, so a zero
    // staged count alone does not mean the recycler call has finished.
    if (!current.staged && !current.files.some((f:{status:string})=>f.status==='unconfirmed')) break;
    await delay(20);
  }
  assert.equal(recycled.length,2);
  assert.equal((await wait(job.id)).canUndo,false);
});

test('project material classification stores documents below the category and undo removes the right manifest entry',async t=>{
  const {api,body,target,wait,action,dir}=await fixture(t,1);
  const {job}=await api('archive-jobs',{...body,projectMaterials:true,classify:true},202);
  const result=await wait(job.id);
  assert.equal(result.copied,1,JSON.stringify(result));
  const out=path.join(target,'文档','0.md');
  assert.equal(await readFile(out,'utf8'),'file0');
  await action(job.id,'undo');
  assert.equal((await wait(job.id)).status,'undone');
  await assert.rejects(readFile(out),{code:'ENOENT'});
  assert.equal(await readFile(path.join(dir,'0.md'),'utf8'),'file0');
});

test('a lost archive copy invalidates a confirmed source cleanup',async t=>{
  const {api,body,target,wait,submit,dir,recycled}=await fixture(t,1);
  const result=await wait((await submit()).id);
  assert.equal(result.copied,1);
  const plan=await api('dry-run',{itemIds:body.itemIds,allowConfirmItems:true});
  assert.equal(plan.items[0].action,'trash_clean');
  await rename(path.join(target,'0.md'),path.join(target,'other.md'));
  const r=await api('clean',{planId:plan.planId,allowConfirmItems:true});
  assert.equal(r.skippedCount,1);
  assert.equal(recycled.length,0);
  assert.equal(await readFile(path.join(dir,'0.md'),'utf8'),'file0');
});
test('retention review is strict at the cutoff and excludes unknown, future and busy sessions',async()=>{
  const {reviewAge}=await import('../dist/review.js');
  const now=Date.UTC(2026,11,18,14), cutoff=now-30*86400000;
  const age=(at:number,locked=false)=>reviewAge({updatedAt:new Date(at).toISOString(),locked},30,now);
  assert.equal(age(cutoff-1),'older');
  assert.equal(age(cutoff),'keep');
  assert.equal(age(cutoff+1),'keep');
  assert.equal(age(cutoff-1,true),'busy');
  assert.equal(age(now+1),'unknown');
  assert.equal(reviewAge({updatedAt:'',locked:false},30,now),'unknown');
  assert.equal(reviewAge({updatedAt:'',locked:false},0,now),'keep');
});

test('archive review distinguishes the same source from another item and detects manual edits',async t=>{
  const {api,body,target,wait,submit,dir}=await fixture(t,1);
  const {projectId}=body;
  await api('projects/'+encodeURIComponent(projectId)+'/target',{archiveTargetDir:target});
  await api('archive-jobs',{...body,expectedTarget:'old'},409);
  assert.equal((await wait((await submit()).id)).copied,1);
  await writeFile(path.join(dir,'0.md'),'replacement');
  const snapshot=await api('scan',{});
  const item=snapshot.items.find((i:any)=>i.displayPath.endsWith('0.md'));
  const {job}=await api('archive-jobs',{projectId,itemIds:[item.itemId]},202);
  assert.equal((await wait(job.id)).copied,1);
  const review=async()=> (await api('archive-versions',{projectId})).groups;
  const groups=await review();
  assert.equal(groups.length,1);
  assert.deepEqual(groups[0].copies.map((c:any)=>c.state).sort(),['current','different']);
  await writeFile(path.join(target,'0.md'),'manual change');
  assert.ok((await review())[0].copies.some((c:any)=>c.state==='edited'));
  assert.equal(await readFile(path.join(target,'0.md'),'utf8'),'manual change');
  assert.equal(await readFile(path.join(dir,'0.md'),'utf8'),'replacement');
});
async function twoVersions(t:test.TestContext) {
  const f=await fixture(t,1);
  const {api,body,target,wait,submit,dir}=f;
  const {projectId}=body;
  await api('projects/'+encodeURIComponent(projectId)+'/target',{archiveTargetDir:target});
  const first=await submit();
  assert.equal((await wait(first.id)).copied,1);
  const source=path.join(dir,'0.md');
  await writeFile(source,'new version');
  const snapshot=await api('scan',{});
  const item=snapshot.items.find((i:any)=>i.displayPath.endsWith('0.md'));
  const {job}=await api('archive-jobs',{projectId,itemIds:[item.itemId]},202);
  assert.equal((await wait(job.id)).copied,1);
  const review=(confirm?:string,status=200)=>api('archive-versions',{projectId,confirm},status);
  const plan=await review();
  assert.ok(plan.token,JSON.stringify(plan));
  const keep=plan.groups[0].copies.find((c:any)=>c.state==='current');
  return {...f,first,source,old:path.join(target,'0.md'),keep:path.join(target,keep.name),review,plan};
}

test('version retirement requires a one-use preview, preserves the original and latest, survives restart',async t=>{
  const {source,old,keep,review,plan,recycled,restart,api,first}=await twoVersions(t);
  assert.equal(recycled.length,0);
  const retired=await review(plan.token);
  assert.equal(retired.retired,1);
  assert.deepEqual(retired.unresolved,[]);
  // Moving a staged original into the same-volume recycle area does not free
  // its logical byte size. The reported value is the measured volume delta,
  // which can include unrelated filesystem activity on a shared test volume.
  assert.equal(retired.diskUnknown,false);
  assert.equal(retired.actualFreedBytes,retired.diskDelta.totalChange);
  assert.equal(retired.diskDelta.unknown,false);
  assert.equal(retired.diskDelta.knownChange,retired.actualFreedBytes);
  assert.equal(retired.diskRecords.length,1);
  assert.equal(retired.diskRecords[0].operation,'recycle');
  assert.deepEqual(retired.diskRecords[0].paths,[portablePath(old)]);
  assert.equal(retired.diskRecords[0].actualFreedBytes,retired.diskRecords[0].delta.totalChange);
  assert.equal(retired.diskRecords[0].unknown,false);
  assert.notEqual(retired.actualFreedBytes,Buffer.byteLength('file0'));
  for(const volume of retired.diskDelta.volumes) assert.equal(volume.change,volume.after-volume.before);
  await review(plan.token,409);
  assert.deepEqual(recycled,[old]);
  assert.equal(await readFile(source,'utf8'),'new version');
  assert.equal(await readFile(keep,'utf8'),'new version');
  await restart();
  await api('scan',{});
  assert.deepEqual((await review()).groups,[]);
  assert.equal((await api('archive-jobs')).jobs.find((j:any)=>j.id===first.id).canUndo,false);
});

for(const changed of ['source','old','keep'] as const) {
  test('version retirement refuses edits after confirmation preview: '+changed,async t=>{
    const f=await twoVersions(t);
    await writeFile(f[changed],'edited after preview');
    assert.equal((await f.review(f.plan.token)).retired,0);
    assert.deepEqual(f.recycled,[]);
    assert.equal(await readFile(f[changed],'utf8'),'edited after preview');
    assert.equal((await f.review()).token,undefined);
  });
}
test('version retirement refuses an old preview after a rescan',async t=>{
  const f=await twoVersions(t);
  await f.api('scan',{});
  await f.review(f.plan.token,409);
  assert.deepEqual(f.recycled,[]);
});

for(const moved of [false,true]) {
  test('version retirement restart reconciles metadata without repeating a move: '+moved,async t=>{
    const f=await twoVersions(t);
    const {DatabaseSync}=await import('node:sqlite');
    const db=new DatabaseSync(f.options.ledgerDbPath);
    try {
      db.prepare("UPDATE archive_job_files SET data=json_set(data,'$.status','retiring') WHERE job_id=?").run(f.first.id);
    } finally { db.close(); }
    if(moved) await rename(f.old,f.old+'.recovered');
    await f.restart();
    await f.api('scan',{});
    const result=await f.review();
    assert.equal(!!result.token,!moved);
    assert.equal(result.groups.length,moved?0:1);
    assert.deepEqual(f.recycled,[]);
    assert.equal(await readFile(f.keep,'utf8'),'new version');
    assert.equal(await readFile(moved?f.old+'.recovered':f.old,'utf8'),'file0');
    const jobs=await f.api('archive-jobs');
    assert.equal(jobs.jobs.find((j:any)=>j.id===f.first.id).files[0].status,moved?'retired':'copied');
  });
}

test('version retirement keeps a shared copy and invalidates prior consent',async t=>{
  const f=await twoVersions(t);
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(f.options.ledgerDbPath);
  try {
    db.prepare(`INSERT INTO archive_manifests(project_id,tool_id,session_id,original_path,archived_path,sha256,archived_at)
      SELECT project_id,tool_id,session_id,original_path||'.other',archived_path,sha256,archived_at
      FROM archive_manifests WHERE archived_path=?`).run(f.old);
  } finally { db.close(); }
  assert.equal((await f.review(f.plan.token)).retired,0);
  assert.equal((await f.review()).token,undefined);
  assert.deepEqual(f.recycled,[]);
});

test('version retirement needs a fresh preview after recycler failure',async t=>{
  const f=await twoVersions(t);
  f.options.trashFn=async()=>{throw Error('unavailable');};
  await f.restart();
  await f.api('scan',{});
  const plan=await f.review();
  assert.equal((await f.review(plan.token)).retired,0);
  assert.equal(await readFile(f.old,'utf8'),'file0');
  await f.review(plan.token,409);
  assert.ok((await f.review()).token);
});

test('version retirement handles multiple generations with one verified survivor',async t=>{
  const f=await twoVersions(t);
  await writeFile(f.source,'third generation');
  const view=await f.api('scan',{});
  const item=view.items.find((i:any)=>i.displayPath.endsWith('0.md'));
  const {job}=await f.api('archive-jobs',{projectId:f.body.projectId,itemIds:[item.itemId]},202);
  assert.equal((await f.wait(job.id)).copied,1);
  const plan=await f.review();
  assert.equal(plan.groups[0].copies.filter((c:any)=>c.candidate).length,2);
  const keep=plan.groups[0].copies.find((c:any)=>c.state==='current');
  assert.equal((await f.review(plan.token)).retired,2);
  assert.equal(await readFile(path.join(f.target,keep.name),'utf8'),'third generation');
  assert.deepEqual((await f.review()).groups,[]);
});

test('version retirement refuses corrupt manifest without recycling anything',async t=>{
  const f=await twoVersions(t);
  const {manifestPathFor}=await import('../../core/dist/manifest.js');
  await writeFile(manifestPathFor(f.target),'broken');
  assert.equal((await f.review(f.plan.token)).retired,0);
  assert.deepEqual(f.recycled,[]);
  assert.equal(await readFile(f.old,'utf8'),'file0');
});

test('a new destination collision after confirmation cannot silently redirect a queued copy',async t=>{
  const {api,body,target,wait,dir}=await fixture(t);
  const {files}=await api('archive-preview',body);
  await api('archive-jobs',{...body,confirmedFiles:[]},400);
  await mkdir(target);
  await writeFile(path.join(target,'0.md'),'someone else');
  const {job}=await api('archive-jobs',{...body,confirmedFiles:files,trashSourceAfterVerify:true},202);
  assert.equal((await wait(job.id)).status,'failed');
  assert.equal(await readFile(path.join(target,'0.md'),'utf8'),'someone else');
  assert.equal(await readFile(path.join(dir,'0.md'),'utf8'),'file0');
  assert.deepEqual((await readdir(target)).filter(f=>!f.startsWith('.agentbay')),['0.md']);
});

test('archive preview reports new, duplicate, update and conflict without writing',async t=>{
  const {api,body,target,dir,wait,submit}=await fixture(t,1);
  const first=await api('archive-preview',body);
  assert.deepEqual(first.files.map((f:any)=>f.status),['new']);
  assert.equal(first.files[0].itemId,body.itemIds[0]);
  assert.equal(first.files[0].path,portablePath(path.join(target,'0.md')));
  await assert.rejects(readdir(target),{code:'ENOENT'});
  const job=await submit();
  assert.equal((await wait(job.id)).copied,1);
  const second=await api('archive-preview',body);
  assert.deepEqual(second.files.map((f:any)=>f.status),['duplicate']);
  assert.equal(second.files[0].path,portablePath(path.join(target,'0.md')));
  await writeFile(path.join(dir,'0.md'),'updated');
  const scan=await api('scan',{});
  const item=scan.items.find((i:any)=>i.displayPath.endsWith('0.md'));
  const third=await api('archive-preview',{...body,itemIds:[item.itemId]});
  assert.equal(third.files[0].status,'update');
  assert.equal(third.files[0].previousPath,portablePath(path.join(target,'0.md')));
  assert.ok(third.files[0].path.includes('.v2.'));
  assert.deepEqual((await readdir(target)).filter((name:string)=>!name.startsWith('.agentbay')),['0.md']);
  await writeFile(path.join(target,'0.md'),'manual change');
  const fourth=await api('archive-preview',{...body,itemIds:[item.itemId]});
  assert.equal(fourth.files[0].status,'conflict');
  assert.deepEqual((await readdir(target)).filter((name:string)=>!name.startsWith('.agentbay')),['0.md']);
});

test('archive preview detects same-batch collisions, skips on conflict and reports missing sources',async t=>{
  const {api,body,target,dir}=await fixture(t,1);
  await mkdir(path.join(dir,'a'));
  await mkdir(path.join(dir,'b'));
  await writeFile(path.join(dir,'a','same.md'),'one');
  await writeFile(path.join(dir,'b','same.md'),'two');
  const scan=await api('scan',{});
  const ids=scan.items.filter((i:any)=>i.displayPath.endsWith('same.md')).map((i:any)=>i.itemId);
  assert.equal(ids.length,2);
  const preview=await api('archive-preview',{...body,itemIds:ids});
  assert.deepEqual(preview.files.map((f:any)=>f.status),['new','conflict']);
  assert.equal(preview.files[0].path,portablePath(path.join(target,'same.md')));
  assert.ok(preview.files[1].path.includes('.v2.'));
  const skip=await api('archive-preview',{...body,itemIds:ids,onConflict:'skip'});
  assert.equal(skip.files[1].status,'skip');
  await assert.rejects(readdir(target),{code:'ENOENT'});
  const zero=scan.items.find((i:any)=>i.displayPath.endsWith('0.md'));
  await rm(path.join(dir,'0.md'));
  const missing=await api('archive-preview',{...body,itemIds:[zero.itemId]});
  assert.equal(missing.files[0].status,'unavailable');
  await assert.rejects(readdir(target),{code:'ENOENT'});
});

test('staged synthetic xlsx writes a stub with the verified archive path and sha256, and undo keeps the stub',async t=>{
  const {api,body,dir,target,wait,action}=await fixture(t);
  const source=path.join(dir,'book.xlsx');
  const content=Buffer.concat([Buffer.from([0x50,0x4b,0x03,0x04,0x14,0x00,0x00,0x00]),Buffer.from('synthetic xlsx')]);
  await writeFile(source,content);
  const scan=await api('scan',{});
  const item=scan.items.find((i:any)=>i.displayPath.endsWith('book.xlsx'));
  assert.ok(item);
  const {job}=await api('archive-jobs',{...body,itemIds:[item.itemId],writeRedirectStub:true,trashSourceAfterVerify:true},202);
  const done=await wait(job.id);
  assert.equal(done.status,'completed');
  assert.equal(done.staged,1);
  assert.equal(done.files[0].status,'staged');
  const record=(await api('archives?projectId='+body.projectId)).archives
    .find((r:any)=>r.archivedPath===portablePath(path.join(target,'book.xlsx')));
  assert.ok(record);
  const stubPath=path.join(dir,'book.xlsx.archived.md');
  const stub=await readFile(stubPath,'utf8');
  assert.match(stub,new RegExp(record.sha256,'i'));
  assert.ok(stub.replace(/\\\\/g,'\\').replaceAll('\\','/').includes(record.archivedPath));
  await assert.rejects(readFile(source),{code:'ENOENT'});
  await action(job.id,'undo');
  const undone=await wait(job.id);
  assert.equal(undone.status,'undone');
  assert.deepEqual(await readFile(source),content);
  assert.equal(await readFile(stubPath,'utf8'),stub);
  await assert.rejects(readFile(path.join(target,'book.xlsx')),{code:'ENOENT'});
});

test('staging without the stub option creates no redirect stub',async t=>{
  const {api,body,dir,wait}=await fixture(t);
  const {job}=await api('archive-jobs',{...body,writeRedirectStub:false,trashSourceAfterVerify:true},202);
  const done=await wait(job.id);
  assert.equal(done.status,'completed');
  assert.equal(done.staged,1);
  assert.deepEqual((await readdir(dir)).filter(name=>name.endsWith('.archived.md')),[]);
});

test('a stub write failure records the error and leaves the original source un-staged',async t=>{
  const {api,body,dir,target,wait}=await fixture(t);
  const scan=await api('scan',{});
  const stubPath=path.join(dir,'0.md.archived.md');
  await mkdir(stubPath);
  const {job}=await api('archive-jobs',{...body,itemIds:scan.items.map((i:any)=>i.itemId),
    writeRedirectStub:true,trashSourceAfterVerify:true},202);
  const done=await wait(job.id);
  assert.equal(done.status,'failed');
  assert.equal(done.staged,0);
  assert.equal(done.files[0].status,'failed');
  assert.match(done.files[0].error,/搬家纸条写入失败/);
  assert.equal(await readFile(path.join(dir,'0.md'),'utf8'),'file0');
  assert.equal(await readFile(path.join(target,'0.md'),'utf8'),'file0');
});
