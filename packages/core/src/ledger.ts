import { mkdirSync, openSync, closeSync, fstatSync, readSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readArchiveManifest } from './manifest.js';
import type { ArchiveManifestEntry, LedgerEntry, ProjectMapping, SessionAliasRecord, ToolId } from './types.js';

function requireProject(projectId: string): void {
  if (!projectId?.trim()) throw new Error('Non-empty projectId required');
}

function projectFromRow(row: Record<string, unknown>): ProjectMapping {
  return {
    projectId: String(row.project_id),
    name: String(row.name),
    ...(row.workspace_path === null ? {} : { workspacePath: String(row.workspace_path) }),
    ...(row.archive_target_dir === null ? {} : { archiveTargetDir: String(row.archive_target_dir) }),
  };
}

function aliasFromRow(row: Record<string, unknown>): SessionAliasRecord {
  return {
    toolId: row.tool_id as ToolId,
    sessionId: String(row.session_id),
    canonicalTitle: String(row.canonical_title),
    nativeTitle: String(row.native_title),
    isLocalAlias: row.is_local_alias === 1,
    updatedAt: String(row.updated_at),
  };
}

// Rebuilding an index must not turn a missing or altered copy into a trusted archive.
function verifyArchivedFile(entry: ArchiveManifestEntry, buffer: Buffer) {
  const file = entry.archivedPath;
  const before = lstatSync(file, {bigint:true});
  if (!before.isFile() || before.nlink !== 1n) throw Error('归档文件不是独立的普通文件');
  const identity = (s: typeof before) => [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.nlink].join(':');
  const fd = openSync(file,'r');
  try {
    if (identity(before) !== identity(fstatSync(fd,{bigint:true}))) throw Error('归档文件已变化');
    const hash = createHash('sha256');
    for (;;) {
      const n = readSync(fd,buffer,0,buffer.length,null);
      if (!n) break;
      hash.update(buffer.subarray(0,n));
    }
    if (identity(before) !== identity(lstatSync(file,{bigint:true})) ||
        hash.digest('hex') !== entry.sha256.toLowerCase()) throw Error('归档文件校验失败，未重建索引');
  } finally { closeSync(fd); }
}

interface RenameJournalItem {
  id: string; sessionId: string; toolId: ToolId; before: string; after: string; native: boolean;
}

export class AgentBayLedger {
  private readonly db: DatabaseSync;

