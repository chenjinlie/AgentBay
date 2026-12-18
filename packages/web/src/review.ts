import { rejectSymlinkOrJunction, readArchiveManifest, type ArchiveManifestEntry as Entry, type ScanRegistry } from '@agentbay/core';
import { sourceIdentity, type ArchiveQueue } from './archiveJobs.js';

import path from 'node:path';
import { assertPathWithinAllowedRoots, classifyProjectOutput, contains,
  type AgentBayLedger, type ScanItem, type SessionRecord } from '@agentbay/core';
import { fingerprint } from './cleanupGuard.js';

// Dates here only control the review list. They never authorize deletion.
export function reviewAge(s: Pick<SessionRecord,'updatedAt'|'locked'>, days: number, now: number) {
  if (!Number.isSafeInteger(days) || days < 0 || days > 36500) throw Error('Invalid retention');
  if (!days) return 'keep';
  if (s.locked) return 'busy';
  const last = Date.parse(s.updatedAt);
  if (!Number.isFinite(last) || last <= 0 || last > now) return 'unknown';
  return last < now - days * 86400000 ? 'older' : 'keep';
}

export async function inspectVersions(ledger: AgentBayLedger, projectId: string, target: string,
    items: ScanItem[], roots: string[], review?: VersionReview) {
  const sources = new Map(items.filter(i => i.projectIds?.includes(projectId) &&
    classifyProjectOutput(i).kind !== 'excluded').map(i=>[JSON.stringify([i.toolId,i.path]),i]));
  const groups = new Map<string,ReturnType<AgentBayLedger['listProjectArchives']>>();
  for(const entry of ledger.listProjectArchives(projectId)) {
    const key=JSON.stringify([entry.toolId,entry.originalPath]);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push(entry);
  }
  const results=[];
  for(const [key,rows] of groups) {
    if(new Set(rows.map(r=>r.archivedPath)).size<2) continue;
    const source=sources.get(key);
    if (!source) continue; // Never list excluded or no longer authorized sources.
    let live:string|undefined;
    try { live=(await fingerprint(assertPathWithinAllowedRoots(source.path,roots))).sha; }
    catch { /* No current version can be inferred. */ }
    const copies=[];
    const keep=rows.find(r=>r.sha256===live && rows.every(other=>other===r ||
      Date.parse(other.archivedAt)<Date.parse(r.archivedAt)));
    for(const row of rows) {
      let state='unavailable';
      if(!contains(target,row.archivedPath)) state='outside';
      else {
        try {
          const value=await fingerprint(row.archivedPath);
          state=value.sha!==row.sha256?'edited':!live?'unknown':value.sha===live?'current':'different';
        } catch { /* Keep inaccessible records visible. */ }
      }
      let candidate=false;
      if (review && live && state==='different' && keep && review.proofs.length<100 &&
          review.queue.versionOwner(row)?.job.targetDir===target && review.queue.versionOwner(keep)?.job.targetDir===target) {
        try {
          const origin=review.queue.versionOwner(row)?.f.origin;
          if (!origin || origin!==review.queue.versionOwner(keep)?.f.origin ||
              origin!==await sourceIdentity(source.path)) throw Error();
          const stamp=await versionStamp(ledger,review.registry,target,source,row,keep);
          review.proofs.push({item:source,old:row,keep,stamp});
          candidate=true;
        } catch { /* Ambiguous ownership or identity: display only. */ }
      }
      copies.push({candidate,relative:candidate?path.relative(target,row.archivedPath):undefined,name:path.basename(row.archivedPath),time:row.archivedAt,state,
        shared:ledger.hasOtherArchiveSource(row)});
    }
    results.push({name:path.basename(rows[0].originalPath),tool:rows[0].toolId,copies});
  }
  return results;
}

export type VersionProof = {
  old: Entry; keep: Entry; item: ScanItem; stamp: string;
};

function sameEntry(a: Entry,b: Entry) {
  return a.archivedPath===b.archivedPath && a.originalPath===b.originalPath && a.toolId===b.toolId &&
    a.projectId===b.projectId && a.sha256===b.sha256 && a.archivedAt===b.archivedAt && a.sessionId===b.sessionId;
}

export async function versionStamp(ledger: AgentBayLedger, registry: ScanRegistry, target: string,
    item: ScanItem, old: Entry, keep: Entry) {
  if (item.locked || item.isDirectoryGroup || item.riskTier==='protected' || item.path!==old.originalPath ||
      item.toolId!==old.toolId || await registry.isLocked(item) || old.sha256===keep.sha256 ||
      old.originalPath!==keep.originalPath || old.toolId!==keep.toolId || old.projectId!==keep.projectId ||
      !(Date.parse(old.archivedAt)<Date.parse(keep.archivedAt)) || contains(target,item.path)) throw Error();
  const latest=ledger.hasArchiveWithSha(old.projectId,item.path);
  if(latest?.archivedPath!==keep.archivedPath || latest.sha256!==keep.sha256) throw Error();
  const dir=path.dirname(old.archivedPath);
  if(!contains(target,dir) || path.dirname(keep.archivedPath)!==dir) throw Error();
  await rejectSymlinkOrJunction(dir);
  const manifest=readArchiveManifest(dir);
  if(!manifest || manifest.projectId!==old.projectId) throw Error();
  for (const entry of [old,keep]) {
    const rows=manifest.entries.filter(e=>e.archivedPath.toLowerCase()===entry.archivedPath.toLowerCase());
    if(rows.length!==1 || !sameEntry(rows[0],entry) || !ledger.exclusiveArchivePath(entry.archivedPath)) throw Error();
  }
  const live=await fingerprint(item.path);
  const saved=await fingerprint(keep.archivedPath);
  const prior=await fingerprint(old.archivedPath);
  if(live.sha!==keep.sha256 || saved.sha!==live.sha || prior.sha!==old.sha256 ||
      live.key===saved.key || live.bytes!==item.sizeBytes) throw Error();
  return JSON.stringify([live,saved,prior]);
}

export interface VersionReview {
  queue: ArchiveQueue; registry: ScanRegistry; proofs: VersionProof[];
}
