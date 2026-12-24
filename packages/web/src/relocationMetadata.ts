import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile, rename, link, unlink } from 'node:fs/promises';
import { portablePath, readArchiveManifest, rejectSymlinkOrJunction, type ArchiveManifestEntry } from '@agentbay/core';
import { fingerprint } from './cleanupGuard.js';

// Keep one manifest per archive destination (including classified subdirectories).
// Never import or overwrite unrecognized metadata from the destination.
export async function ensureMoveManifests(from: string, to: string, entries: ArchiveManifestEntry[], install: boolean) {
  const groups = new Map<string, ArchiveManifestEntry[]>();
  for (const entry of entries) {
    const dir = path.dirname(entry.archivedPath);
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir)!.push(entry);
  }
  for (const [source, group] of groups) {
    const dir = path.join(to, path.relative(from, source));
    const meta = path.join(dir, '.agentbay');
    const file = path.join(meta, 'manifest.json');
    const projectId = group[0].projectId;
    const expected = group.map(e => ({...e, originalPath: portablePath(e.originalPath), archivedPath: path.basename(e.archivedPath)}));
    const key = (e: ArchiveManifestEntry) => JSON.stringify([e.projectId,e.toolId,e.sessionId,e.originalPath,e.archivedPath,e.sha256,e.archivedAt]);
    const keys = new Set(expected.map(key));
    let legacy: string | undefined;
    const status = await lstat(meta).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (status) {
      await rejectSymlinkOrJunction(meta);
      if (!status.isDirectory()) throw Error('归档清单目录异常');
      const stat = await lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
      if (stat) {
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64*1024*1024) throw Error('归档清单不安全');
        const before = await fingerprint(file);
        const raw = JSON.parse(await readFile(file,'utf8'));
        if (raw.version !== 1 || raw.projectId !== projectId || !Array.isArray(raw.entries))
          throw Error('目标清单不属于当前项目');
        for (const e of raw.entries) {
          const name = path.basename(e.archivedPath);
          const oldFile = path.join(source,name);
          const newFile = path.join(dir,name);
          if (e.archivedPath !== name && ![newFile,portablePath(newFile)].includes(e.archivedPath)) {
            if (![oldFile,portablePath(oldFile)].includes(e.archivedPath)) throw Error('归档清单路径不匹配');
            legacy = before.key;
          }
          // Legacy manifests may store originalPath as an absolute path while new
          // manifests store portablePath(); compare both in the portable form.
          const originalPath = path.isAbsolute(e.originalPath) ? portablePath(e.originalPath) : e.originalPath;
          if (!keys.delete(key({...e,originalPath,archivedPath:name}))) throw Error('归档清单与记录不一致');
        }
        if (keys.size) throw Error('归档清单不完整');
        if (!legacy) { readArchiveManifest(dir); continue; }
      }
    }
    if (!install) continue;
    await rejectSymlinkOrJunction(dir);
    if (!status) await mkdir(meta);
    await rejectSymlinkOrJunction(meta);
    const tmp = file+'.'+randomUUID()+'.tmp';
    const content = {version:1,projectId,updatedAt:new Date().toISOString(),entries:expected};
    await writeFile(tmp, JSON.stringify(content,null,2)+'\n', {flag:'wx',mode:0o600,flush:true});
    try {
      if (legacy) {
        if ((await fingerprint(file)).key !== legacy) throw Error('旧清单已变化');
        await rename(tmp,file);
      } else await link(tmp,file);
    } finally {
      await unlink(tmp).catch(e=>{ if(e.code!=='ENOENT') throw e; });
    }
    if (readArchiveManifest(dir)?.entries.length !== group.length) throw Error('清单写入后核验失败');
  }
}
