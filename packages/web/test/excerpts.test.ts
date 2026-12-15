import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { answerExcerpt, documentExcerpt } from '../dist/excerpts.js';

test('assistant excerpts exclude private reasoning, tool and user messages', async t => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-answer-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const file = path.join(root, 'demo.jsonl');
  const item = { toolId: 'workbuddy', path: file, displayPath: 'projects/project/demo.jsonl', category: 'artifacts' };
  const session = { toolId: 'workbuddy', sessionId: 'demo' };
  await writeFile(file, [
    { type: 'message', role: 'user', content: 'secret' },
    { type: 'message', role: 'assistant', content: [{ type: 'thinking', text: 'hidden' }, { type: 'output_text', text: 'public' }] },
    { type: 'message', role: 'assistant', phase: 'commentary', content: 'progress' },
    { type: 'function_call', role: 'assistant', content: 'tool' },
  ].map(row => JSON.stringify(row)).join('\n'));
  assert.equal(await answerExcerpt(session, [item], [root]), 'public');
  assert.equal(await answerExcerpt(session, [item], []), '');
  assert.equal(await answerExcerpt(session, [{ ...item, displayPath: 'projects/个人空间/demo.jsonl' }], [root]), '');
  await writeFile(file, JSON.stringify({ type: 'response_item', payload: { role: 'assistant', type: 'message',
    content: [{ type: 'output_text', text: 'x'.repeat(3000) }] } }));
  const codex = { ...session, toolId: 'codex' };
  assert.equal((await answerExcerpt(codex, [{ ...item, ...codex }], [root])).length, 2000);
  await writeFile(file, JSON.stringify({ type: 'PLANNER_RESPONSE', thinking: 'private', content: 'visible' }));
  const ag = { ...session, toolId: 'antigravity' };
  assert.equal(await answerExcerpt(ag, [{ ...item, ...ag, displayPath: 'brain/demo/logs/transcript.jsonl' }], [root]), 'visible');
});

test('document excerpts allow bounded plain text only', async t => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'agentbay-text-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const item = { path: path.join(root, 'report.md'), category: 'project_docs', toolId: 'workspace' };
  await writeFile(item.path, '文'.repeat(5000));
  assert.equal(await documentExcerpt(item, [root]), '文'.repeat(1500));
  assert.equal(await documentExcerpt({ ...item, riskTier: 'protected' }, [root]), '');
  assert.equal(await documentExcerpt({ ...item, displayPath: '保险箱/report.md' }, [root]), '');
  await writeFile(item.path, 'bin\x00ary');
  assert.equal(await documentExcerpt(item, [root]), '');
});
