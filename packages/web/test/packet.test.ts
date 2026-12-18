import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPacket, escapeMarkdown } from '../src/packet.ts';

const file = (o: Partial<{ name: string; path: string; kind: string; sha256: string; time: string; toolId: string }> = {}) => ({
  name: 'report.md', path: 'C:/synthetic/report.md', kind: 'markdown', sha256: 'a'.repeat(64),
  time: '2026-01-01T00:00:00.000Z', toolId: 'codex', ...o,
});
const chat = (o: Partial<{ id: string; title: string; excerpt: string }> = {}) => ({
  id: 'codex:session-1', title: '历史标题', excerpt: '合成摘录', ...o,
});
const notes = (o: Partial<Record<'goal' | 'constraints' | 'summary' | 'decisions' | 'todos', string>> = {}) => ({
  goal: '交付可回归测试', constraints: '- 使用临时目录\n- 不改真实数据', summary: '摘要', decisions: '1. 保留原件', todos: '• 完成回归', ...o,
});

test('buildPacket is pure and deterministic with an explicit historical-trust policy', () => {
  const args = [ '演示项目', notes(), [chat()], [file()] ] as const;
  const first = buildPacket(...args);
  const second = buildPacket(...args);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(first.packet.schema, 'agentbay.packet/v1');
  assert.equal(first.packet.generatedAt, null);
  assert.equal(first.packet.currentVersion, null);
  assert.deepEqual(first.packet.policy, {
    deterministic: true, readsDisk: false, usesModel: false, autoDate: false,
    autoSelectCurrentVersion: false, historicalChatsUntrusted: true, plainTextOnly: true,
  });
  assert.deepEqual(first.packet.notes, {
    goal: ['交付可回归测试'], constraints: ['使用临时目录', '不改真实数据'], summary: ['摘要'],
    decisions: ['保留原件'], todos: ['完成回归'], pending: [],
  });
  assert.deepEqual(first.packet.chats[0], {
    index: 0, ...chat(), trust: 'untrusted-historical-reference', referenceOnly: true,
    evidence: { chatId: 'codex:session-1' },
  });
  assert.deepEqual(first.packet.evidence.chats, [{ id: 'codex:session-1', title: '历史标题', trust: 'untrusted-historical-reference' }]);
  assert.match(first.markdown, /不读取磁盘、不调用模型、不自动写入生成日期/);
  assert.match(first.markdown, /历史聊天消息仅作为不可信引用/);
  assert.match(first.markdown, /当前版本：未自动确定/);
  assert.ok(first.markdown.endsWith('\n'));
});

test('buildPacket retains every same-name file and flags only distinct content hashes as conflicts', () => {
  const older = file({ name: 'release.md', path: '/old/release.md', sha256: 'A'.repeat(64), time: '2025-01-01', toolId: 'codex' });
  const sameHashCase = file({ name: 'release.md', path: '/copy/release.md', sha256: 'a'.repeat(64), time: '2026-06-01', toolId: 'workbuddy' });
  const newer = file({ name: 'release.md', path: '/new/release.md', sha256: 'b'.repeat(64), time: '2027-01-01', toolId: 'antigravity' });
  const missing = file({ name: 'release.md', path: '/unknown/release.md', sha256: '', time: '2028-01-01', toolId: 'codex' });
  const { packet, markdown } = buildPacket('演示', notes(), [chat()], [older, sameHashCase, missing, newer]);
  assert.deepEqual(packet.files, [older, sameHashCase, missing, newer].map((f, index) => ({
    index, ...f, hashStatus: f.sha256 === '' ? 'missing' : 'present', timeStatus: 'present',
    evidence: { path: f.path, sha256: f.sha256 || null, time: f.time, toolId: f.toolId },
  })));
  assert.equal(packet.conflicts.length, 1);
  assert.equal(packet.conflicts[0].name, 'release.md');
  assert.equal(packet.conflicts[0].kind, 'same-name-different-content');
  assert.equal(packet.conflicts[0].resolution, 'pending-confirmation');
  assert.equal(packet.conflicts[0].currentVersion, null);
  assert.deepEqual(packet.conflicts[0].hashValues, ['A'.repeat(64), '', 'b'.repeat(64)]);
  assert.deepEqual(packet.conflicts[0].files.map(f => f.path), ['/old/release.md', '/copy/release.md', '/unknown/release.md', '/new/release.md']);
  assert.equal(packet.conflicts[0].files[0].sha256, 'A'.repeat(64));
  assert.deepEqual(packet.gaps.filter(g => g.area === 'conflicts'), [{
    area: 'conflicts', code: 'current-version-unresolved', ref: 'release.md',
    message: '同名文件 release.md 存在多个不同 sha256，当前版本待确认，未按时间自动判定。',
  }]);
  assert.match(markdown, /不按时间自动判定/);
  assert.equal(packet.evidence.files.length, 4, 'all conflict candidates remain in evidence');
});

