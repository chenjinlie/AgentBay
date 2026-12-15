import { timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

export function matchesToken(value: unknown, expected: string): boolean {
  if (typeof value !== 'string' || !expected) return false;
  const a = Buffer.from(value);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function cookieToken(cookie?: string): string | undefined {
  const prefix = 'agentbay_token=';
  const pair = cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(prefix));
  if (!pair) return undefined;
  try {
    return decodeURIComponent(pair.slice(prefix.length));
  } catch {
    return undefined;
  }
}

export function createSecurityHook(options: { expectedToken: string; allowedPort?: number }) {
  return async function security(req: FastifyRequest, reply: FastifyReply) {
    const { host, origin, cookie } = req.headers;
    const match = /^(127\.0\.0\.1|localhost)(?::([1-9]\d{0,4}))?$/.exec(host ?? '');
    if (!match) return reply.code(403).send({ error: 'Forbidden host' });

    const port = match[2] ? Number(match[2]) : options.allowedPort ?? 80;
    if (port > 65535 || (options.allowedPort !== undefined && port !== options.allowedPort)) {
      return reply.code(403).send({ error: 'Forbidden port' });
    }
    if (origin !== undefined && origin !== 'http://' + host &&
        origin !== 'http://127.0.0.1:' + port && origin !== 'http://localhost:' + port) {
      return reply.code(403).send({ error: 'Forbidden origin' });
    }

    // Only the landing page may exchange a query token for a session cookie.
    if (req.method === 'GET' && req.url.split('?')[0] === '/') return;
    const supplied = req.headers['x-agentbay-token'] ?? cookieToken(cookie);
    if (!matchesToken(supplied, options.expectedToken)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
  };
}
