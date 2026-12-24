import { openCodexState } from './nativeIndex.js';
import { randomUUID, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createZstdDecompress, zstdDecompressSync } from 'node:zlib';
import { detectStaleArchives } from './staleness.js';
import type { AgentBayLedger } from './ledger.js';
import type { PrivacyScope } from './privacy.js';
import { classifyRelativePath, loadToolRules, type ToolRuleFile } from './rules.js';
import { assertSafeArchiveTargetDir } from './manifest.js';
import { archiveProtected, managedName, assertPathWithinAllowedRoots, isRedirectStub, rejectSymlinkOrJunction } from './security.js';
import type { ScanItem, SessionRecord, ToolAdapter, ToolId } from './types.js';

type LockCheck = (item: ScanItem) => Promise<boolean>;
type ToolRule = ToolRuleFile['rules'][number];

export class ScanRegistry {
  private entries = new Map<string, { item: ScanItem; check?: LockCheck }>();

  register(data: Omit<ScanItem, 'itemId'>, check?: LockCheck): ScanItem {
    const item = { ...data, itemId: randomUUID() };
    this.entries.set(item.itemId, { item, check });
    return item;
  }

  getById(id: string) { return this.entries.get(id)?.item; }
  restore(item: ScanItem) {
    if (!this.entries.has(item.itemId)) this.entries.set(item.itemId, { item, check: item.toolId === 'workspace' ? undefined : async () => true });
  }
  remove(id: string) { this.entries.delete(id); }
  listAll() { return Array.from(this.entries.values(), e => e.item); }
  clear() { this.entries.clear(); }

  async isLocked(item: ScanItem): Promise<boolean> {
    const entry = this.entries.get(item.itemId);
    if (!entry || (entry.item.isDirectoryGroup && !entry.check)) return true;
    return entry.check ? entry.check(entry.item) : entry.item.locked;
  }
}

interface ScanOptions {
  expandCaches?: boolean;
  privacy?: PrivacyScope;
  allowedArchiveRoots?: string[];
  rulesDir?: string;
  homeDir?: string;
  ledger?: AgentBayLedger;
}

interface AdapterOptions extends ScanOptions {
  rootDir?: string;
  registry?: ScanRegistry;
  ruleFile?: ToolRuleFile;
  toolRoots?: string[];
}

const defaultRules = path.resolve(import.meta.dirname, '../../../rules');
const archiveFolders = /(^|\/)(brain|sessions|attachments|plans|generated_images|file-history|workspace)\//i;

// A path and an ISO timestamp do not distinguish a restored or substituted file.
export function scanIdentity(stat: import('node:fs').Stats) {
  return [stat.dev, stat.ino, stat.birthtimeMs, stat.ctimeMs, stat.mtimeMs, stat.size].join(':');
}

interface Entry {
  identity?: string;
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
  let single: string | undefined, identity: string | undefined;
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
        if (entry.name.toLowerCase() === '.agentbay-stage') { incomplete = true; continue; }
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
        identity = scanIdentity(stat);
        mtime = Math.max(mtime, stat.mtimeMs);
        hash.update(chunk[j] + '\0' + stat.size + ':' + stat.mtimeMs + '\0');
        warning ||= needsArchive?.(chunk[j]) ?? false;
      }
    }
  }
  return { single, identity, file: dir, size, count, mtime, digest: hash.digest('hex'), incomplete, warning };
}

async function* walk(root: string, rules: ToolRuleFile['rules'], needsArchive: ArchiveCheck,
  dir: string, onPartial: (error?: unknown) => void,
  isUniform: (top: string, rule: unknown) => boolean): AsyncGenerator<Entry> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (dir === root) throw error;
    onPartial(error);
    return [];
  });
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (let i = 0; i < entries.length; i += 32) {
    const batch = entries.slice(i, i + 32);
    const stats = await Promise.all(batch.map(e => e.isSymbolicLink() ? undefined :
      lstat(path.join(dir, e.name)).catch(error => { onPartial(error); return undefined; })));
    for (const [j, info] of stats.entries()) {
      const name = batch[j].name;
      if (name.toLowerCase() === '.agentbay-stage') continue;
      const file = path.join(dir, name);
      if (info?.isFile()) {
        if (await isRedirectStub(file)) continue;
        yield { file, size: info.size, mtime: info.mtimeMs, identity: scanIdentity(info) };
      } else if (info?.isDirectory()) {
        const rel = path.relative(root, file).split(path.sep).join('/');
        const rule = classifyRelativePath(rel, rules);
        // A narrower override (e.g. cache/private) must remain independently classified.
        const parts = rel.split('/');
        const top = parts[0].toLowerCase();
        const uniform = isUniform(top, rule);
        const depth = parts.length;
        const sharded = top === 'file-history' || top === 'blobs';
        if (depth === 1 && sharded && rule.riskTier !== 'protected') {
          const children = await readdir(file, { withFileTypes: true }).catch(error => { onPartial(error); return []; });
          if (children.some(child => child.isDirectory())) {
            yield* walk(root, rules, needsArchive, file, onPartial, isUniform);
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
          if (group.incomplete) onPartial();
          if (group.count === 1 && (rule.riskTier === 'safe' || rule.category === 'backup') && group.single) {
            yield { file: group.single, size: group.size, mtime: group.mtime, identity: group.identity };
          } else if (group.count) yield group;
        } else {
          yield* walk(root, rules, needsArchive, file, onPartial, isUniform);
        }
      }
    }
  }
}

function inferSession(rel: string, tool: ToolId): string | undefined {
  if (tool === 'codex') {
    const id = rel.match(/^(?:attachments|plans|generated_images|visualizations)\/([^/]+)\//i)?.[1];
    if (id) return id;
  }
  const match = rel.match(/(?:^|\/)(?:brain|sessions|conversations|archived_sessions)\/(?:\d{4}\/\d{2}\/\d{2}\/)?([^/]+)/i);
  if (!match) return undefined;
  // Antigravity stores one SQLite database per conversation plus its -shm/-wal sidecars.
  // Without stripping those suffixes the trailing UUID is never matched and every file becomes its own session.
  const name = tool === 'antigravity' ? match[1].replace(/\.(?:db|sqlite)(?:-(?:shm|wal|journal))?$/i, '') : match[1];
  const stem = name
    .replace(/\.(?:jsonl?|pb|bin|md)?\.zst$/i, '')
    .replace(/\.(?:jsonl?|pb|bin|md)$/i, '');
  const id = stem.match(/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i)?.[0];
  // WorkBuddy session ids are UUIDs stored in workbuddy.db. Loose files under sessions/
  // (gc_*.json, *.sqlite-wal, numeric leftovers) are not sessions and cannot be renamed.
  if (!id && tool === 'workbuddy') return undefined;
  return id ?? stem;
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

// Only inspect bounded headers. Never retain a transcript body in the snapshot.
async function readHeader(file: string, limit: number, requireComplete = false): Promise<string> {
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return '';
  try {
    const buffer = Buffer.alloc(limit);
    const { bytesRead } = await handle.read(buffer);
    if (requireComplete && bytesRead !== (await handle.stat()).size) return '';
    return buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, '');
  } catch {
    return '';
  } finally {
    await handle.close();
  }
}

async function readTail(file: string, limit: number): Promise<string> {
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return '';
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, limit);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8', 0, bytesRead);
  } catch {
    return '';
  } finally {
    await handle.close();
  }
}

