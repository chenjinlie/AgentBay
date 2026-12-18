import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile, lstat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { classifyProjectOutput, rejectSymlinkOrJunction, assertPathWithinAllowedRoots,
  type SessionRecord, type ScanItem, type ArchiveManifestEntry } from '@agentbay/core';
import { conversationSource } from './conversations.js';

const restricted = /个人空间|保险箱|(?:^|[\\/])\.?vault(?:[\\/]|$)/i;
type View = {
  sessions: SessionRecord[]; items: ScanItem[]; toolRoots: Partial<Record<SessionRecord['toolId'],string>>;
  projects: {projectId:string;name:string}[]; allowedRoots:string[]; partialProjects:Set<string>;
};
export type Reference = {session:SessionRecord;root:string;source:ScanItem};

function location(home:string,id:string) {
  if(!/^[a-f0-9]{16}$/.test(id)) throw Error();
  return path.join(home,'.agentbay','review-'+id);
}

async function exists(file:string) {
  try { await lstat(file); return true; }
  catch(e){ if((e as NodeJS.ErrnoException).code==='ENOENT') return false; throw e; }
}

async function checkedRead(file:string) {
  await rejectSymlinkOrJunction(file);
  const stat=await lstat(file);
  if(!stat.isFile() || stat.nlink!==1) throw Error();
  return readFile(file,'utf8');
}

// Older builds named folders randomly. Reuse only an index whose source records prove ownership.
async function reviewDir(home:string,id:string) {
  const dir=location(home,id);
  const base=path.dirname(dir);
  if(!await exists(base)) return dir;
  await rejectSymlinkOrJunction(base);
  if(await exists(dir)) return dir;
  let latest='', match=dir;
  for(const name of await readdir(base)){
    if(!/^review-[a-zA-Z0-9]{6}$/.test(name)) continue;
    const old=path.join(base,name);
    try {
      const catalog=JSON.parse(await checkedRead(path.join(old,'catalog.json')));
      if(catalog.projectId && catalog.projectId!==id) continue;
      if(!catalog.projectId){
        const refs:Reference[]=JSON.parse(await checkedRead(path.join(old,'sources.json')));
        if(!refs.length || !refs.every(r=>r.session.projectIds.length===1 && r.session.projectIds[0]===id)) continue;
      }
      if(catalog.created>latest){latest=catalog.created;match=old;}
    } catch { continue; }
  }
  return match;
}

function describe(dir:string) {
  const quote=(s:string)=>"'"+s.replaceAll("'","''")+"'";
  const command='& '+[process.execPath,fileURLToPath(new URL('./reviewReader.js',import.meta.url)),dir].map(quote).join(' ');
  return {dir,command};
}

export async function reviewIndex(id:string,home=os.homedir()) {
  const dir=await reviewDir(home,id);
  const file=path.join(dir,'catalog.json');
  if(!await exists(file)) return null;
  const raw=await checkedRead(file);
  const catalog=JSON.parse(raw);
  if(catalog.projectId && catalog.projectId!==id) throw Error();
  const sources=await checkedRead(path.join(dir,'sources.json'));
  if(catalog.sourceHash && catalog.sourceHash!==createHash('sha256').update(sources).digest('hex')) throw Error();
  return {...catalog,...describe(dir),bytes:Buffer.byteLength(raw)+Buffer.byteLength(sources)};
}

async function replaceIndex(dir:string,sources:string,catalog:string) {
  const source=path.join(dir,'sources.json'), target=path.join(dir,'catalog.json');
  const tmp=path.join(dir,'.'+randomUUID());
  const previous=await exists(source)?await checkedRead(source):null;
  const options={flag:'wx',mode:0o600};
  try {
    await writeFile(tmp,sources,options);
    await writeFile(tmp+'.json',catalog,options);
    await rename(tmp,source);
    try { await rename(tmp+'.json',target); }
    catch(error) {
      if(previous===null) await unlink(source);
      else { await writeFile(tmp,previous,options); await rename(tmp,source); }
      throw error;
    }
  } finally {
    await Promise.allSettled([unlink(tmp),unlink(tmp+'.json')]);
  }
}

