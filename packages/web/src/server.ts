import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { cookieToken, createSecurityHook, matchesToken } from './securityMiddleware.js';

export function createServer(options: { token?: string; port?: number; ledgerDbPath?: string } = {}) {
  const app = Fastify();
  const token = options.token ?? randomBytes(32).toString('hex');
  const port = options.port ?? 4318;
  if (!token) throw new Error('Token cannot be empty');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');

  function getPort(): number {
    const address = app.server.address();
    return address && typeof address === 'object' ? address.port : port;
  }

  app.addHook('onRequest', createSecurityHook({
    expectedToken: token,
    get allowedPort() { return getPort() || undefined; },
  }));

  app.get<{ Querystring: { token?: string } }>('/', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
      .header('Referrer-Policy', 'no-referrer')
      .header('Content-Security-Policy', "default-src 'self'");
    if (matchesToken(req.query.token, token)) {
      reply.header('Set-Cookie', 'agentbay_token=' + encodeURIComponent(token) +
        '; HttpOnly; SameSite=Strict; Path=/');
      return reply.redirect('/', 302);
    }
    reply.type('text/html; charset=utf-8');
    if (!matchesToken(cookieToken(req.headers.cookie), token)) {
      return reply.code(401).send('<!doctype html><meta charset="utf-8"><p>请使用终端中的登录链接访问。</p>');
    }
    return reply.send('<!doctype html><meta charset="utf-8"><title>AgentBay</title><h1>AgentBay M0 安全底座就绪</h1>');
  });

  app.get('/api/health', async () => ({ ok: true, service: 'agentbay-web', version: '0.1.0' }));
  app.get('/api/overview', async () => ({
    projectCount: 0, reclaimableBytes: 0, pendingArchives: 0, unnamedSessions: 0,
  }));
  return { app, token, getPort };
}
