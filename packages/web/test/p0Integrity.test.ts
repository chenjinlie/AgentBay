import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentBayLedger, portablePath, readArchiveManifest } from '@agentbay/core';
import { createServer } from '../dist/server.js';

const token = 'p0-integrity-token';
const headers = { host: '127.0.0.1:4318', 'x-agentbay-token': token };
const inside = (root: string, file: string) => {
  const rel = path.relative(root, file);
  return !!rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
};

async function writeCodexSession(root: string, id: string, cwd: string, title: string) {
  await mkdir(path.join(root, 'sessions'), { recursive: true });
  const rows = [
    { type: 'session_meta', payload: { id, cwd, title, timestamp: '2026-03-15T10:00:00.000Z' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '生成项目报告' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '项目报告已生成' }] } },
  ];
  await writeFile(path.join(root, 'sessions', id + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

async function isolated(t: test.TestContext, label: string) {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-p0-' + label + '-'));
  const codexRoot = path.join(homeDir, 'codex');
  const { app } = createServer({
    token, homeDir, ledgerDbPath: path.join(homeDir, 'ledger.sqlite'),
    allowedArchiveRoots: [homeDir], rootOverrides: { codex: codexRoot },
  });
  t.after(async () => { await app.close(); await rm(homeDir, { recursive: true, force: true }); });
  const api = async (url: string, payload?: object, status = 200) => {
    const response = await app.inject({ url: '/api/' + url, method: payload === undefined ? 'GET' : 'POST', headers, payload });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };
  return { homeDir, codexRoot, api };
}

test('P0 integrity: copy relocation keeps file and transcript bytes, supports manifest recovery and guarded undo', async t => {
  const { homeDir, codexRoot, api } = await isolated(t, 'main');
  const workspace = path.join(homeDir, 'workspace');
  const oldRoot = path.join(homeDir, 'archive-a');
  const newRoot = path.join(homeDir, 'archive-b');
  const id = 'a0000000-0000-4000-8000-000000000001';
  const sessionId = 'codex:' + id;
  const source = path.join(workspace, 'report.md');
  const sourceBytes = Buffer.from('# 合成报告\n\nCodex 生成内容。\n');
  await mkdir(workspace, { recursive: true });
  await mkdir(oldRoot);
  await mkdir(newRoot);
  await writeFile(source, sourceBytes);
  await writeCodexSession(codexRoot, id, workspace, '成果整理');

  await api('scan-dirs', { dirPath: workspace, name: 'P0Main' });
  const scan = await api('scan', {});
  const project = scan.projects.find((p: any) => p.name === 'P0Main');
  assert.ok(project);
  const projectId = project.projectId;
  const item = scan.items.find((i: any) => i.toolId === 'workspace' && i.displayPath === 'report.md');
  assert.ok(item && item.projectIds.includes(projectId));

  await api('projects/' + projectId + '/target', { archiveTargetDir: oldRoot });
  assert.equal((await api('archive', { projectId, itemIds: [item.itemId] })).archivedCount, 1);
  assert.equal((await api('conversations/export', { ids: [sessionId], projectId })).results[0].status, 'created');

  const oldManifest = readArchiveManifest(oldRoot);
  assert.ok(oldManifest);
  const oldFileEntry = oldManifest.entries.find(e => e.originalPath === source);
  assert.ok(oldFileEntry);
  const oldFileBytes = await readFile(oldFileEntry.archivedPath);
  assert.ok(oldFileBytes.equals(sourceBytes));
  const transcriptName = (await readdir(path.join(oldRoot, '对话记录', 'codex')))[0];
  const oldTranscript = path.join(oldRoot, '对话记录', 'codex', transcriptName);
  const transcriptBytes = await readFile(oldTranscript);
  assert.match(transcriptBytes.toString('utf8'), /生成项目报告[\s\S]*项目报告已生成/);

  const preview = await api('projects/' + projectId + '/relocate', { action: 'preview', mode: 'copy', from: oldRoot, to: newRoot });
  assert.equal(preview.canApply, true);
  const copied = await api('projects/' + projectId + '/relocate', { action: 'apply', token: preview.token });
  assert.equal(copied.ok, true);
  await api('scan', {});

  const newManifest = readArchiveManifest(newRoot);
  assert.ok(newManifest);
  assert.equal(newManifest.projectId, projectId);
  assert.ok(newManifest.entries.length >= 1);
  assert.ok(newManifest.entries.every(e => inside(newRoot, e.archivedPath)));
  const newFileEntry = newManifest.entries.find(e => e.originalPath === source);
  assert.ok(newFileEntry);
  assert.ok((await readFile(newFileEntry.archivedPath)).equals(sourceBytes));
  assert.ok((await readFile(oldFileEntry.archivedPath)).equals(sourceBytes));
  const newTranscript = path.join(newRoot, path.relative(oldRoot, oldTranscript));
  assert.ok((await readFile(newTranscript)).equals(transcriptBytes));
  assert.ok((await readFile(oldTranscript)).equals(transcriptBytes));

  await rename(source, source + '.offline');
  const recovered = new AgentBayLedger(':memory:');
  try {
    assert.equal(recovered.rebuildArchiveIndexFromManifests([newRoot]), newManifest.entries.length);
    const index = recovered.listProjectArchives(projectId);
    assert.equal(index.length, newManifest.entries.length);
    const recoveredFile = index.find(e => e.originalPath === source);
    assert.ok(recoveredFile);
    assert.equal(recoveredFile.archivedPath, newFileEntry.archivedPath);
    assert.equal(recoveredFile.sha256, newFileEntry.sha256);
  } finally {
    recovered.close();
  }

  await writeFile(newTranscript, Buffer.concat([transcriptBytes, Buffer.from('\n手动改动\n')]));
  const refused = await api('projects/' + projectId + '/relocate', { action: 'undo' }, 409);
  assert.ok(refused.error);
  assert.deepEqual((await api('projects/' + projectId + '/relocate')).undo, { from: oldRoot, to: newRoot });

  await writeFile(newTranscript, transcriptBytes);
  const undone = await api('projects/' + projectId + '/relocate', { action: 'undo' });
  assert.equal(undone.ok, true);
  assert.equal((await api('projects/' + projectId + '/relocate')).undo, null);
  assert.ok((await readFile(newTranscript)).equals(transcriptBytes));
  assert.ok((await readFile(oldTranscript)).equals(transcriptBytes));
  assert.ok((await readFile(newFileEntry.archivedPath)).equals(sourceBytes));
  assert.ok((await readFile(oldFileEntry.archivedPath)).equals(sourceBytes));
});

test('P0 integrity: conversation-only project relocates and undoes without workspace files', async t => {
  const { homeDir, codexRoot, api } = await isolated(t, 'chat');
  const workspace = path.join(homeDir, 'chat-workspace');
  const from = path.join(homeDir, 'archive-a');
  const to = path.join(homeDir, 'archive-b');
  const id = 'b0000000-0000-4000-8000-000000000002';
  await mkdir(workspace);
  await mkdir(from);
  await mkdir(to);
  await writeCodexSession(codexRoot, id, workspace, '纯对话归档');

  await api('scan-dirs', { dirPath: workspace, name: 'P0Chat' });
  const scan = await api('scan', {});
  const project = scan.projects.find((p: any) => p.name === 'P0Chat');
  assert.ok(project);
  const projectId = project.projectId;
  assert.equal(scan.items.filter((i: any) => i.toolId === 'workspace' && i.projectIds?.includes(projectId)).length, 0);
  await api('projects/' + projectId + '/target', { archiveTargetDir: from });
  assert.equal((await api('conversations/export', { ids: ['codex:' + id], projectId })).results[0].status, 'created');

  const oldDir = path.join(from, '对话记录', 'codex');
  const [name] = await readdir(oldDir);
  const oldFile = path.join(oldDir, name);
  const bytes = await readFile(oldFile);
  const preview = await api('projects/' + projectId + '/relocate', { action: 'preview', mode: 'copy', from, to });
  assert.equal(preview.canApply, true);
  assert.equal((await api('projects/' + projectId + '/relocate', { action: 'apply', token: preview.token })).ok, true);
  await api('scan', {});

  const newFile = path.join(to, '对话记录', 'codex', name);
  assert.ok((await readFile(newFile)).equals(bytes));
  assert.ok((await readFile(oldFile)).equals(bytes));
  assert.equal((await api('projects/' + projectId + '/relocate', { action: 'undo' })).ok, true);
  assert.equal((await api('projects/' + projectId + '/relocate')).undo, null);
  assert.ok((await readFile(newFile)).equals(bytes));
  assert.ok((await readFile(oldFile)).equals(bytes));
});

test('offline locate verifies transcript receipts and upgrades a proven legacy manifest only', async t => {
  const {homeDir,codexRoot,api} = await isolated(t,'legacy');
  const from = path.join(homeDir,'old'), to = path.join(homeDir,'moved');
  const workspace = path.join(homeDir,'src');
  const id = 'c0000000-0000-4000-8000-000000000003';
  await mkdir(workspace);
  await mkdir(from);
  await writeFile(path.join(workspace,'report.md'),'original');
  await writeCodexSession(codexRoot,id,workspace,'核验');
  await api('scan-dirs',{dirPath:workspace,name:'legacy'});
  const scan = await api('scan',{});
  const {projectId} = scan.projects.find((p:any)=>p.name==='legacy');
  const url = 'projects/'+projectId+'/relocate';
  await api('projects/'+projectId+'/target',{archiveTargetDir:from});
  const item = scan.items.find((i:any)=>i.toolId==='workspace');
  await api('archive',{projectId,itemIds:[item.itemId]});
  await api('conversations/export',{ids:['codex:'+id],projectId});
  const manifest = readArchiveManifest(from)!;
  const file = path.join('.agentbay','manifest.json');
  assert.equal(JSON.parse(await readFile(path.join(from,file),'utf8')).entries[0].archivedPath,'report.md');
  await writeFile(path.join(from,file),JSON.stringify(manifest));
  await rename(from,to);
  const plan = {action:'preview',mode:'locate',from,to};
  const folder = path.join(to,'对话记录');
  await rename(folder,folder+'.missing');
  await api(url,plan,409);
  await rename(folder+'.missing',folder);
  const actual = path.join(to,file);
  const foreign = JSON.stringify({...manifest,projectId:'other'});
  await writeFile(actual,foreign);
  await api(url,plan,409);
  assert.equal(await readFile(actual,'utf8'),foreign);
  await writeFile(actual,JSON.stringify(manifest));
  const preview = await api(url,plan);
  assert.equal(preview.stats.match,2);
  await api(url,{action:'apply',token:preview.token});
  assert.equal(readArchiveManifest(to)!.entries[0].archivedPath,path.join(to,'report.md'));
  await api('scan',{});
  await api(url,{action:'undo'},409);
  assert.equal(await readFile(path.join(to,'report.md'),'utf8'),'original');
});

test('a process exit mid-copy leaves the old mapping intact after restart', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-p0-exit-'));
  const root = path.join(homeDir,'work'), from = path.join(homeDir,'old'), to = path.join(homeDir,'partial');
  const options = {homeDir,token,ledgerDbPath:path.join(homeDir,'index.sqlite'),allowedArchiveRoots:[homeDir]};
  let server = createServer(options);
  t.after(async()=>{ await server.app.close(); await rm(homeDir,{recursive:true,force:true}); });
  const post = async (url:string,payload:object) => {
    const res = await server.app.inject({url:'/api/'+url,method:'POST',headers,payload});
    assert.equal(res.statusCode,200,res.body);
    return res.json();
  };
  for (const folder of [root,from,to]) await mkdir(folder);
  for (const name of ['a.md','b.md']) await writeFile(path.join(root,name),name);
  await post('scan-dirs',{dirPath:root,name:'interrupt'});
  const scan=await post('scan',{});
  const pid=scan.projects.find((p:any)=>p.isScanDir).projectId;
  const route='projects/'+pid+'/relocate';
  await post('projects/'+pid+'/target',{archiveTargetDir:from});
  const archived=await post('archive',{projectId:pid,itemIds:scan.items.filter((i:any)=>i.toolId==='workspace').map((i:any)=>i.itemId)});
  assert.equal(archived.archivedCount,2);
  await server.app.close();
  const child = spawnSync(process.execPath,['--input-type=module','-e',`
    import {createServer} from ${JSON.stringify(new URL('../dist/server.js',import.meta.url).href)};
    import {copyFile} from 'node:fs/promises';
    import assert from 'node:assert/strict';
    const {app}=createServer({...${JSON.stringify(options)}, relocationCopyFile:async (...args)=>{
      await copyFile(...args);
      process.exit(73);
    }});
    const post=async (url,payload)=>{
      const r=await app.inject({url:'/api/'+url,method:'POST',headers:${JSON.stringify(headers)},payload});
      assert.equal(r.statusCode,200,r.body);
      return r.json();
    };
    await post('scan',{});
    const route=${JSON.stringify(route)};
    const preview=await post(route,${JSON.stringify({action:'preview',mode:'copy',from,to})});
    await post(route,{action:'apply',token:preview.token});
  `], {timeout:15000,encoding:'utf8',windowsHide:true});
  assert.equal(child.status,73,child.stderr);
  assert.equal((await readdir(to)).length,1);
  server=createServer(options);
  const recovered = await post('scan',{});
  assert.equal(recovered.projects.find((p:any)=>p.projectId===pid).archiveTargetDir,portablePath(from));
  assert.equal((await post(route,{action:'preview',mode:'copy',from,to})).canApply,false);
  const fresh=path.join(homeDir,'fresh');
  await mkdir(fresh);
  const ready=await post(route,{action:'preview',mode:'copy',from,to:fresh});
  assert.equal((await post(route,{action:'apply',token:ready.token})).copied,2);
  for (const name of ['a.md','b.md']) for (const dir of [from,fresh])
    assert.equal(await readFile(path.join(dir,name),'utf8'),name);
});
