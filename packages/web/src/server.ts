import path from 'node:path';
import { readFile } from 'node:fs/promises';
import {
  AgentBayLedger, archiveItems, assertSafeArchiveTargetDir, portablePath, createDryRunPlan, displayItem, executeTrashClean, scanAllTools, searchWorkspace,
  applyRenames, generateHandoffCard, previewTemplateRenames,
  type SessionRecord, type DryRunPlan, type ToolId,
} from '@agentbay/core';
import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { cookieToken, createSecurityHook, matchesToken } from './securityMiddleware.js';

interface ServerOptions {
  token?: string;
  port?: number;
  ledgerDbPath?: string;
  rulesDir?: string;
  homeDir?: string;
  rootOverrides?: Partial<Record<ToolId, string>>;
  allowedArchiveRoots?: string[];
  antigravityRenameFn?: (sessionId: string, title: string) => Promise<void>;
  codexRenameFn?: (sessionId: string, title: string) => Promise<void>;
  trashFn?: (paths: string[]) => Promise<void>;
}

function validBody(body: unknown, keys: string[]): body is Record<string, unknown> {
  return !!body && typeof body === 'object' && !Array.isArray(body) &&
    Object.keys(body).every(key => keys.includes(key)) &&
    (!('allowConfirmItems' in body) || typeof body.allowConfirmItems === 'boolean');
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

// The API addresses sessions by ID alone. Never choose between tools sharing an ID.
function indexSessions(sessions: SessionRecord[]) {
  const index = new Map<string, SessionRecord | undefined>();
  for (const session of sessions) {
    index.set(session.sessionId, index.has(session.sessionId) ? undefined : session);
  }
  return index;
}

function validOverrides(value: unknown, index: ReturnType<typeof indexSessions>):
    value is Record<string, { type?: string; topic?: string; customTitle?: string }> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([id, fields]) => index.get(id) &&
      validBody(fields, ['type', 'topic', 'customTitle']) &&
      Object.values(fields).every(field => typeof field === 'string'));
}

function asset(name: string) {
  return readFile(new URL('../src/assets/' + name, import.meta.url), 'utf8');
}

