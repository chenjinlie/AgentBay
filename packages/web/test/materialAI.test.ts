import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeMaterials } from '../dist/materialAI.js';

const model = { url: new URL('https://invalid.test'), model: 'fixture' };

test('material analysis redacts metadata, ignores private paths and requires evidence for stale claims', async t => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-materials-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const items = ['报告.md', '附件.pdf', 'hidden.txt', 'secret.txt'].map((name, i) => ({
    path: path.join(root, name), itemId: 'private-id-' + i, toolId: 'workspace', category: 'project_docs',
    displayPath: i === 2 ? '个人空间/' + name : name, riskTier: i === 3 ? 'protected' : 'history',
  }));
  await Promise.all(items.map((item, i) => writeFile(item.path, i ? 'do-not-send' : '历史版本 token=abcdef a@b.com')));
  const row = { decision: 'keep', category: '会议纪要', origin: '来源不明', freshness: '历史版本', value: '项目溯源', reason: '版本记录', evidence: '历史版本' };
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: JSON.stringify({ results: [{ ...row, id: 2 }, { ...row, id: 1 }] }) } }],
  }));
  const result = await analyzeMaterials(items, [root], model);
  const body = mock.mock.calls[0].arguments[1].body;
  assert.doesNotMatch(body, /agentbay-materials-|do-not-send|private-id|hidden\.txt|secret\.txt|abcdef|a@b\.com/);
  assert.equal(result[0].decision, 'keep');
  assert.equal(result[1].decision, 'review');
  assert.equal(result[0].category, '会议纪要');
  assert.match(result[0].reason, /原文“历史版本”/);
  assert.equal(result[0].freshness, '历史版本');
  assert.equal(result[1].freshness, '时效待核');
  assert.match(result[1].reason, /元数据/);
  assert.ok(result[2].error && result[3].error);
  mock.mock.mockImplementation(async () => { throw new Error('private diagnostic'); });
  const failed = await analyzeMaterials(items, [root], model);
  assert.ok(failed.every(r => r.error));
  assert.doesNotMatch(JSON.stringify(failed), /private diagnostic/);
  await assert.rejects(analyzeMaterials(Array(21).fill(items[0]), [root], model));
  await analyzeMaterials(items, [], model);
  assert.equal(mock.mock.calls.length, 2);
});
