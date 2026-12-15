import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readArchiveManifest } from './manifest.js';
import type { ArchiveManifestEntry, LedgerEntry, ProjectMapping } from './types.js';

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

export class AgentBayLedger {
  private readonly db: DatabaseSync;

  constructor(dbPath = path.join(os.homedir(), '.agentbay', 'agentbay.sqlite')) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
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

  upsertProject(mapping: ProjectMapping): void {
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
      )
    `).run(entry.projectId, entry.toolId, entry.sessionId ?? null, entry.originalPath,
      entry.archivedPath, entry.sha256, entry.archivedAt,
      entry.projectId, entry.originalPath, entry.archivedPath, entry.sha256);
    return Number(result.changes);
  }

  rebuildArchiveIndexFromManifests(manifestDirs: string[]): number {
    const manifests = manifestDirs.map(dir => readArchiveManifest(dir, true));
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
      ON CONFLICT(id) DO UPDATE SET
        op_type = excluded.op_type, item_id = excluded.item_id, source_path = excluded.source_path,
        target_path = excluded.target_path, sha256 = excluded.sha256, status = excluded.status,
        error = excluded.error, created_at = excluded.created_at
      WHERE operation_ledger.status = 'pending'
    `).run(entry.id, entry.opType, entry.itemId ?? null, entry.sourcePath,
      entry.targetPath ?? null, entry.sha256 ?? null, entry.status, entry.error ?? null, entry.createdAt);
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
