import test from 'node:test';
import assert from 'node:assert/strict';
import { diffText, type TextDiffEntry } from '../src/textDiff.ts';

function leftText(entries: TextDiffEntry[]) {
  return entries.filter(e => e.type === 'same' || e.type === 'remove').map(e => e.text).join('\n');
}
function rightText(entries: TextDiffEntry[]) {
  return entries.filter(e => e.type === 'same' || e.type === 'add').map(e => e.text).join('\n');
}

test('diffText normalizes CRLF and CR to the same LF line comparison', () => {
  const lf = diffText('第一行\n第二行\n第三行', '第一行\n已修改\n第三行');
  assert.deepEqual(diffText('第一行\r\n第二行\r\n第三行', '第一行\n已修改\n第三行'), lf);
  assert.deepEqual(diffText('第一行\r第二行\r第三行', '第一行\n已修改\n第三行'), lf);
  assert.deepEqual(lf, [
    { type: 'same', text: '第一行', left: 1, right: 1 },
    { type: 'remove', text: '第二行', left: 2 },
    { type: 'add', text: '已修改', right: 2 },
    { type: 'same', text: '第三行', left: 3, right: 3 },
  ]);
  assert.deepEqual(diffText('', ''), []);
  assert.deepEqual(diffText('same\r\n', 'same\n'), [{ type: 'same', text: 'same', left: 1, right: 1 }]);
});

test('diffText distinguishes a trailing newline without inventing a text line', () => {
  assert.deepEqual(diffText('a\n', 'a'), [
    { type: 'same', text: 'a', left: 1, right: 1 },
    { type: 'remove', text: '', left: 2 },
  ]);
  assert.deepEqual(diffText('a', 'a\n'), [
    { type: 'same', text: 'a', left: 1, right: 1 },
    { type: 'add', text: '', right: 2 },
  ]);
  assert.deepEqual(diffText('a\r\n', 'a'), [
    { type: 'same', text: 'a', left: 1, right: 1 },
    { type: 'remove', text: '', left: 2 },
  ]);
  // One empty content line plus the separately represented trailing newline boundary.
  assert.deepEqual(diffText('\n', ''), [
    { type: 'remove', text: '', left: 1 },
    { type: 'remove', text: '', left: 2 },
  ]);
});

test('diffText keeps repeated lines with monotonic, one-based source positions and is deterministic', () => {
  const left = 'x\nsame\nx\nsame\nend';
  const right = 'same\nx\ny\nx\nsame\nend';
  const first = diffText(left, right);
  assert.deepEqual(diffText(left, right), first);
  assert.equal(leftText(first), left);
  assert.equal(rightText(first), right);
  assert.deepEqual(first.filter(e => e.type === 'same' && e.text === 'x').map(e => [e.left, e.right]), [[3, 4]]);
  assert.deepEqual(first.filter(e => e.type === 'same' && e.text === 'same').map(e => [e.left, e.right]),
    [[2, 1], [4, 5]]);
  assert.deepEqual(first.filter(e => e.type === 'same' && e.text === 'end'), [{ type: 'same', text: 'end', left: 5, right: 6 }]);
  assert.deepEqual(first.filter(e => e.type === 'add'), [
    { type: 'add', text: 'x', right: 2 },
    { type: 'add', text: 'y', right: 3 },
  ]);
  assert.deepEqual(first.filter(e => e.type === 'remove'), [{ type: 'remove', text: 'x', left: 1 }]);
  // All four repeated occurrences survive; only the surplus left x is removed.
  assert.equal(first.filter(e => e.text === 'x').length, 3);
  assert.equal(first.filter(e => e.text === 'same').length, 2);
  for (const entry of first) {
    if (entry.type === 'same') { assert.ok(entry.left! >= 1 && entry.right! >= 1); }
    if (entry.type === 'remove') { assert.equal(entry.right, undefined); assert.ok(entry.left! >= 1); }
    if (entry.type === 'add') { assert.equal(entry.left, undefined); assert.ok(entry.right! >= 1); }
  }
});

test('diffText treats Chinese text and emoji as opaque line content', () => {
  const entries = diffText('归档目标\n保留旧原件😀\n交接给下一位', '归档目标\n保留旧原件\n新增约束🙂\n交接给下一位');
  assert.equal(leftText(entries), '归档目标\n保留旧原件😀\n交接给下一位');
  assert.equal(rightText(entries), '归档目标\n保留旧原件\n新增约束🙂\n交接给下一位');
  assert.deepEqual(entries.filter(e => e.type === 'same').map(e => e.text), ['归档目标', '交接给下一位']);
  assert.deepEqual(entries.filter(e => e.type === 'remove'), [{ type: 'remove', text: '保留旧原件😀', left: 2 }]);
  assert.ok(entries.some(e => e.type === 'add' && e.text === '保留旧原件' && e.right === 2));
  assert.ok(entries.some(e => e.type === 'add' && e.text === '新增约束🙂' && e.right === 3));
});

test('diffText rejects oversized character counts and line counts with RangeError', () => {
  assert.throws(() => diffText('a'.repeat(500_001), 'b'.repeat(500_000)), RangeError);
  assert.throws(() => diffText('a'.repeat(1_000_001), ''), /文本过大/);
  assert.throws(() => diffText('x\n'.repeat(6000) + 'tail', ''), (error: unknown) => error instanceof RangeError && /行数过多/.test(error.message));
  const left = 'a\n'.repeat(3000) + 'a'; // 3001 lines
  const right = 'b\n'.repeat(2999) + 'b'; // 3000 lines
  assert.throws(() => diffText(left, right), RangeError);
  assert.throws(() => diffText(42 as any, 'x'), TypeError);
  assert.throws(() => diffText('x', null as any), /字符串/);
});
