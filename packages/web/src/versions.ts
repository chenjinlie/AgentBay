import {createHash} from 'node:crypto';
import path from 'node:path';
import {lstat,open} from 'node:fs/promises';
import {portablePath,scanIdentity,assertPathWithinAllowedRoots, type ArchiveManifestEntry,type ScanItem} from '@agentbay/core';
import {fingerprint} from './cleanupGuard.js';

export function choices(items:ScanItem[], entries:ArchiveManifestEntry[]) {
  const files=new Map<string, {file:string; item?:ScanItem; meta:{id:string;name:string;path:string;kind:string;time:string;sha256:string;toolId:string}}>();
  function add(file:string,kind:string,time:string,sha256:string,toolId:string,item?:ScanItem){
    const id=createHash('sha256').update(JSON.stringify([kind,file,time,sha256,toolId,item?.scanIdentity,item?.itemId])).digest('hex');
    files.set(id,{file,item,meta:{id,name:path.basename(file),path:portablePath(file),kind,time,sha256,toolId}});
  }
  for (const i of items) add(i.path,'source',i.modifiedAt??'','',i.toolId,i);
  for (const e of entries) add(e.archivedPath,'archive',e.archivedAt,e.sha256,e.toolId);
  return files;
}

export async function selectedVersion(row:ReturnType<typeof choices> extends Map<string,infer T>?T:never, roots:string[], compare:boolean){
  const {file,item,meta}=row;
  if (item) assertPathWithinAllowedRoots(file,roots);
  const check=async()=>{
    const st=await lstat(file);
    if (!st.isFile() || st.nlink!==1 || (item && (!item.scanIdentity || scanIdentity(st)!==item.scanIdentity))) throw Error();
    if(compare && (st.size>512*1024 || !/\.(md|markdown|txt)$/i.test(file))) throw Error();
  };
  await check();
  const proof=await fingerprint(file);
  if (meta.sha256 && meta.sha256!==proof.sha) throw Error();
  let text='';
  if (compare) {
    const handle=await open(file,'r');
    try {
      const data=Buffer.alloc(proof.bytes);
      await handle.read(data,0,data.length,0);
      if (data.includes(0) || createHash('sha256').update(data).digest('hex')!==proof.sha) throw Error();
      text=new TextDecoder('utf-8',{fatal:true}).decode(data);
    } finally {await handle.close();}
  }
  await check();
  return {meta:{...meta,sha256:proof.sha},text};
}
