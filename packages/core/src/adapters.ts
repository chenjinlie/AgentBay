import { randomUUID, createHash } from 'node:crypto';
import { lstat, open, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { detectStaleArchives } from './staleness.js';
import type { AgentBayLedger } from './ledger.js';
import { classifyRelativePath, loadToolRules, type ToolRuleFile } from './rules.js';
import { isRedirectStub, rejectSymlinkOrJunction } from './security.js';
import type { ScanItem, SessionRecord, ToolAdapter, ToolId } from './types.js';

type LockCheck = (item: ScanItem) => Promise<boolean>;

export class ScanRegistry {
  private entries = new Map<string, { item: ScanItem; check?: LockCheck }>();

  register(data: Omit<ScanItem, 'itemId'>, check?: LockCheck): ScanItem {
    const item = { ...data, itemId: randomUUID() };
    this.entries.set(item.itemId, { item, check });
    return item;
  }

  getById(id: string) { return this.entries.get(id)?.item; }
  listAll() { return Array.from(this.entries.values(), e => e.item); }
  clear() { this.entries.clear(); }

  async isLocked(item: ScanItem): Promise<boolean> {
    const entry = this.entries.get(item.itemId);
    if (!entry || (entry.item.isDirectoryGroup && !entry.check)) return true;
    return entry.check ? entry.check(entry.item) : entry.item.locked;
  }
}

interface ScanOptions {
  rulesDir?: string;
  homeDir?: string;
  ledger?: AgentBayLedger;
}

interface AdapterOptions extends ScanOptions {
  rootDir?: string;
  registry?: ScanRegistry;
  ruleFile?: ToolRuleFile;
}

const defaultRules = path.resolve(import.meta.dirname, '../../../rules');
const archiveFolders = /(^|\/)(brain|sessions|attachments|plans|generated_images|artifact-index|file-history|workspace)\//i;

interface Entry {
  file: string;
  size: number;
  mtime: number;
  single?: string;
  count?: number;
  digest?: string;
  incomplete?: boolean;
  warning?: boolean;
}

type ArchiveCheck = (file: string) => boolean;
const internalData = /^(?:\.system_generated|blobs|file-history|node_modules)$/i;

// Keep only a fingerprint for execution, never a registry entry per child.
async function summarize(dir: string, needsArchive?: ArchiveCheck): Promise<Entry> {
  const hash = createHash('sha256');
  let size = 0, count = 0, mtime = -Infinity, incomplete = false, warning = false;
  let single: string | undefined;
  const pending = [dir];
  while (pending.length) {
    const batch = pending.splice(-16);
    const listings = await Promise.all(batch.map(async folder => {
      try {
        if (!(await lstat(folder)).isDirectory()) throw new Error();
        return await readdir(folder, { withFileTypes: true });
      } catch {
        incomplete = true;
        return [];
      }
    }));
    const files: string[] = [];
    for (const [index, entries] of listings.entries()) {
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const entry of entries) {
        const file = path.join(batch[index], entry.name);
        if (entry.isSymbolicLink()) incomplete = true;
        else if (entry.isDirectory()) {
          pending.push(file);
          hash.update(file + '\0');
        } else if (entry.isFile()) {
          if (!await isRedirectStub(file)) files.push(file);
        }
        else incomplete = true;
      }
    }
    for (let i = 0; i < files.length; i += 64) {
      const chunk = files.slice(i, i + 64);
      const stats = await Promise.all(chunk.map(file => lstat(file).catch(() => undefined)));
      for (const [j, stat] of stats.entries()) {
        if (!stat?.isFile()) { incomplete = true; continue; }
        size += stat.size;
        count++;
        single = chunk[j];
        mtime = Math.max(mtime, stat.mtimeMs);
        hash.update(chunk[j] + '\0' + stat.size + ':' + stat.mtimeMs + '\0');
        warning ||= needsArchive?.(chunk[j]) ?? false;
      }
    }
  }
  return { single, file: dir, size, count, mtime, digest: hash.digest('hex'), incomplete, warning };
}

