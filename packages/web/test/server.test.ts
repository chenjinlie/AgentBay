import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from '../dist/server.js';

const host = '127.0.0.1:4318';
const token = 'test-token';
const headers = { host, 'x-agentbay-token': token };

test('rejects invalid credentials, hosts and origins', async t => {
  const { app } = createServer({ token });
  t.after(() => app.close());
  const url = '/api/health';
  for (const request of [
    { url, headers: { host } },
    { url, headers: { host, 'x-agentbay-token': 'bad-token!' } },
    { url: url + '?token=' + token, headers: { host } },
  ]) {
    assert.equal((await app.inject(request)).statusCode, 401);
  }
  for (const invalid of [
    { host: 'evil.com' }, { host: 'localhost:4319' },
    { origin: 'http://evil.com' }, { origin: 'http://localhost:4319' },
  ]) {
    const res = await app.inject({ url, headers: { ...headers, ...invalid } });
    assert.equal(res.statusCode, 403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }
});

test('authenticated API responses', async t => {
  const { app } = createServer({ token });
  t.after(() => app.close());
  const health = await app.inject({ url: '/api/health', headers });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { ok: true, service: 'agentbay-web', version: '0.1.0' });
  const overview = await app.inject({ url: '/api/overview', headers });
  assert.equal(overview.statusCode, 200);
  assert.deepEqual(overview.json(), {
    projectCount: 0, reclaimableBytes: 0, pendingArchives: 0, unnamedSessions: 0,
  });
});

test('landing page exchanges token and strips query', async t => {
  const { app } = createServer({ token });
  t.after(() => app.close());
  assert.equal((await app.inject({ url: '/', headers: { host } })).statusCode, 401);
  const login = await app.inject({ url: '/?token=' + token, headers: { host } });
  assert.equal(login.statusCode, 302);
  assert.equal(login.headers.location, '/');
  const cookie = 'agentbay_token=' + token;
  assert.equal(login.headers['set-cookie'], cookie + '; HttpOnly; SameSite=Strict; Path=/');
  const session = { host, cookie: 'other=1; ' + cookie, origin: 'http://' + host };
  const page = await app.inject({ url: '/', headers: session });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /AgentBay M0 安全底座就绪/);
  assert.equal(page.headers['content-security-policy'], "default-src 'self'");
  assert.equal((await app.inject({ url: '/api/health', headers: session })).statusCode, 200);
});
