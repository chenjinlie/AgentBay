import { readFile } from 'node:fs/promises';
import {
  AgentBayLedger, createDryRunPlan, displayItem, executeTrashClean, scanAllTools, searchWorkspace,
  type DryRunPlan, type ToolId,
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
  trashFn?: (paths: string[]) => Promise<void>;
}

function validBody(body: unknown, keys: string[]): body is Record<string, unknown> {
  return !!body && typeof body === 'object' && !Array.isArray(body) &&
    Object.keys(body).every(key => keys.includes(key)) &&
    (!('allowConfirmItems' in body) || typeof body.allowConfirmItems === 'boolean');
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
      ...snapshot?.overview, trashedBytes, actualFreedBytes: 0,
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
        projects: snapshot.projects.map(({ projectId, name, itemCount, sizeBytes, sessionCount }) =>
          ({ projectId, name, itemCount, sizeBytes, sessionCount })),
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
