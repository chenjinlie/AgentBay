import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp,mkdir,realpath,rm,writeFile,utimes,readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { portablePath } from '@agentbay/core';
import { createServer } from '../dist/server.js';

test('WorkBuddy retention uses individual activity and newer transcripts, never the database mtime',async t=>{
  const homeDir=await mkdtemp(path.join(await realpath(os.tmpdir()),'ab-age-'));
  const root=path.join(homeDir,'.workbuddy'), dir=path.join(root,'projects','demo');
  await mkdir(dir,{recursive:true});
  const db=new DatabaseSync(path.join(root,'workbuddy.db'));
  db.exec('CREATE TABLE sessions(id,title,custom_title,cwd,last_activity_at,updated_at)');
  const insert=db.prepare("INSERT INTO sessions VALUES (?, 'sample', null, 'demo', ?, ?)");
  insert.run('old',1600000000,1600000001000);
  insert.run('unknown',0,null);
  insert.run('recent',Date.now(),1600000001000);
  insert.run('edited',1600000000,0);
  db.close();
  await writeFile(path.join(dir,'edited.jsonl'),'{}');
  const {app}=createServer({homeDir,token:'abc',ledgerDbPath:':memory:',rootOverrides:{workbuddy:root}});
  t.after(async()=>{await app.close();await rm(homeDir,{recursive:true,force:true});});
  const post=async (url:string,payload:object)=>(await app.inject({method:'POST',url,headers:{
    host:'127.0.0.1:4318','x-agentbay-token':'abc'},payload})).json();
  const scan=await post('/api/scan',{});
  assert.equal(scan.sessions.find((s:any)=>s.sessionId==='old').updatedAt,new Date(1600000001000).toISOString());
  const {rows}=await post('/api/retention-review',{days:1});
  assert.deepEqual(Object.fromEntries(rows.map((r:any)=>[r.id,r.state])),{
    'workbuddy:old':'older','workbuddy:unknown':'unknown','workbuddy:recent':'keep','workbuddy:edited':'keep'
  });
});

test('verified local Q&A survives native WorkBuddy deletion, rejects unconfirmed and replayed requests',async t=>{
  const homeDir=await mkdtemp(path.join(await realpath(os.tmpdir()),'agentbay-convo-'));
  const root=path.join(homeDir,'.workbuddy'), id='11111111-1111-4111-8111-111111111111';
  const file=path.join(root,'projects','demo',id+'.jsonl');
  await mkdir(path.dirname(file),{recursive:true});
  const db=new DatabaseSync(path.join(root,'workbuddy.db'));
  db.exec("CREATE TABLE sessions(id,title,custom_title,cwd,deleted_at,status,last_activity_at,updated_at)");
  db.prepare("INSERT INTO sessions VALUES (?,'sample',null,'demo',null,'completed',0,0)").run(id);
  await writeFile(file,[{type:'message',role:'user',content:'hello'},{type:'function_call',content:'private'},
    {type:'message',role:'assistant',content:[{type:'output_text',text:'world'}]}].map(r=>JSON.stringify(r)).join('\n'));
  await utimes(file,1,1);
  const {app}=createServer({token:'abc',homeDir,verifyDeletion:async s=>s.toolId==='workbuddy' && s.sessionId===id,ledgerDbPath:':memory:',rootOverrides:{workbuddy:root},allowedArchiveRoots:[homeDir]});
  t.after(async()=>{await app.close();db.close();await rm(homeDir,{recursive:true,force:true});});
  async function api(route:string,payload?:object,code=200){
    const r=await app.inject({url:'/api/'+route,headers:{host:'127.0.0.1:4318','x-agentbay-token':'abc'},method:payload?'POST':'GET',payload});
    assert.equal(r.statusCode,code,r.body);return r.json();
  }
  const ids=['workbuddy:'+id];
  const scanned=await api('scan',{});
  const project=scanned.sessions[0].projectIds[0];
  await api('projects/unclaimed/review',{},403);
  const route='projects/'+encodeURIComponent(project)+'/review';
  assert.equal((await api(route)).index,null);
  const review=await api(route,{});
  assert.equal(review.indexed,1);
  const {readFile,readdir,rename}=await import('node:fs/promises');
  assert.deepEqual((await api(route)).index,review);
  const report='项目过程复盘.md';
  await writeFile(path.join(review.dir,report),'保留报告');
  const again=await api(route,{});
  assert.equal(again.dir,review.dir);
  assert.equal(again.created,review.created);
  assert.equal(again.conversations.length,1);
  assert.deepEqual((await readdir(review.dir)).sort(),['catalog.json','sources.json',report].sort());
  assert.equal(await readFile(path.join(review.dir,report),'utf8'),'保留报告');
  const {execFileSync}=await import('node:child_process');
  for(const fileName of ['catalog.json','sources.json']){
    assert.doesNotMatch(await readFile(path.join(review.dir,fileName),'utf8'),/hello|world/);
  }
  const read=(offset:number)=>JSON.parse(execFileSync(process.execPath,[
    path.resolve('dist/reviewReader.js'),review.dir,'1',String(offset)],{encoding:'utf8'}));
  const initial=read(0);
  assert.match(initial.text,/hello[\s\S]*world/);
  assert.doesNotMatch(initial.text,/private/);
  const original=await readFile(file,'utf8');
  await writeFile(file,original.replace('world','x'.repeat(17000)+'新回答'));
  assert.match(read(read(0).next).text,/新回答/);
  await writeFile(file,original);
  await utimes(file,1,1);
  assert.deepEqual((await api('conversations/copies')).copies,[]);
  const legacy=path.join(homeDir,'.agentbay','review-ABC123');
  await rename(review.dir,legacy);
  const legacyData=JSON.parse(await readFile(path.join(legacy,'catalog.json'),'utf8'));
  delete legacyData.projectId;
  await writeFile(path.join(legacy,'catalog.json'),JSON.stringify(legacyData));
  assert.equal((await api(route)).index.dir,legacy);
  assert.equal((await api(route,{})).dir,legacy);
  assert.equal(await readFile(path.join(legacy,report),'utf8'),'保留报告');
  const result=await api('conversations/compress',{ids});
  assert.ok(result.results[0].copy,JSON.stringify(result));
  await api('conversations/delete-preview',{ids,days:1},409);
  const archiveTargetDir=path.join(homeDir,'out');
  await mkdir(archiveTargetDir);
  await api('projects/'+encodeURIComponent(project)+'/target',{archiveTargetDir});
  assert.equal((await api('conversations/export',{ids,projectId:project})).results[0].status,'created');
  await api('conversations/delete-preview',{ids,days:0},409);
  const plan=await api('conversations/delete-preview',{ids,days:1});
  await api('conversations/delete',{ids,token:'bad'},409);
  assert.equal(db.prepare('select deleted_at from sessions').get()?.deleted_at,null);
  const removed=await api('conversations/delete',{ids,token:plan.token});
  assert.equal(removed.results[0].deleted,true);
  await api('conversations/delete',{ids,token:plan.token},400);
  assert.ok(db.prepare('select deleted_at from sessions').get()?.deleted_at);
  const scan=await api('scan',{});
  assert.equal(scan.sessions.length,0);
  const copies=(await api('conversations/copies')).copies;
  assert.equal(copies.length,1);
  const saved=await api('conversations/copies/'+copies[0].id);
  assert.match(saved.text,/hello[\s\S]+world/);
  assert.doesNotMatch(saved.text,/private/);
});

