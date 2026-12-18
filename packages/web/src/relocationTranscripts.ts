import path from 'node:path';
import { createHash } from 'node:crypto';
import { lstat, open, readdir } from 'node:fs/promises';
import { rejectSymlinkOrJunction, type SessionRecord } from '@agentbay/core';

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const ARCHIVE_TOOLS = new Set(['antigravity', 'codex', 'workbuddy']);

const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const sessionHash = (session: SessionRecord) => sha256(session.toolId + ':' + session.sessionId);
function fail(message:string):never { throw new Error(message); }

async function directoryOrMissing(target: string, label: string) {
  const stat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    fail(label + '无法读取：' + error.message);
  });
  if (!stat) return false;
  if (stat.isSymbolicLink()) fail(label + '不允许链接或 junction：' + target);
  if (!stat.isDirectory()) fail(label + '不是目录：' + target);
  await rejectSymlinkOrJunction(target).catch(() => fail(label + '不允许链接或 junction：' + target));
  return true;
}

async function noLinks(target: string, label: string) {
  await rejectSymlinkOrJunction(target).catch(() => fail(label + '不允许链接或 junction：' + target));
}

async function verifyArchive(file: string, key: string, relative: string) {
  const handle = await open(file, 'r').catch(() => fail('无法读取封档，核对已中断：' + relative));
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n)
      fail('封档不是独立普通文件（nlink 必须为 1）：' + relative);
    if (before.size > BigInt(MAX_ARCHIVE_BYTES))
      fail('封档大小超过 64 MiB 限制：' + relative);
    const data = await handle.readFile();
    if (BigInt(data.length) !== before.size || data.length > MAX_ARCHIVE_BYTES)
      fail('封档大小在核对期间变化，扫描已中断：' + relative);

    await noLinks(file, '封档');
    const after = await lstat(file, { bigint: true }).catch(() =>
      fail('核对封档时条目消失或读取中断：' + relative));
    if (!after.isFile() || after.isSymbolicLink() || after.nlink !== 1n ||
        after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino ||
        after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs)
      fail('核对期间封档发生变化，扫描已中断：' + relative);

    const text = data.toString('utf8');
    const newline = text.indexOf('\n');
    if (newline < 0) fail('封档校验头格式无效，无法验证正文 SHA-256：' + relative);
    const header = /^<!-- AgentBay ([0-9a-f]{64}) ([0-9a-f]{64}) -->$/.exec(text.slice(0, newline));
    if (!header) fail('封档校验头格式无效，无法验证正文 SHA-256：' + relative);
    if (header[1] !== key) fail('封档头 key 与 sessionHash 不一致：' + relative);
    if (header[2] !== sha256(text.slice(newline + 1)))
      fail('封档正文 SHA-256 与封档头不一致，可能已手动修改：' + relative);
    return sha256(data);
  } catch (error) {
    if (error instanceof Error && /[\u3400-\u9fff]/.test(error.message)) throw error;
    return fail('读取或校验封档时中断：' + relative);
  } finally {
    await handle.close();
  }
}

export async function transcriptInventory(root: string, sessions: SessionRecord[]):
  Promise<{ relative: string; sha256: string }[]> {
  if (typeof root !== 'string' || !root.trim()) fail('归档根目录为空，无法核对对话记录');
  const base = path.resolve(root);
  if (!await directoryOrMissing(base, '归档根目录')) return [];
  const transcripts = path.join(base, '对话记录');
  if (!await directoryOrMissing(transcripts, '对话记录')) return [];

  const byTool = new Map<string, Map<string, string>>();
  for (const session of sessions) {
    if (!ARCHIVE_TOOLS.has(session.toolId)) continue;
    if (typeof session.sessionId !== 'string' || !session.sessionId)
      fail('会话清单包含无效会话，无法归属项目');
    const key = sessionHash(session);
    const short = key.slice(0, 20);
    let tool = byTool.get(session.toolId);
    if (!tool) {
      tool = new Map();
      byTool.set(session.toolId, tool);
    }
    if (tool.has(short)) fail('会话清单包含重复项或会话 key 冲突');
    tool.set(short, key);
  }

  const entries = await readdir(transcripts).catch(() =>
    fail('无法读取对话记录，核对已中断'));
  const seen = new Set<string>();
  const results: { relative: string; sha256: string }[] = [];

  for (const toolId of entries) {
    if (toolId.toLowerCase().endsWith('.recover')) fail('上次封档中断，请核对 .recover 文件');
    if (toolId.toLowerCase().endsWith('.tmp')) fail('上次封档中断，发现残留临时文件：' + toolId);
    const dir = path.join(transcripts, toolId);
    const dirStat = await lstat(dir).catch(() => fail('核对对话记录时条目变化或读取中断：' + toolId));
    if (dirStat.isSymbolicLink()) fail('对话记录文件夹不允许链接或 junction：' + toolId);
    if (!ARCHIVE_TOOLS.has(toolId)) fail('对话记录包含未知项：' + toolId);
    await noLinks(dir, '对话记录文件夹');
    if (!dirStat.isDirectory()) fail('对话记录包含未知项：' + toolId);

    const names = await readdir(dir).catch(() => fail('无法读取对话记录文件夹，核对已中断：' + toolId));
    const tool = byTool.get(toolId);
    for (const name of names) {
      const file = path.join(dir, name);
      const relative = path.relative(base, file).split(path.sep).join('/');
      const parts = relative.split('/');
      if (parts.length !== 3 || parts[0] !== '对话记录' || parts[1] !== toolId || parts[2] !== name)
        fail('封档路径不属于对话记录直接子目录：' + relative);
      if (name.toLowerCase().endsWith('.recover')) fail('上次封档中断，请核对 .recover 文件');
      if (name.toLowerCase().endsWith('.tmp')) fail('上次封档中断，发现残留临时文件：' + relative);

      const stat = await lstat(file).catch(() => fail('核对封档时条目变化或读取中断：' + relative));
      if (stat.isSymbolicLink()) fail('封档不允许链接或 junction：' + relative);
      if (!stat.isFile()) fail('对话记录包含未知项（仅允许直接封档文件）：' + relative);
      if (stat.nlink !== 1) fail('封档存在额外链接（nlink 必须为 1）：' + relative);
      if (stat.size > MAX_ARCHIVE_BYTES) fail('封档大小超过 64 MiB 限制：' + relative);
      if (!name.endsWith('.md'))
        fail('对话记录包含未知项（仅允许直接封档 Markdown）：' + relative);

      const short = name.slice(-23, -3);
      const beforeKey = name.slice(0, -23);
      if (!name.startsWith('对话-') || beforeKey.length < 4 || !beforeKey.endsWith('-') ||
          !/^[0-9a-f]{20}$/.test(short))
        fail('封档文件名 key 无效或属于未知项：' + relative);
      const key = tool?.get(short);
      if (!key) fail('封档无法归属项目或会话未知：' + relative);
      const sessionId = toolId + ':' + key;
      if (seen.has(sessionId)) fail('同一会话存在多份封档（重复）');
      seen.add(sessionId);

      const digest = await verifyArchive(file, key, relative);
      results.push({ relative: path.relative(base,file), sha256: digest });
    }
  }

  results.sort((left, right) =>
    left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0);
  return results;
}