async function* walk(root: string, rules: ToolRuleFile['rules'], needsArchive: ArchiveCheck,
  dir = root): AsyncGenerator<Entry> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (let i = 0; i < entries.length; i += 32) {
    const batch = entries.slice(i, i + 32);
    const stats = await Promise.all(batch.map(e => e.isSymbolicLink() ? undefined :
      lstat(path.join(dir, e.name)).catch(() => undefined)));
    for (const [j, info] of stats.entries()) {
      const name = batch[j].name;
      const file = path.join(dir, name);
      if (info?.isFile()) {
        if (await isRedirectStub(file)) continue;
        yield { file, size: info.size, mtime: info.mtimeMs };
      } else if (info?.isDirectory()) {
        const rel = path.relative(root, file).split(path.sep).join('/');
        const rule = classifyRelativePath(rel, rules);
        // A narrower override (e.g. cache/private) must remain independently classified.
        const parts = rel.split('/');
        const top = parts[0].toLowerCase();
        const uniform = !rules.some(r => {
          if (r === rule) return false;
          const [first, ...rest] = r.pattern.toLowerCase().split(/[\\/]/);
          return (first === top || first.includes('*')) && (rest.length > 0 || first === '**');
        });
        const depth = parts.length;
        const sharded = top === 'file-history' || top === 'blobs';
        if (depth === 1 && sharded && rule.riskTier !== 'protected') {
          const children = await readdir(file, { withFileTypes: true }).catch(() => []);
          if (children.some(child => child.isDirectory())) {
            yield* walk(root, rules, needsArchive, file);
            continue;
          }
        }
        const bulk = depth === 1 && (
          (rule.riskTier === 'safe' && rule.pattern.endsWith('/**')) || rule.category === 'backup' ||
          /^(app|connectors-marketplace|changes-detail|changes-index|tencent-docx|ai-doc-paper|sidecar_data|ima-file-viewer|artifact-index|tasks)$/.test(top)
        );
        const subtree = (sharded && depth === 2) || (top === 'brain' && depth >= 5) ||
          (depth === 3 && (top === 'projects' || top === 'workspace') && !/^(sessions|plans|attachments|generated_images|visualizations)$/i.test(name));
        if (rule.riskTier === 'protected' || (uniform && (bulk || subtree || internalData.test(name)))) {
          const group = await summarize(file, archiveFolders.test(rel + '/') ? needsArchive : undefined);
          if (group.count === 1 && (rule.riskTier === 'safe' || rule.category === 'backup') && group.single) {
            yield { file: group.single, size: group.size, mtime: group.mtime };
          } else if (group.count) yield group;
        } else {
          yield* walk(root, rules, needsArchive, file);
        }
      }
    }
  }
}

function inferSession(rel: string): string | undefined {
  const match = rel.match(/(?:^|\/)(?:brain|sessions|conversations|archived_sessions)\/(?:\d{4}\/\d{2}\/\d{2}\/)?([^/]+)/i);
  if (!match) return undefined;
  const stem = match[1].replace(/\.(?:jsonl?|pb|bin|md)$/i, '');
  return stem.match(/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i)?.[0] ?? stem;
}

const activeWindow = 300_000;

async function readLocks(tool: ToolId, root: string) {
  async function names(folder: string) {
    const target = path.join(root, folder);
    try {
      if (!(await lstat(target)).isDirectory()) return null;
      return await readdir(target);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
    }
  }
  if (tool === 'workbuddy') {
    let active = false;
    try {
      const stat = await lstat(path.join(root, 'workbuddy.db-wal'));
      active = !stat.isFile() || !Number.isFinite(stat.mtimeMs) || Date.now() - stat.mtimeMs <= activeWindow;
    } catch (error) {
      active = (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
    return (rel: string, mtime: number) => active && (/^workbuddy\.db/i.test(rel) ||
      (/^(?:sessions|projects|workspace|file-history)(?:\/|$)/i.test(rel) && Date.now() - mtime <= activeWindow));
  }
  if (tool === 'antigravity') {
    const locks = await names('presence');
    const present = new Set(locks);
    return (rel: string, _mtime: number, id?: string, category?: string) =>
      id ? !locks || present.has(id + '.lock') : /^presence(?:\/|$)/i.test(rel) || category === 'state';
  }
  const writers = await names('thread-writer-locks');
  const projects = await names('project-metadata-locks');
  return (rel: string, _mtime: number, id?: string, category?: string) => {
    if (/^(?:thread-writer-locks|project-metadata-locks)(?:\/|$)/i.test(rel)) return true;
    if (id) return !writers || !projects || writers.some(name => name.includes(id)) ||
      projects.some(name => name.includes(id));
    return !!category?.startsWith('state') && (!projects || projects.length > 0);
  };
}

// Only inspect a bounded metadata header. No transcript body is retained.
async function metadata(file: string): Promise<Record<string, unknown>> {
  if (!/\.jsonl?$/i.test(file)) return {};
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return {};
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer);
    const text = buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, '');
    const value = JSON.parse(/\.jsonl$/i.test(file) ? text.split('\n', 1)[0] : text);
    return { ...value, ...value?.payload };
  } catch {
    return {};
  } finally {
    await handle.close();
  }
}

