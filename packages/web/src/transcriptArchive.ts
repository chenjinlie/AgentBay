import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, link, unlink, writeFile } from 'node:fs/promises';
import { rejectSymlinkOrJunction, type SessionRecord, type ScanItem } from '@agentbay/core';
import { readQuestions } from './conversations.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const singleLine = (s: string) => s.replace(/[\r\n]+/g,' ').trim();

async function directory(parent: string, child: string) {
  const dir = path.join(parent,child);
  await mkdir(dir).catch(e => { if (e.code !== 'EEXIST') throw e; });
  await rejectSymlinkOrJunction(dir);
  if (!(await lstat(dir)).isDirectory()) throw Error();
  return dir;
}

// A manual edit invalidates the checksum. Never overwrite an unrecognized file.
async function current(file: string, key: string) {
  const st = await lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (!st) return;
  if (!st.isFile() || st.nlink !== 1 || st.size > 64*1024*1024) throw Error();
  await rejectSymlinkOrJunction(file);
  const text = await readFile(file,'utf8');
  const body = text.slice(text.indexOf('\n')+1);
  if (!text.startsWith('<!-- AgentBay '+key+' '+sha(body)+' -->\n')) throw Error();
  return text;
}

async function locate(dir: string, key: string) {
  const suffix = '-' + key.slice(0,20) + '.md';
  const names = await readdir(dir);
  if (names.some(n => n.endsWith(suffix+'.recover'))) throw Error('上次封档中断，请核对 .recover 文件');
  const matches = names.filter(n => n.toLowerCase().endsWith(suffix));
  if (matches.length > 1) throw Error('同一会话存在多份封档');
  if (matches.length) return path.join(dir,matches[0]);
}

function sessionHash(session: SessionRecord) {
  return sha(session.toolId+':'+session.sessionId);
}

export async function savedTranscript(session: SessionRecord, target: string) {
  const dir = path.join(target,'对话记录',session.toolId);
  await rejectSymlinkOrJunction(dir);
  const key = sessionHash(session);
  const file = await locate(dir,key);
  if (!file || !await current(file,key)) throw Error();
  return file;
}

export async function archiveTranscript(session: SessionRecord, items: ScanItem[], root: string, target: string,
  checkOnly = false, project = session.projectIds.join(', '), recordCopy?: (relative:string, sha256:string)=>void) {
  if (session.locked || !['antigravity','codex','workbuddy'].includes(session.toolId)) throw Error();
  const record = await readQuestions(session,items,root);
  const verifySource = async () => {
    await rejectSymlinkOrJunction(record.file);
    const src = await lstat(record.file);
    if (src.mtimeMs!==record.modified || src.size!==record.size || src.nlink!==1 ||
        src.ctimeMs!==record.changed || src.dev!==record.dev || src.ino!==record.ino) throw Error();
  };
  try { await rejectSymlinkOrJunction(target); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e;
    await rejectSymlinkOrJunction(path.dirname(target));
    if (checkOnly) return 'missing';
    // Only the approved project's last component may be created. Never
    // recreate an offline archive root or missing drive.
    await directory(path.dirname(target),path.basename(target));
  }
  const dir = checkOnly ? path.join(target,'对话记录',session.toolId)
    : await directory(await directory(target,'对话记录'),session.toolId);
  const key = sessionHash(session);
  let prior: string | undefined;
  try {
    await rejectSymlinkOrJunction(dir);
    prior = await locate(dir,key);
  } catch (e) {
    if (checkOnly && (e as NodeJS.ErrnoException).code==='ENOENT') return 'missing';
    throw e;
  }
  const title = singleLine(session.canonicalTitle || session.nativeTitle || session.sessionId);
  const safe = Array.from(title.replaceAll('|','｜').replace(/[<>:"/\\?*\x00-\x1f]/g,'_')).slice(0,48).join('');
  const file = path.join(dir,'对话-'+safe+'-'+key.slice(0,20)+'.md');
  const body = ['# '+title,'','- 来源工具：'+session.toolId,'- 会话：'+singleLine(session.sessionId),
    '- 所属项目：'+singleLine(project || '未知'),'- 创建时间：'+(session.createdAt || '未知'),'- 最近活跃：'+(session.updatedAt || '未知'),
    '- 可读消息数：'+record.count,'',
    '> 仅保存可读取的问答。可能缺少附件和执行记录，无法恢复原生会话。','',record.text,''].join('\n');
  const next = '<!-- AgentBay '+key+' '+sha(body)+' -->\n'+body;
  if (Buffer.byteLength(next)>64*1024*1024) throw Error();
  const old = prior && await current(prior,key);
  if (prior && !old) throw Error();
  if (Number(old?.split('\n',10).find(line=>line.startsWith('- 可读消息数：'))?.split('：')[1] ?? 0)>record.count)
    throw Error('消息数量减少，请核查源文件');
  if (checkOnly || old === next) {
    await verifySource();
    if (old === next) {
      if (!checkOnly) recordCopy?.(path.relative(target,prior!),sha(next));
      return 'unchanged';
    }
    return old === undefined ? 'missing' : 'outdated';
  }
  const temp = path.join(dir,randomUUID()+'.tmp');
  const backup = prior && prior+'.recover';
  await writeFile(temp,next,{flag:'wx',mode:0o600,flush:true});
  let moved = false, published = false;
  try {
    if (await current(temp,key)!==next) throw Error();
    await verifySource();
    await rejectSymlinkOrJunction(dir);
    if (await locate(dir,key)!==prior) throw Error();
    if (prior && backup) {
      if (await current(prior,key)!==old) throw Error();
      // Keep the previous bytes until the new file has passed a full readback.
      await link(prior,backup);
      await unlink(prior);
      moved = true;
      if (await current(backup,key)!==old) throw Error();
    }
    await link(temp,file);
    await unlink(temp);
    published = true;
    if (await current(file,key)!==next) throw Error();
    await verifySource();
    if (backup && await current(backup,key)===old) await unlink(backup);
  } catch (e) {
    if (published && await current(file,key)===next) await unlink(file);
    if (moved && backup && prior && await current(backup,key)===old) {
      await link(backup,prior);
      await unlink(backup);
    }
    throw e;
  } finally {
    await unlink(temp).catch(e=>{ if(e.code!=='ENOENT') throw e; });
  }
  recordCopy?.(path.relative(target,file),sha(next));
  return old === undefined ? 'created' : 'updated';
}
