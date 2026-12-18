import path from 'node:path';
import { portablePath } from './manifest.js';
import type { ArchiveManifestEntry, HandoffCard, ProjectMapping, SessionRecord } from './types.js';

interface HandoffInput {
  originals?: HandoffCard['originals'];
  unavailableArchives?: string[];
  session: SessionRecord;
  project?: ProjectMapping;
  archivedEntries: ArchiveManifestEntry[];
  summary?: string;
  decisions?: string[];
  todos?: string[];
}

// For destinations outside the home directory, use the archive-relative name
// and project ID for MCP lookup without exposing a machine-specific root.
function handoffPath(file: string) {
  if (!path.isAbsolute(file) && !path.win32.isAbsolute(file)) return file;
  const display = portablePath(file);
  return display.startsWith('~/') ? display : path.win32.basename(file);
}

export function generateHandoffCard(input: HandoffInput) {
  const { session, project, archivedEntries } = input;
  const projectIds = [...new Set([
    ...(project ? [project.projectId] : []), ...session.projectIds,
    ...archivedEntries.map(entry => entry.projectId),
  ])];
  const clean = (lines: string[] = []) => lines.map(line => line.trim()).filter(Boolean);
  const card: HandoffCard = {
    ...(input.originals && { originals: input.originals }),
    ...(input.unavailableArchives && { unavailableArchives: input.unavailableArchives }),
    sessionId: session.sessionId,
    toolId: session.toolId,
    title: session.canonicalTitle || session.nativeTitle || session.sessionId,
    projectIds,
    project: project && { projectId: project.projectId, name: project.name },
    summary: input.summary?.trim() ?? '',
    decisions: clean(input.decisions),
    todos: clean(input.todos),
    archivedFiles: archivedEntries.map(entry => ({
      name: path.win32.basename(entry.originalPath),
      archivedPath: handoffPath(entry.archivedPath),
    })),
  };
  const projectLabel = projectIds.map(id => project?.projectId === id ? project.name + ' (' + id + ')' : id);
  const section = (title: string, lines: string[]) => lines.length
    ? [title, ...lines.map(line => '- ' + line)] : [];
  const markdown = [
    '请继续处理「' + card.title + '」。',
    '会话：' + card.toolId + ' / ' + card.sessionId,
    '项目：' + (projectLabel.join('、') || '未归属'),
    ...(card.summary ? ['摘要：' + card.summary] : []),
    ...section('核心结论', card.decisions),
    ...section('未完待办', card.todos),
    ...(card.originals?.length === 0 ? ['本次扫描未找到可关联的原件。'] : []),
    ...section('原件位置（相对来源目录）', (card.originals ?? []).map(file =>
      (file.state === 'missing' ? '原件缺失 · ' : file.state === 'unavailable' ? '无法核验 · ' : '') + file.location)),
    ...section('归档缺失或校验失败，请勿引用', card.unavailableArchives ?? []),
    ...section('已归档文件', card.archivedFiles.map(file => file.name === file.archivedPath ? file.name : file.name + ' → ' + file.archivedPath)),
    '请直接引用归档路径，或用 AgentBay MCP 的 lookup_archived_file 按项目 ID 和文件名查询。',
  ].join('\n');
  return { card, markdown };
}