function workspaceNames(meta: Record<string, unknown>, rel: string): string[] {
  const paths = [meta.cwd, meta.workspace, meta.workspacePath, meta.projectPaths, meta.workspaces]
    .flat().filter((v): v is string => typeof v === 'string' && !!v.trim());
  const folder = rel.match(/(?:^|\/)workspace\/([^/]+)(?:\/|$)/i)?.[1];
  const validFolder = folder && !/^(sessions|tmp|cache|logs|__workbuddy_cli_.*)$/i.test(folder) ? folder : undefined;
  return paths.length ? paths : validFolder ? [validFolder] : [];
}

function sanitizeTitle(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120) : '';
}

interface ExternalSessionMeta {
  title?: string;
  cwd?: string;
}

async function loadExternalSessionMeta(toolId: ToolId, root: string): Promise<Map<string, ExternalSessionMeta>> {
  const result = new Map<string, ExternalSessionMeta>();
  try {
    if (toolId === 'workbuddy') {
      const dbPath = path.join(root, 'workbuddy.db');
      const stat = await lstat(dbPath).catch(() => undefined);
      if (!stat?.isFile()) return result;
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = db.prepare('SELECT id, title, custom_title, cwd FROM sessions').all() as Array<{
          id?: unknown; title?: unknown; custom_title?: unknown; cwd?: unknown;
        }>;
        for (const row of rows) {
          if (typeof row.id !== 'string' || !row.id) continue;
          const title = sanitizeTitle(row.custom_title) || sanitizeTitle(row.title);
          const cwd = typeof row.cwd === 'string' && row.cwd.trim() ? row.cwd.trim() : undefined;
          if (title || cwd) result.set(row.id, { ...(title ? { title } : {}), ...(cwd ? { cwd } : {}) });
        }
      } finally {
        db.close();
      }
    } else if (toolId === 'codex') {
      const indexPath = path.join(root, 'session_index.jsonl');
      const stat = await lstat(indexPath).catch(() => undefined);
      if (!stat?.isFile() || stat.size > 8 * 1024 * 1024) return result;
      const content = await readFile(indexPath, 'utf8');
      for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
          if (typeof row.id !== 'string' || !row.id) continue;
          const title = sanitizeTitle(row.thread_name);
          if (title) result.set(row.id, { title });
        } catch {
          // Skip malformed index line.
        }
      }
    }
  } catch {
    // Missing or locked metadata files never block scanning.
  }
  return result;
}

async function extractAntigravityTitle(file: string, rel: string): Promise<string> {
  if (!/^brain\/[^/]+\/[^/]+\.(?:md|markdown)$/i.test(rel)) return '';
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return '';
  try {
    const buffer = Buffer.alloc(512);
    const { bytesRead } = await handle.read(buffer);
    const text = buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, '');
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*#+\s+(.+)$/);
      if (match) return sanitizeTitle(match[1]);
    }
  } catch {
    // Ignore unreadable artifact header.
  } finally {
    await handle.close();
  }
  return '';
}

function projectKey(workspace: string): string {
  const normalized = workspace.replaceAll('\\', '/').replace(/\/+$/, '');
  return createHash('sha256').update(process.platform === 'win32' ? normalized.toLowerCase() : normalized)
    .digest('hex').slice(0, 16);
}

abstract class FileAdapter implements ToolAdapter {
  abstract readonly toolId: ToolId;
  readonly capabilities = {
    canNativeRename: false, canInferWorkspace: true, canParseBlobs: false, canDetectLocks: true,
  };
  readonly projectNames = new Map<string, string>();
  private sessions?: SessionRecord[];

  private readonly options: AdapterOptions;

  constructor(options: AdapterOptions = {}) {
    this.options = options;
  }

  private async config() {
    const { ruleFile, rulesDir, homeDir, rootDir } = this.options;
    const rules = ruleFile ?? (await loadToolRules(rulesDir ?? defaultRules, homeDir))
      .find(r => r.toolId === this.toolId);
    const roots = (rootDir ? [rootDir] : rules?.roots ?? []).map(r => path.resolve(r));
    return { roots, rules: rules?.rules ?? [] };
  }