test('Codex and Antigravity copies retain questions and public replies only',async t=>{
  const {compressConversation,readCopy}=await import('../dist/conversations.js');
  const {AgentBayLedger}=await import('@agentbay/core');
  const ledger=new AgentBayLedger(':memory:');
  const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'agentbay-qa-'));
  t.after(async()=>{ledger.close();await rm(dir,{recursive:true,force:true});});
  const id='22222222-1111-4111-8111-111111111111';
  for(const toolId of ['codex','antigravity'] as const){
    const file=path.join(dir,toolId==='codex'?'sessions/rollout-'+id+'.jsonl':'brain/'+id+'/.system_generated/logs/transcript.jsonl');
    await mkdir(path.dirname(file),{recursive:true});
    const rows=toolId==='codex'?
      [{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'question'}]}},
       {type:'response_item',payload:{type:'reasoning',content:'PRIVATE'}},
       {type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'answer'}]}}]:
      [{type:'USER_INPUT',content:'question'},{type:'PLANNER_RESPONSE',thinking:'PRIVATE',content:'answer'}];
    await writeFile(file,rows.map(x=>JSON.stringify(x)).join('\n'));
    const s={toolId,sessionId:id,canonicalTitle:'test',locked:false,isLocalAlias:false,updatedAt:'',nativeTitle:'',projectIds:[]};
    const items=toolId==='codex'?[{...s,itemId:id,path:file,riskTier:'history' as const,category:'sessions',sizeBytes:5}]:[];
    const {copy}=await compressConversation(s,items,dir,ledger);
    const saved=await readCopy(ledger,copy);
    assert.match(saved.text,/question[\s\S]*answer/);
    assert.doesNotMatch(saved.text,/PRIVATE/);
    await assert.rejects(compressConversation({...s,locked:true},items,dir,ledger,true));
  }
});

