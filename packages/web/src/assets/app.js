'use strict';

const byId = id => document.getElementById(id);
const dialog = document.querySelector('dialog');
const query = byId('search');
const selected = new Map();
let snapshot, scope = 'all', pendingPlan, searchTimer, revision = 0, busy = false;

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function bytes(value) {
  if (!Number.isFinite(value)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return Number(value.toFixed(1)) + ' ' + units[unit];
}

async function request(path, body) {
  const response = await fetch('/api/' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '请求失败，请重试');
  return data;
}

function updateSelection() {
  let total = 0;
  for (const item of selected.values()) total += item.sizeBytes;
  byId('selected').textContent = '已选 ' + selected.size + ' 项 · ' + bytes(total);
  byId('preview').disabled = busy || !selected.size;
}

function setBusy(value) {
  busy = value;
  byId('scan').disabled = value;
  query.disabled = value || !snapshot;
  byId('projects').inert = byId('list').inert = value;
  updateSelection();
}

const tiers = { safe: '可清理', confirm: '需确认', protected: '受保护', history: '历史记录' };
const needsConfirm = item => item.riskTier === 'confirm' || /backup/i.test(item.category);

const fileCount = item => item.fileCount > 1 ? ' (' + item.fileCount.toLocaleString('zh-CN') + ' 个文件)' : '';

function fileRow(item, sessionLocked) {
  const locked = item.locked || sessionLocked;
  const disabled = locked || !['safe', 'confirm', 'history'].includes(item.riskTier);
  const row = element('label', '', disabled ? 'file disabled' : 'file');
  const input = element('input');
  input.type = 'checkbox';
  input.disabled = disabled;
  input.checked = selected.has(item.itemId);
  input.onchange = () => {
    if (input.checked) selected.set(item.itemId, item);
    else selected.delete(item.itemId);
    updateSelection();
  };
  const info = element('span');
  info.append(element('span', item.displayPath, 'path'), element('small', item.toolId + ' · ' + item.category + fileCount(item)));
  if (item.unarchivedWarning) info.append(element('strong', '成果尚未归档，请先备份', 'warning'));
  const risk = !disabled && needsConfirm(item) ? 'confirm' : item.riskTier;
  row.append(input, info, element('span', bytes(item.sizeBytes), 'size'),
    element('span', (locked ? '🔒 已锁定 · ' : '') + (tiers[risk] || '不可清理'), 'tag ' + risk));
  return row;
}

const sessionKey = record => record.toolId + ':' + record.sessionId;

function renderList(sessions, items, offset = 0, paging = false) {
  if (!paging) selected.clear();
  updateSelection();
  const pageSize = 300;
  const page = items.slice(offset, offset + pageSize);
  const visible = new Set(page.filter(item => item.sessionId).map(sessionKey));
  const pageSessions = sessions.filter(session => visible.has(sessionKey(session)));
  const counts = byId('counts');
  counts.textContent = sessions.length + ' 个会话 · 共 ' + items.length + ' 条';
  if (items.length > pageSize) {
    counts.textContent += '，可用搜索/项目筛选 · ' + (offset + 1) + '–' + (offset + page.length);
    for (const [label, start] of [['上一页', offset - pageSize], ['下一页', offset + pageSize]]) {
      const button = element('button', label);
      button.disabled = start < 0 || start >= items.length;
      button.onclick = () => {
        if (!busy) renderList(sessions, items, start, true);
      };
      counts.append(button);
    }
  }
  const fragment = document.createDocumentFragment();
  const groups = new Map();
  for (const session of pageSessions) groups.set(sessionKey(session), []);
  const loose = [];
  for (const item of page) (groups.get(sessionKey(item)) || loose).push(item);
  for (const session of pageSessions) {
    const group = element('details');
    const files = groups.get(sessionKey(session));
    group.open = pageSessions.length === 1;
    const title = element('summary', (session.locked ? '🔒 ' : '') +
      (session.canonicalTitle || session.nativeTitle || '未命名会话'));
    title.append(element('small', ' · ' + session.toolId + ' · ' + files.length + ' 项'));
    group.append(title);
    for (const file of files) group.append(fileRow(file, session.toolId !== 'workbuddy' && session.locked));
    fragment.append(group);
  }
  if (loose.length && pageSessions.length) fragment.append(element('h3', '其他文件'));
  for (const file of loose) fragment.append(fileRow(file, false));
  if (!fragment.childNodes.length) fragment.append(element('p', '没有匹配的会话或文件。'));
  byId('list').replaceChildren(fragment);
}

function showScope() {
  const { projects, sessions, items } = snapshot;
  const choices = [['all', '全部项目'], ...projects.filter(p => p.projectId !== 'unclaimed')
    .map(p => [p.projectId, p.name]), ['unclaimed', '待认领区'], ['cache', '全局纯缓存']];
  byId('projects').replaceChildren(...choices.map(([id, name]) => {
    const button = element('button', name);
    button.setAttribute('aria-pressed', String(id === scope));
    if (id === scope) byId('scope').textContent = name;
    button.onclick = () => {
      revision++;
      clearTimeout(searchTimer);
      query.value = '';
      scope = id;
      showScope();
    };
    return button;
  }));
  if (scope === 'all') return renderList(sessions, items);
  const visible = sessions.filter(s => s.projectIds.includes(scope) ||
    (scope === 'unclaimed' && !s.projectIds.length));
  const ids = new Set(visible.map(sessionKey));
  renderList(visible, items.filter(item => {
    const unassigned = !item.projectId || item.projectId === 'unclaimed';
    const cache = unassigned && !item.sessionId && item.riskTier === 'safe';
    if (scope === 'cache') return cache;
    if (cache) return false;
    return item.projectIds?.includes(scope) || item.projectId === scope || ids.has(sessionKey(item)) ||
      (scope === 'unclaimed' && unassigned && !item.sessionId);
  }));
}

async function scan(message = '') {
  revision++;
  clearTimeout(searchTimer);
  setBusy(true);
  byId('status').textContent = message + ' 正在扫描…';
  try {
    snapshot = await request('scan', {});
    const o = snapshot.overview;
    byId('summary').textContent = '发现 ' + o.projectCount + ' 个项目 · ' + bytes(o.reclaimableBytes) +
      ' 可清理 · ' + o.pendingArchives + ' 份成果待归档 · ' + o.unnamedSessions + ' 个会话待命名';
    byId('archived').textContent = snapshot.archivedCount + ' 份';
    byId('trashed').textContent = bytes(o.trashedBytes);
    byId('freed').textContent = bytes(o.actualFreedBytes);
    query.value = '';
    scope = 'all';
    showScope();
    byId('status').textContent = message;
  } catch (error) {
    snapshot = null;
    selected.clear();
    byId('projects').replaceChildren();
    byId('list').replaceChildren();
    byId('counts').textContent = '';
    byId('status').textContent = message + ' 扫描失败，请重新扫描。' + error.message;
  } finally {
    setBusy(false);
  }
}

query.oninput = () => {
  const version = ++revision;
  clearTimeout(searchTimer);
  const term = query.value.trim();
  if (!term) return showScope();
  selected.clear();
  updateSelection();
  for (const button of byId('projects').children) button.setAttribute('aria-pressed', 'false');
  byId('scope').textContent = '全局搜索';
  byId('counts').textContent = '';
  byId('list').replaceChildren(element('p', '正在搜索…'));
  searchTimer = setTimeout(async () => {
    try {
      const results = await request('search?q=' + encodeURIComponent(term));
      if (version === revision) renderList(results.sessions, results.items);
    } catch (error) {
      if (version === revision) byId('list').replaceChildren(element('p', error.message));
    }
  }, 220);
};

byId('scan').onclick = () => scan();
byId('cancel').onclick = () => dialog.close();

byId('preview').onclick = async () => {
  setBusy(true);
  pendingPlan = null;
  const allowConfirmItems = Array.from(selected.values()).some(needsConfirm);
  try {
    const plan = await request('dry-run', { itemIds: [...selected.keys()], allowConfirmItems });
    const actions = { trash_clean: '移入回收站', skip: '跳过', reject: '拒绝' };
    let count = 0, total = 0;
    const rows = plan.items.map(entry => {
      const item = selected.get(entry.itemId);
      if (!item || !actions[entry.action]) throw new Error('预演结果异常，请重新扫描。');
      if (entry.action === 'trash_clean') {
        count++;
        total += item.sizeBytes;
      }
      const row = element('div', '', 'detail');
      row.append(element('strong', actions[entry.action] + ' · ' + bytes(item.sizeBytes)),
        element('span', item.displayPath + fileCount(item), 'path'), element('small', entry.reason));
      if (item.unarchivedWarning) row.append(element('strong', '成果尚未归档', 'warning'));
      return row;
    });
    byId('details').replaceChildren(...rows);
    byId('totals').textContent = '将移入回收站 ' + count + ' 项 · ' + bytes(total) +
      '，跳过或拒绝 ' + (rows.length - count) + ' 项';
    byId('confirm').disabled = !count;
    pendingPlan = { planId: plan.planId, allowConfirmItems };
    dialog.showModal();
  } catch (error) {
    byId('status').textContent = '预演失败。' + error.message;
  } finally {
    setBusy(false);
  }
};

byId('confirm').onclick = async () => {
  if (busy || !pendingPlan) return;
  const plan = pendingPlan;
  pendingPlan = null;
  setBusy(true);
  dialog.close();
  byId('status').textContent = '正在移入回收站…';
  let message;
  try {
    const result = await request('clean', plan);
    message = '已移入回收站 ' + result.trashedCount + ' 项，跳过 ' + result.skippedCount +
      ' 项，失败 ' + result.failedCount + ' 项。';
  } catch (error) {
    message = '未能确认清理结果。' + error.message;
  }
  await scan(message);
};