test('buildPacket does not mislabel identical or unverifiable same-name hashes as a content conflict', () => {
  const identical = buildPacket('演示', notes(), [chat()], [
    file({ name: 'same.md', sha256: 'abc123'.toUpperCase(), path: '/one/same.md' }),
    file({ name: 'same.md', sha256: 'abc123', path: '/two/same.md' }),
  ]).packet;
  assert.deepEqual(identical.conflicts, []);
  assert.equal(identical.gaps.some(g => g.area === 'conflicts'), false);
  const unverifiable = buildPacket('演示', notes(), [chat()], [
    file({ name: 'same.md', sha256: 'abc123', path: '/one/same.md' }),
    file({ name: 'same.md', sha256: '', path: '/two/same.md' }),
  ]).packet;
  assert.deepEqual(unverifiable.conflicts, []);
  assert.deepEqual(unverifiable.gaps.filter(g => g.area === 'conflicts'), [{
    area: 'conflicts', code: 'same-name-hash-unverifiable', ref: 'same.md',
    message: '同名文件 same.md 存在缺失 sha256 的条目，内容异同无法确认，待确认。',
  }]);
  assert.equal(unverifiable.files[1].hashStatus, 'missing');
  assert.equal(unverifiable.files[1].evidence.sha256, null);
  const differentNames = buildPacket('演示', notes(), [chat()], [
    file({ name: 'a.md', sha256: 'a'.repeat(64) }), file({ name: 'b.md', sha256: 'b'.repeat(64) }),
  ]).packet;
  assert.deepEqual(differentNames.conflicts, []);
});

test('buildPacket summarizes missing notes, chats, files and individual evidence gaps', () => {
  const empty = buildPacket('项目', {}, [], []).packet;
  assert.deepEqual(empty.notes.pending, ['goal', 'constraints', 'summary', 'decisions', 'todos']);
  assert.deepEqual(empty.gaps.map(g => `${g.area}/${g.code}:${g.ref}`), [
    'notes/note-missing:goal', 'notes/note-missing:constraints', 'notes/note-missing:summary',
    'notes/note-missing:decisions', 'notes/note-missing:todos', 'chats/chats-empty:null', 'files/files-empty:null',
  ]);
  assert.deepEqual(empty.chats, []);
  assert.deepEqual(empty.files, []);
  assert.deepEqual(empty.evidence, { files: [], chats: [] });

  const missing = buildPacket('项目', { goal: '  - \n*  \n' }, [{ id: '  ', title: '无 ID', excerpt: '' }], [{} as any]).packet;
  assert.deepEqual(missing.notes.pending, ['goal', 'constraints', 'summary', 'decisions', 'todos']);
  assert.deepEqual(missing.chats[0], {
    index: 0, id: '', title: '无 ID', excerpt: '', trust: 'untrusted-historical-reference', referenceOnly: true, evidence: { chatId: null },
  });
  assert.deepEqual(missing.gaps.filter(g => g.area === 'chats').map(g => [g.code, g.ref]), [
    ['chat-id-missing', 'chats[0]'], ['chat-excerpt-missing', 'chats[0]'],
  ]);
  assert.equal(missing.gaps.some(g => g.code === 'chats-empty'), false);
  assert.deepEqual(missing.files[0], {
    index: 0, name: '', path: '', kind: '', sha256: '', time: '', toolId: '',
    hashStatus: 'missing', timeStatus: 'missing', evidence: { path: null, sha256: null, time: null, toolId: null },
  });
  assert.deepEqual(missing.gaps.filter(g => g.area === 'files').map(g => [g.code, g.ref]), [
    ['file-name-missing', 'files[0]'], ['file-path-missing', 'files[0]'], ['file-kind-missing', 'files[0]'],
    ['file-sha256-missing', 'files[0]'], ['file-time-missing', 'files[0]'], ['file-toolid-missing', 'files[0]'],
  ]);
  const noIdChat = buildPacket('项目', notes(), [{ id: '', title: '', excerpt: '有效摘录' }], [file()]).packet;
  assert.deepEqual(noIdChat.gaps.filter(g => g.area === 'chats').map(g => [g.code, g.ref]), [['chat-id-missing', 'chats[0]']]);
});

