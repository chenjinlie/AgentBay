import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createServer } from '../dist/server.js';

const key = 'fixture-key-not-for-display';
const draft = { baseUrl: 'https://models.example/v1', titleModel: 'short', archiveModel: 'long', key: '', clearKey: false };

async function fixture(t: TestContext) {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-settings-'));
  const token = 'test-token';
  const headers = { host: '127.0.0.1:4318', 'x-agentbay-token': token };
  const start = () => createServer({ homeDir, token, ledgerDbPath: ':memory:' }).app;
  let app = start();
  t.after(async () => {
    await app.close();
    await rm(homeDir, { recursive: true, force: true });
  });
  const calls: { url: string; authorization: string | null; model?: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL | string, init: RequestInit) => {
    const model = init.body ? JSON.parse(String(init.body)).model : undefined;
    calls.push({ url: String(url), authorization: new Headers(init.headers).get('authorization'), model });
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'short' }, { id: 'long' }] });
    const content = JSON.stringify({ type: 'test', topic: 'fixture', decision: 'keep', reason: 'fixture' });
    return Response.json({ choices: [{ message: { content } }] });
  });
  async function api(route: string, payload?: Record<string, unknown>, expected = 200) {
    const res = await app.inject({ url: '/api/ai' + route, method: payload ? 'POST' : 'GET', headers, payload });
    assert.equal(res.body.includes(key), false);
    assert.equal(res.statusCode, expected, res.body);
    return res.json();
  }
  return { api, calls, file: path.join(homeDir, '.agentbay', 'ai-settings.json'),
    restart: async () => { await app.close(); app = start(); } };
}

test('AI discovery and test use draft settings without changing the active models', async t => {
  const { api, calls } = await fixture(t);
  const before = await api('/settings');
  for (const baseUrl of ['http://remote.example/v1', 'https://user:pass@remote.example/v1', 'not a URL']) {
    await api('/models', { ...draft, baseUrl }, 400);
  }
  assert.equal(calls.length, 0);
  const list = await api('/models', { ...draft, key, titleModel: '', archiveModel: '' });
  assert.deepEqual(list.models.sort(), ['long', 'short']);
  assert.equal(calls[0].url, draft.baseUrl + '/models');
  assert.equal((await api('/test', { ...draft, key })).ok, true);
  assert.deepEqual(calls.slice(1).map(c => c.model).sort(), ['long', 'short']);
  assert.ok(calls.every(c => c.authorization === 'Bearer ' + key));
  assert.deepEqual(await api('/settings'), before);
});

test('AI model changes apply immediately and an empty archive model follows the title model', async t => {
  const { api, calls, restart } = await fixture(t);
  await api('/settings', { ...draft, clearKey: true });
  const current = await api('?task=archive');
  assert.equal(current.model, 'long');
  assert.equal((await api('?task=title')).model, 'short');
  await api('/settings', { ...draft, archiveModel: '' });
  assert.equal((await api('?task=archive')).model, 'short');
  assert.notEqual((await api('?task=archive')).revision, current.revision);
  await restart();
  assert.equal((await api('/settings')).source, 'file');
  assert.equal((await api('?task=archive')).model, 'short');
  assert.deepEqual(calls, []);
});

test('saved AI key is encrypted, bound to its endpoint and removable', { skip: process.platform !== 'win32' }, async t => {
  const { api, file, calls, restart } = await fixture(t);
  const saved = await api('/settings', { ...draft, key });
  assert.equal(saved.hasKey, true);
  assert.equal((await readFile(file, 'utf8')).includes(key), false);
  await restart();
  assert.equal((await api('/settings')).hasKey, true);
  await api('/models', draft);
  assert.equal(calls.at(-1)?.authorization, 'Bearer ' + key);
  await api('/models', { ...draft, baseUrl: 'https://other.example/v1' });
  assert.equal(calls.at(-1)?.authorization, null);
  await api('/settings', { ...draft, clearKey: true });
  await restart();
  assert.equal((await api('/settings')).hasKey, false);
  await api('/models', draft);
  assert.equal(calls.at(-1)?.authorization, null);
});
