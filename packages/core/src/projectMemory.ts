import { readArchiveManifest } from './manifest.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  watch,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TextDecoder } from 'node:util';

export type MemorySource = 'codex' | 'workbuddy' | 'web';
export type ArtifactStatus = 'none' | 'verified' | 'changed' | 'missing' | 'unverified' | 'archived';

export interface MemoryRow {
  work: string;
  progress: string;
  next: string;
  source: string;
  updated: string;
  revision: string;
  artifact?: string;
  artifactStatus: ArtifactStatus;
  originalStatus?: Exclude<ArtifactStatus, 'archived' | 'none'>;
  adoptionBasis?: string;
  archiveCopy?: string;
  sha256?: string;
}

export interface MemorySaveInput {
  work: string;
  progress: string;
  next: string;
  artifact?: string;
  revision?: string;
}

type MemoryErrorCode = 'conflict' | 'invalid' | 'missing' | 'withdrawn' | 'unsafe';
type StoredRecord = {
  work: string;
  progress: string;
  next: string;
  source: MemorySource;
  updated: string;
  revision: string;
  project: string;
  artifact?: string;
  sha256?: string;
  withdrawn: boolean;
};

const MAX_BYTES = 64 * 1024 * 1024;
const LOCK_WAIT_MS = 1000;
const WINDOWS_SHARED_BASE = 'D:\\03_Ai_Software\\00_AI_Memory\\01_共享记忆';
const WINDOWS_ISOLATED_BASE = 'D:\\03_Ai_Software\\00_AI_Memory\\90_隔离测试';
const SOURCES: readonly MemorySource[] = ['codex', 'workbuddy', 'web'];
const MEMORY_ERRORS = new Set<string>(['conflict', 'invalid', 'missing', 'withdrawn', 'unsafe']);
const SAVE_KEYS = new Set(['work', 'progress', 'next', 'artifact', 'revision']);
const RECORD_NAME = /^[0-9a-f]{64}\.md$/;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function fail(code: MemoryErrorCode): never {
  throw new Error(code);
}

function toMemoryError(error: unknown): Error {
  if (error instanceof Error && MEMORY_ERRORS.has(error.message)) return error;
  const code = error && typeof error === 'object' ? (error as NodeJS.ErrnoException).code : undefined;
  if (code === 'ENOENT' || code === 'ENOTDIR') return new Error('missing');
  if (code === 'EEXIST' || code === 'EBUSY') return new Error('conflict');
  return new Error('unsafe');
}

function sleepSync(ms: number): void {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function driveCase(file: string): string {
  return process.platform === 'win32' ? file.replace(/^[a-z](?=:[\\/])/, c => c.toUpperCase()) : file;
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32'
    ? driveCase(a).toLowerCase() === driveCase(b).toLowerCase()
    : a === b;
}

function strictlyWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' &&
    !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function readBase(base: string): string {
  let stat: Stats | undefined;
  try {
    stat = lstatSync(base);
  } catch {
    fail('unsafe');
  }
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) fail('unsafe');
  let real = '';
  try {
    real = realpathSync.native(base);
  } catch {
    fail('unsafe');
  }
  if (!samePath(real, base)) fail('unsafe');
  return real;
}

function validateWork(work: unknown): string {
  if (typeof work !== 'string' || work.length === 0 || work.trim() !== work ||
      /[\x00-\x1f\x7f]/.test(work)) {
    fail('invalid');
  }
  return work;
}

function validateText(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) fail('invalid');
  return value;
}

function validateRevision(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim().length === 0 ||
      /[\x00-\x1f\x7f]/.test(value)) {
    fail('invalid');
  }
  return value;
}

function validateUpdated(value: unknown): string {
  if (typeof value !== 'string') fail('invalid');
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) fail('invalid');
  return value;
}

function validateSource(value: unknown): MemorySource {
  if (typeof value !== 'string' || !SOURCES.includes(value as MemorySource)) fail('invalid');
  return value as MemorySource;
}

function normalizeArtifact(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || /[\x00-\x1f\x7f]/.test(raw) ||
      raw.trim() !== raw) {
    fail('invalid');
  }
  if (path.isAbsolute(raw) || path.win32.isAbsolute(raw) || /^[\\/]/.test(raw) ||
      /^[A-Za-z]:/.test(raw)) {
    fail('unsafe');
  }
  const parts = raw.split(/[\\/]/);
  if (parts.some(part => part === '..')) fail('unsafe');
  if (parts.some(part => part === '' || part === '.')) fail('invalid');
  for (const part of parts) {
    if (part.trim() !== part || /[ .]$/.test(part) || /[<>:"|?*\x00-\x1f\x7f]/.test(part)) {
      fail('invalid');
    }
  }
  return raw;
}

