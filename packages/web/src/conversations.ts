import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { spawn, execFile } from 'node:child_process';
import { open, lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { assertPathWithinAllowedRoots, rejectSymlinkOrJunction, runningAntigravity, openIndex,
  type AgentBayLedger, type SessionRecord, type ScanItem } from '@agentbay/core';
import { publicAnswer } from './excerpts.js';

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const privatePath = /个人空间|保险箱|[\\/]\.?vault[\\/]/i;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export async function readCopy(ledger: AgentBayLedger, id: string) {
  const row = ledger.conversationCopy(id);
  if (!(row?.compressed instanceof Uint8Array)) throw Error();
  const bytes = await promisify(gunzip)(row.compressed, { maxOutputLength: 64 * 1024 * 1024 });
  if (hash(bytes) !== id) throw Error();
  return JSON.parse(bytes.toString()) as {key:string;title:string;text:string};
}

export function conversationSource(s: SessionRecord, items: ScanItem[], root: string) {
  const id = s.sessionId;
  if (!root || !uuid.test(id) || s.isSubagent || s.toolId === 'workspace' || privatePath.test(s.canonicalTitle)) throw Error();
  const sources = items.filter(item => {
    if (item.toolId !== s.toolId || item.isWorkspaceFile || item.isDirectoryGroup || item.riskTier === 'protected') return false;
    const rel = path.relative(root,item.path).replaceAll('\\','/');
    if (s.toolId === 'workbuddy') return /^projects\/[^/]+\/[^/]+\.jsonl$/i.test(rel) && path.basename(item.path) === id+'.jsonl';
    if (s.toolId === 'antigravity') return rel === 'brain/'+id+'/.system_generated/logs/transcript.jsonl';
    return /^(archived_sessions|sessions)\//.test(rel) && rel.endsWith(id+'.jsonl') && item.sessionId === id;
  });
  if (!sources.length && s.toolId==='antigravity') {
    const file=path.join(root,'brain',id,'.system_generated','logs','transcript.jsonl');
    sources.push({toolId:s.toolId,itemId:id,path:file,riskTier:'history',sizeBytes:0,category:'sessions',locked:s.locked});
  }
  if (sources.length !== 1) throw Error();
  return sources[0];
}

export async function readQuestions(s: SessionRecord, items: ScanItem[], root: string, deleting = false) {
  const id = s.sessionId;
  const source = conversationSource(s, items, root);
  const file = assertPathWithinAllowedRoots(source.path,[root]);
  if (privatePath.test(file) || s.locked || source.locked) throw Error();
  await rejectSymlinkOrJunction(file);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256*1024*1024 || deleting && Date.now()-stat.mtimeMs < 300000) throw Error();
  const handle = await open(file,'r');
  const messages: string[] = [];
  let user = false, assistant = false;
  try {
    const current = await handle.stat();
    if (current.ino!==stat.ino || current.dev!==stat.dev || current.nlink!==1) throw Error();
    for await (const line of handle.readLines()) {
      if (!line.trim()) continue;
      if (line.includes('\uFFFD')) throw Error();
      const row = JSON.parse(line);
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error();
      if (row.sessionId && row.sessionId!==id || row.type==='session_meta' && row.payload?.id!==id ||
        privatePath.test(row.cwd || row.payload?.cwd || row.meta?.cwd || '')) throw Error();
      if (s.toolId==='codex' && row.type!=='response_item') continue;
      const msg = row.payload ?? row;
      if (msg.role==='user' && msg.type==='message' || row.type==='USER_INPUT') {
        const content = Array.isArray(msg.content) ? msg.content.filter((p:any)=>['text','input_text'].includes(p?.type)).map((p:any)=>p.text).join('\n') : msg.content;
        if (typeof content==='string' && content.trim() && !/^\s*(?:<environment_context>|# AGENTS\.md instructions|<permissions instructions>)/.test(content)) {
          messages.push('## 用户\n\n'+content); user=true;
        }
      } else {
        const answer = publicAnswer(line,s.toolId);
        if (answer) { messages.push('## 助手\n\n'+answer); assistant=true; }
      }
    }
  } finally { await handle.close(); }
  const after = await lstat(file);
  if (!user || !assistant || after.mtimeMs!==stat.mtimeMs || after.size!==stat.size || after.ino!==stat.ino ||
      after.dev!==stat.dev || after.ctimeMs!==stat.ctimeMs || after.nlink!==1) throw Error();
  return { text:messages.join('\n\n'), count:messages.length, file, modified:stat.mtimeMs, size:stat.size,
    changed:stat.ctimeMs, dev:stat.dev, ino:stat.ino };
}

export async function compressConversation(s: SessionRecord, items: ScanItem[], root: string, ledger: AgentBayLedger, deleting = false) {
  const {text,file,modified,size} = await readQuestions(s,items,root,deleting);
  const key = s.toolId+':'+s.sessionId;
  const raw = Buffer.from(JSON.stringify({key,title:s.canonicalTitle,text}));
  if (raw.length > 64*1024*1024) throw Error();
  const copy = hash(raw);
  ledger.saveConversation(copy,key,s.canonicalTitle,raw.length,await promisify(gzip)(raw));
  if ((await readCopy(ledger,copy)).key!==key) throw Error();
  return { copy, file, modified, size };
}

async function codexDelete(id:string) {
  if (process.platform!=='win32' || process.env.CODEX_THREAD_ID===id) throw Error();
  const {stdout} = await promisify(execFile)(path.join(process.env.SystemRoot || 'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command','(Get-AppxPackage OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation'],
    {windowsHide:true,timeout:10000});
  if (!path.isAbsolute(stdout.trim())) throw Error();
  const child = spawn(path.join(stdout.trim(),'app/resources/codex.exe'),['app-server'],{windowsHide:true,stdio:['pipe','pipe','ignore']});
  const lines = createInterface({input:child.stdout});
  const timer = setTimeout(()=>child.kill(),30000);
  try {
    await new Promise<void>((resolve,reject)=>{
      child.once('error',reject); child.stdin.once('error',reject); child.once('exit',()=>reject(Error()));
      const send = (body:object)=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...body})+'\n');
      let sent = false;
      lines.on('line',line=>{
        let msg;
        try { msg=JSON.parse(line); } catch { return; }
        if (msg.error) return reject(Error());
        if (msg.id===1 && msg.result && !sent) {
          sent=true;
          send({method:'initialized'});
          send({id:2,method:'thread/delete',params:{threadId:id}});
        } else if (sent && msg.id===2 && msg.result) resolve();
      });
      send({id:1,method:'initialize',params:{clientInfo:{name:'agentbay',version:'1.0'}}});
    });
  } finally { clearTimeout(timer); lines.close(); child.kill(); }
}