test('standalone Markdown export updates, skips unchanged, protects manual changes and blocks native delete', async t=>{
  const homeDir=await mkdtemp(path.join(await realpath(os.tmpdir()),'ab-md-'));
  const root=path.join(homeDir,'.workbuddy'), id='11111111-1111-4111-8111-111111111111';
  const file=path.join(root,'projects','demo',id+'.jsonl');
  const target=path.join(homeDir,'archive');
  await mkdir(path.dirname(file),{recursive:true});
  const db=new DatabaseSync(path.join(root,'workbuddy.db'));
  db.exec('CREATE TABLE sessions(id,title,custom_title,cwd,deleted_at,status,last_activity_at,updated_at)');
  db.prepare("INSERT INTO sessions VALUES (?,'sample',null,'demo',null,'completed',0,0)").run(id);
  const input=(text:string)=>writeFile(file,[{type:'message',role:'user',content:'question'},
    {type:'message',role:'assistant',content:[{type:'output_text',text}]}].map(r=>JSON.stringify(r)).join('\n'));
  await input('first');
  const {app}=createServer({token:'abc',homeDir,ledgerDbPath:':memory:',rootOverrides:{workbuddy:root},allowedArchiveRoots:[homeDir]});
  t.after(async()=>{await app.close();db.close();await rm(homeDir,{recursive:true,force:true});});
  async function post(route:string,payload:object,code=200){
    const r=await app.inject({url:'/api/'+route,headers:{host:'127.0.0.1:4318','x-agentbay-token':'abc'},method:'POST',payload});
    assert.equal(r.statusCode,code,r.body);return r.json();
  }
  const ids=['workbuddy:'+id];
  const projectId=(await post('scan',{})).sessions[0].projectIds[0];
  await post('conversations/delete-preview',{ids},403);
  await post('conversations/delete',{ids,token:'fake'},403);
  await post('conversations/export',{ids,projectId:'another'},400);
  await post('projects/'+encodeURIComponent(projectId)+'/target',{archiveTargetDir:target});
  await post('conversations/export',{ids,projectId,expectedTarget:'outdated'},409);
  await post('retention-review',{days:-1},400);
  await post('retention-review',{days:0.5},400);
  const review=await post('retention-review',{days:0});
  assert.equal(review.rows[0].state,'keep');
  assert.equal(review.rows[0].id,ids[0]);
  const run=async()=> (await post('conversations/export',{ids,projectId})).results[0];
  const check=async()=> (await post('conversations/check',{ids,projectId})).results[0];
  await post('conversations/check',{ids,projectId:'another'},400);
  await post('conversations/check',{ids,projectId,expectedTarget:'old'},409);
  assert.equal((await check()).status,'missing');
  await assert.rejects((await import('node:fs/promises')).stat(target),{code:'ENOENT'});
  await assert.rejects((await import('node:fs/promises')).stat(path.join(target,'对话记录')),{code:'ENOENT'});
  assert.equal((await run()).status,'created');
  assert.equal((await check()).status,'unchanged');
  const dir=path.join(target,'对话记录','workbuddy');
  const {readdir,readFile}=await import('node:fs/promises');
  let out=path.join(dir,(await readdir(dir))[0]);
  assert.match(path.basename(out),/sample/);
  assert.match((await post('conversations/read',{ids})).text,/question[\s\S]*first/);
  assert.match(await readFile(out,'utf8'),/question[\s\S]*first/);
  assert.equal((await run()).status,'unchanged');
  await input('second');
  assert.equal((await check()).status,'outdated');
  assert.match(await readFile(out,'utf8'),/first/);
  assert.equal((await run()).status,'updated');
  assert.match(await readFile(out,'utf8'),/second/);
  await writeFile(file,(await readFile(file,'utf8'))+'\n{"broken":');
  assert.ok((await run()).error);
  assert.match(await readFile(out,'utf8'),/second/);
  await input('second');
  const rename={toolId:'workbuddy',sessionId:id,newTitle:'1217|开发|归档:test',willNativeRename:true};
  await post('rename/apply',{items:[{...rename,willNativeRename:false}]},409);
  assert.equal((await post('rename/apply',{items:[rename]})).nativeRenamed,1);
  assert.equal((await run()).status,'updated');
  assert.equal((await readdir(dir)).length,1);
  out=path.join(dir,(await readdir(dir))[0]);
  assert.match(path.basename(out),/1217｜开发｜归档_test/);
  assert.match(await readFile(out,'utf8'),/所属项目[\s\S]*可读消息数：2/);
  await writeFile(out,'manual edit');
  assert.ok((await check()).error);
  assert.ok((await run()).error);
  assert.equal(await readFile(out,'utf8'),'manual edit');
  assert.equal((await readdir(dir)).length,1);
  assert.equal(db.prepare('select deleted_at from sessions').get()?.deleted_at,null);
});