function parseJsonString(text: string): string {
  let parsed: unknown = undefined;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail('invalid');
  }
  if (typeof parsed !== 'string' || JSON.stringify(parsed) !== text) fail('invalid');
  return parsed;
}

function renderRecord(record: StoredRecord): string {
  const lines = [
    '# 项目共享记忆',
    '',
    '- 工作：' + JSON.stringify(record.work),
    '- 进度：' + JSON.stringify(record.progress),
    '- 下一步：' + JSON.stringify(record.next),
    '- 来源：' + JSON.stringify(record.source),
    '- 更新时间：' + JSON.stringify(record.updated),
    '- 修订：' + JSON.stringify(record.revision),
    '- 项目：' + JSON.stringify(record.project),
  ];
  if (record.artifact !== undefined) {
    if (record.sha256 === undefined) fail('invalid');
    lines.push('- 成果：' + JSON.stringify(record.artifact));
    lines.push('- 成果哈希：' + JSON.stringify(record.sha256));
  }
  lines.push('- 状态：' + JSON.stringify(record.withdrawn ? '已撤销' : '有效'));
  return lines.join('\n') + '\n';
}

// Include the file contents so an editor outside AgentBay also invalidates stale clients.
function revisionOf(record: StoredRecord) {
  return sha256Hex(renderRecord(record));
}

function parseRecord(raw: string): StoredRecord {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = text.trimEnd().split('\n');
  if (lines.length < 2 || lines[0] !== '# 项目共享记忆' || lines[1] !== '') fail('invalid');
  const entries: Array<{label: string; value: string}> = [];
  for (let i = 2; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('- ')) fail('invalid');
    const colon = line.indexOf('：', 2);
    if (colon <= 2) fail('invalid');
    entries.push({
      label: line.slice(2, colon),
      value: parseJsonString(line.slice(colon + 1)),
    });
  }
  if (entries.length !== 8 && entries.length !== 10) fail('invalid');
  const required = ['工作', '进度', '下一步', '来源', '更新时间', '修订', '项目'];
  for (let i = 0; i < required.length; i++) {
    if (entries[i].label !== required[i]) fail('invalid');
  }
  let artifact: string | undefined;
  let sha256: string | undefined;
  let statusIndex = 7;
  if (entries.length === 10) {
    if (entries[7].label !== '成果' || entries[8].label !== '成果哈希') fail('invalid');
    artifact = entries[7].value;
    sha256 = entries[8].value;
    statusIndex = 9;
  }
  if (entries[statusIndex].label !== '状态') fail('invalid');
  const status = entries[statusIndex].value;
  if (status !== '有效' && status !== '已撤销') fail('invalid');

  const work = validateWork(entries[0].value);
  const progress = validateText(entries[1].value);
  const next = validateText(entries[2].value);
  const source = validateSource(entries[3].value);
  const updated = validateUpdated(entries[4].value);
  const revision = validateRevision(entries[5].value);
  const project = entries[6].value;
  if (project.length === 0 || /[\x00-\x1f\x7f]/.test(project)) fail('invalid');

  if ((artifact === undefined) !== (sha256 === undefined)) fail('invalid');
  if (artifact !== undefined && sha256 !== undefined) {
    normalizeArtifact(artifact);
    if (!/^[0-9a-f]{64}$/.test(sha256)) fail('invalid');
  }

  const record: StoredRecord = {
    work,
    progress,
    next,
    source,
    updated,
    revision,
    project,
    ...(artifact !== undefined && sha256 !== undefined ? { artifact, sha256 } : {}),
    withdrawn: status === '已撤销',
  };
  if (text.trimEnd() !== renderRecord(record).trimEnd()) fail('invalid');
  return record;
}

type Preference = {id:string; text:string; revision:string; targets:string[]};
type AccessChange = {id:string; revision:string; target:string};
type PreferenceEdit = {id?:string; revision?:string; text:string; persistent:true};
const preferenceHeader = '# 工作偏好\n\n```json\n';
const preferenceFooter = '\n```\n';
const preferenceName = (owner:string) => 'agentbay-preferences-' + sha256Hex(owner) + '.md';

