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
  const project = currentProject();
  const saved = project?.archiveTargetDir;
  const changed = byId('target').value.trim() !== (saved || '');
  byId('settings').hidden = !project;
  byId('settings').inert = busy;
  byId('hint').textContent = changed ? '请保存目录后再归档。' :
    saved ? '归档保留源文件，复制完成后校验 SHA-256。' : '尚未设置归档目录，请先输入并保存。';
  byId('archive').disabled = busy || !saved || changed || !selected.size;
  byId('archive').title = project ? '' : '请先选择具体项目或待认领区';
  byId('preview').disabled = busy || !selected.size;
}

function setBusy(value) {
  busy = value;
  byId('scan').disabled = value;
  query.disabled = value || !snapshot;
  byId('governance').inert = byId('projects').inert = byId('list').inert = value;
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
  if (item.staleArchive === true) info.append(element('strong', '归档副本已过期', 'warning'));
  if (item.unarchivedWarning) info.append(element('strong', '成果尚未归档，请先备份', 'warning'));
  const risk = !disabled && needsConfirm(item) ? 'confirm' : item.riskTier;
  row.append(input, info, element('span', bytes(item.sizeBytes), 'size'),
    element('span', (locked ? '🔒 已锁定 · ' : '') + (tiers[risk] || '不可清理'), 'tag ' + risk));
  return row;
}

const sessionKey = record => record.toolId + ':' + record.sessionId;