test('conversation archive records stay isolated by toolId for the same sessionId and open after originals are missing', async t=>{
  const homeDir=await mkdtemp(path.join(await realpath(os.tmpdir()),'agentbay-conversation-archives-'));
  const rootOverrides={codex:path.join(homeDir,'.codex'),workbuddy:path.join(homeDir,'.workbuddy'),antigravity:path.join(homeDir,'.antigravity')};
  for(const dir of Object.values(rootOverrides)) await mkdir(dir,{recursive:true});
  const projectDirA=path.join(homeDir,'project-a'),projectDirB=path.join(homeDir,'project-b');
  await mkdir(projectDirA); await mkdir(projectDirB);
  await writeFile(path.join(projectDirA,'a.md'),'a'); await writeFile(path.join(projectDirB,'b.md'),'b');
  const ledgerDbPath=path.join(homeDir,'ledger.sqlite');
  const opened:string[]=[];
  const {app}=createServer({token:'abc',homeDir,ledgerDbPath,rootOverrides,allowedArchiveRoots:[homeDir],
    openFileFn:async (targetPath:string)=>{opened.push(targetPath);}});
  t.after(async()=>{await app.close();await rm(homeDir,{recursive:true,force:true});});
  async function api(route:string,payload?:object,code=200){
    const r=await app.inject({url:'/api/'+route,headers:{host:'127.0.0.1:4318','x-agentbay-token':'abc'},method:payload?'POST':'GET',payload});
    assert.equal(r.statusCode,code,r.body);return r.json();
  }
  await api('scan-dirs',{dirPath:projectDirA});
  const projectA=(await api('scan',{})).projects[0].projectId;
  await api('scan-dirs',{dirPath:projectDirB});
  const projectB=(await api('scan',{})).projects.find((p:any)=>p.projectId!==projectA).projectId;
  const sharedSession='33333333-3333-4333-8333-333333333333';
  const archiveDir=path.join(homeDir,'archive-copies');
  await mkdir(archiveDir);
  const codexOriginal=path.join(rootOverrides.codex,'sessions',sharedSession+'.jsonl');
  const workbuddyOriginal=path.join(rootOverrides.workbuddy,'sessions',sharedSession+'.jsonl');
  const codexCopy=path.join(archiveDir,'codex-'+sharedSession+'.jsonl');
  const workbuddyCopy=path.join(archiveDir,'workbuddy-'+sharedSession+'.jsonl');
  const codexContent=Buffer.from('codex archived conversation');
  const workbuddyContent=Buffer.from('workbuddy archived conversation');
  await writeFile(codexCopy,codexContent); await writeFile(workbuddyCopy,workbuddyContent);
  const codexSha=createHash('sha256').update(codexContent).digest('hex');
  const workbuddySha=createHash('sha256').update(workbuddyContent).digest('hex');
  const ledger=new DatabaseSync(ledgerDbPath);
  const insert=ledger.prepare('INSERT INTO archive_manifests(project_id,tool_id,session_id,original_path,archived_path,sha256,archived_at) VALUES (?,?,?,?,?,?,?)');
  try {
    insert.run(projectA,'codex',sharedSession,codexOriginal,codexCopy,codexSha,new Date().toISOString());
    insert.run(projectB,'workbuddy',sharedSession,workbuddyOriginal,workbuddyCopy,workbuddySha,new Date().toISOString());
  } finally { ledger.close(); }
  await api('scan',{});

  const codexRecords=(await api('archives?toolId=codex&sessionId='+sharedSession)).archives;
  assert.equal(codexRecords.length,1);
  assert.equal(codexRecords[0].toolId,'codex');
  assert.equal(codexRecords[0].projectId,projectA);
  assert.equal(codexRecords[0].archivedPath,portablePath(codexCopy));
  const workbuddyRecords=(await api('archives?toolId=workbuddy&sessionId='+sharedSession)).archives;
  assert.equal(workbuddyRecords.length,1);
  assert.equal(workbuddyRecords[0].toolId,'workbuddy');
  assert.equal(workbuddyRecords[0].projectId,projectB);
  assert.equal(workbuddyRecords[0].archivedPath,portablePath(workbuddyCopy));
  assert.deepEqual((await api('archives?toolId=codex&sessionId=another-session')).archives,[]);
  await api('archives?toolId=codex',undefined,400);
  await api('archives?sessionId='+sharedSession,undefined,400);

  await assert.rejects(readFile(codexOriginal),{code:'ENOENT'});
  await assert.rejects(readFile(workbuddyOriginal),{code:'ENOENT'});
  await api('archives/open',{projectId:codexRecords[0].projectId,
    archivedPath:codexRecords[0].archivedPath,sha256:codexRecords[0].sha256});
  await api('archives/open',{projectId:workbuddyRecords[0].projectId,
    archivedPath:workbuddyRecords[0].archivedPath,sha256:workbuddyRecords[0].sha256});
  assert.deepEqual(opened,[codexCopy,workbuddyCopy]);
});