async function readZstdHeader(file: string, limit: number): Promise<string> {
  const handle = await open(file, 'r').catch(() => undefined);
  let compressed: Buffer | undefined;
  if (handle) {
    try {
      const { size } = await handle.stat();
      compressed = Buffer.alloc(Math.min(size, 4 * 1024 * 1024));
      const { bytesRead } = await handle.read(compressed, 0, compressed.length, 0);
      compressed = compressed.subarray(0, bytesRead);
    } catch {
      compressed = undefined;
    } finally {
      await handle.close();
    }
  }
  if (!compressed?.length) return '';
  try {
    return zstdDecompressSync(compressed).toString('utf8').slice(0, limit);
  } catch { /* Large frames can be truncated; decode them as a stream. */ }
  return new Promise(resolve => {
    let settled = false;
    let length = 0;
    const chunks: Buffer[] = [];
    const source = createReadStream(file);
    const stream = source.pipe(createZstdDecompress());
    const finish = () => {
      if (settled) return;
      settled = true;
      source.destroy();
      stream.destroy();
      resolve(Buffer.concat(chunks).toString('utf8').slice(0, limit));
    };
    stream.on('data', (chunk: Buffer) => {
      const newline = chunk.indexOf(10);
      const piece = newline >= 0 ? chunk.subarray(0, newline + 1) : chunk;
      chunks.push(piece);
      length += piece.length;
      if (newline >= 0 || length >= limit) finish();
    });
    stream.on('end', finish);
    stream.on('error', finish);
    source.on('error', finish);
  });
}