function validPreferenceText(text: unknown): text is string {
  return typeof text === 'string' && !!text.trim() && text.length <= 2000 && !text.includes('\0');
}

const evidenceTypes = ['用户要求','助手自述','已验证结果'] as const;
const experienceStates = ['待确认','已确认','已驳回','已替代'] as const;
export interface ExperienceInput {
  conditions: string[];
  exceptions: string[];
  practice: string;
  source: string;
  evidence: string;
  evidenceType: typeof evidenceTypes[number];
}
export interface Experience extends ExperienceInput {
  id: string;
  revision: string;
  status: typeof experienceStates[number];
  replacedBy?: string;
}
export interface ExperienceReview {
  id: string;
  revision: string;
  action: 'confirm'|'reject'|'replace';
  replacementId?: string;
}
const experienceHeader = '# 工作经验\n\n```json\n';
const experienceFooter = '\n```\n';
const experienceKeys = ['conditions','exceptions','practice','source','evidence','evidenceType'];

function exactFields(value:object, keys:string[]) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).length !== keys.length || !keys.every(k => Object.hasOwn(value,k))) fail('invalid');
}

function experienceText(value:string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192 || value.includes('\0')) fail('invalid');
  return value.trim();
}

function experienceData(input:ExperienceInput): ExperienceInput {
  const terms = (values:string[]) => {
    if (!Array.isArray(values) || values.length > 64) fail('invalid');
    return Array.from(values,experienceText);
  };
  const conditions = terms(input.conditions);
  if (!conditions.length || !evidenceTypes.includes(input.evidenceType)) fail('invalid');
  return {conditions,exceptions:terms(input.exceptions),practice:experienceText(input.practice),
    source:experienceText(input.source),evidence:experienceText(input.evidence),evidenceType:input.evidenceType};
}

function experienceRevision(project:string, row:Experience) {
  return sha256Hex(JSON.stringify([project,row.id,experienceData(row),row.status,row.replacedBy]));
}

export class ProjectMemory {
  private readonly project: string;
  private readonly base: string;
  private readonly memoryDirName: string;
  private readonly memoryDir: string;