  async isLocked(targetPath: string) {
    const { roots, rules } = await this.config();
    for (const root of roots) {
      const rel = path.relative(root, targetPath).split(path.sep).join('/');
      if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('../')) {
        const { riskTier, category } = classifyRelativePath(rel, rules);
        const id = riskTier === 'safe' || riskTier === 'protected' ? undefined : inferSession(rel);
        const stat = await lstat(targetPath).catch(() => undefined);
        if (!stat || stat.isSymbolicLink()) return true;
        const modified = stat.isDirectory() && this.toolId === 'workbuddy'
          ? (await summarize(targetPath)).mtime : stat.mtimeMs;
        return (await readLocks(this.toolId, root))(rel, modified, id, category);
      }
    }
    return true;
  }

  async scan(): Promise<ScanItem[]> {
    const { roots, rules } = await this.config();
    const registry = this.options.registry ?? new ScanRegistry();
    const items: ScanItem[] = [];
    const sessions = new Map<string, SessionRecord>();
    this.projectNames.clear();
    for (const root of new Set(roots)) {
      try { await rejectSymlinkOrJunction(root); } catch { continue; }
      const extMeta = await loadExternalSessionMeta(this.toolId, root);
      const locks = await readLocks(this.toolId, root);
      const needsArchive = (file: string) => !this.options.ledger?.hasArchive(this.toolId, file);
      for await (const entry of walk(root, rules, needsArchive)) {
        const { file, size, mtime, count, digest } = entry;
        const rel = path.relative(root, file).split(path.sep).join('/');
        const { riskTier, category } = classifyRelativePath(rel, rules);
        const sessionId = riskTier === 'safe' || riskTier === 'protected' ? undefined : inferSession(rel);
        const locked = !!entry.incomplete || locks(rel, mtime, sessionId, category);
        const check = async () => {
          if (entry.incomplete) return true;
          if (digest) {
            const current = await summarize(file);
            if (current.incomplete || current.digest !== digest || current.size !== size || current.count !== count) return true;
          }
          const modified = count ? mtime : (await lstat(file)).mtimeMs;
          return (await readLocks(this.toolId, root))(rel, modified, sessionId, category);
        };
        const meta = !count && riskTier !== 'protected' && (sessionId || archiveFolders.test(rel))
          ? await metadata(file) : {};
        const ext = sessionId ? extMeta.get(sessionId) : undefined;
        const workspaces = workspaceNames(meta, rel);
        if (ext?.cwd && !workspaces.includes(ext.cwd)) workspaces.push(ext.cwd);
        const projectIds = [...new Set(workspaces)].map(workspace => {
          const id = projectKey(workspace);
          this.projectNames.set(id, path.win32.basename(workspace) || id);
          return id;
        });
        if (sessionId) {
          const session: SessionRecord = sessions.get(sessionId) ?? {
            toolId: this.toolId, sessionId, nativeTitle: '', canonicalTitle: sessionId,
            isLocalAlias: false, projectIds: [], updatedAt: '', locked,
          };
          const explicitTitle = sanitizeTitle(meta.nativeTitle) || sanitizeTitle(meta.title) || sanitizeTitle(meta.sessionTitle);
          const resolvedTitle = explicitTitle || ext?.title || (
            !session.nativeTitle && this.toolId === 'antigravity' && !count
              ? (await extractAntigravityTitle(file, rel)) || (rel.endsWith('.metadata.json') ? sanitizeTitle(meta.summary) : '')
              : ''
          );
          if (resolvedTitle && (explicitTitle || !session.nativeTitle)) {
            session.nativeTitle = resolvedTitle;
            if (!session.isLocalAlias) session.canonicalTitle = resolvedTitle;
          }
          const alias = sanitizeTitle(meta.canonicalTitle);
          if (alias) {
            session.canonicalTitle = alias;
            session.isLocalAlias = true;
          }
          session.projectIds = [...new Set([...session.projectIds, ...projectIds])];
          session.locked ||= locked;
          const updated = new Date(mtime).toISOString();
          if (updated > session.updatedAt) session.updatedAt = updated;
          sessions.set(sessionId, session);
        }
        items.push(registry.register({
          toolId: this.toolId, path: file, displayPath: rel, sizeBytes: size,
          ...(count ? { fileCount: count, isDirectoryGroup: true } : {}),
          ...(Number.isFinite(mtime) && mtime > 0 ? { modifiedAt: new Date(mtime).toISOString() } : {}),
          riskTier, category, sessionId, locked, projectIds: [...new Set(projectIds)],
          unarchivedWarning: entry.warning ?? (archiveFolders.test(rel) && needsArchive(file)),
        }, check));
      }
    }
    this.sessions = [...sessions.values()];
    for (const session of this.sessions) {
      if (!session.projectIds.length) session.projectIds = ['unclaimed'];
    }
    for (const item of items) {
      if (item.sessionId) item.projectIds = sessions.get(item.sessionId)?.projectIds;
      if (!item.projectIds?.length) item.projectIds = ['unclaimed'];
      item.projectId = item.projectIds[0];
    }
    return items;
  }

  async listSessions() {
    if (!this.sessions) await this.scan();
    return this.sessions ?? [];
  }
}

