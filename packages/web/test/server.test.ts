import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../dist/server.js';

const host = '127.0.0.1:4318';
const token = 'test-token';
const headers = { host, 'x-agentbay-token': token };

test('rejects invalid credentials, hosts and origins', async t => {
  const { app } = createServer({ token, ledgerDbPath: ':memory:' });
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
  const { app } = createServer({ token, ledgerDbPath: ':memory:' });
  t.after(() => app.close());
  const health = await app.inject({ url: '/api/health', headers });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { ok: true, service: 'agentbay-web', version: '0.1.0' });
  const overview = await app.inject({ url: '/api/overview', headers });
  assert.equal(overview.statusCode, 200);
  assert.deepEqual(overview.json(), {
    projectCount: 0, reclaimableBytes: 0, pendingArchives: 0, unnamedSessions: 0,
    trashedBytes: 0, actualFreedBytes: 0,
  });
});

test('landing page exchanges token and strips query', async t => {
  const { app } = createServer({ token, ledgerDbPath: ':memory:' });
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
  assert.match(page.body, /AgentBay/);
  assert.match(page.body, /\/assets\/app\.js/);
  const script = await app.inject({ url: '/assets/app.js', headers: session });
  assert.equal(script.statusCode, 200);
  assert.match(String(script.headers['content-type']), /javascript/);
  const css = await app.inject({ url: '/assets/styles.css', headers: session });
  assert.equal(css.statusCode, 200);
  assert.match(String(css.headers['content-type']), /text\/css/);
  for (const response of [page, script, css]) {
    assert.equal(response.headers['content-security-policy'], "default-src 'self'");
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
  }
  assert.equal((await app.inject({ url: '/api/health', headers: session })).statusCode, 200);
});

test('authenticated scan, search, preview and cleanup use server-side IDs', async t => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-web-'));
  const rulesDir = path.join(homeDir, 'rules');
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  await mkdir(rulesDir);
  const rootOverrides: Record<string, string> = {};
  for (const toolId of ['antigravity', 'codex', 'workbuddy']) {
    const root = path.join(homeDir, toolId);
    rootOverrides[toolId] = root;
    await mkdir(path.join(root, 'cache'), { recursive: true });
    await writeFile(path.join(rulesDir, toolId + '.json'), JSON.stringify({
      toolId, displayName: toolId, roots: [root], lockPatterns: [],
      rules: [
        { pattern: 'cache/**', riskTier: 'safe', category: 'cache', description: 'Cache' },
        { pattern: 'cache/private', riskTier: 'protected', category: 'secret', description: 'Private' },
      ],
    }));
  }
  const source = path.join(rootOverrides.codex, 'cache', 'preview.bin');
  await writeFile(source, '12345');
  await writeFile(path.join(rootOverrides.antigravity, 'cache', 'private'), 'secret');
  await mkdir(path.join(rootOverrides.workbuddy, 'projects'));
  await writeFile(path.join(rootOverrides.workbuddy, 'projects', 'busy'), 'active');
  await writeFile(path.join(rootOverrides.workbuddy, 'workbuddy.db-wal'), 'wal');
  const trashed: string[] = [];
  const { app } = createServer({
    token, ledgerDbPath: ':memory:', homeDir, rulesDir, rootOverrides,
    trashFn: async paths => { trashed.push(...paths); },
  });
  t.after(() => app.close());

  const post = async (url: string, payload: Record<string, unknown>) => {
    const response = await app.inject({ method: 'POST', url, headers, payload });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const scan = await post('/api/scan', {});
  assert.equal(scan.overview.reclaimableBytes, 5);
  const search = await app.inject({ url: '/api/search?q=preview', headers });
  assert.equal(search.statusCode, 200);
  const { items } = search.json();
  assert.equal(items.length, 1);
  assert.equal(items[0].path, undefined);
  assert.match(items[0].displayPath, /preview\.bin$/);
  assert.ok(!JSON.stringify(scan).includes(JSON.stringify(homeDir).slice(1, -1)));
  const protectedItem = scan.items.find((item: { riskTier: string }) => item.riskTier === 'protected');
  const lockedItem = scan.items.find((item: { displayPath: string }) => item.displayPath === 'projects/busy');
  assert.equal(lockedItem.locked, true);
  const itemIds = [items[0].itemId, protectedItem.itemId, lockedItem.itemId];
  const forged = await app.inject({
    method: 'POST', url: '/api/dry-run', headers, payload: { itemIds: [source] },
  });
  assert.equal(forged.statusCode, 400);
  const plan = await post('/api/dry-run', { itemIds });
  assert.deepEqual(plan.items.map((item: { action: string }) => item.action), ['trash_clean', 'reject', 'skip']);
  assert.deepEqual(trashed, []);
  const result = await post('/api/clean', { planId: plan.planId });
  const replay = await app.inject({
    method: 'POST', url: '/api/clean', headers, payload: { planId: plan.planId },
  });
  assert.equal(replay.statusCode, 409);
  assert.deepEqual(trashed, [source]);
  assert.equal(result.skippedCount, 2);
  assert.equal((await app.inject({ url: '/api/overview', headers })).json().trashedBytes, 5);
  assert.equal(result.trashedBytes, 5);
  assert.equal(result.actualFreedBytes, 0);
});