export async function prepareReview(project:{projectId:string;name:string}, view:View,
  archives:ArchiveManifestEntry[], home=os.homedir()) {
  const id=project.projectId;
  const blocked=new Set(view.projects.filter(p=>restricted.test(p.name)).map(p=>p.projectId));
  const refs:Reference[]=[];
  let missing=0, shared=0;
  // Index pointers only. Resolve the current text at read time, including stable active sessions.
  const chats=view.sessions.filter(s=>s.projectIds.includes(id) && !s.isSubagent && s.toolId!=='workspace')
    .sort((a,b)=>a.updatedAt.localeCompare(b.updatedAt));
  const candidates=view.items.filter(i=>i.path.toLowerCase().endsWith('.jsonl'));
  for(const session of chats){
    if(session.projectIds.length!==1){shared++;continue;}
    try {
      const root=view.toolRoots[session.toolId];
      if(!root || blocked.has(id)) throw Error();
      const source=conversationSource(session,candidates.filter(i=>i.toolId===session.toolId && i.path.includes(session.sessionId)),root);
      if(restricted.test(source.path) || source.projectIds?.some(p=>p!==id && p!=='unclaimed')) throw Error();
      refs.push({session,root,source});
    } catch { missing++; }
  }
  const files=new Map<string,object>();
  let skippedFiles=0;
  async function add(item:ScanItem, archived?:ArchiveManifestEntry){
    if(restricted.test(item.path) || classifyProjectOutput(item).kind==='excluded' || files.has(item.path)) return;
    try {
      if(!archived) assertPathWithinAllowedRoots(item.path,view.allowedRoots);
      await rejectSymlinkOrJunction(item.path);
      const stat=await lstat(item.path);
      if(!stat.isFile() || stat.nlink!==1) throw Error();
      files.set(item.path,{path:item.path,kind:archived?'archive':classifyProjectOutput(item).kind,
        session:item.sessionId && item.toolId+':'+item.sessionId,modified:stat.mtime.toISOString(),
        bytes:stat.size,archivedAt:archived?.archivedAt,archiveHash:archived?.sha256});
    } catch { skippedFiles++; }
  }
  for(const item of view.items) {
    if(item.projectIds?.length===1 && item.projectIds[0]===id && item.riskTier!=='safe') await add(item);
  }
  for(const a of archives) if(a.projectId===id)
    await add({path:a.archivedPath,toolId:a.toolId,sessionId:a.sessionId,category:'artifacts',
      locked:false,sizeBytes:0,riskTier:'history',itemId:''},a);
  const base=path.join(home,'.agentbay');
  await mkdir(base,{recursive:true,mode:0o700});
  await rejectSymlinkOrJunction(base);
  const dir=await reviewDir(home,id);
  await mkdir(dir,{recursive:true,mode:0o700});
  await rejectSymlinkOrJunction(dir);
  const updated=new Date().toISOString();
  const file=path.join(dir,'catalog.json');
  const old=await exists(file)?JSON.parse(await checkedRead(file)):null;
  if(old?.projectId && old.projectId!==id) throw Error();
  const sources=JSON.stringify(refs);
  const summary={projectId:id,project:project.name,created:old?.created??updated,updated,
    sourceHash:createHash('sha256').update(sources).digest('hex'),total:chats.length,
    indexed:refs.length,missing,shared,files:files.size,skippedFiles,partial:view.partialProjects.has(id)};
  const catalog={...summary,conversations:refs.map(({session:s},i)=>({number:i+1,key:s.toolId+':'+s.sessionId,
    title:s.canonicalTitle,updated:s.updatedAt,active:s.locked})),materials:[...files.values()]};
  const raw=JSON.stringify(catalog,null,2);
  await replaceIndex(dir,sources,raw);
  return {...catalog,...describe(dir),bytes:Buffer.byteLength(raw)+Buffer.byteLength(sources)};
}
