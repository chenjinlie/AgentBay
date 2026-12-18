import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeConversations } from '../dist/conversationAI.js';

test('conversation advice uses only redacted public answers and gates removal on explicit evidence', async t => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-advice-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const texts = ['只是测试消息。', '方案已完成。测试消息', 'token=private-secret', '敏感', '锁定', '已有产出', '具备参考价值'];
  const sessions = texts.map((_,i) => ({
    toolId:'codex',sessionId:'internal-id-'+i, locked:i===4, canonicalTitle: 'private-title',
  }));
  const items = sessions.map((s,i) => ({ ...s, category:'sessions', path:path.join(root,i+'.jsonl'),
    displayPath:i===3 ? '个人空间/3.jsonl' : i+'.jsonl' }));
  await Promise.all(items.map((item,i) => writeFile(item.path, [
    JSON.stringify({role:'user',content:'private-question'}),
    JSON.stringify({role:'assistant',content:texts[i]}),
  ].join('\n'))));
  items.push({ ...items[5], category:'artifacts',path:path.join(root,'result.pdf') });
  const mock = t.mock.method(globalThis,'fetch',async () => Response.json({
    choices:[{message:{content:JSON.stringify({results:[1,2,3,4,5,6,7].map(id => ({
      id,decision:id===7?'keep':'remove',reason:'mock',evidence:'测试消息',
    }))})}}],
  }));
  const config = {url:new URL('https://invalid.test'),model:'test'};
  const result = await analyzeConversations(sessions,items,[root],config);
  assert.deepEqual(result.map(r=>r.decision),['remove','review','review','review','review','keep','keep']);
  assert.equal(mock.mock.calls.length,1);
  assert.doesNotMatch(mock.mock.calls[0].arguments[1].body,/internal-id|private-|敏感|锁定|已有产出/);
  const unavailable = await analyzeConversations(sessions,items,[],config);
  assert.ok(!unavailable.some(r=>r.decision==='remove'));
  assert.equal(mock.mock.calls.length,1);
  mock.mock.mockImplementation(async () => { throw Error('credential error'); });
  const failed = await analyzeConversations(sessions,items,[root],config);
  assert.ok(failed[0].error && failed[0].decision==='review');
  assert.doesNotMatch(JSON.stringify(failed),/credential error/);
  await assert.rejects(analyzeConversations(Array(13).fill(sessions[0]),items,[root],config));
});