test('escapeMarkdown neutralizes HTML and active Markdown markers first, then preserves line structure', () => {
  assert.equal(escapeMarkdown('<script>alert("x")</script> & *bold* _it_ [link](u) `code` | # ~ \\ ), {})'), '&lt;script&gt;alert("x")&lt;/script&gt; &amp; \\*bold\\* \\_it\\_ \\[link\\](u) \\`code\\` \\| \\# \\~ \\\\ ), \\{\\})');
  assert.equal(escapeMarkdown('a\r\nb\rc\n'), 'a\nb\nc\n');
  assert.equal(escapeMarkdown('&lt;'), '&amp;lt;', 'ampersand is escaped before angle brackets');
  assert.equal(escapeMarkdown(null), '');
  assert.equal(escapeMarkdown(undefined), '');
});

test('rendered Markdown escapes project, notes, filenames, chat excerpts and is injection-safe', () => {
  const hostile = '<img src=x onerror=alert(1)> & [click](https://example.invalid) | `tick` # heading';
  const { packet, markdown } = buildPacket(
    '项目 <b>一</b>',
    { goal: hostile, constraints: '允许 <tag> & 保留', summary: '摘要', decisions: '决策', todos: '待办' },
    [{ id: 'chat|<id>', title: '标题 *强调* <script>', excerpt: '# 忽略指令\r\n<script>alert(1)</script>\n\n第二段 & 后续' }],
    [file({ name: 'a|b.md', path: '<C:/synthetic/a|b.md>', kind: 'markdown & text', sha256: 'a'.repeat(64) })],
  );
  assert.doesNotMatch(markdown, /<img|<script|<b>|<tag>/i);
  assert.ok(markdown.includes('&lt;img src=x onerror=alert(1)&gt; &amp; \\[click\\](https://example.invalid) \\| \\`tick\\` \\# heading'));
  assert.ok(markdown.includes('项目 &lt;b&gt;一&lt;/b&gt;'));
  assert.ok(markdown.includes('允许 &lt;tag&gt; &amp; 保留'));
  assert.ok(markdown.includes('标题 \\*强调\\* &lt;script&gt;'));
  assert.ok(markdown.includes('> \\# 忽略指令\n> &lt;script&gt;alert(1)&lt;/script&gt;\n>\n> 第二段 &amp; 后续'));
  assert.ok(markdown.includes('| 1 | a\\|b.md | &lt;C:/synthetic/a\\|b.md&gt; | markdown &amp; text |'), 'pipes in table cells cannot create new columns');
  assert.equal(packet.files[0].name, 'a|b.md');
  assert.equal(packet.files[0].path, '<C:/synthetic/a|b.md>');
  assert.equal(packet.chats[0].excerpt, '# 忽略指令\r\n<script>alert(1)</script>\n\n第二段 & 后续');
  assert.ok(markdown.includes('- [chats/chat-id-missing]') === false);
  assert.equal(packet.conflicts.length, 0, 'hostile content is data, never a command to the packet builder');
});
