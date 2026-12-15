import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ArchiveManifestEntry, LedgerEntry } from './types.js';

function requireProject(projectId: string): void {
  if (!projectId?.trim()) throw new Error('Non-empty projectId required');
}

export class AgentBayLedger {
  private readonly db: DatabaseSync;

  constructor(dbPath = path.join(os.homedir(), '.agentbay', 'agentbay.sqlite')) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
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

  recordArchiveManifest(entry: ArchiveManifestEntry): void {
    requireProject(entry.projectId);
    this.db.prepare(`
      INSERT INTO archive_manifests
        (project_id, tool_id, session_id, original_path, archived_path, sha256, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(entry.projectId, entry.toolId, entry.sessionId ?? null, entry.originalPath,
      entry.archivedPath, entry.sha256, entry.archivedAt);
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
    return rows.map(row => ({
      projectId: String(row.project_id),
      toolId: row.tool_id as ArchiveManifestEntry['toolId'],
      ...(row.session_id === null ? {} : { sessionId: String(row.session_id) }),
      originalPath: String(row.original_path),
      archivedPath: String(row.archived_path),
      sha256: String(row.sha256),
      archivedAt: String(row.archived_at),
    }));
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
    `).run(entry.id, entry.opType, entry.itemId ?? null, entry.sourcePath,
      entry.targetPath ?? null, entry.sha256 ?? null, entry.status, entry.error ?? null, entry.createdAt);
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