  constructor(dbPath = path.join(os.homedir(), '.agentbay', 'agentbay.sqlite')) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rename_batches (
        id TEXT PRIMARY KEY, created TEXT NOT NULL, items TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS transcript_receipts (
        project TEXT, root TEXT, session TEXT, relative TEXT, sha TEXT,
        PRIMARY KEY(project,root,session));
      CREATE TABLE IF NOT EXISTS archive_moves (id INTEGER PRIMARY KEY, project TEXT, data TEXT, undone INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS archive_roots (dir TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS workspace_review (id INTEGER PRIMARY KEY, checkpoint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversation_copies (
        id TEXT PRIMARY KEY, session_key TEXT NOT NULL, title TEXT NOT NULL, saved TEXT NOT NULL,
        raw_bytes INTEGER NOT NULL, compressed BLOB NOT NULL, removed INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS archive_jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS archive_job_files (
        job_id TEXT, item_id TEXT, data TEXT NOT NULL, PRIMARY KEY(job_id, item_id)
      );
      CREATE TABLE IF NOT EXISTS session_aliases (
        tool_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        canonical_title TEXT NOT NULL,
        native_title TEXT NOT NULL,
        is_local_alias INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tool_id, session_id)
      );
      CREATE TABLE IF NOT EXISTS scan_directories (
        dir_path TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        added_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS projects (
        project_id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        workspace_path TEXT,
        archive_target_dir TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS archive_manifests (
        id INTEGER PRIMARY KEY,
        project_id TEXT NOT NULL,
        tool_id TEXT NOT NULL,
        session_id TEXT,
        original_path TEXT NOT NULL,
        archived_path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        archived_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS archives_by_project ON archive_manifests(project_id);
      CREATE INDEX IF NOT EXISTS archives_by_source ON archive_manifests(tool_id, original_path);
      CREATE INDEX IF NOT EXISTS archives_by_project_source
        ON archive_manifests(project_id, original_path, archived_at);
      CREATE TABLE IF NOT EXISTS operation_ledger (
        id TEXT PRIMARY KEY NOT NULL,
        op_type TEXT NOT NULL,
        item_id TEXT,
        source_path TEXT NOT NULL,
        target_path TEXT,
        sha256 TEXT,
        status TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL
      );
    `);
  }

  upsertSessionAlias(record: SessionAliasRecord): void {
    this.db.prepare(`
      INSERT INTO session_aliases
        (tool_id, session_id, canonical_title, native_title, is_local_alias, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(tool_id, session_id) DO UPDATE SET
        canonical_title = excluded.canonical_title, native_title = excluded.native_title,
        is_local_alias = excluded.is_local_alias, updated_at = excluded.updated_at
    `).run(record.toolId, record.sessionId, record.canonicalTitle, record.nativeTitle,
      Number(record.isLocalAlias), record.updatedAt);
  }

  prepareRenameBatch(id: string, items: RenameJournalItem[]) {
    this.db.prepare('INSERT INTO rename_batches VALUES (?, ?, ?)').run(id, new Date().toISOString(), JSON.stringify(items));
  }

  renameHistory() {
    const completed = this.db.prepare("SELECT 1 FROM operation_ledger WHERE id=? AND op_type='rename' AND status='completed'");
    return this.db.prepare('SELECT * FROM rename_batches ORDER BY rowid DESC LIMIT 30').all().map(row => ({
      batchId: String(row.id), created: String(row.created),
      items: (JSON.parse(String(row.items)) as RenameJournalItem[]).map(item => ({
        ...item, confirmed: !!completed.get(item.id),
      })),
    }));
  }

  applySessionRenames(records: Array<{ alias: SessionAliasRecord; entry: LedgerEntry }>): void {
    if (!records.length) return;
    const aliasStatement = this.db.prepare(`
      INSERT INTO session_aliases
        (tool_id, session_id, canonical_title, native_title, is_local_alias, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(tool_id, session_id) DO UPDATE SET
        canonical_title = excluded.canonical_title, native_title = excluded.native_title,
        is_local_alias = excluded.is_local_alias, updated_at = excluded.updated_at
    `);
    const ledgerStatement = this.db.prepare(`
      INSERT INTO operation_ledger
        (id, op_type, item_id, source_path, target_path, sha256, status, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        op_type = excluded.op_type, item_id = excluded.item_id, source_path = excluded.source_path,
        target_path = excluded.target_path, sha256 = excluded.sha256, status = excluded.status,
        error = excluded.error, created_at = excluded.created_at
      WHERE operation_ledger.status = 'pending'
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { alias, entry } of records) {
        aliasStatement.run(alias.toolId, alias.sessionId, alias.canonicalTitle, alias.nativeTitle,
          Number(alias.isLocalAlias), alias.updatedAt);
        ledgerStatement.run(entry.id, entry.opType, entry.itemId ?? null, entry.sourcePath,
          entry.targetPath ?? null, entry.sha256 ?? null, entry.status, entry.error ?? null, entry.createdAt);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getSessionAlias(toolId: ToolId, sessionId: string): SessionAliasRecord | undefined {
    const row = this.db.prepare('SELECT * FROM session_aliases WHERE tool_id = ? AND session_id = ?')
      .get(toolId, sessionId);
    return row && aliasFromRow(row);
  }

  listSessionAliases(): SessionAliasRecord[] {
    return this.db.prepare('SELECT * FROM session_aliases ORDER BY tool_id, session_id').all().map(aliasFromRow);
  }

  latestCopy(toolId: ToolId, source: string) {
    const row = this.db.prepare('SELECT * FROM archive_manifests WHERE tool_id=? AND original_path=? ORDER BY archived_at DESC, id DESC LIMIT 1').get(toolId, source);
    return row && archiveFromRow(row);
  }

  latestArchiveSha(toolId: ToolId, source: string): string | undefined {
    const row = this.db.prepare(`
      SELECT sha256 FROM archive_manifests WHERE tool_id = ? AND original_path = ?
      ORDER BY archived_at DESC, id DESC LIMIT 1
    `).get(toolId, source);
    return row && String(row.sha256);
  }

  listScanDirs() {
    return this.db.prepare('SELECT * FROM scan_directories ORDER BY added_at, dir_path').all().map(row => ({
      dirPath: String(row.dir_path), name: String(row.name), addedAt: String(row.added_at),
    }));
  }

  addScanDir(dirPath: string, name: string): void {
    if (!path.isAbsolute(dirPath) || !name.trim()) throw new Error('Absolute directory and name required');
    this.db.prepare(`
      INSERT INTO scan_directories (dir_path, name, added_at) VALUES (?, ?, ?)
      ON CONFLICT(dir_path) DO UPDATE SET name = excluded.name
    `).run(path.resolve(dirPath), name.trim(), new Date().toISOString());
  }

  removeScanDir(dirPath: string): void {
    this.db.prepare('DELETE FROM scan_directories WHERE dir_path = ?').run(path.resolve(dirPath));
  }

  titleHistory() {
    const history = new Map<string, Set<string>>();
    for (const row of this.db.prepare("SELECT item_id,source_path FROM operation_ledger WHERE op_type='rename' AND status='completed'").all()) {
      const key = String(row.item_id);
      if (!history.has(key)) history.set(key,new Set());
      history.get(key)!.add(String(row.source_path));
    }
    return history;
  }

  recordTranscript(project:string,root:string,session:string,relative:string,sha:string) {
    this.db.prepare('INSERT OR REPLACE INTO transcript_receipts VALUES (?,?,?,?,?)').run(project,root,session,relative,sha);
  }

  transcriptReceipts(project:string,root:string) {
    return this.db.prepare('SELECT relative,sha FROM transcript_receipts WHERE project=? AND root=?').all(project,root);
  }

  lastMove(projectId: string): {from:string;to:string;digest:string;previous:string} | undefined {
    const row=this.db.prepare('SELECT data FROM archive_moves WHERE project=? AND undone=0 ORDER BY id DESC LIMIT 1').get(projectId);
    return row && JSON.parse(String(row.data));
  }

  // Paths, job receipts and the rollback record must change together.
  moveArchive(projectId:string, from:string, to:string, digest:string, undo:boolean, entries:ArchiveManifestEntry[]) {
    const inside=(file:string) => {
      const rel=path.relative(from,file);
      return !path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep);
    };
    const mapped=(file:string)=>path.join(to,path.relative(from,file));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const project=this.getProject(projectId);
      if (!project?.archiveTargetDir) throw Error();
      const previous=project.archiveTargetDir;
      const last=this.lastMove(projectId);
      if (undo && (!last || last.from!==to || last.to!==from || last.digest!==digest ||
        previous!==(last.previous===to ? from : last.previous))) throw Error();
      const rows=this.db.prepare('SELECT id,* FROM archive_manifests WHERE project_id=? ORDER BY id').all(projectId)
        .filter(row=>inside(String(row.archived_path)));
      if (JSON.stringify(rows.map(archiveFromRow))!==JSON.stringify(entries)) throw Error();
      const update=this.db.prepare('UPDATE archive_manifests SET archived_path=? WHERE id=?');
      for (const row of rows) update.run(mapped(String(row.archived_path)),row.id);
      for (const row of this.db.prepare('SELECT id,data FROM archive_jobs').all()) {
        const job=JSON.parse(String(row.data));
        if (job.projectId!==projectId || !inside(job.targetDir)) continue;
        if (!['completed','undone','cancelled'].includes(job.status)) throw Error();
        job.targetDir=mapped(job.targetDir);
        job.updatedAt=new Date().toISOString();
        this.db.prepare('UPDATE archive_jobs SET data=? WHERE id=?').run(JSON.stringify(job),row.id);
        for(const r of this.db.prepare('SELECT rowid,data FROM archive_job_files WHERE job_id=?').all(row.id)) {
          const file=JSON.parse(String(r.data));
          if (['staged','unconfirmed','retiring'].includes(file.status)) throw Error();
          if (!file.entry) continue;
          if (!inside(file.entry.archivedPath)) throw Error();
          file.entry.archivedPath=mapped(file.entry.archivedPath);
          this.db.prepare('UPDATE archive_job_files SET data=? WHERE rowid=?').run(JSON.stringify(file),r.rowid);
        }
      }
      for(const dir of [from,to]) this.db.prepare('INSERT OR IGNORE INTO archive_roots VALUES (?)').run(dir);
      this.db.prepare(`INSERT OR REPLACE INTO transcript_receipts(project,root,session,relative,sha)
        SELECT project,?,session,relative,sha FROM transcript_receipts WHERE project=? AND root=?`).run(to,projectId,from);
      if (previous===from) this.upsertProject({...project,archiveTargetDir:to});
      if (undo) this.db.prepare('UPDATE archive_moves SET undone=1 WHERE id=(SELECT max(id) FROM archive_moves WHERE project=? AND undone=0)').run(projectId);
      else this.db.prepare('INSERT INTO archive_moves(project,data) VALUES (?,?)').run(projectId,JSON.stringify({from,to,digest,previous}));
      this.db.exec('COMMIT');
    } catch(e) { this.db.exec('ROLLBACK'); throw e; }
  }

  archiveRoots(): string[] {
    return this.db.prepare('SELECT dir FROM archive_roots').all().map(row => String(row.dir));
  }

  checkpoint(): {seen: string[]; at?: string} {
    const row = this.db.prepare('SELECT checkpoint FROM workspace_review WHERE id=1').get();
    return row ? JSON.parse(String(row.checkpoint)) : {seen: []};
  }

  reviewed(seen: string[]) {
    const at = new Date().toISOString();
    this.db.prepare('INSERT OR REPLACE INTO workspace_review VALUES (1,?)').run(JSON.stringify({seen, at}));
    return at;
  }

  upsertProject(mapping: ProjectMapping): void {
    const old = this.getProject(mapping.projectId)?.archiveTargetDir;
    if (old && old !== mapping.archiveTargetDir) {
      this.db.prepare('INSERT OR IGNORE INTO archive_roots VALUES (?)').run(old);
    }
    requireProject(mapping.projectId);
    this.db.prepare(`
      INSERT INTO projects (project_id, name, workspace_path, archive_target_dir, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        name = excluded.name, workspace_path = excluded.workspace_path,
        archive_target_dir = excluded.archive_target_dir, updated_at = excluded.updated_at
    `).run(mapping.projectId, mapping.name, mapping.workspacePath ?? null,
      mapping.archiveTargetDir ?? null, new Date().toISOString());
  }

  getProject(projectId: string): ProjectMapping | undefined {
    requireProject(projectId);
    const row = this.db.prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId);
    return row && projectFromRow(row);
  }

  listProjects(): ProjectMapping[] {
    return this.db.prepare('SELECT * FROM projects ORDER BY project_id').all().map(projectFromRow);
  }

  saveConversation(id: string, key: string, title: string, bytes: number, content: Buffer) {
    this.db.prepare('INSERT OR IGNORE INTO conversation_copies(id,session_key,title,saved,raw_bytes,compressed) VALUES(?,?,?,?,?,?)')
      .run(id, key, title, new Date().toISOString(), bytes, content);
  }
  conversationCopy(id: string) {
    return this.db.prepare('SELECT compressed,session_key FROM conversation_copies WHERE id=?').get(id);
  }
  conversationCopies() {
    return this.db.prepare('SELECT id,session_key AS key,title,saved,raw_bytes AS bytes,length(compressed) AS size,removed FROM conversation_copies ORDER BY saved DESC').all();
  }
  markConversationRemoved(id: string) {
    this.db.prepare('UPDATE conversation_copies SET removed=1 WHERE id=?').run(id);
  }

  saveArchiveJob(id: string, data: string, changes: Array<{ itemId: string; data: string }>) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO archive_jobs VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(id, data);
      const save = this.db.prepare('INSERT OR REPLACE INTO archive_job_files VALUES (?, ?, ?)');
      for (const file of changes) save.run(id, file.itemId, file.data);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  archiveJobs() {
    const files = this.db.prepare('SELECT data FROM archive_job_files WHERE job_id=? ORDER BY rowid');
    return this.db.prepare('SELECT id,data FROM archive_jobs ORDER BY rowid').all().map(row => ({
      data: String(row.data), files: files.all(row.id).map(file => String(file.data)),
    }));
  }

  exclusiveArchivePath(file: string) {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM archive_manifests WHERE archived_path=? COLLATE NOCASE').get(file);
    return row?.n === 1;
  }

  hasOtherArchiveSource(entry: ArchiveManifestEntry) {
    return !!this.db.prepare(`SELECT 1 FROM archive_manifests WHERE archived_path=? COLLATE NOCASE AND
      (original_path<>? OR project_id<>? OR tool_id<>? OR session_id IS NOT ? OR sha256<>?) LIMIT 1`)
      .get(entry.archivedPath, entry.originalPath, entry.projectId, entry.toolId, entry.sessionId ?? null, entry.sha256);
  }

  removeArchiveEntry(entry: ArchiveManifestEntry) {
    this.db.prepare('DELETE FROM archive_manifests WHERE project_id=? AND original_path=? AND archived_path=? AND sha256=? AND tool_id=? AND session_id IS ?')
      .run(entry.projectId, entry.originalPath, entry.archivedPath, entry.sha256, entry.toolId, entry.sessionId ?? null);
  }

  recordArchiveManifest(entry: ArchiveManifestEntry): void {
    this.insertArchive(entry);
  }

  private insertArchive(entry: ArchiveManifestEntry): number {
    requireProject(entry.projectId);
    const result = this.db.prepare(`
      INSERT INTO archive_manifests
        (project_id, tool_id, session_id, original_path, archived_path, sha256, archived_at)
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM archive_manifests
        WHERE project_id = ? AND original_path = ? AND archived_path = ? AND sha256 = ?
          AND tool_id = ? AND session_id IS ?
      )
    `).run(entry.projectId, entry.toolId, entry.sessionId ?? null, entry.originalPath,
      entry.archivedPath, entry.sha256, entry.archivedAt,
      entry.projectId, entry.originalPath, entry.archivedPath, entry.sha256, entry.toolId, entry.sessionId ?? null);
    return Number(result.changes);
  }

  rebuildArchiveIndexFromManifests(manifestDirs: string[]): number {
    const manifests = [...new Set(manifestDirs)].map(dir => readArchiveManifest(dir, true));
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (const manifest of manifests) {
      for (const entry of manifest?.entries ?? []) verifyArchivedFile(entry, buffer);
    }
    let inserted = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const manifest of manifests) {
        if (!manifest) continue;
        for (const entry of manifest.entries) inserted += this.insertArchive(entry);
      }
      this.db.exec('COMMIT');
      return inserted;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  hasArchiveWithSha(projectId: string, originalPath: string): { sha256: string; archivedPath: string } | undefined {
    requireProject(projectId);
    const row = this.db.prepare(`
      SELECT sha256, archived_path FROM archive_manifests
      WHERE project_id = ? AND original_path = ?
      ORDER BY archived_at DESC, id DESC LIMIT 1
    `).get(projectId, originalPath);
    return row && { sha256: String(row.sha256), archivedPath: String(row.archived_path) };
  }

  archiveCandidates(projectId: string, originalPath: string): ArchiveManifestEntry[] {
    requireProject(projectId);
    return this.db.prepare(`
      SELECT * FROM archive_manifests
      WHERE project_id = ? AND original_path = ?
      ORDER BY id
    `).all(projectId, originalPath).map(archiveFromRow);
  }

  listProjectArchives(projectId: string): ArchiveManifestEntry[] {
    return this.lookupArchivedFile(projectId, '');
  }

  lookupArchivedFile(projectId: string, query: string): ArchiveManifestEntry[] {
    requireProject(projectId);
    const rows = this.db.prepare(`
      SELECT * FROM archive_manifests
      WHERE project_id = ? AND (instr(original_path, ?) > 0 OR instr(archived_path, ?) > 0)
      ORDER BY id
    `).all(projectId, query, query);
    return rows.map(archiveFromRow);
  }

  listSessionArchives(toolId: ToolId, sessionId: string): ArchiveManifestEntry[] {
    return this.db.prepare(`
      SELECT * FROM archive_manifests WHERE tool_id = ? AND session_id = ? ORDER BY id
    `).all(toolId, sessionId).map(archiveFromRow);
  }

  listAuthorizedProjects(): string[] {
    return this.db.prepare('SELECT DISTINCT project_id FROM archive_manifests ORDER BY project_id')
      .all().map(row => String(row.project_id));
  }

  recordLedger(entry: LedgerEntry): void {
    this.db.prepare(`
      INSERT INTO operation_ledger
        (id, op_type, item_id, source_path, target_path, sha256, status, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        op_type = excluded.op_type, item_id = excluded.item_id, source_path = excluded.source_path,
        target_path = excluded.target_path, sha256 = excluded.sha256, status = excluded.status,
        error = excluded.error, created_at = excluded.created_at
      WHERE operation_ledger.status = 'pending'
    `).run(entry.id, entry.opType, entry.itemId ?? null, entry.sourcePath,
      entry.targetPath ?? null, entry.sha256 ?? null, entry.status, entry.error ?? null, entry.createdAt);
  }

  recordLedgerMany(entries: LedgerEntry[]): void {
    if (!entries.length) return;
    const statement = this.db.prepare(`
      INSERT INTO operation_ledger
        (id, op_type, item_id, source_path, target_path, sha256, status, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        op_type = excluded.op_type, item_id = excluded.item_id, source_path = excluded.source_path,
        target_path = excluded.target_path, sha256 = excluded.sha256, status = excluded.status,
        error = excluded.error, created_at = excluded.created_at
      WHERE operation_ledger.status = 'pending'
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const entry of entries) {
        statement.run(entry.id, entry.opType, entry.itemId ?? null, entry.sourcePath,
          entry.targetPath ?? null, entry.sha256 ?? null, entry.status, entry.error ?? null, entry.createdAt);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listLedgerEntries(limit?: number): LedgerEntry[] {
    return this.queryLedger(false, limit);
  }

  getPendingOrFailedLedger(): LedgerEntry[] {
    return this.queryLedger(true);
  }

  private queryLedger(unresolved: boolean, limit?: number): LedgerEntry[] {
    const rows = this.db.prepare(`
      SELECT * FROM operation_ledger
      ${unresolved ? "WHERE status IN ('pending', 'failed')" : ''}
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(limit === undefined ? -1 : Math.max(0, Math.trunc(limit)));
    return rows.map(row => ({
      id: String(row.id),
      opType: row.op_type as LedgerEntry['opType'],
      ...(row.item_id === null ? {} : { itemId: String(row.item_id) }),
      sourcePath: String(row.source_path),
      ...(row.target_path === null ? {} : { targetPath: String(row.target_path) }),
      ...(row.sha256 === null ? {} : { sha256: String(row.sha256) }),
      status: row.status as LedgerEntry['status'],
      ...(row.error === null ? {} : { error: String(row.error) }),
      createdAt: String(row.created_at),
    }));
  }

  countArchives(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM archive_manifests').get();
    return Number(row?.total ?? 0);
  }

  hasArchive(toolId: ArchiveManifestEntry['toolId'], originalPath: string): boolean {
    return !!this.db.prepare(
      'SELECT 1 FROM archive_manifests WHERE tool_id = ? AND original_path = ? LIMIT 1'
    ).get(toolId, originalPath);
  }

  close(): void {
    this.db.close();
  }
}

function archiveFromRow(row: Record<string, unknown>): ArchiveManifestEntry {
  return {
    projectId: String(row.project_id),
    toolId: row.tool_id as ArchiveManifestEntry['toolId'],
    ...(row.session_id === null ? {} : { sessionId: String(row.session_id) }),
    originalPath: String(row.original_path),
    archivedPath: String(row.archived_path),
    sha256: String(row.sha256),
    archivedAt: String(row.archived_at),
  };
}