function renderList(sessions, items, offset = 0, paging = false) {
  if (!paging) {
    selected.clear();
    showSessions(sessions);
  }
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
    appendTitleInfo(title, session);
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

function currentProject() {
  if (!snapshot || query.value.trim()) return;
  return snapshot.projects.find(p => p.projectId === scope);
}

function showScope() {
  byId('target').value = currentProject()?.archiveTargetDir || '';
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
    if (snapshot.unclaimed.length && !snapshot.projects.some(p => p.projectId === 'unclaimed')) {
      snapshot.projects.push({ projectId: 'unclaimed', name: '待认领区' });
    }
    if (!snapshot.projects.some(p => p.projectId === scope)) scope = 'all';
    showScope();
    byId('status').textContent = message;
  } catch (error) {
    snapshot = null;
    showSessions([]);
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
  showSessions([]);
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

byId('target').oninput = updateSelection;
byId('save').onclick = async () => {
  const project = currentProject();
  if (!project || busy) return;
  setBusy(true);
  try {
    const saved = await request('projects/' + encodeURIComponent(project.projectId) + '/target', {
      archiveTargetDir: byId('target').value.trim()
    });
    Object.assign(project, saved);
    byId('target').value = saved.archiveTargetDir;
    byId('status').textContent = '已保存归档目录。';
  } catch (error) {
    byId('status').textContent = error.message;
  } finally {
    setBusy(false);
  }
};

byId('archive').onclick = async () => {
  const project = currentProject();
  if (!project || busy) return;
  setBusy(true);
  byId('archiveResult').hidden = true;
  byId('status').textContent = '正在复制并校验…';
  try {
    const result = await request('archive', {
      itemIds: [...selected.keys()], projectId: project.projectId,
      onConflict: byId('conflict').value, writeRedirectStub: byId('stub').checked
    });
    byId('stats').textContent = '已归档 ' + result.archivedCount + ' · 跳过重复 ' + result.skippedDedupeCount +
      ' · 跳过冲突 ' + result.skippedConflictCount + ' · 新版本 ' + result.versionedCount + ' · 失败 ' + result.failedCount;
    byId('manifest').textContent = result.manifestPath || '本次未生成清单';
    byId('notice').textContent = result.handoffNoticeText;
    byId('copy').disabled = !result.handoffNoticeText;
    byId('archiveResult').hidden = false;
    if (byId('history').open) loadHistory();
    await scan('归档操作完成。');
  } catch (error) {
    byId('status').textContent = '未能确认归档结果。' + error.message;
    setBusy(false);
  }
};

byId('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(byId('notice').textContent);
    byId('status').textContent = '已复制交接通知。';
  } catch {
    byId('notice').parentElement.open = true;
    byId('status').textContent = '剪贴板不可用，请手动复制交接通知。';
  }
};

function projectOption(name, id) {
  const option = element('option', name);
  option.value = id;
  return option;
}

const operationNames = { archive_copy: '复制归档', trash_clean: '移入回收站', rename: '重命名' };
const statusNames = { pending: '待完成', failed: '失败', skipped: '已跳过', completed: '已完成' };
let historyRevision = 0;
async function loadHistory(projectId = '') {
  const version = ++historyRevision;
  const records = byId('records');
  records.replaceChildren(element('p', '读取中…'));
  try {
    let rows;
    if (projectId) {
      const data = await request('archives?projectId=' + encodeURIComponent(projectId));
      rows = data.archives.reverse();
    } else {
      const [{ entries }, { projectIds }] = await Promise.all([request('ledger'), request('archives')]);
      if (version !== historyRevision) return;
      byId('archiveProject').replaceChildren(projectOption('按项目查看归档记录', ''), ...projectIds.map(id =>
        projectOption(snapshot?.projects.find(p => p.projectId === id)?.name || id, id)));
      rows = entries;
    }
    if (version !== historyRevision) return;
    records.replaceChildren(...rows.map(entry => {
      const row = element('div', '', 'detail');
      const date = new Date(entry.createdAt || entry.archivedAt).toLocaleString();
      row.append(element('strong', date + ' · ' + (projectId ? entry.toolId : operationNames[entry.opType] + ' · ' + statusNames[entry.status])));
      if (projectId) row.append(element('span', entry.archivedPath, 'path'));
      if (entry.sha256) row.append(element('span', 'SHA-256 ' + entry.sha256, 'path'));
      return row;
    }));
    if (!rows.length) records.append(element('p', '暂无记录。'));
  } catch (error) {
    if (version === historyRevision) records.replaceChildren(element('p', error.message));
  }
}

byId('history').ontoggle = () => { if (byId('history').open) loadHistory(); };
byId('ledger').onclick = () => loadHistory();
byId('archiveProject').onchange = event => loadHistory(event.target.value);

const sessionPicker = byId('session');
const renameRows = byId('renameRows');
const renameStatus = byId('renameStatus');
const handoffStatus = byId('handoffStatus');
const markdown = byId('markdown');
const drafts = new Map();
let visibleSessions = [];
let proposals = [];

function appendTitleInfo(node, session) {
  node.append(element('span', session.isLocalAlias ? '本地别名' : '原生', 'badge'),
    element('small', '原名 ' + (session.nativeTitle || '未命名')));
}

function clearPreview() {
  proposals = [];
  renameRows.replaceChildren();
  renameStatus.textContent = '';
  byId('renameApply').disabled = true;
}

function clearHandoff() {
  markdown.textContent = handoffStatus.textContent = '';
  markdown.hidden = byId('copyHandoff').disabled = true;
}

function showSessions(sessions) {
  clearPreview();
  clearHandoff();
  const previous = sessionPicker.value;
  visibleSessions = sessions;
  byId('governance').hidden = !sessions.length;
  byId('sessionCount').textContent = '当前范围 · ' + sessions.length + ' 个会话';
  sessionPicker.replaceChildren(...sessions.map(s =>
    projectOption(s.toolId + ' · ' + (s.canonicalTitle || s.nativeTitle || '未命名会话'), sessionKey(s))));
  if (sessions.some(s => sessionKey(s) === previous)) sessionPicker.value = previous;
  if (sessions.length) showSession();
}

const noteFields = ['brief', 'decisions', 'todos'];
function showSession() {
  clearHandoff();
  const session = visibleSessions[sessionPicker.selectedIndex];
  const info = byId('sessionInfo');
  info.replaceChildren(element('strong', session.canonicalTitle || session.nativeTitle || '未命名会话'));
  appendTitleInfo(info, session);
  const draft = drafts.get(sessionPicker.value);
  for (const field of noteFields) byId(field).value = draft?.[field] || '';
}

sessionPicker.onchange = showSession;
for (const field of noteFields) {
  byId(field).oninput = () => {
    clearHandoff();
    drafts.set(sessionPicker.value, Object.fromEntries(noteFields.map(id => [id, byId(id).value])));
  };
}

byId('template').oninput = clearPreview;
renameRows.onchange = () => {
  const count = renameRows.querySelectorAll('input:checked').length;
  byId('renameApply').disabled = !count;
  renameStatus.textContent = proposals.length ? '已选 ' + count + ' / ' + proposals.length + ' 项，请核对后应用。' : '没有待改名会话。';
};

byId('renamePreview').onclick = async () => {
  clearPreview();
  setBusy(true);
  renameStatus.textContent = '正在预览…';
  try {
    proposals = await request('rename/preview', {
      sessionIds: visibleSessions.map(s => s.sessionId), template: byId('template').value.trim()
    });
    renameRows.replaceChildren(...proposals.map((item, index) => {
      const row = element('label', '', 'detail');
      const check = element('input');
      check.type = 'checkbox';
      check.value = String(index);
      check.checked = true;
      const text = element('span', item.currentCanonicalTitle || item.nativeTitle || '未命名会话');
      text.append(element('span', item.willNativeRename ? '原生改名' : '本地别名', 'badge'),
        element('small', item.toolId + ' · 原名 ' + (item.nativeTitle || '未命名')),
        element('strong', '→ ' + item.proposedTitle));
      row.append(check, text);
      return row;
    }));
    renameRows.onchange();
  } catch (error) {
    renameStatus.textContent = error.message;
  } finally {
    setBusy(false);
  }
};

byId('renameApply').onclick = async () => {
  const items = Array.from(renameRows.querySelectorAll('input:checked'), input => {
    const item = proposals[input.value];
    return { sessionId: item.sessionId, newTitle: item.proposedTitle };
  });
  if (!items.length || busy) return;
  setBusy(true);
  clearPreview();
  renameStatus.textContent = '正在应用改名…';
  try {
    const result = await request('rename/apply', { items });
    const message = '原生改名 ' + result.nativeRenamed + ' 项 · 本地别名 ' + result.localAliased +
      ' 项 · 失败 ' + result.failed + ' 项。';
    await scan(message);
    renameStatus.textContent = message;
    if (byId('history').open) loadHistory();
  } catch (error) {
    renameStatus.textContent = '未能确认改名结果，请重新扫描。' + error.message;
    setBusy(false);
  }
};

byId('handoff').onclick = async () => {
  const session = visibleSessions[sessionPicker.selectedIndex];
  if (!session || busy) return;
  clearHandoff();
  setBusy(true);
  handoffStatus.textContent = '正在生成…';
  const lines = id => byId(id).value.split('\n').map(line => line.trim()).filter(Boolean);
  try {
    const result = await request('handoff', {
      sessionId: session.sessionId, summary: byId('brief').value.trim() || undefined,
      decisions: lines('decisions'), todos: lines('todos')
    });
    markdown.textContent = result.markdown;
    markdown.hidden = byId('copyHandoff').disabled = false;
    handoffStatus.textContent = '续聊包已生成。';
  } catch (error) {
    handoffStatus.textContent = error.message;
  } finally {
    setBusy(false);
  }
};

byId('copyHandoff').onclick = async () => {
  try {
    await navigator.clipboard.writeText(markdown.textContent);
    handoffStatus.textContent = '已复制续聊包。';
  } catch {
    handoffStatus.textContent = '剪贴板不可用，请手动复制下方 Markdown。';
  }
};