function decodePbtxtString(raw: string): string {
  const bytes: number[] = [];
  const simple: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', a: '\x07', v: '\v' };
  for (const [part, octal, hex, escaped] of raw.matchAll(/\\(?:([0-7]{1,3})|x([\da-fA-F]{1,2})|(.))|[^\\]+/gu)) {
    if (octal) bytes.push(parseInt(octal, 8));
    else if (hex) bytes.push(parseInt(hex, 16));
    else for (const byte of Buffer.from(escaped ? simple[escaped] ?? escaped : part)) bytes.push(byte);
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseWorkspaceUri(uri: string): string | undefined {
  const value = uri.trim();
  if (!/^file:/i.test(value)) return /^\w+:\/\//.test(value) ? undefined : value || undefined;
  try {
    const url = new URL(value);
    if (url.hostname && url.hostname !== 'localhost') return;
    return decodeURIComponent(url.pathname).replace(/^\/(?=[a-z]:\/)/i, '');
  } catch { return; }
}

function firstWorkspace(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  if (value.trimStart().startsWith('[')) {
    try {
      const uris: unknown[] = JSON.parse(value);
      for (const uri of uris) {
        const workspace = typeof uri === 'string' && parseWorkspaceUri(uri);
        if (workspace) return workspace;
      }
      return;
    } catch { return; }
  }
  return parseWorkspaceUri(value);
}

function workspaceNames(meta: Record<string, unknown>, rel: string): string[] {
  const paths = [meta.cwd, meta.workspace, meta.workspacePath, meta.projectPaths, meta.workspaces]
    .flat().map(firstWorkspace).filter((v): v is string => !!v);
  const folder = rel.match(/(?:^|\/)workspace\/([^/]+)\//i)?.[1];
  return (paths.length ? paths : folder ? [folder] : []).filter(value =>
    !/^(sessions|tmp|cache|logs|__workbuddy_cli_.*)$/i.test(path.win32.basename(value)) &&
    !/(?:^|[\\/])workspace[\\/](?:sessions|tmp|cache|logs|__workbuddy_cli_[^\\/]*)(?:[\\/]|$)/i.test(value));
}

function sanitizeTitle(value: unknown): string {
  const title = typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120) : '';
  return /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(title) ? '' : title;
}

function topic(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i)?.[1] ?? value;
  if (/^\s*(?:#\s*AGENTS\b|<environment_context>|<INSTRUCTIONS>)/i.test(text)) return;
  const cleaned = sanitizeTitle(text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^(?:用户(?:输入|请求)|User (?:input|request))\s*[:：]\s*/i, '')
    .replace(/^(?:请|麻烦)?(?:帮我|给我)(?:一下)?\s*/, ''));
  return Array.from(cleaned).slice(0, 36).join('').trim() || undefined;
}

function hasTaskText(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const task = value.match(/<task\b[^>]*>([\s\S]*?)(?:<\/task>|$)/i)?.[1] ?? value;
  const text = task.replace(/^[ \t]*(?:The following is a <SYSTEM_MESSAGE>|Plan mode is\b).*$/gim, '');
  return /[\p{L}\p{N}]/u.test(topic(text) ?? '');
}

function firstUserTopic(text: string, tool: 'codex' | 'antigravity'): string | undefined {
  let hasTask = false;
  let plannerTopic: string | undefined;
  for (const line of text.split('\n')) {
    try {
      const row = JSON.parse(line);
      const data = row.payload ?? row;
      const isUser = tool === 'codex' ? data.role === 'user' || data.type === 'user_message'
        : row.type === 'USER_INPUT' || data.type === 'USER_INPUT';
      const isSystem = tool === 'antigravity' && (row.type === 'SYSTEM_MESSAGE' || data.type === 'SYSTEM_MESSAGE');
      if (!isUser && !isSystem) {
        if (tool === 'antigravity' && (row.type === 'PLANNER_RESPONSE' || data.type === 'PLANNER_RESPONSE')) {
          plannerTopic ??= topic(data.thinking ?? row.thinking);
        }
        continue;
      }
      const content = data.content ?? data.message ?? data.text ?? data.user_input;
      const parts = Array.isArray(content) ? content : [content];
      for (const part of parts) {
        const value = typeof part === 'string' ? part : part?.text;
        if (isSystem) {
          hasTask ||= hasTaskText(value);
          continue;
        }
        const result = topic(value);
        if (result) return result;
      }
    } catch { /* Skip malformed or truncated rows. */ }
  }
  return hasTask ? plannerTopic : undefined;
}

async function metadata(file: string, inferTopic: boolean, size: number): Promise<Record<string, unknown>> {
  const compressed = /\.jsonl\.zst$/i.test(file);
  if (!compressed && !/\.jsonl?$/i.test(file)) return {};
  const headerLimit = 64 * 1024;
  const text = compressed ? await readZstdHeader(file, headerLimit) : await readHeader(file, headerLimit);
  let value;
  try {
    value = JSON.parse(compressed || /\.jsonl$/i.test(file) ? text.split('\n', 1)[0] : text);
  } catch { /* A damaged header need not invalidate later messages. */ }
  let suggestedTopic = inferTopic && !compressed ? firstUserTopic(text, 'codex') : undefined;
  if (inferTopic && !suggestedTopic && !compressed && size > headerLimit) {
    // Developer instructions can span the header boundary before the first user message.
    suggestedTopic = firstUserTopic(await readHeader(file, Math.min(size, 512 * 1024)), 'codex');
  }
  const record = value?.type === 'session_meta' ? value : undefined;
  const firstMessageAt = record ? sessionDate(record.payload?.timestamp ?? record.timestamp) : undefined;
  return {
    ...value, ...value?.payload, suggestedTopic,
    ...(firstMessageAt ? { firstMessageAt } : {}),
  };
}

async function antigravityTopic(root: string, rel: string, file: string, meta: Record<string, unknown>,
  checked: Set<string>) {
  const folder = rel.match(/^brain\/([^/]+)\//i)?.[1];
  if (!folder) return;
  if (!checked.has(folder)) {
    checked.add(folder);
    const transcript = path.join(root, 'brain', folder, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      assertPathWithinAllowedRoots(transcript, [root]);
      await rejectSymlinkOrJunction(transcript);
      if ((await lstat(transcript)).isFile()) {
        const result = firstUserTopic(await readHeader(transcript, 128 * 1024), 'antigravity');
        if (result) return result;
      }
    } catch { /* The transcript is optional. */ }
  }
  if (!/^brain\/[^/]+\/[^/]+$/i.test(rel)) return;
  if (/\.metadata\.json$/i.test(rel)) return topic(meta.summary);
  if (/\.(?:md|markdown)$/i.test(rel)) return topic((await readHeader(file, 4096)).match(/^#+[ \t]+(.+)$/m)?.[1]);
}

async function antigravityTranscriptDates(root: string, rel: string,
  cache: Map<string, { firstMessageAt?: string; lastMessageAt?: string }>) {
  const folder = rel.match(/^brain\/([^/]+)\//i)?.[1];
  if (!folder) return {};
  const cached = cache.get(folder);
  if (cached) return cached;
  const result: { firstMessageAt?: string; lastMessageAt?: string } = {};
  cache.set(folder, result);
  const transcript = path.join(root, 'brain', folder, '.system_generated', 'logs', 'transcript.jsonl');
  try {
    assertPathWithinAllowedRoots(transcript, [root]);
    await rejectSymlinkOrJunction(transcript);
    if (!(await lstat(transcript)).isFile()) return result;
    for (const line of (await readHeader(transcript, 128 * 1024)).split('\n')) {
      try {
        const row = JSON.parse(line);
        const date = sessionDate(row?.created_at ?? row?.timestamp ?? row?.payload?.created_at ?? row?.payload?.timestamp);
        if (!date) continue;
        result.firstMessageAt = earlierDate(result.firstMessageAt, date);
        result.lastMessageAt = laterDate(result.lastMessageAt, date);
      } catch { /* Skip malformed or truncated rows. */ }
    }
  } catch { /* The transcript is optional. */ }
  return result;
}

function workbuddyMessageDate(row: any): string | undefined {
  const type = typeof row?.type === 'string' ? row.type.toLowerCase() : '';
  const role = typeof (row?.role ?? row?.message?.role) === 'string'
    ? String(row.role ?? row.message.role).toLowerCase() : '';
  if (role !== 'user' && role !== 'assistant' && type !== 'message' && type !== 'user_message' && type !== 'assistant_message') {
    return undefined;
  }
  return sessionDate(row?.timestamp ?? row?.created_at ?? row?.createdAt ?? row?.payload?.timestamp);
}

async function workbuddyTranscriptDates(file: string) {
  const result: { firstMessageAt?: string; lastMessageAt?: string } = {};
  for (const line of (await readHeader(file, 64 * 1024)).split('\n')) {
    try {
      const date = workbuddyMessageDate(JSON.parse(line));
      if (date) {
        result.firstMessageAt = earlierDate(result.firstMessageAt, date);
        break;
      }
    } catch { /* Skip malformed or truncated rows. */ }
  }
  const lines = (await readTail(file, 64 * 1024)).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const date = workbuddyMessageDate(JSON.parse(lines[i]));
      if (date) {
        result.lastMessageAt = date;
        break;
      }
    } catch { /* The tail may start in the middle of a line. */ }
  }
  return result;
}

function isSubagentTranscript(text: string): boolean {
  let first: string | undefined;
  let hasUser = false;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const type = row?.type ?? row?.payload?.type;
    if (typeof type !== 'string') continue;
    first ??= type;
    if (type === 'USER_INPUT' || row?.payload?.type === 'USER_INPUT') hasUser = true;
  }
  return !hasUser && (first === 'SYSTEM_MESSAGE' || first === 'PLANNER_RESPONSE');
}

async function isAntigravitySubagent(root: string, folder: string, cache: Map<string, boolean>) {
  const cached = cache.get(folder);
  if (cached !== undefined) return cached;
  let result = false;
  try {
    const dir = path.join(root, 'brain', folder);
    if (!(await lstat(dir)).isDirectory()) throw new Error('Not a directory');
    assertPathWithinAllowedRoots(dir, [root]);
    await rejectSymlinkOrJunction(dir);
    const entries = await readdir(dir, { withFileTypes: true });
    const hasUserArtifact = entries.some(entry =>
      entry.isFile() && /\.(?:md|markdown|metadata\.json)$/i.test(entry.name));
    if (!hasUserArtifact) {
      const transcript = path.join(dir, '.system_generated', 'logs', 'transcript.jsonl');
      assertPathWithinAllowedRoots(transcript, [root]);
      await rejectSymlinkOrJunction(transcript);
      if ((await lstat(transcript)).isFile()) {
        // A later USER_INPUT may be outside the header. Keep uncertain sessions visible.
        result = isSubagentTranscript(await readHeader(transcript, 64 * 1024, true));
      }
    }
  } catch { result = false; }
  cache.set(folder, result);
  return result;
}

interface ExternalSessionMeta {
  createdAt?: string;
  firstMessageAt?: string;
  lastMessageAt?: string;
  title?: string;
  cwd?: string;
  suggestedTopic?: string;
  updatedAt?: string;
}

function sessionDate(raw: unknown) {
  if (typeof raw === 'boolean' || raw === null || raw === undefined || raw === '') return undefined;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (/^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?$/i.test(text)) {
      const millis = Date.parse(text.replace(' ', 'T')
        .replace(/(\.\d{3})\d+/, '$1')
        .replace(/([+-]\d\d)(\d\d)$/, '$1:$2'));
      return Number.isFinite(millis) && millis > 0 && millis < 253402300800000
        ? new Date(millis).toISOString() : undefined;
    }
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return undefined;
  }
  let millis = Number(raw);
  if (!Number.isFinite(millis)) return undefined;
  if (millis < 1e11) millis *= 1000;
  return Number.isSafeInteger(millis) && millis > 0 && millis < 253402300800000
    ? new Date(millis).toISOString() : undefined;
}

function earlierDate(a?: string, b?: string) {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

function laterDate(a?: string, b?: string) {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

async function hasCodexTranscript(root: string, id: string) {
  for (const folder of ['sessions', 'archived_sessions']) {
    const names = await readdir(path.join(root, folder), { recursive: true }).catch(() => []);
    if (names.some(name => {
      const stem = path.basename(String(name))
        .replace(/\.zst$/i, '').replace(/\.jsonl?$/i, '');
      return stem === id || stem.endsWith('-' + id) || stem.endsWith('_' + id);
    })) return true;
  }
  return false;
}

async function loadExternalSessionMeta(toolId: ToolId, root: string, codexNames: Map<string, string>, partial: () => void) {
  const result = new Map<string, ExternalSessionMeta>();
  function merge(id: unknown, values: ExternalSessionMeta) {
    if (typeof id !== 'string' || !id.trim()) return;
    const prev = result.get(id);
    const title = values.title || prev?.title;
    result.set(id, {
      title, cwd: values.cwd || prev?.cwd,
      createdAt: values.createdAt ?? prev?.createdAt,
      suggestedTopic: title ? undefined : prev?.suggestedTopic || values.suggestedTopic,
      firstMessageAt: earlierDate(values.firstMessageAt, prev?.firstMessageAt),
      lastMessageAt: laterDate(values.lastMessageAt, prev?.lastMessageAt),
      updatedAt: laterDate(values.updatedAt, prev?.updatedAt),
    });
  }
  if (toolId === 'codex') {
    const file = path.join(root, 'session_index.jsonl');
    const stat = await lstat(file).catch(error => { if (error.code !== 'ENOENT') partial(); return undefined; });
    const handle = stat?.isFile() ? await open(file, 'r').catch(() => undefined) : undefined;
    if (stat && !handle) partial();
    if (handle && stat) try {
      for await (const line of handle.readLines()) {
        try {
          const row = JSON.parse(line);
          const updatedAt = Number.isFinite(Date.parse(row.updated_at)) ? new Date(row.updated_at).toISOString() : undefined;
          merge(row.id, { title: sanitizeTitle(row.thread_name), createdAt: sessionDate(row.created_at), updatedAt });
        } catch { if (line.trim()) partial(); }
      }
    } catch { partial(); }
    finally { await handle.close(); }
    const state = await openCodexState(root, true).catch(() => undefined);
    if (state) {
      try {
        const columns = new Set(state.db.prepare('PRAGMA table_info(threads)').all().map(c => String(c.name)));
        const times = ['created_at_ms', 'updated_at_ms', 'recency_at_ms'].filter(key => columns.has(key));
        const rows = state.db.prepare('SELECT id, ' + (state.hasName ? 'name' : 'title') + ' AS label' +
          times.map(key => ', ' + key).join('') + ' FROM threads');
        for (const row of rows.iterate()) {
          const id = String(row.id);
          // State-only rows for deleted or unrelated threads must not become sessions.
          if (!result.has(id) && !await hasCodexTranscript(root, id)) continue;
          const label = sanitizeTitle(row.label);
          const updatedAt = laterDate(sessionDate(row.updated_at_ms), sessionDate(row.recency_at_ms));
          merge(id, {
            title: label,
            createdAt: columns.has('created_at_ms') ? sessionDate(row.created_at_ms) : undefined,
            lastMessageAt: updatedAt, updatedAt,
          });
          if (label) codexNames.set(id, label);
        }
      } catch { /* Older Codex versions may only expose the JSONL index. */ }
      finally { state.db.close(); }
    }
    return result;
  }

  const dbPath = path.join(root, toolId === 'workbuddy' ? 'workbuddy.db' : 'conversation_summaries.db');
  try {
    const stat = await lstat(dbPath);
    if (!stat.isFile()) throw new Error('Unsafe database');
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sidecar = await lstat(dbPath + suffix).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (sidecar && !sidecar.isFile()) throw new Error('Unsafe SQLite sidecar');
    }
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      if (toolId === 'workbuddy') {
        const columns = new Set(db.prepare('PRAGMA table_info(sessions)').all().map(c => c.name));
        const deleted = columns.has('deleted_at');
        const times = ['last_activity_at', 'updated_at'].filter(key => columns.has(key));
        const creation = columns.has('created_at') ? ', created_at' : '';
        const rows = db.prepare('SELECT id, title, custom_title, cwd' + creation + times.map(key => ', ' + key).join('') + ' FROM sessions' +
          (deleted ? ' WHERE coalesce(deleted_at,0)<=0' : '')).iterate();
        for (const row of rows) {
          // Database mtime changes for unrelated sessions. Only use per-session evidence.
          const updatedAt = times.map(key => sessionDate(row[key])).filter((v): v is string => !!v).sort().at(-1);
          merge(row.id, { updatedAt, createdAt: sessionDate(row.created_at),
            lastMessageAt: columns.has('last_activity_at') ? sessionDate(row.last_activity_at) : undefined,
            title: sanitizeTitle(row.custom_title) || sanitizeTitle(row.title),
            cwd: firstWorkspace(row.cwd) });
        }
      } else {
        // Prefer user text over a summary preview. Older FTS indexes omit user_body.
        try {
          const columns = new Set(db.prepare('PRAGMA table_info(conversations_fts)').all().map(c => String(c.name)));
          const fields = ['conversation_id', 'title', 'workspace', 'project',
            ...['user_body', 'last_modified_time', 'last_step_created_at'].filter(key => columns.has(key))];
          const fts = db.prepare('SELECT ' + fields.join(', ') + ' FROM conversations_fts');
          for (const row of fts.iterate()) {
            const lastMessageAt = laterDate(sessionDate(row.last_modified_time), sessionDate(row.last_step_created_at));
            merge(row.conversation_id, {
              title: sanitizeTitle(row.title), suggestedTopic: topic(row.user_body),
              cwd: firstWorkspace(row.workspace) || firstWorkspace(row.project),
              lastMessageAt, updatedAt: lastMessageAt,
            });
          }
        } catch { /* The summary index may still be available. */ }
        try {
          const columns = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map(c => String(c.name)));
          const fields = ['conversation_id', 'title', 'preview', 'workspace_uris',
            ...['last_modified_time', 'last_user_input_time'].filter(key => columns.has(key))];
          const rows = db.prepare('SELECT ' + fields.join(', ') + ' FROM conversation_summaries');
          for (const row of rows.iterate()) {
            const lastMessageAt = laterDate(sessionDate(row.last_modified_time), sessionDate(row.last_user_input_time));
            merge(row.conversation_id, {
              title: sanitizeTitle(row.title), suggestedTopic: topic(row.preview), cwd: firstWorkspace(row.workspace_uris),
              lastMessageAt, updatedAt: lastMessageAt,
            });
          }
        } catch { /* Annotations remain usable without a summary index. */ }
      }
    } finally { db.close(); }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') partial(); }

  if (toolId === 'antigravity') {
    const folder = path.join(root, 'annotations');
    if (!(await lstat(folder).catch(() => undefined))?.isDirectory()) return result;
    for (const name of await readdir(folder).catch(() => [])) {
      if (!name.endsWith('.pbtxt')) continue;
      const file = path.join(folder, name);
      const stat = await lstat(file).catch(() => undefined);
      if (!stat?.isFile() || stat.size > 64 * 1024) continue;
      const annotation = await readHeader(file, 64 * 1024);
      const field = annotation.match(/^[ \t]*title[ \t]*:[ \t]*(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)')/m);
      const raw = field?.[1] ?? field?.[2];
      if (raw) merge(path.basename(name, '.pbtxt'), { title: sanitizeTitle(decodePbtxtString(raw)) });
    }
  }
  return result;
}

export function projectKey(workspace: string): string {
  const slashes = workspace.replaceAll('\\', '/');
  const normalized = (/^(?:[a-z]:\/|\/\/)/i.test(slashes)
    ? path.win32.normalize(slashes).replaceAll('\\', '/') : path.posix.normalize(slashes)).replace(/\/+$/, '');
  return createHash('sha256').update(process.platform === 'win32' ? normalized.toLowerCase() : normalized)
    .digest('hex').slice(0, 16);
}

function pathKey(file: string) {
  return process.platform === 'win32' ? file.toLowerCase() : file;
}

function includeProject(ids: string[], projectId: string) {
  return [...new Set([...ids.filter(id => id !== 'unclaimed'), projectId])];
}

function localPath(value: string) {
  // Reject UNC, device, drive-relative and alternate stream paths before any filesystem access.
  if (process.platform === 'win32') {
    if (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':')) return;
    if (value.split(/[\\/]/).some(part => part !== '.' && part !== '..' && /[. ]$/.test(part))) return;
  } else if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\') || /\/[a-z]:/i.test(value)) return;
  return path.resolve(value);
}

function artifactPath(uri: unknown) {
  if (typeof uri !== 'string') return;
  const match = uri.match(/^(?:file:\/\/(?=\/)|file-changes:\/\/)([^?#]+)/i);
  if (!match) return;
  try {
    const decoded = decodeURIComponent(match[1]).replace(/^\/(?=[a-z]:[\\/])/i, '');
    return localPath(decoded);
  } catch { return; }
}

interface IndexedArtifact {
  file: string;
  writers: Set<string>;
  readOnly: boolean;
  sessionId: string;
  cwd?: string;
  timestamp: number;
}

async function collectArtifacts(root: string, meta: Map<string, ExternalSessionMeta>, candidates: Map<string, IndexedArtifact>) {
  const dir = path.join(root, 'artifact-index');
  try { await rejectSymlinkOrJunction(dir); } catch { return; }
  const indexes = (await readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter(entry => entry.isFile() && /^.+\.json$/i.test(entry.name));
  // Keep only a few JSON buffers in flight. Most records are watcher events.
  for (let i = 0; i < indexes.length; i += 4) {
    await Promise.all(indexes.slice(i, i + 4).map(async ({ name }) => {
      const index = assertPathWithinAllowedRoots(path.join(dir, name), [dir]);
      const sessionId = name.slice(0, -5);
      try {
        await rejectSymlinkOrJunction(index);
        const stat = await lstat(index);
        if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return;
        const data = JSON.parse(await readHeader(index, stat.size));
        if (!Array.isArray(data?.artifacts)) return;
        for (const artifact of data.artifacts) {
          if (artifact?._meta?.sourceTool === 'WorkspaceWatcher') continue;
          const file = artifactPath(artifact?.uri);
          if (!file) continue;
          const date = artifact.updatedAt || artifact.createdAt;
          const timestamp = typeof date === 'number' || typeof date === 'string' ? new Date(date).getTime() || 0 : 0;
          const key = pathKey(file);
          const prior = candidates.get(key);
          const readOnly = /^(?:read(?:[_-]?file)?|view(?:[_-]?file)?|open[_-]?file|cat|get[_-]?file|file[_-]?read)$/i.test(
            String(artifact?._meta?.sourceTool ?? artifact?.sourceTool ?? '')) || artifact?._meta?.readOnly === true;
          const writers = prior?.writers ?? new Set<string>();
          if (!readOnly) writers.add(sessionId);
          if (!prior || (prior.readOnly && !readOnly) || (prior.readOnly === readOnly &&
              (timestamp > prior.timestamp || (timestamp === prior.timestamp && sessionId < prior.sessionId)))) {
            candidates.set(key, { file, sessionId, cwd: meta.get(sessionId)?.cwd, timestamp, writers, readOnly });
          }
        }
      } catch { /* Ignore unreadable, malformed or concurrently replaced indexes. */ }
    }));
  }
}

async function* verifiedArtifacts(candidates: Map<string, IndexedArtifact>, toolRoots: string[],
  { allowedArchiveRoots, homeDir = os.homedir() }: ScanOptions) {
  const files = [...candidates.values()];
  const checkedRoots = new Set<string>();
  for (let i = 0; i < files.length; i += 32) {
    const batch = await Promise.all(files.slice(i, i + 32).map(async ({ file, sessionId, cwd, timestamp }) => {
      if (toolRoots.some(root => contains(root, file)) ||
          /(?:^|[\\/])(?:\.agentbay-stage|\.workbuddy|\.codex|\.gemini[\\/]antigravity|\.agentbay|\.git|node_modules)(?:[\\/]|$)/i.test(file)) return;
      const workspace = cwd && localPath(cwd);
      const inWorkspace = workspace && workspace !== path.parse(workspace).root && contains(workspace, file);
      const root = inWorkspace ? workspace : path.dirname(file);
      try {
        // Indexed sources can live on another drive. Never add them to archive destinations.
        if (!checkedRoots.has(root)) {
          assertSafeArchiveTargetDir(root, allowedArchiveRoots ?? [root]);
          await rejectSymlinkOrJunction(root);
          checkedRoots.add(root);
        }
        assertPathWithinAllowedRoots(file, [root]);
        await rejectSymlinkOrJunction(file);
        const stat = await lstat(file);
        if (!stat.isFile() || await isRedirectStub(file)) return;
        const displayRoot = contains(root, homeDir) && contains(homeDir, file) ? homeDir : root;
        const displayPath = inWorkspace || displayRoot === homeDir
          ? path.relative(displayRoot, file).split(path.sep).join('/')
          : path.win32.basename(root) + '/' + path.basename(file);
        return { file, sessionId, cwd, root, displayPath, sizeBytes: stat.size, identity: scanIdentity(stat),
          modifiedAt: new Date(stat.mtimeMs).toISOString(), updatedAt: new Date(timestamp || stat.mtimeMs).toISOString() };
      } catch { return; }
    }));
    for (const item of batch) if (item) yield item;
  }
}

type ToolStatus = 'available' | 'missing' | 'denied' | 'unsupported' | 'partial';
function failureStatus(error: unknown): ToolStatus {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' ? 'missing' : code === 'EACCES' || code === 'EPERM' ? 'denied' : 'unsupported';
}

abstract class FileAdapter implements ToolAdapter {
  status: ToolStatus = 'missing';
  abstract readonly toolId: ToolId;
  readonly capabilities = {
    canNativeRename: true, canInferWorkspace: true, canParseBlobs: false, canDetectLocks: true,
  };
  readonly projectNames = new Map<string, string>();
  readonly temporaryProjects = new Set<string>();
  readonly artifactRoots = new Set<string>();
  private sessions?: SessionRecord[];

  private readonly options: AdapterOptions;

  constructor(options: AdapterOptions = {}) {
    this.options = options;
  }

  private async config() {
    const { ruleFile, rulesDir, homeDir, rootDir } = this.options;
    const files = ruleFile ? [ruleFile] : await loadToolRules(rulesDir ?? defaultRules, homeDir);
    const rules = files.find(r => r.toolId === this.toolId);
    const roots = (rootDir ? [rootDir] : rules?.roots ?? []).map(r => path.resolve(r));
    const toolRoots = this.options.toolRoots ?? [...new Set([...roots, ...files.flatMap(f => f.roots)])];
    return { roots, toolRoots, rules: rules?.rules ?? [] };
  }

  async isLocked(targetPath: string) {
    const { roots, rules } = await this.config();
    for (const root of roots) {
      const rel = path.relative(root, targetPath).split(path.sep).join('/');
      if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('../')) {
        const { riskTier, category } = classifyRelativePath(rel, rules);
        const id = riskTier === 'safe' || riskTier === 'protected' ? undefined : inferSession(rel, this.toolId);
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
    const { roots, rules, toolRoots } = await this.config();
    const registry = this.options.registry ?? new ScanRegistry();
    const items: ScanItem[] = [];
    const sessions = new Map<string, SessionRecord>();
    const artifacts = new Map<string, IndexedArtifact>();
    const needsArchive = (file: string) => !this.options.ledger?.hasArchive(this.toolId, file);
    const rulePatterns = rules.map(rule => {
      const [first, ...rest] = rule.pattern.toLowerCase().split(/[\\/]/);
      return { rule, first, nested: rest.length > 0 || first === '**' };
    });
    const uniformCache = new Map<string, ToolRule[]>();
    const isUniform = (top: string, rule: unknown) => {
      if (this.options.expandCaches && (rule as ToolRule).riskTier === 'safe') return false;
      let matching = uniformCache.get(top);
      if (!matching) {
        matching = rulePatterns
          .filter(pattern => pattern.nested && (pattern.first === top || pattern.first.includes('*')))
          .map(pattern => pattern.rule);
        uniformCache.set(top, matching);
      }
      return !matching.some(candidate => (candidate as unknown) !== rule);
    };
    this.artifactRoots.clear();
    this.projectNames.clear();
    this.temporaryProjects.clear();
    const projectInfoCache = new Map<string, { id: string; name: string; temporary: boolean }>();
    const projectIdsFor = (names: string[]) => [...new Set(names.map(workspace => {
      let info = projectInfoCache.get(workspace);
      if (!info) {
        const id = projectKey(workspace);
        // WorkBuddy creates timestamped workspaces for standalone conversations.
        const normalized = this.toolId === 'workbuddy' ? workspace.replaceAll('\\', '/').replace(/\/+$/, '') : '';
        const temporary = this.toolId === 'workbuddy' &&
          /(?:^|\/)workbuddy(?: ai)?\/20\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])-(?:[01]\d|2[0-3])-[0-5]\d-[0-5]\d$/i.test(normalized);
        info = { id, name: path.win32.basename(workspace) || id, temporary };
        projectInfoCache.set(workspace, info);
      }
      this.projectNames.set(info.id, info.name);
      if (info.temporary) this.temporaryProjects.add(info.id);
      return info.id;
    }))];
    const privacy = this.options.privacy;
    const blocked = new Set<string>();
    const outcomes = new Set<ToolStatus>();
    const partial = () => outcomes.add('partial');
    const externalMeta = new Map<string, ExternalSessionMeta>();
    for (const root of new Set(roots)) {
      try { await rejectSymlinkOrJunction(root); } catch (error) { outcomes.add(failureStatus(error)); continue; }
      // A state-only thread must not add a phantom session or bypass transcript filtering.
      const codexNames = new Map<string, string>();
      const extMeta = await loadExternalSessionMeta(this.toolId, root, codexNames, partial);
      for (const [id, meta] of extMeta) externalMeta.set(id, meta);
      for (const [id,meta] of extMeta) if (privacy?.denies(meta.cwd)) blocked.add(id);
      const checkedTranscripts = new Set<string>();
      const antigravityDates = new Map<string, { firstMessageAt?: string; lastMessageAt?: string }>();
      const subagentCache = new Map<string, boolean>();
      const locks = await readLocks(this.toolId, root);
      if (this.toolId === 'workbuddy') await collectArtifacts(root, extMeta, artifacts);
      for await (const entry of walk(root, rules, needsArchive, root, partial, isUniform)) {
        const { file, size, mtime, count, digest } = entry;
        const rel = path.relative(root, file).split(path.sep).join('/');
        const { riskTier, category } = classifyRelativePath(rel, rules);
        const transcriptId = this.toolId === 'workbuddy' && /^projects\/[^/]+\/[^/]+\.jsonl$/i.test(rel)
          ? path.basename(file,'.jsonl') : inferSession(rel,this.toolId);
        if (transcriptId && blocked.has(transcriptId)) continue;
        let transcriptDates: { firstMessageAt?: string; lastMessageAt?: string } | undefined;
        if (this.toolId === 'workbuddy' && /^projects\/[^/]+\/[^/]+\.jsonl$/i.test(rel)) {
          transcriptDates = await workbuddyTranscriptDates(file);
          const meta = extMeta.get(path.basename(file, '.jsonl'));
          if (meta) {
            meta.firstMessageAt = earlierDate(meta.firstMessageAt, transcriptDates.firstMessageAt);
            meta.lastMessageAt = laterDate(meta.lastMessageAt, transcriptDates.lastMessageAt);
            if (mtime > 0) {
              const updated = new Date(mtime).toISOString();
              if (!meta.updatedAt || updated > meta.updatedAt) meta.updatedAt = updated;
            }
          }
        }
        const sessionId = riskTier === 'safe' || riskTier === 'protected' ? undefined : inferSession(rel, this.toolId);
        const codexArtifact = this.toolId === 'codex' && category === 'artifacts';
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
        const ext = sessionId ? extMeta.get(sessionId) : undefined;
        const indexedTitle = ext?.title || (sessionId && codexNames.get(sessionId));
        const inferTopic = this.toolId === 'codex' && !indexedTitle && /^rollout-.*\.jsonl$/i.test(path.basename(file));
        const meta = !count && !codexArtifact && riskTier !== 'protected' && (sessionId || archiveFolders.test(rel))
          ? await metadata(file, inferTopic, size) : {};
        const workspaces = workspaceNames(ext?.cwd ? { ...meta, cwd: ext.cwd } : meta, rel);
        if (workspaces.some(w=>privacy?.denies(w))) {
          if (sessionId) blocked.add(sessionId);
          continue;
        }
        const projectIds = projectIdsFor(workspaces);
        if (sessionId && !codexArtifact) {
          const session: SessionRecord = sessions.get(sessionId) ?? {
            toolId: this.toolId, sessionId, nativeTitle: '', canonicalTitle: sessionId,
            isLocalAlias: false, projectIds: [], updatedAt: '', locked,
          };
          if (this.toolId === 'codex' && meta.type === 'session_meta' && /^(?:archived_)?sessions\//.test(rel)) {
            const transcriptDate = sessionDate(meta.firstMessageAt ?? meta.timestamp);
            if (transcriptDate) {
              // The threads table's created_at_ms wins for createdAt; the transcript timestamp is the first message.
              if (!ext?.createdAt) session.createdAt ??= transcriptDate;
              session.firstMessageAt = earlierDate(session.firstMessageAt, transcriptDate);
            }
          }
          if (this.toolId === 'antigravity') {
            const dates = await antigravityTranscriptDates(root, rel, antigravityDates);
            if (dates.firstMessageAt) session.firstMessageAt = earlierDate(session.firstMessageAt, dates.firstMessageAt);
            if (dates.lastMessageAt) session.lastMessageAt = dates.lastMessageAt;
          }
          const explicitTitle = sanitizeTitle(meta.nativeTitle) || sanitizeTitle(meta.title) || sanitizeTitle(meta.sessionTitle);
          const resolvedTitle = indexedTitle || explicitTitle;
          if (resolvedTitle) {
            session.nativeTitle = resolvedTitle;
            delete session.suggestedTopic;
            if (!session.isLocalAlias) session.canonicalTitle = resolvedTitle;
          } else if (!session.nativeTitle && !session.suggestedTopic) {
            session.suggestedTopic = ext?.suggestedTopic ?? (this.toolId === 'antigravity'
              ? await antigravityTopic(root, rel, file, meta, checkedTranscripts)
              : sanitizeTitle(meta.suggestedTopic) || undefined);
          }
          const alias = sanitizeTitle(meta.canonicalTitle);
          if (alias) {
            session.canonicalTitle = alias;
            session.isLocalAlias = true;
          }
          if (this.toolId === 'antigravity' && !ext && !session.nativeTitle && !session.isSubagent) {
            const folder = rel.match(/^brain\/([^/]+)\//i)?.[1];
            if (folder && await isAntigravitySubagent(root, folder, subagentCache)) {
              session.isSubagent = true;
            }
          }
          session.projectIds = [...new Set([...session.projectIds, ...projectIds])];
          session.locked ||= locked;
          if (ext?.createdAt) session.createdAt ??= ext.createdAt;
          if (ext?.firstMessageAt) session.firstMessageAt = earlierDate(session.firstMessageAt, ext.firstMessageAt);
          if (ext?.lastMessageAt) session.lastMessageAt = laterDate(session.lastMessageAt, ext.lastMessageAt);
          if (transcriptDates?.firstMessageAt) session.firstMessageAt = earlierDate(session.firstMessageAt, transcriptDates.firstMessageAt);
          if (transcriptDates?.lastMessageAt) session.lastMessageAt = laterDate(session.lastMessageAt, transcriptDates.lastMessageAt);
          const updated = new Date(mtime).toISOString();
          if (updated > session.updatedAt) session.updatedAt = updated;
          sessions.set(sessionId, session);
        }
        items.push(registry.register({
          toolId: this.toolId, path: file, displayPath: rel, sizeBytes: size,
          ...(count ? { fileCount: count, isDirectoryGroup: true } : {}),
          ...(!count && entry.identity ? { scanIdentity: entry.identity } : {}),
          ...(Number.isFinite(mtime) && mtime > 0 ? { modifiedAt: new Date(mtime).toISOString() } : {}),
          riskTier, category, sessionId, locked, projectIds: [...new Set(projectIds)],
          unarchivedWarning: entry.warning ?? (archiveFolders.test(rel) && needsArchive(file)),
        }, check));
      }
      outcomes.add('available');
      // Some tools retain an index entry without a separate transcript or artifact.
      for (const [sessionId, ext] of extMeta) {
        if (blocked.has(sessionId)) continue;
        const existing = sessions.get(sessionId);
        if (existing) {
          if (!existing.createdAt && ext.createdAt) existing.createdAt = ext.createdAt;
          if (ext.firstMessageAt) existing.firstMessageAt = earlierDate(existing.firstMessageAt, ext.firstMessageAt);
          if (ext.lastMessageAt) existing.lastMessageAt = laterDate(existing.lastMessageAt, ext.lastMessageAt);
          if (this.toolId === 'workbuddy' && ext.updatedAt && (!existing.updatedAt || ext.updatedAt > existing.updatedAt)) existing.updatedAt = ext.updatedAt;
          continue;
        }
        const updatedAt = ext.updatedAt ?? ext.lastMessageAt ?? ext.createdAt ?? '';
        sessions.set(sessionId, {
          toolId: this.toolId, sessionId, nativeTitle: ext.title ?? '', canonicalTitle: ext.title || sessionId,
          suggestedTopic: ext.suggestedTopic, updatedAt, isLocalAlias: false,
          ...(ext.createdAt ? {createdAt:ext.createdAt} : {}),
          ...(ext.firstMessageAt ? {firstMessageAt:ext.firstMessageAt} : {}),
          ...(ext.lastMessageAt ? {lastMessageAt:ext.lastMessageAt} : {}),
          projectIds: projectIdsFor(workspaceNames({ cwd: ext.cwd }, '')),
          locked: locks('sessions/', Date.parse(updatedAt), sessionId),
        });
      }
    }
    for (const [key,a] of artifacts) if (blocked.has(a.sessionId) || privacy?.denies(a.file)) artifacts.delete(key);
    for (const id of blocked) sessions.delete(id);
    if (blocked.size) {
      let write = 0;
      for (const item of items) {
        if (blocked.has(item.sessionId ?? '')) registry.remove(item.itemId);
        else items[write++] = item;
      }
      items.length = write;
    }
    for await (const artifact of verifiedArtifacts(artifacts, toolRoots, this.options)) {
      const { file, sessionId, cwd, root, updatedAt, displayPath, sizeBytes, modifiedAt } = artifact;
      const session = sessions.get(sessionId) ?? {
        toolId: this.toolId, sessionId, nativeTitle: '', canonicalTitle: sessionId,
        isLocalAlias: false, projectIds: [], updatedAt, locked: false,
      };
      const ext = externalMeta.get(sessionId);
      if (ext) {
        if (!session.createdAt && ext.createdAt) session.createdAt = ext.createdAt;
        if (ext.firstMessageAt) session.firstMessageAt = earlierDate(session.firstMessageAt, ext.firstMessageAt);
        if (ext.lastMessageAt) session.lastMessageAt = laterDate(session.lastMessageAt, ext.lastMessageAt);
      }
      const projectIds = projectIdsFor(workspaceNames({ cwd }, ''));
      session.projectIds = [...new Set([...session.projectIds, ...projectIds])];
      if (updatedAt > session.updatedAt) session.updatedAt = updatedAt;
      sessions.set(sessionId, session);
      this.artifactRoots.add(root);
      items.push(registry.register({
        toolId: this.toolId, path: file, displayPath, sizeBytes, modifiedAt, scanIdentity: artifact.identity, isWorkspaceFile: true,
        additionalSessionIds: [...artifacts.get(pathKey(file))!.writers].filter(id => id !== sessionId && !blocked.has(id)).sort(),
        readOnlyEvidence: artifacts.get(pathKey(file))!.readOnly,
        riskTier: 'history', category: 'artifacts', sessionId, locked: false, projectIds: session.projectIds,
        unarchivedWarning: needsArchive(file),
      }));
    }
    this.status = outcomes.size > 1 ? 'partial' : [...outcomes][0] ?? 'missing';
    for (const session of sessions.values()) {
      session.dateSource = session.firstMessageAt ? 'first-message'
        : session.lastMessageAt ? 'last-message' : session.createdAt ? 'created-meta' : 'unknown';
    }
    this.sessions = [...sessions.values()];
    for (const session of this.sessions) {
      if (!session.projectIds.length) session.projectIds = ['unclaimed'];
    }
    for (const item of items) {
      // Codex artifact folders can be blob IDs. Wait for both the index and transcripts.
      if (this.toolId === 'codex' && item.category === 'artifacts' && item.sessionId) {
        const session = sessions.get(item.sessionId);
        if (!session) delete item.sessionId;
        else {
          session.locked ||= item.locked;
          if (item.modifiedAt && item.modifiedAt > session.updatedAt) session.updatedAt = item.modifiedAt;
        }
      }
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

const ignoredWorkspaceDirs = /^(node_modules|dist|build|__pycache__|target|vendor)$/i;

async function* workspaceFiles(root: string, excluded: string[], partial: () => void, dir = root): AsyncGenerator<Entry> {
  if (archiveProtected(dir, true)) return;
  try { await rejectSymlinkOrJunction(dir); } catch { return; }
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => { partial(); return []; });
  if (entries.some(e => e.name === '.agentbay') && await lstat(path.join(dir, '.agentbay', 'manifest.json')).catch(() => undefined)) return;
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const file = assertPathWithinAllowedRoots(path.join(dir, entry.name), [root]);
    if (managedName(file) || excluded.some(target=>contains(target,file))) continue;
    if (entry.isDirectory()) {
      if (!ignoredWorkspaceDirs.test(entry.name)) {
        yield* workspaceFiles(root, excluded, partial, file);
      }
    } else if (entry.isFile()) {
      const stat = await lstat(file).catch(() => undefined);
      if (stat?.isFile() && !await isRedirectStub(file)) {
        yield { file, size: stat.size, mtime: stat.mtimeMs, identity: scanIdentity(stat) };
      }
    }
  }
}

export function contains(parent: string, child: string) {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

export async function scanAllTools(options: ScanOptions & { rootOverrides?: Partial<Record<ToolId, string>> } = {}) {
  const registry = new ScanRegistry();
  const scanRoots = new Set<string>();
  const artifactRoots = new Set<string>();
  const indexed = new Map<string, ScanItem>();
  const toolRoots: Partial<Record<ToolId, string>> = {};
  const toolStatus: Partial<Record<ToolId, ToolStatus>> = {};
  const sessions: SessionRecord[] = [];
  const projects = new Map<string, {
    projectId: string; name: string; workspacePath?: string; archiveTargetDir?: string; isScanDir?: boolean;
    itemCount: number; sizeBytes: number; sessionCount: number; isTemporary?: boolean;
  }>();
  const files = await loadToolRules(options.rulesDir ?? defaultRules, options.homeDir);
  const allToolRoots = [...files.flatMap(file => file.roots), ...Object.values(options.rootOverrides ?? {})];
  for (const ruleFile of files) {
    const rootDir = options.rootOverrides?.[ruleFile.toolId];
    const roots = (rootDir ? [rootDir] : ruleFile.roots).map(root => path.resolve(root));
    for (const root of roots) scanRoots.add(root);
    // Native indexes can refer to siblings. Skip the entire adapter on a partial root exclusion.
    if (roots.some(root=>options.privacy?.overlaps(root))) {
      toolStatus[ruleFile.toolId]='denied';
      continue;
    }
    // Never guess which native store to update if a tool spans multiple roots.
    if (roots.length === 1) toolRoots[ruleFile.toolId] = roots[0];
    const Adapter = adapters[ruleFile.toolId];
    const adapter = new Adapter({ ...options, registry, ruleFile, rootDir, toolRoots: allToolRoots });
    let scanned: ScanItem[];
    try {
      scanned = await adapter.scan();
      toolStatus[ruleFile.toolId] = adapter.status;
    } catch (error) {
      toolStatus[ruleFile.toolId] = failureStatus(error);
      for (const item of registry.listAll()) if (item.toolId === ruleFile.toolId) registry.remove(item.itemId);
      delete toolRoots[ruleFile.toolId];
      continue;
    }
    for (const root of adapter.artifactRoots) artifactRoots.add(root);
    for (const item of scanned) if (item.isWorkspaceFile) indexed.set(pathKey(item.path), item);
    sessions.push(...await adapter.listSessions());
    for (const [projectId, name] of adapter.projectNames) {
      const isTemporary = adapter.temporaryProjects.has(projectId) && !projects.has(projectId);
      projects.set(projectId, { projectId, name, itemCount: 0, sizeBytes: 0, sessionCount: 0,
        ...(isTemporary ? { isTemporary: true } : {}) });
    }
  }
  const excluded = [...options.privacy?.excluded ?? [], ...options.ledger?.archiveRoots() ?? [],
    ...(options.ledger?.listProjects() ?? []).flatMap(row => row.archiveTargetDir ? [row.archiveTargetDir] : [])];
  const partialProjects = new Set<string>();
  const workbuddySessions = new Map(sessions.filter(s => s.toolId === 'workbuddy').map(s => [s.sessionId, s]));
  let sessionsVersion = 0;
  let indexedSessionsVersion = -1;
  let sessionsByProject = new Map<string, SessionRecord[]>();
  const sessionsForProjects = (projectIds: string[]) => {
    if (indexedSessionsVersion !== sessionsVersion) {
      sessionsByProject = new Map();
      for (const session of sessions) {
        for (const id of session.projectIds) {
          const group = sessionsByProject.get(id);
          if (group) group.push(session);
          else sessionsByProject.set(id, [session]);
        }
      }
      indexedSessionsVersion = sessionsVersion;
    }
    const matched = new Set<SessionRecord>();
    for (const id of projectIds) for (const session of sessionsByProject.get(id) ?? []) matched.add(session);
    return matched;
  };
  // A project folder may be shared with live sessions. Re-read their native lock
  // stores on every check so a lock created after the preview still stops cleanup.
  const projectLocked = async (projectIds: string[]) => {
    const lockReaders = new Map<string, Awaited<ReturnType<typeof readLocks>>>();
    for (const session of sessionsForProjects(projectIds)) {
      const root = toolRoots[session.toolId];
      if (!root) {
        if (session.locked) return true;
        continue;
      }
      try {
        const key = session.toolId + '\0' + root;
        let locks = lockReaders.get(key);
        if (!locks) {
          locks = await readLocks(session.toolId, root);
          lockReaders.set(key, locks);
        }
        if (session.toolId === 'workbuddy'
          ? await locks('sessions', Date.now(), session.sessionId, 'state')
          : await locks('', Date.now(), session.sessionId, 'state')) return true;
      } catch {
        return true; // Fail closed when a native lock store cannot be inspected.
      }
    }
    return false;
  };
  for (const { dirPath, name } of options.ledger?.listScanDirs() ?? []) {
    let root: string;
    try {
      root = assertSafeArchiveTargetDir(dirPath, options.allowedArchiveRoots ?? [dirPath]);
      if (excluded.some(target => contains(target, root))) continue;
      await rejectSymlinkOrJunction(root);
      let overlaps = false;
      for (const other of scanRoots) {
        if (contains(root, other) || contains(other, root)) { overlaps = true; break; }
      }
      if (overlaps) continue;
    } catch { continue; } // A registered folder may have been removed or replaced by a link.
    scanRoots.add(root);
    const projectId = projectKey(root);
    projects.set(projectId, { projectId, name, isScanDir: true, itemCount: 0, sizeBytes: 0, sessionCount: 0 });
    let count = 0;
    for await (const { file, size, mtime, identity } of workspaceFiles(root, excluded, () => partialProjects.add(projectId))) {
      if (++count > 5000) { partialProjects.add(projectId); break; }
      const existing = indexed.get(pathKey(file));
      if (existing) {
        existing.projectIds = includeProject(existing.projectIds ?? [], projectId);
        existing.projectId = existing.projectIds[0];
        const session = existing.sessionId && workbuddySessions.get(existing.sessionId);
        if (session) {
          session.projectIds = includeProject(session.projectIds, projectId);
          sessionsVersion++;
        }
      } else {
        registry.register({
          toolId: 'workspace', path: file, displayPath: path.relative(root, file).split(path.sep).join('/'),
          riskTier: 'history', category: 'project_docs', projectId, projectIds: [projectId], locked: false,
          sizeBytes: size, scanIdentity: identity, modifiedAt: new Date(mtime).toISOString(),
          unarchivedWarning: !options.ledger?.hasArchive('workspace', file),
        }, item => projectLocked(item.projectIds ?? [projectId]));
      }

    }
  }
  for (const item of registry.listAll()) {
    if (item.isWorkspaceFile && (archiveProtected(item.path) || excluded.some(target => contains(target, item.path)))) registry.remove(item.itemId);
  }
  const items = registry.listAll();
  if (options.ledger) {
    const aliases = new Map(options.ledger.listSessionAliases().map(a => [a.toolId + ':' + a.sessionId, a]));
    for (const session of sessions) {
      const alias = aliases.get(session.toolId + ':' + session.sessionId);
      if (!alias) continue;
      if (session.nativeTitle) {
        const matchesNative = alias.isLocalAlias
          ? session.nativeTitle === alias.nativeTitle || session.nativeTitle === alias.canonicalTitle
          : session.nativeTitle === alias.canonicalTitle;
        if (!matchesNative) continue;
      }
      session.canonicalTitle = alias.canonicalTitle;
      session.isLocalAlias = alias.isLocalAlias;
      if (alias.nativeTitle) session.nativeTitle = alias.nativeTitle;
      session.titleConfirmed = true;
    }
    await detectStaleArchives(items, options.ledger);
  }
  const overrides = new Map<string, string>();
  for (const mapping of options.ledger?.listProjects() ?? []) {
    const { projectId, name, workspacePath, archiveTargetDir } = mapping;
    let isScanDir = projects.get(projectId)?.isScanDir;
    if (workspacePath) {
      const inferred = projectKey(workspacePath);
      isScanDir ||= projects.get(inferred)?.isScanDir;
      overrides.set(inferred, projectId);
      if (inferred !== projectId) projects.delete(inferred);
    }
    projects.set(projectId, { projectId, name, workspacePath, archiveTargetDir, isScanDir, itemCount: 0, sizeBytes: 0, sessionCount: 0 });
  }
  if (overrides.size) {
    const remap = (ids: string[]) => [...new Set(ids.map(id => overrides.get(id) ?? id))];
    for (const session of sessions) session.projectIds = remap(session.projectIds);
    sessionsVersion++;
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
    sessions, items, registry, toolRoots, toolStatus, partialProjects, scanRoots: [...scanRoots],
    allowedRoots: [...new Set([...scanRoots, ...artifactRoots])],
  };
}
