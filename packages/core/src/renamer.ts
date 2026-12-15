import { randomUUID } from 'node:crypto';
import type { AgentBayLedger } from './ledger.js';
import type { SessionRecord, ToolId } from './types.js';

export interface RenameOptions {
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
}

function monthDay(updatedAt: string) {
  const parsed = new Date(updatedAt);
  const date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  return [date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('');
}

function inferType(title: string) {
  if (/修复|修正|报错|异常|错误|故障|崩溃|排错|排查|问题|\b(?:fix|bug|debug|error|crash|hotfix)\b/i.test(title)) return '修复';
  if (/研究|调研|分析|探索|对比|评估|调查|学习|原理|方案|如何|\b(?:research|analy[sz]e|analysis|investigate|explore|compare)\b/i.test(title)) return '研究';
  return '功能';
}

function cleanTopic(title: string) {
  return title
    .replace(/^(?:请|麻烦)?(?:帮我|给我)?(?:一下)?\s*/, '')
    .replace(/^(?:修复|修正|调研|分析|研究|探索|新增|添加|实现|开发|功能|\b(?:feat|fix|bug|research|add|implement)\b)(?:一下)?[\s:：-]*/i, '')
    .replace(/[|\s]+/g, ' ')
    .replace(/[。！？，,.!?]+$/, '')
    .trim() || '未命名会话';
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

export function previewTemplateRenames(sessions: SessionRecord[], options: RenameOptions = {}) {
  const template = options.template?.trim() || '{MMDD}|{type}|{topic}';
  const hasAntigravity = !!antigravityBridge();
  return sessions.map(({ toolId, sessionId, nativeTitle, canonicalTitle, updatedAt }) => {
    const override = options.overrides?.[toolId + ':' + sessionId] ?? options.overrides?.[sessionId];
    const title = canonicalTitle.trim() || nativeTitle.trim();
    const formatted = /^\d{4}\|([^|]+)\|(.+)$/.exec(title);
    const fields = {
      MMDD: monthDay(updatedAt),
      type: override?.type?.trim() || formatted?.[1] || inferType(title),
      topic: override?.topic?.trim() || formatted?.[2] || cleanTopic(title),
    };
    const proposedTitle = override?.customTitle?.trim() ||
      template.replace(/\{(MMDD|type|topic)\}/g, (_, key: keyof typeof fields) => fields[key]);
    return {
      toolId, sessionId, nativeTitle, currentCanonicalTitle: canonicalTitle, proposedTitle,
      willNativeRename: toolId === 'antigravity' && hasAntigravity,
    };
  });
}

export async function applyRenames(requests: RenameRequest[], ledger: AgentBayLedger, bridges: RenameBridges = {}) {
  const native: Partial<Record<ToolId, NativeRename>> = {
    antigravity: bridges.antigravityRenameFn ?? antigravityBridge(),
    codex: bridges.codexRenameFn,
  };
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
