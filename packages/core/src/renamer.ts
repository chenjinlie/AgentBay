import { execFile } from 'node:child_process';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { checkFile, openCodexState, openIndex } from './nativeIndex.js';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentBayLedger } from './ledger.js';
import { assertPathWithinAllowedRoots, rejectSymlinkOrJunction } from './security.js';
import type { SessionRecord, ToolId } from './types.js';

export interface RenameOptions extends RenameBridges {
  template?: string;
  overrides?: Record<string, { type?: string; topic?: string; customTitle?: string }>;
}

export interface RenameRequest {
  toolId: ToolId;
  sessionId: string;
  nativeTitle: string;
  /** Displayed title immediately before this operation. Keep nativeTitle for original-title search. */
  previousTitle?: string;
  newTitle: string;
}

type NativeRename = (sessionId: string, title: string) => Promise<void>;
type RenameItem = { sessionId: string; title: string };

export interface RenameBridges {
  antigravityRenameFn?: NativeRename;
  codexRenameFn?: NativeRename;
  workbuddyRenameFn?: NativeRename;
  toolRoots?: Partial<Record<ToolId, string>>;
}

function monthDay(value?: string) {
  if (!value) return '';
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return '';
  const date = parsed;
  return [date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('');
}

const UUID_RE = /[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/gi;

function inferType(title: string) {
  if (/修复|修正|报错|异常|错误|故障|崩溃|排错|排查|问题|\b(?:fix|bug|debug|error|crash|hotfix)\b/i.test(title)) return '修复';
  if (/研究|调研|分析|对比|评估|调查|学习|原理|如何|\b(?:research|analy[sz]e|analysis|investigate|compare)\b/i.test(title)) return '研究';
  if (/探索|尝试|验证|试验|\b(?:explore|experiment|poc)\b/i.test(title)) return '探索';
  if (/设计|原型|界面|样式|布局|架构|蓝图|规划|方案|\b(?:design|ui|ux|layout|architecture|plan)\b/i.test(title)) return '设计';
  if (/文档|说明|总结|复盘|纪要|报告|手册|README|\b(?:docs?|summary|report|guide|minutes)\b/i.test(title)) return '文档';
  if (/优化|重构|加速|精简|提速|整理|清理|\b(?:optimi[sz]e|refactor|clean|improve|perf)\b/i.test(title)) return '优化';
  if (/发布|上线|部署|打包|提交|\b(?:release|deploy|publish|ship)\b/i.test(title)) return '发布';
  return '功能';
}

function cleanTopic(title: string) {
  const cleaned = title
    .replace(/^(?:请|麻烦)?(?:帮我|给我)?(?:一下)?\s*/, '')
    .replace(/^(?:修复|修正|调研|分析|研究|探索|设计|优化|发布|新增|添加|实现|开发|功能|文档|\b(?:feat|fix|bug|research|add|implement|design|docs)\b)(?:一下)?[\s:：-]*/i, '')
    .replace(/[|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[。！？，,.!?]+$/, '')
    .trim();
  return Array.from(cleaned).slice(0, 24).join('').trim() || '对话摘要';
}

function antigravityBridge(connection?: { address: string; token: string }): NativeRename | undefined {
  const address = connection?.address ?? process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const token = connection?.token ?? process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!address || !token) return;
  if (!/^(?:127\.0\.0\.1|localhost):\d{1,5}$/i.test(address))
    return async () => { throw Error('Invalid local bridge'); };
  return async (sessionId, title) => {
    const response = await fetch('http://' + address + '/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Codeium-Csrf-Token': token, 'Connect-Protocol-Version': '1' },
      body: JSON.stringify({ cascadeIds: [sessionId], annotations: { title }, mergeAnnotations: true }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
      throw new Error('Antigravity annotation update failed');
    }
    const result = await response.json();
    if (!result || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).length) {
      throw new Error('Unexpected Antigravity response');
    }
    if (!connection) throw new Error('Antigravity update pending');
  };
}

// Only use the default desktop profile. Old hub files survive application restarts.
export async function runningAntigravity(root: string, deleting = false) {
  if (process.platform !== 'win32' || path.relative(os.homedir(), root).replaceAll('\\', '/').toLowerCase() !== '.gemini/antigravity') return;
  const dir = path.join(root, 'daemon');
  const names = await readdir(dir).catch(() => []);
  if (!names.length) return;
  await rejectSymlinkOrJunction(dir);
  const system = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  const run = promisify(execFile);
  const options = { windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024 };
  const { stdout } = await run(path.join(system, 'WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command',
      "Get-Process -Name language_server -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*\\antigravity\\resources\\bin\\language_server.exe' } | ForEach-Object { $_.Id }; exit 0"], options);
  const processes = new Set(stdout.trim().split(/\s+/));
  if (!stdout.trim()) return;
  const sockets = await run(path.join(system, 'netstat.exe'), ['-ano', '-p', 'tcp'], options);
  const owners = new Map<string, string>();
  for (const line of sockets.stdout.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] === 'TCP' && parts[2] === '0.0.0.0:0') owners.set(parts[1], parts[4]);
  }
  for (const name of names) {
    const port = /^hub_(\d+)\.json$/.exec(name)?.[1];
    const address = '127.0.0.1:' + port;
    const pid = owners.get(address);
    if (!port || !pid || !processes.has(pid)) continue;
    const file = path.join(dir, name);
    const stat = await checkFile(root, file);
    if (!stat || stat.size > 8192) continue;
    const hub = JSON.parse(await readFile(file, 'utf8'));
    if (hub.pid === Number(pid) && hub.httpPort === Number(port) && typeof hub.csrfToken === 'string' && hub.csrfToken) {
      if (deleting) return async (sessionId: string, _title: string) => {
        const res = await fetch('http://' + address + '/exa.language_server_pb.LanguageServerService/DeleteCascadeTrajectory', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Codeium-Csrf-Token': hub.csrfToken, 'Connect-Protocol-Version': '1' },
          body: JSON.stringify({ cascadeId: sessionId }), signal: AbortSignal.timeout(15000), redirect: 'error',
        });
        if (!res.ok || JSON.stringify(await res.json()) !== '{}') throw new Error('Delete not acknowledged');
      };
      return antigravityBridge({ address, token: hub.csrfToken });
    }
  }
}

