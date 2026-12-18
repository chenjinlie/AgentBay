import path from 'node:path';
import type { ProjectMapping, ScanItem, SessionRecord } from './types.js';

interface Workspace {
  projects: ProjectMapping[];
  sessions: SessionRecord[];
  items: ScanItem[];
}

function redact(value: string): string {
  return value.replace(/(?:file:\/\/|[a-z]:[\\/]|[\\/]{2}|(?<!\S)\/).*$/gim, '[路径已隐藏]');
}

export function displayItem(item: ScanItem) {
  const { path: source, displayPath, scanIdentity, ...fields } = item;
  const relative = displayPath?.replaceAll('\\', '/');
  return {
    ...fields,
    displayPath: relative && !path.posix.isAbsolute(relative) && !path.win32.isAbsolute(relative) &&
      !relative.split('/').includes('..') ? relative : path.win32.basename(source),
  };
}

export function searchWorkspace(snapshot: Workspace, query: string) {
  const needle = query.trim().replaceAll('\\', '/').toLowerCase();
  const matches = (...values: string[]) => values.some(value => value.toLowerCase().includes(needle));
  const projects = new Set(snapshot.projects.filter(p => matches(p.name)).map(p => p.projectId));
  const sessions = snapshot.sessions.map(session => ({
    ...session,
    canonicalTitle: redact(session.canonicalTitle),
    nativeTitle: redact(session.nativeTitle),
    ...(session.suggestedTopic ? { suggestedTopic: redact(session.suggestedTopic) } : {}),
  })).filter(s => matches(s.toolId, s.canonicalTitle, s.nativeTitle, s.sessionId) ||
    s.projectIds.some(id => projects.has(id)));
  const keys = new Set(sessions.map(s => s.toolId + ':' + s.sessionId));
  const items = snapshot.items.map(displayItem).filter(item =>
    matches(item.toolId, item.displayPath, item.category, item.riskTier) ||
    (item.projectIds ?? [item.projectId ?? 'unclaimed']).some(id => projects.has(id)) ||
    (item.sessionId && keys.has(item.toolId + ':' + item.sessionId)));
  return { sessions, items };
}
