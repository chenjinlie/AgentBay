import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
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

function monthDay(updatedAt: string) {
  const parsed = new Date(updatedAt);
  const date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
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

function antigravityBridge(): NativeRename | undefined {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!address || !token) return;
  return async (sessionId, title) => {
    const response = await fetch('http://' + address + '/product.v1.ConversationService/UpdateConversation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Codeium-Csrf-Token': token },
      body: JSON.stringify({ conversationId: sessionId, annotations: { title } }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    if (!response.ok) throw new Error('Antigravity UpdateConversation HTTP ' + response.status);
  };
}

async function checkFile(root: string, file: string) {
  assertPathWithinAllowedRoots(file, [root]);
  try {
    await rejectSymlinkOrJunction(file);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe native session file');
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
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

async function openIndex(root: string, name: string) {
  const file = path.join(root, name);
  if (!await checkFile(root, file)) return;
  // SQLite can also write its journal and shared-memory sidecars.
  for (const suffix of ['-journal', '-wal', '-shm']) await checkFile(root, file + suffix);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

async function renameWorkBuddyBatch(root: string, items: RenameItem[]) {
  const results: Array<Error | undefined> = [];
  const db = await openIndex(root, 'workbuddy.db');
  if (!db) return items.map(() => new Error('WorkBuddy database missing'));
  try {
    const statement = db.prepare('UPDATE sessions SET title = ?, custom_title = ?, updated_at = ? WHERE id = ?');
    const updatedAt = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of items) {
        const result = statement.run(item.title, item.title, updatedAt, item.sessionId);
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
  const updatedAt = new Date().toISOString();
  const handle = await open(file, stat ? 'a+' : 'ax+', 0o600);
  try {
    // Keep a final unterminated JSON record intact. Append the separator and records in one write.
    const last = Buffer.alloc(1);
    if (stat?.size) await handle.read(last, 0, 1, stat.size - 1);
    const separator = stat?.size && last[0] !== 10 ? '\n' : '';
    const lines = items.map((item, index) => (index === 0 ? separator : '') +
      JSON.stringify({ id: item.sessionId, thread_name: item.title, updated_at: updatedAt }) + '\n');
    const buffer = Buffer.from(lines.join(''));
    if ((await handle.write(buffer)).bytesWritten !== buffer.length) throw new Error('Incomplete Codex index write');
    return items.map(() => undefined) as Array<Error | undefined>;
  } finally {
    await handle.close();
  }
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
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    for (const index of pending) results[index] ??= failure;
    return results;
  }

  const limit = 64 * 1024;
  type Staged = { index: number; id: string; title: string; file: string; temp: string };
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
        const before = stat ? await readFile(file, 'utf8') : '';
        const quoted = encodePbtxtString(title);
        const field = /^([ \t]*title[ \t]*:[ \t]*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')/m;
        const eol = before.includes('\r\n') ? '\r\n' : '\n';
        const after = field.test(before)
          ? before.replace(field, (_, prefix) => prefix + quoted)
          : 'title: ' + quoted + eol + before;
        if (Buffer.byteLength(after) > limit) throw new Error('Annotation exceeds 64 KB');

        temp = file + '.' + randomUUID() + '.tmp';
        await writeFile(temp, after, { flag: 'wx', mode: 0o600 });
        return { index, id, title, file, temp };
      } catch (error) {
        if (temp) await unlink(temp).catch(() => undefined);
        results[index] = error instanceof Error ? error : new Error(String(error));
        return undefined;
      }
    }));
    for (const entry of prepared) if (entry) staged.push(entry);
    if (!staged.length) return results;

    let inTransaction = false;
    try {
      if (db) {
        db.exec('BEGIN IMMEDIATE');
        inTransaction = true;
      }
      const update = db?.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?');
      for (const entry of staged) {
        try {
          if (db) db.exec('SAVEPOINT rename_item');
          try {
            // Leave the old annotation intact on SQL failure. Rolling back the savepoint undoes this item only.
            update?.run(entry.title, entry.id);
            await rename(entry.temp, entry.file);
            if (db) db.exec('RELEASE rename_item');
          } catch (error) {
            if (db) db.exec('ROLLBACK TO rename_item; RELEASE rename_item');
            throw error;
          }
        } catch (error) {
          results[entry.index] = error instanceof Error ? error : new Error(String(error));
          await unlink(entry.temp).catch(() => undefined);
        }
      }
      if (db) {
        db.exec('COMMIT');
        inTransaction = false;
      }
    } catch (error) {
      if (db && inTransaction) {
        try { db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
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

export function previewTemplateRenames(sessions: SessionRecord[], options: RenameOptions = {}) {
  const template = options.template?.trim() || '{MMDD}|{type}|{topic}';
  const native = nativeWriters(options);
  return sessions.map(({ toolId, sessionId, nativeTitle, canonicalTitle, suggestedTopic, updatedAt }) => {
    const override = options.overrides?.[toolId + ':' + sessionId] ?? options.overrides?.[sessionId];
    const cleaned = [canonicalTitle, nativeTitle, suggestedTopic]
      .map(value => value?.trim() === sessionId ? '' : value?.replace(UUID_RE, '').trim())
      .filter((value): value is string => !!value);
    const title = cleaned.find(Boolean) || '对话摘要';
    const hasRealTopic = !!(override?.customTitle?.trim() || override?.topic?.trim() || cleaned.length);
    const canonical = canonicalTitle?.trim() ?? '';
    const alreadyFormatted = canonical !== sessionId && /^\d{4}\|[^|]+\|.+$/.test(canonical);
    const formatted = /^\d{4}\|([^|]+)\|(.+)$/.exec(title);
    const fields = {
      MMDD: monthDay(updatedAt),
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
      hasRealTopic, alreadyFormatted,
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
      id: randomUUID(), opType: 'rename' as const, itemId: item.toolId + ':' + item.sessionId,
      sourcePath: item.nativeTitle, targetPath: item.newTitle, status: 'completed' as const, createdAt: updatedAt,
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
        errors.set(record.item.index, error instanceof Error ? error.message : String(error));
      }
    }
  }

  let nativeRenamed = 0, localAliased = 0, failed = 0;
  const results: Array<Omit<RenameRequest, 'nativeTitle'> & { isLocalAlias: boolean; error?: string }> = [];
  const succeededByIndex = new Map(succeeded.map(item => [item.index, item]));
  requests.forEach((req, index) => {
    const base = { toolId: req.toolId, sessionId: req.sessionId, newTitle: req.newTitle };
    const error = errors.get(index);
    if (error !== undefined) {
      failed++;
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
  return { nativeRenamed, localAliased, failed, results };
}