export async function deleteNative(s:SessionRecord,root:string,source:Awaited<ReturnType<typeof compressConversation>>,days:number) {
  const id=s.sessionId;
  if (!uuid.test(id) || s.isSubagent || s.locked) throw Error();
  const check = async () => {
    await rejectSymlinkOrJunction(source.file);
    const stat=await lstat(source.file);
    if (stat.mtimeMs!==source.modified || stat.size!==source.size || stat.nlink!==1) throw Error();
  };
  if (s.toolId==='workbuddy') {
    await check();
    const db=await openIndex(root,'workbuddy.db');
    if (!db) throw Error();
    try {
      const now=Date.now();
      const cutoff=now-days*86400000;
      if (source.modified>=cutoff || !Number.isSafeInteger(days) || days<1) throw Error();
      db.exec('BEGIN IMMEDIATE');
      const r=db.prepare("UPDATE sessions SET deleted_at=?,updated_at=? WHERE id=? AND deleted_at IS NULL AND lower(status) IN ('completed','error','terminated') AND (CASE WHEN last_activity_at<100000000000 THEN last_activity_at*1000 ELSE last_activity_at END)<? AND (CASE WHEN updated_at<100000000000 THEN updated_at*1000 ELSE updated_at END)<? AND cwd NOT LIKE '%个人空间%' AND cwd NOT LIKE '%保险箱%'").run(now,now,id,cutoff,cutoff);
      if (r.changes!==1 || db.prepare('SELECT deleted_at FROM sessions WHERE id=?').get(id)?.deleted_at!==now) throw Error();
      db.exec('COMMIT');
    } finally { db.close(); }
  } else if (s.toolId==='codex') {
    if (path.relative(process.env.CODEX_HOME || path.join(os.homedir(),'.codex'),root)) throw Error();
    for(const dir of ['thread-writer-locks','project-metadata-locks']) {
      const names=await readdir(path.join(root,dir)).catch(e=>{if(e.code==='ENOENT')return [] as string[];throw e;});
      if(names.some(name=>name.includes(id))) throw Error();
    }
    await check();
    await codexDelete(id);
  } else if (s.toolId==='antigravity') {
    const remove=await runningAntigravity(root,true);
    if (!remove || (await readdir(path.join(root,'presence'))).includes(id+'.lock')) throw Error();
    await check();
    await remove(id,'');
  } else throw Error();
}