export class AntigravityAdapter extends FileAdapter { readonly toolId = 'antigravity'; }
export class CodexAdapter extends FileAdapter { readonly toolId = 'codex'; }
export class WorkBuddyAdapter extends FileAdapter { readonly toolId = 'workbuddy'; }

const adapters = { antigravity: AntigravityAdapter, codex: CodexAdapter, workbuddy: WorkBuddyAdapter };

export async function scanAllTools(options: ScanOptions & { rootOverrides?: Partial<Record<ToolId, string>> } = {}) {
  const registry = new ScanRegistry();
  const allowedRoots = new Set<string>();
  const sessions: SessionRecord[] = [];
  const projects = new Map<string, {
    projectId: string; name: string; workspacePath?: string; archiveTargetDir?: string; itemCount: number; sizeBytes: number; sessionCount: number;
  }>();
  const files = await loadToolRules(options.rulesDir ?? defaultRules, options.homeDir);
  for (const ruleFile of files) {
    const rootDir = options.rootOverrides?.[ruleFile.toolId];
    for (const root of rootDir ? [rootDir] : ruleFile.roots) allowedRoots.add(path.resolve(root));
    const Adapter = adapters[ruleFile.toolId];
    const adapter = new Adapter({ ...options, registry, ruleFile, rootDir });
    await adapter.scan();
    sessions.push(...await adapter.listSessions());
    for (const [projectId, name] of adapter.projectNames) {
      projects.set(projectId, { projectId, name, itemCount: 0, sizeBytes: 0, sessionCount: 0 });
    }
  }
  const items = registry.listAll();
  if (options.ledger) {
    const aliases = new Map(options.ledger.listSessionAliases().map(a => [a.toolId + ':' + a.sessionId, a]));
    for (const session of sessions) {
      const alias = aliases.get(session.toolId + ':' + session.sessionId);
      if (!alias) continue;
      session.canonicalTitle = alias.canonicalTitle;
      session.isLocalAlias = alias.isLocalAlias;
      session.nativeTitle = alias.nativeTitle || session.nativeTitle;
    }
    await detectStaleArchives(items, options.ledger);
  }
  const overrides = new Map<string, string>();
  for (const mapping of options.ledger?.listProjects() ?? []) {
    const { projectId, name, workspacePath, archiveTargetDir } = mapping;
    if (workspacePath) {
      const inferred = projectKey(workspacePath);
      overrides.set(inferred, projectId);
      if (inferred !== projectId) projects.delete(inferred);
    }
    projects.set(projectId, { projectId, name, workspacePath, archiveTargetDir, itemCount: 0, sizeBytes: 0, sessionCount: 0 });
  }
  if (overrides.size) {
    const remap = (ids: string[]) => [...new Set(ids.map(id => overrides.get(id) ?? id))];
    for (const session of sessions) session.projectIds = remap(session.projectIds);
    for (const item of items) {
      item.projectIds = remap(item.projectIds ?? []);
      item.projectId = item.projectIds[0];
    }
  }
  const overview = {
    archivedCount: options.ledger?.countArchives() ?? 0,
    projectCount: projects.size, reclaimableBytes: 0, pendingArchives: 0,
    unnamedSessions: sessions.filter(s => !s.nativeTitle && !s.isLocalAlias && s.canonicalTitle === s.sessionId).length, trashedBytes: 0, actualFreedBytes: 0,
  };
  for (const item of items) {
    if (item.unarchivedWarning) overview.pendingArchives++;
    if (!item.locked && !item.unarchivedWarning && item.riskTier === 'safe' && !/backup/i.test(item.category)) {
      overview.reclaimableBytes += item.sizeBytes;
    }
    for (const id of item.projectIds ?? []) {
      const project = projects.get(id);
      if (project) {
        project.itemCount++;
        project.sizeBytes += item.sizeBytes;
      }
    }
  }
  for (const session of sessions) {
    for (const id of session.projectIds) {
      const project = projects.get(id);
      if (project) project.sessionCount++;
    }
  }
  return {
    overview, projects: [...projects.values()], unclaimed: items.filter(i => i.projectId === 'unclaimed'),
    sessions, items, registry, allowedRoots: [...allowedRoots],
  };
}
