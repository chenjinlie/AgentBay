import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { assertPathWithinAllowedRoots, classifyProjectOutput, rejectSymlinkOrJunction,
  type ScanItem, type SessionRecord } from '@agentbay/core';

const privatePath = /个人空间|保险箱|(?:^|[\\/])(?:vault|\.vault|\.ssh|\.gnupg|\.aws)(?:[\\/]|$)/i;

async function sample(item: ScanItem, roots: string[], tail: boolean): Promise<string> {
  if (item.isDirectoryGroup || item.riskTier === 'protected' || privatePath.test(item.path) ||
      privatePath.test(item.displayPath ?? '')) return '';
  try {
    const file = assertPathWithinAllowedRoots(item.path, roots);
    if (privatePath.test(file)) return '';
    await rejectSymlinkOrJunction(file);
    const before = await lstat(file);
    if (!before.isFile() || before.nlink !== 1) return '';
    const handle = await open(file, 'r');
    try {
      const stat = await handle.stat();
      if (stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== 1) return '';
      const buffer = Buffer.alloc(Math.min(stat.size, tail ? 256 * 1024 : 8192));
      const start = tail ? stat.size - buffer.length : 0;
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const data = buffer.subarray(0, bytesRead);
      if (data.includes(0)) return '';
      const offset = start ? data.indexOf(10) + 1 : 0;
      if (start && !offset) return '';
      return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(offset), {
        stream: !tail && stat.size > bytesRead,
      });
    } finally { await handle.close(); }
  } catch { return ''; }
}

export function publicAnswer(line: string, tool: SessionRecord['toolId']): string {
  try {
    const row = JSON.parse(line);
    if (!['message', 'response_item', 'event_msg', 'PLANNER_RESPONSE', undefined].includes(row.type)) return '';
    const msg = row.payload ?? row;
    if (msg.phase && msg.phase !== 'final_answer') return '';
    if (msg.channel && msg.channel !== 'final') return '';
    if (msg.role && msg.role !== 'assistant') return '';
    const agent = tool === 'codex' && msg.type === 'agent_message';
    const planner = tool === 'antigravity' && msg.type === 'PLANNER_RESPONSE';
    if (!agent && !planner && (msg.role !== 'assistant' || (msg.type && msg.type !== 'message'))) return '';
    const content = agent ? msg.message : msg.content;
    const text = typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter(p => ['text', 'output_text'].includes(p?.type) && typeof p.text === 'string')
        .map(p => p.text).join('\n') : '';
    return /<\/?(?:think|thinking|reasoning|analysis|tool_call)\b/i.test(text) ? '' : text.trim();
  } catch { return ''; }
}

export async function answerExcerpt(session: SessionRecord, items: ScanItem[], roots: string[]): Promise<string> {
  if (session.isSubagent || !session.sessionId || session.toolId === 'workspace') return '';
  const answers = new Set<string>();
  let reads = 0;
  for (const item of items) {
    if (item.toolId !== session.toolId || item.isWorkspaceFile || item.isDirectoryGroup ||
        (item.sessionId && item.sessionId !== session.sessionId)) continue;
    const rel = (item.displayPath || item.path).replaceAll('\\', '/');
    const indexed = item.toolId === 'workbuddy' && /(?:^|\/)projects\/[^/]+\/[^/]+\.jsonl$/i.test(rel)
      && path.posix.basename(rel) === session.sessionId + '.jsonl';
    if (!indexed && (item.sessionId !== session.sessionId ||
        !(item.toolId === 'antigravity' ? /\/transcript\.jsonl$/i : /\.jsonl$/i).test(rel))) continue;
    if (++reads > 3) break;
    const lines = (await sample(item, roots, true)).split('\n');
    for (let i = lines.length - 1; i >= 0 && answers.size < 3; i--) {
      const answer = publicAnswer(lines[i], session.toolId);
      if (answer) answers.add(answer);
    }
    if (answers.size) break;
  }
  return [...answers].reverse().join('\n').slice(-2000);
}

export async function documentExcerpt(item: ScanItem, roots: string[]): Promise<string> {
  if (!/\.(?:txt|md|markdown|csv)$/i.test(item.path) ||
      !['output', 'review'].includes(classifyProjectOutput(item).kind)) return '';
  const text = await sample(item, roots, false);
  return /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text) ? '' : text.trim().slice(0, 1500);
}