async function checkFileEntry(file: string) {
  try {
    const stat = await lstat(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe native session file');
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function renameWorkBuddyBatch(root: string, items: RenameItem[]) {
  const results: Array<Error | undefined> = [];
  const db = await openIndex(root, 'workbuddy.db');
  if (!db) return items.map(() => new Error('WorkBuddy database missing'));
  try {
    const statement = db.prepare('UPDATE sessions SET title = ?, custom_title = ? WHERE id = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of items) {
        const result = statement.run(item.title, item.title, item.sessionId);
        if (result.changes > 1) throw Error('Ambiguous WorkBuddy session');
        const row = db.prepare('SELECT title, custom_title FROM sessions WHERE id = ?').get(item.sessionId);
        if (result.changes && (row?.title !== item.title || row.custom_title !== item.title)) throw Error('WorkBuddy update pending');
        results.push(result.changes === 0 ? new Error('WorkBuddy session not found') : undefined);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return results;
  } finally {
    db.close();
  }
}

async function renameCodexBatch(root: string, items: RenameItem[]) {
  const file = path.join(root, 'session_index.jsonl');
  const stat = await checkFile(root, file);
  const preservedUpdatedAt = new Map<string, string>();
  if (stat) {
    try {
      for (const line of (await readFile(file, 'utf8')).split('\n')) {
        try {
          const row = JSON.parse(line);
          if (typeof row?.id === 'string' && typeof row?.updated_at === 'string' &&
              Number.isFinite(Date.parse(row.updated_at))) {
            preservedUpdatedAt.set(row.id, row.updated_at);
          }
        } catch { /* Ignore malformed or partial index rows. */ }
      }
    } catch { /* The index is optional until the first append. */ }
  }
  const state = await openCodexState(root);
  const db = state?.db;
  try {
    if (db) {
      try {
        const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(c => String(c.name)));
        const field = columns.has('updated_at_ms') ? 'updated_at_ms' : columns.has('updated_at') ? 'updated_at' : undefined;
        if (field) {
          for (const row of db.prepare('SELECT id, ' + field + ' AS ts FROM threads').iterate()) {
            const id = String(row.id);
            if (preservedUpdatedAt.has(id)) continue;
            const raw = row.ts;
            let date: string | undefined;
            if (typeof raw === 'string' && Number.isFinite(Date.parse(raw))) date = new Date(raw).toISOString();
            else if (typeof raw === 'number' && Number.isFinite(raw)) {
              const millis = raw < 1e11 ? raw * 1000 : raw;
              if (millis > 0 && millis < 253402300800000) date = new Date(millis).toISOString();
            }
            if (date) preservedUpdatedAt.set(id, date);
          }
        }
      } catch { /* Older Codex states may omit updated_at columns. */ }
    }
    db?.exec('BEGIN IMMEDIATE');
    // Current Codex displays name. Some threads keep the first user prompt in title.
    const update = db?.prepare(state?.hasName
      ? 'UPDATE threads SET title = CASE WHEN title = name THEN :title ELSE title END, name = :title WHERE id = :id'
      : 'UPDATE threads SET title = :title WHERE id = :id');
    const accepted: RenameItem[] = [];
    const results = items.map(item => {
      if (update && !update.run({ title: item.title, id: item.sessionId }).changes) {
        return new Error('Codex thread not found');
      }
      accepted.push(item);
      return undefined;
    });
    if (accepted.length) {
      const handle = await open(file, stat ? 'a+' : 'ax+', 0o600);
      try {
        const start = (await handle.stat()).size;
        const last = Buffer.alloc(1);
        if (start) await handle.read(last, 0, 1, start - 1);
        const separator = start && last[0] !== 10 ? '\n' : '';
        const buffer = Buffer.from(separator + accepted.map(item => {
          const record: { id: string; thread_name: string; updated_at?: string } = {
            id: item.sessionId, thread_name: item.title,
          };
          const kept = preservedUpdatedAt.get(item.sessionId);
          if (kept) record.updated_at = kept;
          return JSON.stringify(record) + '\n';
        }).join(''));
        const { bytesWritten } = await handle.write(buffer);
        try {
          if (bytesWritten !== buffer.length) throw new Error('Incomplete Codex index write');
          await handle.sync();
          const written = Buffer.alloc(buffer.length);
          await handle.read(written, 0, written.length, start);
          if (!written.equals(buffer)) throw Error('Codex update pending');
          if (db) {
            const check = db.prepare('SELECT ' + (state?.hasName ? 'name' : 'title') + ' AS label FROM threads WHERE id = ?');
            for (const item of accepted) if (check.get(item.sessionId)?.label !== item.title) throw Error('Codex update pending');
          }
          db?.exec('COMMIT');
        } catch (error) {
          // Never remove another process's append on rollback.
          const tail = Buffer.alloc(bytesWritten);
          // Windows append handles lack truncate permission.
          const rollback = await open(file, 'r+');
          try {
            const current = await rollback.stat();
            const original = await handle.stat();
            await rollback.read(tail, 0, bytesWritten, start);
            if (current.ino === original.ino && current.dev === original.dev &&
                tail.equals(buffer.subarray(0, bytesWritten)) && (await rollback.stat()).size === start + bytesWritten) {
              await rollback.truncate(start);
            }
          } finally { await rollback.close(); }
          throw error;
        }
      } finally { await handle.close(); }
    } else db?.exec('ROLLBACK');
    return results;
  } finally { db?.close(); }
}

function encodePbtxtString(title: string) {
  let text = '';
  for (const byte of Buffer.from(title)) {
    if (byte < 32 || byte >= 127) text += '\\' + byte.toString(8).padStart(3, '0');
    else if (byte === 34 || byte === 92) text += '\\' + String.fromCharCode(byte);
    else text += String.fromCharCode(byte);
  }
  return '"' + text + '"';
}

async function renameAntigravityBatch(root: string, items: RenameItem[]) {
  const results: Array<Error | undefined> = new Array(items.length);
  const pending: number[] = [];
  for (let index = 0; index < items.length; index++) {
    const id = items[index].sessionId;
    if (!/^[\w-][\w.-]*$/.test(id) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(id)) {
      results[index] = new Error('Invalid Antigravity session ID');
    } else {
      pending.push(index);
    }
  }
  if (!pending.length) return results;

  const live = await runningAntigravity(root);
  if (live) {
    for (const index of pending) {
      const { sessionId, title } = items[index];
      try {
        if (!await checkFile(root, path.join(root, 'conversations', sessionId + '.db'))) {
          throw new Error('Antigravity conversation missing');
        }
        await live(sessionId, title);
      } catch (error) {
        results[index] = error instanceof Error ? error : new Error(String(error));
      }
    }
    // The language server queues summary and search index refreshes after acknowledging the RPC.
    const remaining = new Set(pending.filter(index => !results[index]));
    const db = await openIndex(root, 'conversation_summaries.db', true);
    if (db) {
      try {
        const read = db.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?');
        for (let attempt = 0; remaining.size && attempt < 25; attempt++) {
          if (attempt) await delay(400);
          for (const index of remaining) {
            if (read.get(items[index].sessionId)?.title === items[index].title) remaining.delete(index);
          }
        }
      } finally { db.close(); }
    }
    for (const index of remaining) results[index] = new Error('Antigravity update pending');
    return results;
  }

  let dir: string;
  try {
    dir = assertPathWithinAllowedRoots(path.join(root, 'annotations'), [root]);
    await rejectSymlinkOrJunction(root);
    try { await mkdir(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    await rejectSymlinkOrJunction(dir);
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    for (const index of pending) results[index] ??= failure;
    return results;
  }

  let db: DatabaseSync | undefined;
  try {
    db = await openIndex(root, 'conversation_summaries.db');
    if (db?.prepare('PRAGMA table_info(conversation_summaries)').all().some(row => row.name === 'raw_summary')) {
      db.close();
      throw new Error('Antigravity service required');
    }
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    for (const index of pending) results[index] ??= failure;
    return results;
  }

  const limit = 64 * 1024;
  type Staged = {
    index: number; id: string; title: string; file: string; temp: string;
    original: Buffer | undefined; after: string;
  };
  const staged: Staged[] = [];
  const failStaged = (error: unknown) => {
    const failure = error instanceof Error ? error : new Error(String(error));
    for (const entry of staged) results[entry.index] ??= failure;
    return results;
  };

  try {
    // Stage annotations in parallel; the parent directory was verified above and IDs cannot contain separators.
    const prepared = await Promise.all(pending.map(async (index): Promise<Staged | undefined> => {
      const { sessionId: id, title } = items[index];
      let temp: string | undefined;
      try {
        const file = path.join(dir, id + '.pbtxt');
        const stat = await checkFileEntry(file);
        if (stat && stat.size > limit) throw new Error('Annotation exceeds 64 KB');
        const original = stat ? await readFile(file) : undefined;
        const before = original?.toString('utf8') ?? '';
        const quoted = encodePbtxtString(title);
        const field = /^([ \t]*title[ \t]*:[ \t]*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')/m;
        const eol = before.includes('\r\n') ? '\r\n' : '\n';
        const after = field.test(before)
          ? before.replace(field, (_, prefix) => prefix + quoted)
          : 'title: ' + quoted + eol + before;
        if (Buffer.byteLength(after) > limit) throw new Error('Annotation exceeds 64 KB');

        temp = file + '.' + randomUUID() + '.tmp';
        await writeFile(temp, after, { flag: 'wx', mode: 0o600 });
        return { index, id, title, file, temp, original, after };
      } catch (error) {
        if (temp) await unlink(temp).catch(() => undefined);
        results[index] = error instanceof Error ? error : new Error(String(error));
        return undefined;
      }
    }));
    for (const entry of prepared) if (entry) staged.push(entry);
    if (!staged.length) return results;

    // SQLite rollback cannot undo file replacements. Retain the bounded input bytes until commit.
    const replaced: Staged[] = [];
    let inTransaction = false;
    try {
      if (db) {
        db.exec('BEGIN IMMEDIATE');
        inTransaction = true;
      }
      const update = db?.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?');
      for (const entry of staged) {
        if (db) db.exec('SAVEPOINT rename_item');
        let replacedEntry = false;
        try {
          const changed = update?.run(entry.title, entry.id);
          if (changed?.changes && (changed.changes !== 1 ||
              db!.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(entry.id)?.title !== entry.title))
            throw Error('Antigravity update pending');
          const before = await checkFileEntry(entry.file);
          if (entry.original ? !before || !(await readFile(entry.file)).equals(entry.original) : before) throw Error('Annotation changed');
          await rename(entry.temp, entry.file);
          replaced.push(entry);
          replacedEntry = true;
          if (await readFile(entry.file, 'utf8') !== entry.after) throw Error('Antigravity update pending');
        } catch (error) {
          // Once the annotation is replaced, restoring it requires the outer transaction rollback.
          if (replacedEntry) throw error;
          if (db) db.exec('ROLLBACK TO rename_item; RELEASE rename_item');
          results[entry.index] = error instanceof Error ? error : new Error(String(error));
          await unlink(entry.temp).catch(() => undefined);
          continue;
        }
        // A broken savepoint means the transaction itself is no longer reliable.
        if (db) db.exec('RELEASE rename_item');
      }
      if (db) {
        db.exec('COMMIT');
        inTransaction = false;
      }
    } catch (error) {
      if (db && inTransaction) {
        try { db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
      }
      for (const entry of replaced.reverse()) {
        try {
          const stat = await checkFile(root, entry.file);
          if (!stat || stat.size !== Buffer.byteLength(entry.after) ||
              await readFile(entry.file, 'utf8') !== entry.after) {
            throw new Error('Annotation changed externally');
          }
          if (entry.original === undefined) {
            await unlink(entry.file);
          } else {
            await writeFile(entry.temp, entry.original, { flag: 'wx', mode: 0o600 });
            await rename(entry.temp, entry.file);
          }
        } catch {
          results[entry.index] = new Error('Antigravity rollback incomplete; check annotation and database title');
        }
      }
      for (const entry of staged) await unlink(entry.temp).catch(() => undefined);
      return failStaged(error);
    }
  } finally {
    db?.close();
  }
  return results;
}

type RenameWriter = { single?: NativeRename; batch?: (items: RenameItem[]) => Promise<Array<Error | undefined>> };

function nativeWriters(bridges: RenameBridges): Partial<Record<ToolId, RenameWriter>> {
  const { antigravity, codex, workbuddy } = bridges.toolRoots ?? {};
  const antigravityBridgeFn = bridges.antigravityRenameFn ?? antigravityBridge();
  return {
    antigravity: antigravityBridgeFn
      ? { single: antigravityBridgeFn }
      : antigravity ? { batch: items => renameAntigravityBatch(antigravity, items) } : undefined,
    codex: bridges.codexRenameFn
      ? { single: bridges.codexRenameFn }
      : codex ? { batch: items => renameCodexBatch(codex, items) } : undefined,
    workbuddy: bridges.workbuddyRenameFn
      ? { single: bridges.workbuddyRenameFn }
      : workbuddy && lstatSync(path.join(workbuddy, 'workbuddy.db'), { throwIfNoEntry: false })
        ? { batch: items => renameWorkBuddyBatch(workbuddy, items) } : undefined,
  };
}

export const ANTIGRAVITY_BLOCKED_REASON = '请打开反重力等待连接后重试';

/** Read-only preview check for modern Antigravity indexes that require the live service. */
export async function antigravityPreviewBlockedReason(options: RenameOptions = {}) {
  if (options.antigravityRenameFn || antigravityBridge()) return;
  const root = options.toolRoots?.antigravity;
  if (!root) return;
  let db: DatabaseSync | undefined;
  try {
    db = await openIndex(root, 'conversation_summaries.db', true);
    if (!db) return;
    const modern = db.prepare('PRAGMA table_info(conversation_summaries)').all()
      .some(row => row.name === 'raw_summary');
    if (!modern) return;
  } catch {
    return;
  } finally {
    db?.close();
  }
  try {
    if (await runningAntigravity(root)) return;
  } catch {
    // An unreadable live-service check cannot prove the native writer is available.
  }
  return ANTIGRAVITY_BLOCKED_REASON;
}

export function previewTemplateRenames(sessions: SessionRecord[], options: RenameOptions = {}) {
  const template = options.template?.trim() || '{MMDD}|{type}|{topic}';
  const native = nativeWriters(options);
  return sessions.map(({ toolId, sessionId, nativeTitle, canonicalTitle, titleConfirmed, suggestedTopic,
    createdAt, firstMessageAt, lastMessageAt }) => {
    const override = options.overrides?.[toolId + ':' + sessionId] ?? options.overrides?.[sessionId];
    const cleaned = [canonicalTitle, nativeTitle, suggestedTopic]
      .map(value => value?.trim() === sessionId ? '' : value?.replace(UUID_RE, '').trim())
      .filter((value): value is string => !!value);
    const title = cleaned.find(Boolean) || '对话摘要';
    const hasRealTopic = !!(override?.customTitle?.trim() || override?.topic?.trim() || cleaned.length);
    const canonical = canonicalTitle?.trim() ?? '';
    const alreadyFormatted = canonical !== sessionId && /^\d{4}[|｜][^|｜]+[|｜].+$/.test(canonical);
    const confirmed = !!titleConfirmed;
    const formatted = /^\d{4}[|｜]([^|｜]+)[|｜](.+)$/.exec(title);
    let dateAt: string | undefined;
    let dateSource: NonNullable<SessionRecord['dateSource']> = 'unknown';
    if (firstMessageAt && Number.isFinite(Date.parse(firstMessageAt))) {
      dateAt = firstMessageAt;
      dateSource = 'first-message';
    } else if (lastMessageAt && Number.isFinite(Date.parse(lastMessageAt))) {
      dateAt = lastMessageAt;
      dateSource = 'last-message';
    } else if (createdAt && Number.isFinite(Date.parse(createdAt))) {
      dateAt = createdAt;
      dateSource = 'created-meta';
    }
    const fields = {
      MMDD: monthDay(dateAt),
      type: override?.type?.trim() || formatted?.[1] || inferType(title),
      topic: override?.topic?.trim() || formatted?.[2] || cleanTopic(title),
    };
    const proposedTitle = hasRealTopic
      ? (override?.customTitle?.trim() ||
        template.replace(/\{(MMDD|type|topic)\}/g, (_, key: keyof typeof fields) => fields[key]))
        .replace(UUID_RE, '').trim()
      : '';
    return {
      toolId, sessionId, nativeTitle, currentCanonicalTitle: canonicalTitle, proposedTitle,
      hasRealTopic, alreadyFormatted: alreadyFormatted || confirmed, titleConfirmed: confirmed,
      needsConfirmation: !hasRealTopic || dateSource === 'unknown',
      dateSource, firstMessageAt, lastMessageAt,
      willNativeRename: !!native[toolId],
    };
  });
}

export async function applyRenames(requests: RenameRequest[], ledger: AgentBayLedger, bridges: RenameBridges = {}) {
  const writers = nativeWriters(bridges);
  const errors = new Map<number, string>();
  const succeeded: Array<{
    index: number; toolId: ToolId; sessionId: string; nativeTitle: string; newTitle: string; isLocalAlias: boolean;
  }> = [];
  const grouped = new Map<ToolId, Array<{ index: number; req: RenameRequest; writer: RenameWriter }>>();
  const local: Array<{ index: number; req: RenameRequest }> = [];

  requests.forEach((req, index) => {
    if (!req.newTitle.trim()) {
      errors.set(index, 'Title cannot be empty');
      return;
    }
    const writer = writers[req.toolId];
    if (!writer) {
      local.push({ index, req });
      return;
    }
    const list = grouped.get(req.toolId) ?? [];
    list.push({ index, req, writer });
    grouped.set(req.toolId, list);
  });

  const batchId = randomUUID();
  const journal = requests.map(req => ({
    id: randomUUID(), toolId: req.toolId, sessionId: req.sessionId,
    before: req.previousTitle ?? req.nativeTitle, after: req.newTitle, native: !!writers[req.toolId],
  }));
  if (journal.length) ledger.prepareRenameBatch(batchId, journal);

  for (const { index, req } of local) {
    succeeded.push({
      index, toolId: req.toolId, sessionId: req.sessionId,
      nativeTitle: req.nativeTitle, newTitle: req.newTitle, isLocalAlias: true,
    });
  }

  for (const [toolId, list] of grouped) {
    const writer = list[0].writer;
    if (writer.single) {
      for (const { index, req } of list) {
        try {
          await writer.single(req.sessionId, req.newTitle);
          succeeded.push({
            index, toolId, sessionId: req.sessionId,
            nativeTitle: req.nativeTitle, newTitle: req.newTitle, isLocalAlias: false,
          });
        } catch (error) {
          errors.set(index, error instanceof Error ? error.message : String(error));
        }
      }
      continue;
    }
    try {
      const batchResults = await writer.batch!(list.map(({ req }) => ({
        sessionId: req.sessionId, title: req.newTitle,
      })));
      list.forEach(({ index, req }, i) => {
        const error = batchResults[i];
        if (error) {
          errors.set(index, error.message || String(error));
          return;
        }
        succeeded.push({
          index, toolId, sessionId: req.sessionId,
          nativeTitle: req.nativeTitle, newTitle: req.newTitle, isLocalAlias: false,
        });
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      for (const { index } of list) errors.set(index, message);
    }
  }

  const updatedAt = new Date().toISOString();
  const records = succeeded.map(item => ({
    item,
    alias: {
      toolId: item.toolId, sessionId: item.sessionId, nativeTitle: item.nativeTitle,
      canonicalTitle: item.newTitle, isLocalAlias: item.isLocalAlias, updatedAt,
    },
    entry: {
      id: journal[item.index].id, opType: 'rename' as const, itemId: item.toolId + ':' + item.sessionId,
      sourcePath: requests[item.index].previousTitle ?? item.nativeTitle, targetPath: item.newTitle, status: 'completed' as const, createdAt: updatedAt,
    },
  }));
  const ledgered = new Set<number>();
  try {
    ledger.applySessionRenames(records);
    for (const record of records) ledgered.add(record.item.index);
  } catch {
    // Keep other successes when one record cannot be written.
    for (const record of records) {
      try {
        ledger.applySessionRenames([record]);
        ledgered.add(record.item.index);
      } catch (error) {
        errors.set(record.item.index, record.item.isLocalAlias ? 'Rename failed' : 'Ledger update pending');
      }
    }
  }

  let nativeRenamed = 0, localAliased = 0, failed = 0, unverified = 0;
  const results: Array<Omit<RenameRequest, 'nativeTitle' | 'previousTitle'> & { isLocalAlias: boolean; error?: string }> = [];
  const succeededByIndex = new Map(succeeded.map(item => [item.index, item]));
  requests.forEach((req, index) => {
    const base = { toolId: req.toolId, sessionId: req.sessionId, newTitle: req.newTitle };
    const error = errors.get(index);
    if (error !== undefined) {
      if (error.endsWith(' update pending')) unverified++;
      else failed++;
      results.push({ ...base, isLocalAlias: !writers[req.toolId], error });
      return;
    }
    const item = succeededByIndex.get(index)!;
    if (!ledgered.has(index)) {
      failed++;
      results.push({ ...base, isLocalAlias: item.isLocalAlias, error: 'Rename ledger write failed' });
      return;
    }
    if (item.isLocalAlias) localAliased++;
    else nativeRenamed++;
    results.push({ ...base, isLocalAlias: item.isLocalAlias });
  });
  return { batchId, nativeRenamed, localAliased, failed, unverified, results };
}
