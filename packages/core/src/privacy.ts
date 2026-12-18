import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentBayLedger } from './ledger.js';
import { readArchiveManifest } from './manifest.js';
import type { ArchiveManifestEntry, ToolId } from './types.js';

export function privacyPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 512 || value.some(p => typeof p !== 'string' ||
    !path.isAbsolute(p) || /[\x00-\x1f*?]/.test(p) || p !== p.trim() ||
    (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(p) || /:/.test(p.slice(2)))))) {
    throw Error('请输入本机绝对路径，每行一个，不支持通配符');
  }
  return [...new Set(value.map(p => path.resolve(p)))].sort();
}

function within(parent:string, child:string) {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+path.sep);
}
export class PrivacyScope {
  constructor(readonly excluded:string[] = [], readonly configured=false) {}
  denies(file?:string) { return !!file && this.excluded.some(root => within(root,file)); }
  overlaps(file?:string) { return !!file && (this.denies(file) || this.excluded.some(root=>within(file,root))); }
  allows(entry:ArchiveManifestEntry) {
    return !this.excluded.length || (path.isAbsolute(entry.originalPath) && path.isAbsolute(entry.archivedPath) &&
      !this.denies(entry.originalPath) && !this.denies(entry.archivedPath));
  }
  get revision() { return createHash('sha256').update(JSON.stringify(this.excluded)).digest('hex'); }
}

function regular(file:string, directory=false) {
  try {
    const stat=lstatSync(file);
    if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink===1)) throw Error();
    return true;
  } catch(e) {
    if ((e as NodeJS.ErrnoException).code==='ENOENT') return false;
    throw e;
  }
}
export function readPrivacy(home=os.homedir()) {
  const dir=path.join(home,'.agentbay'), file=path.join(dir,'privacy.json');
  regular(dir,true);
  const configured=regular(file+'.required');
  if (!regular(file)) {
    if (configured) throw Error('扫描范围配置缺失');
    return new PrivacyScope();
  }
  const data=JSON.parse(readFileSync(file,'utf8'));
  const scope=new PrivacyScope(privacyPaths(data.excluded),true);
  if (data.version!==1 || data.revision!==scope.revision) throw Error('扫描范围配置校验失败');
  return scope;
}
export function savePrivacy(home:string, value:unknown) {
  const scope=new PrivacyScope(privacyPaths(value),true);
  const dir=path.join(home,'.agentbay'), file=path.join(dir,'privacy.json');
  mkdirSync(dir,{recursive:true,mode:0o700});
  regular(dir,true);
  regular(file);
  const tmp=file+'.'+randomUUID();
  writeFileSync(tmp,JSON.stringify({version:1,excluded:scope.excluded,revision:scope.revision}),{flag:'wx',mode:0o600,flush:true});
  if (!regular(file+'.required')) writeFileSync(file+'.required','1',{flag:'wx',mode:0o600,flush:true});
  renameSync(tmp,file);
  return readPrivacy(home);
}

// Read filters leave the original ledger intact, including reference counts used for safe undo.
export class ScopedLedger extends AgentBayLedger {
  constructor(db:string|undefined, public scope:PrivacyScope) { super(db); }
  changeScope(scope:PrivacyScope) { this.scope=scope;  }
  override listScanDirs() { return super.listScanDirs().filter(r=>!this.scope.denies(r.dirPath)); }
  override listLedgerEntries(limit?:number) {
    return super.listLedgerEntries(limit).filter(e=>!this.scope.excluded.length ||
      (path.isAbsolute(e.sourcePath) && !this.scope.denies(e.sourcePath) && !this.scope.denies(e.targetPath)));
  }
  override listProjects() {
    return super.listProjects().filter(r=>!this.scope.denies(r.workspacePath))
      .map(r=>this.scope.overlaps(r.archiveTargetDir)?{...r,archiveTargetDir:undefined}:r);
  }
  override lookupArchivedFile(id:string, query:string) {
    return super.lookupArchivedFile(id,query).filter(e=>this.scope.allows(e));
  }
  override listSessionArchives(tool:ToolId,id:string) {
    return super.listSessionArchives(tool,id).filter(e=>this.scope.allows(e));
  }
  override listAuthorizedProjects() {
    return super.listAuthorizedProjects().filter(id=>!this.scope.excluded.length || this.listProjectArchives(id).length);
  }
  override countArchives() {
    return this.scope.excluded.length ? this.listAuthorizedProjects().reduce((n,id)=>n+this.listProjectArchives(id).length,0) : super.countArchives();
  }
  override hasArchiveWithSha(id:string,file:string) {
    const saved=super.hasArchiveWithSha(id,file);
    return this.scope.denies(file)||this.scope.denies(saved?.archivedPath) ? undefined : saved;
  }
  override hasArchive(tool:ToolId,file:string) {
    return this.scope.excluded.length ? this.latestArchiveSha(tool,file)!==undefined : super.hasArchive(tool,file);
  }
  override latestCopy(tool:ToolId,file:string) {
    const entry=super.latestCopy(tool,file);
    return entry && this.scope.allows(entry) ? entry : undefined;
  }
  override latestArchiveSha(tool:ToolId,file:string) {
    return this.scope.excluded.length ? this.latestCopy(tool,file)?.sha256 : super.latestArchiveSha(tool,file);
  }
  override rebuildArchiveIndexFromManifests(dirs:string[]) {
    for (const dir of dirs) {
      if (this.scope.overlaps(dir) || readArchiveManifest(dir,true)?.entries.some(e=>!this.scope.allows(e)))
        throw Error('归档涉及排除范围，未重建');
    }
    return super.rebuildArchiveIndexFromManifests(dirs);
  }
  override archiveJobs() {
    return super.archiveJobs().filter(job=>!this.scope.excluded.length ||
      (!this.scope.overlaps(JSON.parse(job.data).targetDir) && job.files.every(row=>{
        const f=JSON.parse(row);
        return !this.scope.overlaps(f.item.path) && !this.scope.denies(f.stage) && (!f.entry || this.scope.allows(f.entry));
      })));
  }
  // Legacy compressed copies have no reliable source paths. Do not expose them under narrower access.
  override conversationCopies() { return this.scope.excluded.length ? [] : super.conversationCopies(); }
  override conversationCopy(id:string) { return this.scope.excluded.length ? undefined : super.conversationCopy(id); }
}