export function createServer(options: ServerOptions = {}) {
  const app = Fastify();
  const token = options.token ?? randomBytes(32).toString('hex');
  const port = options.port ?? 4318;
  if (!token) throw new Error('Token cannot be empty');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');

  function getPort(): number {
    const address = app.server.address();
    return address && typeof address === 'object' ? address.port : port;
  }

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: '资源不存在' }));
  app.setErrorHandler((error, _req, reply) => {
    const code = (error as { statusCode?: number }).statusCode;
    return reply.code(code && code >= 400 && code < 500 ? code : 500).send({ error: '请求处理失败' });
  });
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'self'");
  });

  app.addHook('onRequest', createSecurityHook({
    expectedToken: token,
    get allowedPort() { return getPort() || undefined; },
  }));

  app.get<{ Querystring: { token?: string } }>('/', async (req, reply) => {
    if (matchesToken(req.query.token, token)) {
      reply.header('Set-Cookie', 'agentbay_token=' + encodeURIComponent(token) +
        '; HttpOnly; SameSite=Strict; Path=/');
      return reply.redirect('/', 302);
    }
    reply.type('text/html; charset=utf-8');
    if (!matchesToken(cookieToken(req.headers.cookie), token)) {
      return reply.code(401).send('<!doctype html><meta charset="utf-8"><p>请使用终端中的登录链接访问。</p>');
    }
    return reply.send(await asset('index.html'));
  });

  app.get('/favicon.ico', async (_req, reply) => reply.code(204).send());
  app.get('/assets/app.js', async (_req, reply) =>
    reply.type('text/javascript; charset=utf-8').send(await asset('app.js')));
  app.get('/assets/styles.css', async (_req, reply) =>
    reply.type('text/css; charset=utf-8').send(await asset('styles.css')));

  app.get('/api/health', async () => ({ ok: true, service: 'agentbay-web', version: '0.1.0' }));

  let ledger: AgentBayLedger | undefined;
  let snapshot: Awaited<ReturnType<typeof scanAllTools>> | undefined;
  let pending: DryRunPlan | undefined;
  let busy = false;
  let trashedBytes = 0;
  app.addHook('onClose', async () => { ledger?.close(); });

  function overview() {
    return {
      projectCount: 0, reclaimableBytes: 0, pendingArchives: 0, unnamedSessions: 0,
      ...snapshot?.overview, archivedCount: ledger?.countArchives() ?? 0, trashedBytes, actualFreedBytes: 0,
    };
  }

  app.get('/api/overview', async () => overview());
  app.post('/api/scan', async (req, reply) => {
    if (req.body != null && !validBody(req.body, [])) return reply.code(400).send({ error: '无需扫描参数' });
    if (busy) return reply.code(409).send({ error: '操作进行中' });
    busy = true;
    pending = undefined;
    snapshot = undefined;
    try {
      ledger ??= new AgentBayLedger(options.ledgerDbPath);
      snapshot = await scanAllTools({
        homeDir: options.homeDir, rulesDir: options.rulesDir, rootOverrides: options.rootOverrides, ledger,
      });
      return {
        overview: overview(),
        archivedCount: ledger.countArchives(),
        projects: snapshot.projects.map(({ projectId, name, itemCount, sizeBytes, sessionCount, archiveTargetDir }) =>
          ({ projectId, name, itemCount, sizeBytes, sessionCount,
            archiveTargetDir: archiveTargetDir && portablePath(archiveTargetDir) })),
        unclaimed: snapshot.unclaimed.map(displayItem),
        ...searchWorkspace(snapshot, ''),
      };
    } finally {
      busy = false;
    }
  });

  app.get<{ Querystring: { q?: string } }>('/api/search', async (req, reply) => {
    const q = req.query.q ?? '';
    if (typeof q !== 'string') return reply.code(400).send({ error: '搜索参数无效' });
    return snapshot ? searchWorkspace(snapshot, q) : { items: [], sessions: [] };
  });

  function safeTarget(value: unknown) {
    if (typeof value !== 'string' || !value.trim() || !snapshot) return;
    try {
      const target = assertSafeArchiveTargetDir(value.trim(), options.allowedArchiveRoots);
      for (const root of snapshot.allowedRoots) {
        const rel = path.relative(root, target);
        if (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)) return;
      }
      return target;
    } catch {
      return;
    }
  }

  function findProject(id: unknown) {
    return snapshot?.projects.find(project => project.projectId === id) ??
      (id === 'unclaimed' && snapshot?.unclaimed.length ? {
        projectId: 'unclaimed', name: '待认领区', itemCount: snapshot.unclaimed.length,
        sessionCount: 0, sizeBytes: 0, archiveTargetDir: undefined,
      } : undefined);
  }

  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/target', async (req, reply) => {
    if (!snapshot || !ledger || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const project = findProject(req.params.projectId);
    if (!project) return reply.code(404).send({ error: '未找到项目' });
    const body = req.body;
    if (!validBody(body, ['name', 'archiveTargetDir']) ||
        (body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim()))) {
      return reply.code(400).send({ error: '项目参数无效' });
    }
    const archiveTargetDir = safeTarget(body.archiveTargetDir);
    if (!archiveTargetDir) return reply.code(400).send({ error: '请选择允许范围内、工具目录外的普通目录' });
    const name = body.name?.trim() ?? project.name;
    const { projectId } = project;
    const workspacePath = ledger.getProject(projectId)?.workspacePath;
    ledger.upsertProject({ projectId, name, workspacePath, archiveTargetDir });
    Object.assign(project, { name, archiveTargetDir });
    if (!snapshot.projects.includes(project)) snapshot.projects.push(project);
    return { projectId, name, archiveTargetDir: portablePath(archiveTargetDir) };
  });

  app.post('/api/archive', async (req, reply) => {
    if (!snapshot || !ledger || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const body = req.body;
    if (!validBody(body, ['itemIds', 'projectId', 'targetDir', 'onConflict', 'writeRedirectStub']) ||
        typeof body.projectId !== 'string' || !Array.isArray(body.itemIds) || !body.itemIds.length ||
        (body.onConflict !== undefined && body.onConflict !== 'version' && body.onConflict !== 'skip') ||
        (body.writeRedirectStub !== undefined && typeof body.writeRedirectStub !== 'boolean')) {
      return reply.code(400).send({ error: '归档参数无效' });
    }
    const project = findProject(body.projectId);
    if (!project || !body.itemIds.every(id => {
      const item = typeof id === 'string' && snapshot?.registry.getById(id);
      return item && (item.projectIds ?? [item.projectId ?? 'unclaimed'])
        .some(projectId => projectId === project.projectId || projectId === 'unclaimed');
    })) return reply.code(400).send({ error: '请使用当前项目的扫描条目' });
    const targetDir = safeTarget(body.targetDir === undefined ? project.archiveTargetDir : body.targetDir);
    if (!targetDir) return reply.code(400).send({ error: '请先设置有效归档目录' });
    busy = true;
    pending = undefined;
    try {
      const result = await archiveItems({
        projectId: project.projectId, itemIds: body.itemIds, targetDir,
        onConflict: body.onConflict ?? 'version', writeRedirectStub: body.writeRedirectStub ?? true,
      }, snapshot.registry, ledger, {
        allowedArchiveRoots: options.allowedArchiveRoots, allowedRoots: snapshot.allowedRoots,
      });
      const { archivedCount, skippedDedupeCount, skippedConflictCount, versionedCount, failedCount,
        manifestPath, handoffNoticeText } = result;
      return { archivedCount, skippedDedupeCount, skippedConflictCount, versionedCount, failedCount,
        manifestPath: result.entries.length ? portablePath(manifestPath) : undefined, handoffNoticeText };
    } finally {
      busy = false;
    }
  });

  app.get<{ Querystring: { projectId?: string } }>('/api/archives', async (req, reply) => {
    ledger ??= new AgentBayLedger(options.ledgerDbPath);
    const { projectId } = req.query;
    if (projectId === undefined) return { projectIds: ledger.listAuthorizedProjects() };
    if (typeof projectId !== 'string' || !projectId.trim()) return reply.code(400).send({ error: '项目无效' });
    return { archives: ledger.listProjectArchives(projectId).map(({ archivedPath, archivedAt, toolId, sha256 }) =>
      ({ archivedPath: portablePath(archivedPath), archivedAt, toolId, sha256 })) };
  });

  app.get('/api/ledger', async () => {
    ledger ??= new AgentBayLedger(options.ledgerDbPath);
    return { entries: ledger.listLedgerEntries(50).map(({ status, opType, sha256, createdAt }) =>
      ({ status, opType, sha256, createdAt })) };
  });

  app.post('/api/handoff', async (req, reply) => {
    if (!snapshot || !ledger || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const body = req.body;
    if (!validBody(body, ['sessionId', 'summary', 'decisions', 'todos']) ||
        typeof body.sessionId !== 'string' || !body.sessionId.trim() ||
        (body.summary !== undefined && typeof body.summary !== 'string') ||
        (body.decisions !== undefined && !stringList(body.decisions)) ||
        (body.todos !== undefined && !stringList(body.todos))) {
      return reply.code(400).send({ error: '交接参数无效' });
    }
    const session = indexSessions(snapshot.sessions).get(body.sessionId);
    if (!session) return reply.code(400).send({ error: '请选择唯一的已扫描会话' });
    const archivedEntries = ledger.listSessionArchives(session.toolId, session.sessionId);
    return generateHandoffCard({
      session, project: findProject(session.projectIds[0]), archivedEntries,
      summary: body.summary, decisions: body.decisions, todos: body.todos,
    });
  });

  app.post('/api/rename/preview', async (req, reply) => {
    if (!snapshot || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const body = req.body ?? {};
    const index = indexSessions(snapshot.sessions);
    if (!validBody(body, ['sessionIds', 'template', 'overrides']) ||
        (body.template !== undefined && typeof body.template !== 'string') ||
        (body.sessionIds !== undefined && (!stringList(body.sessionIds) ||
          !body.sessionIds.every(id => index.get(id)))) ||
        (body.overrides !== undefined && !validOverrides(body.overrides, index))) {
      return reply.code(400).send({ error: '改名预览参数无效' });
    }
    const selected = body.sessionIds && new Set(body.sessionIds);
    const sessions = snapshot.sessions.filter(s => !selected || selected.has(s.sessionId));
    return previewTemplateRenames(sessions, { template: body.template, overrides: body.overrides })
      .map(row => ({
        ...row,
        willNativeRename: row.willNativeRename ||
          (row.toolId === 'codex' && !!options.codexRenameFn) ||
          (row.toolId === 'antigravity' && !!options.antigravityRenameFn),
      }));
  });

  app.post('/api/rename/apply', async (req, reply) => {
    if (!snapshot || !ledger || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const body = req.body;
    if (!validBody(body, ['items']) || !Array.isArray(body.items) || !body.items.length) {
      return reply.code(400).send({ error: '改名参数无效' });
    }
    const index = indexSessions(snapshot.sessions);
    const requests = [];
    const seen = new Set<string>();
    for (const item of body.items) {
      if (!validBody(item, ['sessionId', 'newTitle']) || typeof item.sessionId !== 'string' ||
          typeof item.newTitle !== 'string' || !item.newTitle.trim() || seen.has(item.sessionId)) {
        return reply.code(400).send({ error: '改名条目无效或重复' });
      }
      const session = index.get(item.sessionId);
      if (!session) return reply.code(400).send({ error: '请选择唯一的已扫描会话' });
      const { sessionId, toolId, nativeTitle } = session;
      seen.add(sessionId);
      requests.push({ sessionId, toolId, nativeTitle, newTitle: item.newTitle.trim() });
    }
    busy = true;
    try {
      const result = await applyRenames(requests, ledger, {
        antigravityRenameFn: options.antigravityRenameFn, codexRenameFn: options.codexRenameFn,
      });
      for (const row of result.results) {
        const session = index.get(row.sessionId);
        if (!session || row.error !== undefined) continue;
        session.canonicalTitle = row.newTitle;
        session.isLocalAlias = row.isLocalAlias;
      }
      snapshot.overview.unnamedSessions = snapshot.sessions.filter(s => !s.nativeTitle && !s.isLocalAlias && s.canonicalTitle === s.sessionId).length;
      return { ...result, results: result.results.map(row =>
        row.error === undefined ? row : { ...row, error: '改名失败' }) };
    } finally {
      busy = false;
    }
  });

  app.post('/api/dry-run', async (req, reply) => {
    if (!snapshot || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const body = req.body;
    if (!validBody(body, ['itemIds', 'allowConfirmItems']) || !Array.isArray(body.itemIds) ||
        !body.itemIds.length || !body.itemIds.every(id => typeof id === 'string' && snapshot?.registry.getById(id))) {
      return reply.code(400).send({ error: '请使用当前扫描中的条目' });
    }
    pending = createDryRunPlan(snapshot.registry, body.itemIds, { allowConfirmItems: body.allowConfirmItems === true });
    return pending;
  });

  app.post('/api/clean', async (req, reply) => {
    const body = req.body;
    if (!validBody(body, ['planId', 'allowConfirmItems']) || typeof body.planId !== 'string') {
      return reply.code(400).send({ error: '预演参数无效' });
    }
    if (busy || !snapshot || !ledger || !pending || pending.planId !== body.planId) {
      return reply.code(409).send({ error: '请重新预演' });
    }
    const plan = pending;
    pending = undefined;
    busy = true;
    try {
      const result = await executeTrashClean(plan, snapshot.registry, ledger, {
        allowedRoots: snapshot.allowedRoots, trashFn: options.trashFn,
        allowConfirmItems: body.allowConfirmItems === true,
      });
      trashedBytes += result.trashedBytes;
      if (result.trashedCount) {
        // A refresh failure must not hide the completed operation or permit stale IDs.
        snapshot = await scanAllTools({
          homeDir: options.homeDir, rulesDir: options.rulesDir, rootOverrides: options.rootOverrides, ledger,
        }).catch(() => undefined);
      }
      return result;
    } finally {
      busy = false;
    }
  });

  return { app, token, getPort };
}