  constructor(project: string, private readonly isolated = false,
      private readonly excluded: (project:string) => boolean = () => false) {
    let canonicalProject = '';
    let canonicalBase = '';
    try {
      if (typeof project !== 'string' || project.length === 0 || project.includes('\0') ||
          !path.isAbsolute(project) || typeof isolated !== 'boolean') {
        fail('invalid');
      }
      const resolved = path.resolve(project);
      let real = '';
      try {
        real = realpathSync.native(resolved);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        fail(code === 'ENOENT' || code === 'ENOTDIR' ? 'invalid' : 'unsafe');
      }
      if (!samePath(real, resolved)) fail('unsafe');
      let stat: Stats | undefined;
      try {
        stat = lstatSync(real);
      } catch {
        fail('unsafe');
      }
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) fail('invalid');
      if (path.parse(real).root === real) fail('unsafe');

      let base = '';
      if (process.platform === 'win32') {
        base = isolated ? WINDOWS_ISOLATED_BASE : WINDOWS_SHARED_BASE;
      } else {
        if (!isolated) fail('unsafe');
        try {
          base = realpathSync.native(tmpdir());
        } catch {
          fail('unsafe');
        }
      }
      const realBase = readBase(base);
      if (isolated && !strictlyWithin(realBase, real)) fail('unsafe');
      canonicalProject = real;
      canonicalBase = realBase;
    } catch (error) {
      throw toMemoryError(error);
    }
    this.project = canonicalProject;
    this.base = canonicalBase;
    this.memoryDirName = 'agentbay-memory-' + sha256Hex(canonicalProject);
    this.memoryDir = path.join(canonicalBase, this.memoryDirName);
  }

  private checkProjectAccess() {
    if (this.projectRootStatus() !== 'ok' || readBase(this.base) !== this.base ||
        this.excluded(this.project)) fail('unsafe');
  }

  private experienceFile() {
    this.checkProjectAccess();
    return path.join(this.base,'agentbay-experiences-'+sha256Hex(this.project)+'.md');
  }

  // Administrative view only. Ordinary reuse always goes through recallExperiences.
  listExperiences(): Experience[] {
    try {
      const bytes = this.readRegularBytes(this.experienceFile());
      if (!bytes) return [];
      const md = new TextDecoder('utf8',{fatal:true}).decode(bytes).replaceAll('\r\n','\n');
      if (!md.startsWith(experienceHeader) || !md.endsWith(experienceFooter)) fail('invalid');
      const {project,rows} = JSON.parse(md.slice(experienceHeader.length,-experienceFooter.length));
      if (project !== this.project || !Array.isArray(rows)) fail('unsafe');
      const ids = new Set<string>();
      for (const row of rows) {
        const replaced = row.status === '已替代';
        exactFields(row,[...experienceKeys,'id','status','revision',...(replaced ? ['replacedBy'] : [])]);
        if (typeof row.id !== 'string' || !row.id || ids.has(row.id) ||
            !experienceStates.includes(row.status) || (replaced && !row.replacedBy) ||
            row.revision !== experienceRevision(project,row)) fail('invalid');
        ids.add(row.id);
      }
      return rows;
    } catch (error) { throw toMemoryError(error); }
  }

  recallExperiences(input:{context:string}): Experience[] {
    exactFields(input,['context']);
    const normalize = (s:string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ');
    const context = normalize(experienceText(input.context));
    const matches = (term:string) => context.includes(normalize(term));
    return this.listExperiences().filter(row => row.status === '已确认' &&
      !row.exceptions.some(matches) && row.conditions.every(matches));
  }

  private changeExperiences(change:(rows:Experience[]) => Experience): Experience {
    const file = this.experienceFile();
    const release = this.acquireLock(file+'.lock');
    try {
      const rows = this.listExperiences();
      const row = change(rows);
      row.revision = experienceRevision(this.project,row);
      const json = JSON.stringify({project:this.project,rows},null,2);
      this.writeMarkdown(this.base,file,experienceHeader+json+experienceFooter);
      return row;
    } catch (error) { throw toMemoryError(error); }
    finally { release(); }
  }

  submitExperience(input:ExperienceInput) {
    exactFields(input,experienceKeys);
    const data = experienceData(input);
    return this.changeExperiences(rows => {
      const row: Experience = {...data,id:randomUUID(),status:'待确认',revision:''};
      rows.push(row);
      return row;
    });
  }

  reviewExperience(input:ExperienceReview) {
    const replace = input?.action === 'replace';
    exactFields(input,['id','revision','action',...(replace ? ['replacementId'] : [])]);
    if (!['confirm','reject','replace'].includes(input.action) ||
        typeof input.id !== 'string' || typeof input.revision !== 'string') fail('invalid');
    return this.changeExperiences(rows => {
      const row = rows.find(r => r.id === input.id);
      if (!row) fail('missing');
      if (row.revision !== input.revision) fail('conflict');
      if (replace) {
        const next = rows.find(r => r.id === input.replacementId);
        if (!next || next === row || next.status !== '已确认' || row.status !== '已确认') fail('invalid');
        row.status = '已替代';
        row.replacedBy = next.id;
      } else {
        if (row.status !== '待确认') fail('invalid');
        row.status = input.action === 'confirm' ? '已确认' : '已驳回';
      }
      return row;
    });
  }

  private preferenceRows(name:string): Preference[] {
    const bytes = this.readRegularBytes(path.join(this.base,name));
    if (!bytes) return [];
    const md = new TextDecoder('utf8',{fatal:true}).decode(bytes).replaceAll('\r\n','\n');
    if (!md.startsWith(preferenceHeader) || !md.endsWith(preferenceFooter)) fail('invalid');
    const {owner,rows} = JSON.parse(md.slice(preferenceHeader.length,-preferenceFooter.length));
    if (typeof owner !== 'string' || preferenceName(owner) !== name || !Array.isArray(rows)) fail('invalid');
    if (this.excluded(owner)) fail('unsafe');
    const ids = new Set<string>();
    return rows.map(({id,text,revision,targets}:Preference) => {
      if (typeof id !== 'string' || !id || ids.has(id) || !validPreferenceText(text) ||
          typeof revision !== 'string' || !revision || !Array.isArray(targets) ||
          !targets.every(t => typeof t === 'string' && path.isAbsolute(t))) fail('invalid');
      ids.add(id);
      return {id,text,revision,targets};
    });
  }

  // Send invalidations only for changes visible to the bound project.
  watchPreferences(invalidate: () => void) {
    const digest = () => sha256Hex(JSON.stringify(this.listPreferences()));
    let previous = digest();
    const watcher = watch(this.base, (_, name) => {
      if (name && !/^agentbay-preferences-[a-f0-9]{64}\.md$/.test(name)) return;
      try {
        const next = digest();
        if (next === previous) return;
        previous = next;
      } catch { previous = ''; }
      invalidate();
    });
    watcher.on('error', () => { watcher.close(); invalidate(); });
    return () => watcher.close();
  }

  listPreferences() {
    this.checkProjectAccess();
    const own = preferenceName(this.project);
    const result: (Preference & {owned:true} | {id:string;text:string;owned:false})[] =
      this.preferenceRows(own).map(row => ({...row,owned:true}));
    // Resolve each grant from its owner on every read. Never expose other recipients.
    for (const name of readdirSync(this.base)) {
      if (name === own || !/^agentbay-preferences-[a-f0-9]{64}\.md$/.test(name)) continue;
      try {
        for (const {id,text,targets} of this.preferenceRows(name)) {
          if (targets.includes(this.project)) result.push({id,text,owned:false});
        }
      } catch {
        // Private, corrupt or unavailable owners disclose nothing.
      }
    }
    return result;
  }

  savePreference(input:PreferenceEdit) { return this.changePreference('save',input); }
  grantPreference(input:AccessChange) { return this.changePreference('grant',input); }
  revokePreference(input:AccessChange) { return this.changePreference('revoke',input); }

  private changePreference(op:'save'|'grant'|'revoke', input:PreferenceEdit|AccessChange) {
    this.checkProjectAccess();
    const keys = op === 'save' ? ['text','persistent','id','revision'] : ['target','id','revision'];
    if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
        Object.keys(input).some(key => !keys.includes(key))) fail('invalid');
    const create = op === 'save' && !Object.hasOwn(input,'id') && !Object.hasOwn(input,'revision');
    if (!create && (typeof input.id !== 'string' || typeof input.revision !== 'string')) fail('invalid');
    const name = preferenceName(this.project);
    const file = path.join(this.base,name);
    const release = this.acquireLock(file+'.lock');
    try {
      const rows = this.preferenceRows(name);
      const row = create ? {id:randomUUID(),text:'',revision:'',targets:[] as string[]} :
        rows.find(r => r.id === input.id);
      if (!row) fail('missing');
      if (!create && row.revision !== input.revision) fail('conflict');
      if (op === 'save') {
        if (!('text' in input) || input.persistent !== true || !validPreferenceText(input.text)) fail('invalid');
        row.text = input.text.trim();
      } else {
        if (!('target' in input) || typeof input.target !== 'string') fail('invalid');
        if (op === 'grant') {
          if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(input.target)) fail('unsafe');
          const target = new ProjectMemory(input.target,this.isolated).project;
          if (target === this.project || this.excluded(target) || row.targets.includes(target)) fail('invalid');
          row.targets.push(target);
        } else {
          // Revocation must still work after a target moves or becomes private.
          const index = row.targets.indexOf(input.target);
          if (index < 0) fail('missing');
          row.targets.splice(index,1);
        }
      }
      row.revision = randomUUID();
      if (create) rows.push(row);
      const md = preferenceHeader + JSON.stringify({owner:this.project,rows},null,2) + preferenceFooter;
      this.writeMarkdown(this.base,file,md);
      return {...row,owned:true as const};
    } catch (error) { throw toMemoryError(error); }
    finally { release(); }
  }

  list(): MemoryRow[] {
    try {
      const dir = this.directory(false);
      if (!dir) return [];
      const rows: MemoryRow[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const name = entry.name;
        if (!name.endsWith('.md')) continue;
        if (!RECORD_NAME.test(name)) fail('invalid');
        const record = this.loadRecord(path.join(dir, name), name);
        if (!record || record.withdrawn) continue;
        rows.push(this.toRow(record));
      }
      rows.sort((a, b) => a.work < b.work ? -1 : a.work > b.work ? 1 : 0);
      return rows;
    } catch (error) {
      throw toMemoryError(error);
    }
  }

  read(work: string): MemoryRow {
    try {
      const name = validateWork(work);
      const dir = this.directory(false);
      if (!dir) fail('missing');
      const file = sha256Hex(name) + '.md';
      const record = this.loadRecord(path.join(dir, file), file, name);
      if (!record) fail('missing');
      if (record.withdrawn) fail('withdrawn');
      return this.toRow(record);
    } catch (error) {
      throw toMemoryError(error);
    }
  }

  save(input: MemorySaveInput, source: MemorySource): MemoryRow {
    try {
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).some(key => !SAVE_KEYS.has(key))) {
        fail('invalid');
      }
      const work = validateWork(input.work);
      const progress = validateText(input.progress);
      const next = validateText(input.next);
      if (!progress.trim() || !next.trim()) fail('invalid');
      const src = validateSource(source);
      const revision = input.revision === undefined ? undefined : validateRevision(input.revision);
      const explicitArtifact = input.artifact === undefined ? undefined : normalizeArtifact(input.artifact);
      const createBinding = revision === undefined && explicitArtifact !== undefined
        ? this.bindArtifact(explicitArtifact)
        : undefined;

      const dir = this.directory(revision === undefined);
      if (!dir) fail('missing');
      const hash = sha256Hex(work);
      const recordName = hash + '.md';
      const recordFile = path.join(dir, recordName);
      const release = this.acquireLock(path.join(dir, hash + '.lock'));
      try {
        const existing = this.loadRecord(recordFile, recordName, work);
        if (revision === undefined) {
          if (existing && !existing.withdrawn) fail('conflict');
          const binding = createBinding;
          const record: StoredRecord = {
            work,
            progress,
            next,
            source: src,
            updated: new Date().toISOString(),
            revision: randomUUID(),
            project: this.project,
            ...(binding ? { artifact: binding.artifact, sha256: binding.sha256 } : {}),
            withdrawn: false,
          };
          this.writeRecord(dir, recordFile, record);
          return this.toRow(record, binding ? 'verified' : undefined);
        }

        if (!existing) fail('missing');
        if (existing.withdrawn) fail('withdrawn');
        if (revisionOf(existing) !== revision) fail('conflict');
        let binding: { artifact: string; sha256: string } | undefined;
        if (explicitArtifact !== undefined) {
          binding = this.bindArtifact(explicitArtifact);
        } else if (existing.artifact !== undefined && existing.sha256 !== undefined) {
          binding = { artifact: existing.artifact, sha256: existing.sha256 };
        }
        const record: StoredRecord = {
          work,
          progress,
          next,
          source: src,
          updated: new Date().toISOString(),
          revision: randomUUID(),
          project: this.project,
          ...(binding ? { artifact: binding.artifact, sha256: binding.sha256 } : {}),
          withdrawn: false,
        };
        this.writeRecord(dir, recordFile, record);
        return this.toRow(record, explicitArtifact !== undefined ? 'verified' : undefined);
      } finally {
        release();
      }
    } catch (error) {
      throw toMemoryError(error);
    }
  }

  withdraw(work: string, revision: string): void {
    try {
      const name = validateWork(work);
      const expected = validateRevision(revision);
      const dir = this.directory(false);
      if (!dir) fail('missing');
      const hash = sha256Hex(name);
      const recordName = hash + '.md';
      const recordFile = path.join(dir, recordName);
      const release = this.acquireLock(path.join(dir, hash + '.lock'));
      try {
        const existing = this.loadRecord(recordFile, recordName, name);
        if (!existing) fail('missing');
        if (existing.withdrawn) fail('withdrawn');
        if (revisionOf(existing) !== expected) fail('conflict');
        this.writeRecord(dir, recordFile, { ...existing, withdrawn: true });
      } finally {
        release();
      }
    } catch (error) {
      throw toMemoryError(error);
    }
  }

  private directory(create: boolean): string | undefined {
    const base = readBase(this.base);
    if (!samePath(base, this.base)) fail('unsafe');
    let stat = lstatSync(this.memoryDir, { throwIfNoEntry: false });
    if (!stat) {
      if (!create) return undefined;
      try {
        mkdirSync(this.memoryDir, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') fail('unsafe');
      }
      stat = lstatSync(this.memoryDir, { throwIfNoEntry: false });
      if (!stat) fail('unsafe');
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail('unsafe');
    let real = '';
    try {
      real = realpathSync.native(this.memoryDir);
    } catch {
      fail('unsafe');
    }
    if (!samePath(real, this.memoryDir)) fail('unsafe');
    return this.memoryDir;
  }

  private loadRecord(file: string, expectedName: string, expectedWork?: string): StoredRecord | undefined {
    const bytes = this.readRegularBytes(file);
    if (bytes === undefined) return undefined;
    let raw = '';
    try {
      raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      fail('invalid');
    }
    const record = parseRecord(raw);
    if (!samePath(record.project, this.project)) fail('unsafe');
    if (sha256Hex(record.work) + '.md' !== expectedName) fail('unsafe');
    if (expectedWork !== undefined && record.work !== expectedWork) fail('unsafe');
    return record;
  }

  private readRegularBytes(file: string): Buffer | undefined {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) fail('unsafe');
    if (stat.size > MAX_BYTES) fail('unsafe');
    let real = '';
    try {
      real = realpathSync.native(file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      fail('unsafe');
    }
    if (!samePath(real, file)) fail('unsafe');
    let fd = -1;
    try {
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      fail('unsafe');
    }
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1) fail('unsafe');
      if (opened.size > MAX_BYTES) fail('unsafe');
      const chunks: Buffer[] = [];
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let total = 0;
      while (true) {
        const read = readSync(fd, buffer, 0, buffer.length, null);
        if (read === 0) break;
        total += read;
        if (total > MAX_BYTES) fail('unsafe');
        chunks.push(Buffer.from(buffer.subarray(0, read)));
      }
      return Buffer.concat(chunks, total);
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failures after a completed or rejected read.
      }
    }
  }

  private bindArtifact(normalized: string): { artifact: string; sha256: string } {
    const root = this.projectRootStatus();
    if (root === 'missing') fail('missing');
    if (root !== 'ok') fail('unsafe');
    const parts = normalized.split(/[\\/]/);
    let current = this.project;
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      let stat: Stats | undefined;
      try {
        stat = lstatSync(current);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') fail('missing');
        fail('unsafe');
      }
      if (!stat || stat.isSymbolicLink()) fail('unsafe');
      if (i < parts.length - 1) {
        if (!stat.isDirectory()) fail('unsafe');
      } else {
        if (!stat.isFile() || stat.nlink !== 1) fail('unsafe');
        if (stat.size > MAX_BYTES) fail('unsafe');
      }
    }
    let real = '';
    try {
      real = realpathSync.native(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') fail('missing');
      fail('unsafe');
    }
    if (!samePath(real, current)) fail('unsafe');
    let fd = -1;
    try {
      fd = openSync(current, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') fail('missing');
      fail('unsafe');
    }
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1) fail('unsafe');
      if (opened.size > MAX_BYTES) fail('unsafe');
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let total = 0;
      while (true) {
        const read = readSync(fd, buffer, 0, buffer.length, null);
        if (read === 0) break;
        total += read;
        if (total > MAX_BYTES) fail('unsafe');
        hash.update(buffer.subarray(0, read));
      }
      return { artifact: normalized, sha256: hash.digest('hex') };
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failures after hashing.
      }
    }
  }

  private projectRootStatus(): 'ok' | 'missing' | 'unverified' {
    let stat: Stats | undefined;
    try {
      stat = lstatSync(this.project);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unverified';
    }
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return 'unverified';
    let real = '';
    try {
      real = realpathSync.native(this.project);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unverified';
    }
    return samePath(real, this.project) ? 'ok' : 'unverified';
  }

  private inspectArtifact(artifact: string, expected: string): NonNullable<MemoryRow["originalStatus"]> {
    const root = this.projectRootStatus();
    if (root !== 'ok') return root;
    const parts = artifact.split(/[\\/]/);
    let current = this.project;
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      let stat: Stats | undefined;
      try {
        stat = lstatSync(current);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unverified';
      }
      if (!stat || stat.isSymbolicLink()) return 'unverified';
      if (i < parts.length - 1) {
        if (!stat.isDirectory()) return 'unverified';
      } else {
        if (!stat.isFile() || stat.nlink !== 1) return 'unverified';
        if (stat.size > MAX_BYTES) return 'unverified';
      }
    }
    let real = '';
    try {
      real = realpathSync.native(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unverified';
    }
    if (!samePath(real, current)) return 'unverified';
    const digest = this.hashArtifact(current);
    if (digest.status !== 'ok') return digest.status;
    return digest.hash === expected ? 'verified' : 'changed';
  }

  private hashArtifact(file: string): { status: 'ok'; hash: string } | { status: 'missing' | 'unverified' } {
    let fd = -1;
    try {
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unverified' };
    }
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.size > MAX_BYTES) {
        return { status: 'unverified' };
      }
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let total = 0;
      while (true) {
        const read = readSync(fd, buffer, 0, buffer.length, null);
        if (read === 0) break;
        total += read;
        if (total > MAX_BYTES) return { status: 'unverified' };
        hash.update(buffer.subarray(0, read));
      }
      return { status: 'ok', hash: hash.digest('hex') };
    } catch {
      return { status: 'unverified' };
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failures after inspection.
      }
    }
  }

  // Only consult project-local manifests. Never search sibling files by name or date.
  private verifiedCopy(artifact: string, expected: string): string | undefined {
    const source = path.resolve(this.project, artifact);
    for (const dir of [this.project, path.join(this.project, 'archive')]) {
      try {
        const entries = readArchiveManifest(dir)?.entries ?? [];
        for (const entry of entries) {
          if (!samePath(entry.originalPath, source) || entry.sha256.toLowerCase() !== expected ||
              samePath(entry.archivedPath, source) || !strictlyWithin(dir, entry.archivedPath)) continue;
          const copy = normalizeArtifact(path.relative(this.project, entry.archivedPath));
          if (this.inspectArtifact(copy, expected) === 'verified') return copy;
        }
      } catch {
        // An unsafe or damaged manifest cannot establish availability.
      }
    }
    return undefined;
  }

  private toRow(record: StoredRecord, statusOverride?: 'verified'): MemoryRow {
    let artifactStatus: ArtifactStatus = 'none';
    if (record.artifact !== undefined && record.sha256 !== undefined) {
      artifactStatus = statusOverride ?? this.inspectArtifact(record.artifact, record.sha256);
    }
    const row: MemoryRow = {
      work: record.work,
      progress: record.progress,
      next: record.next,
      source: record.source,
      updated: record.updated,
      revision: revisionOf(record),
      artifactStatus,
    };
    if (record.artifact !== undefined && record.sha256 !== undefined) {
      row.artifact = record.artifact;
      row.sha256 = record.sha256;
      row.adoptionBasis = '交接记录明确绑定的项目相对路径和保存时的 SHA-256，不按修改时间换版';
      if (artifactStatus !== 'none') row.originalStatus = artifactStatus;
      if (artifactStatus === 'missing' || artifactStatus === 'changed') {
        const copy = this.verifiedCopy(record.artifact, record.sha256);
        if (copy) {
          row.archiveCopy = copy;
          row.artifactStatus = 'archived';
        }
      }
    }
    return row;
  }

  private acquireLock(lockPath: string): () => void {
    const deadline = Date.now() + LOCK_WAIT_MS;
    while (true) {
      let fd = -1;
      try {
        fd = openSync(lockPath, 'wx', 0o600);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw error;
        const stat = lstatSync(lockPath, { throwIfNoEntry: false });
        if (!stat) continue;
        if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) fail('unsafe');
        // Never steal a lock solely because a filesystem operation is slow.
        if (Date.now() >= deadline) fail('conflict');
        sleepSync(10);
        continue;
      }
      let acquired = false;
      try {
        writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, 'utf8');
        fsyncSync(fd);
        acquired = true;
      } finally {
        try {
          closeSync(fd);
        } catch {
          // The lock is still inspected by path before removal.
        }
        if (!acquired) {
          try {
            unlinkSync(lockPath);
          } catch {
            // Best-effort cleanup of an incomplete lock.
          }
        }
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          unlinkSync(lockPath);
        } catch {
          // Leave a failed lock in place to prevent unsafe concurrent writes.
        }
      };
    }
  }

  private writeRecord(dir: string, target: string, record: StoredRecord): void {
    this.writeMarkdown(dir,target,renderRecord(record));
  }

  private writeMarkdown(dir:string, target:string, markdown:string) {
    const bytes = Buffer.from(markdown, 'utf8');
    if (bytes.length > MAX_BYTES) fail('invalid');
    this.assertReplaceable(target);
    const temp = path.join(dir, `.agentbay-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
    let fd = -1;
    try {
      fd = openSync(temp, 'wx', 0o600);
      writeFileSync(fd, bytes);
      fsyncSync(fd);
      closeSync(fd);
      fd = -1;
      this.assertReplaceable(target);
      let attempts = 0;
      while (true) {
        try {
          renameSync(temp, target);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (process.platform === 'win32' && attempts < 5 &&
              (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
            attempts++;
            sleepSync(10);
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close failures while cleaning up the temporary file.
        }
      }
      try {
        unlinkSync(temp);
      } catch {
        // Ignore missing or already-renamed temporary files.
      }
      throw error;
    }
  }

  private assertReplaceable(target: string): void {
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) fail('unsafe');
    if (stat.size > MAX_BYTES) fail('unsafe');
  }
}
