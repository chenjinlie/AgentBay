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

async function renameWorkBuddy(root: string, id: string, title: string) {
  const db = await openIndex(root, 'workbuddy.db');
  if (!db) throw new Error('WorkBuddy database missing');
  try {
    const result = db.prepare('UPDATE sessions SET title = ?, custom_title = ?, updated_at = ? WHERE id = ?')
      .run(title, title, Date.now(), id);
    if (result.changes === 0) throw new Error('WorkBuddy session not found');
  } finally {
    db.close();
  }
}

async function renameCodex(root: string, id: string, title: string) {
  const file = path.join(root, 'session_index.jsonl');
  const stat = await checkFile(root, file);
  const record = { id, thread_name: title, updated_at: new Date().toISOString() };
  const handle = await open(file, stat ? 'a+' : 'ax+', 0o600);
  try {
    // Keep a final unterminated JSON record intact. Append the separator and record in one write.
    const last = Buffer.alloc(1);
    if (stat?.size) await handle.read(last, 0, 1, stat.size - 1);
    const separator = stat?.size && last[0] !== 10 ? '\n' : '';
    const line = Buffer.from(separator + JSON.stringify(record) + '\n');
    if ((await handle.write(line)).bytesWritten !== line.length) throw new Error('Incomplete Codex index write');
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

async function renameAntigravity(root: string, id: string, title: string) {
  if (!/^[\w-][\w.-]*$/.test(id) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(id)) {
    throw new Error('Invalid Antigravity session ID');
  }
  const dir = assertPathWithinAllowedRoots(path.join(root, 'annotations'), [root]);
  await rejectSymlinkOrJunction(root);
  try { await mkdir(dir, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  await rejectSymlinkOrJunction(dir);
  const file = path.join(dir, id + '.pbtxt');
  const stat = await checkFile(root, file);
  const limit = 64 * 1024;
  if (stat && stat.size > limit) throw new Error('Annotation exceeds 64 KB');
  const before = stat ? await readFile(file, 'utf8') : '';
  const quoted = encodePbtxtString(title);
  const field = /^([ \t]*title[ \t]*:[ \t]*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')/m;
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const after = field.test(before)
    ? before.replace(field, (_, prefix) => prefix + quoted)
    : 'title: ' + quoted + eol + before;
  if (Buffer.byteLength(after) > limit) throw new Error('Annotation exceeds 64 KB');

  const temp = file + '.' + randomUUID() + '.tmp';
  const db = await openIndex(root, 'conversation_summaries.db');
  try {
    await writeFile(temp, after, { flag: 'wx', mode: 0o600 });
    try {
      // Leave the old annotation intact on SQL failure. Closing rolls back an uncommitted update.
      db?.exec('BEGIN IMMEDIATE');
      db?.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?').run(title, id);
      await rename(temp, file);
    } catch (error) {
      await unlink(temp);
      throw error;
    }
    db?.exec('COMMIT');
  } finally {
    db?.close();
  }
}

function nativeWriters(bridges: RenameBridges): Partial<Record<ToolId, NativeRename>> {
  const { antigravity, codex, workbuddy } = bridges.toolRoots ?? {};
  return {
    antigravity: bridges.antigravityRenameFn ?? antigravityBridge() ??
      (antigravity ? (id, title) => renameAntigravity(antigravity, id, title) : undefined),
    codex: bridges.codexRenameFn ?? (codex ? (id, title) => renameCodex(codex, id, title) : undefined),
    workbuddy: bridges.workbuddyRenameFn ??
      (workbuddy && lstatSync(path.join(workbuddy, 'workbuddy.db'), { throwIfNoEntry: false })
        ? (id, title) => renameWorkBuddy(workbuddy, id, title) : undefined),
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
  const native = nativeWriters(bridges);
  const results: Array<Omit<RenameRequest, 'nativeTitle'> & { isLocalAlias: boolean; error?: string }> = [];
  let nativeRenamed = 0, localAliased = 0, failed = 0;
  for (const { toolId, sessionId, nativeTitle, newTitle } of requests) {
    const rename = native[toolId];
    const isLocalAlias = !rename;
    const result = { toolId, sessionId, newTitle, isLocalAlias };
    try {
      if (!newTitle.trim()) throw new Error('Title cannot be empty');
      if (rename) await rename(sessionId, newTitle);
      const updatedAt = new Date().toISOString();
      ledger.upsertSessionAlias({ toolId, sessionId, nativeTitle, canonicalTitle: newTitle, isLocalAlias, updatedAt });
      ledger.recordLedger({
        id: randomUUID(), opType: 'rename', itemId: toolId + ':' + sessionId,
        sourcePath: nativeTitle, targetPath: newTitle, status: 'completed', createdAt: updatedAt,
      });
      if (isLocalAlias) localAliased++;
      else nativeRenamed++;
      results.push(result);
    } catch (error) {
      failed++;
      results.push({ ...result, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { nativeRenamed, localAliased, failed, results };
}
