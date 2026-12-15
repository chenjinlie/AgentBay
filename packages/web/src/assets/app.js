'use strict';

const $ = id => document.getElementById(id);
const tools = { antigravity: 'Antigravity', codex: 'Codex', workbuddy: 'WorkBuddy' };
const search = $('search'), drawer = $('drawer'), modal = $('modal'), viewer = $('viewer');
const modes = { projects: '按项目看', sessions: '按对话看', clean: '清理垃圾' };
const sessionKey = s => s.toolId + ':' + s.sessionId;
const titleOf = s => {
  if (s.canonicalTitle && s.canonicalTitle !== s.sessionId) return s.canonicalTitle;
  if (s.nativeTitle) return s.nativeTitle;
  const d = s.updatedAt ? new Date(s.updatedAt) : null;
  const tag = d && !isNaN(d) ? (d.getMonth() + 1) + '月' + d.getDate() + '日' : '历史';
  return '未命名对话（' + tag + '）';
};
const formatTime = iso => {
  if (!iso) return '未知';
  const d = new Date(iso);
  if (isNaN(d)) return '未知';
  const pad = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
};
const filename = i => i.displayPath.split('/').at(-1);
const count = list => list.reduce((sum, i) => sum + (i.fileCount ?? 1), 0);
const size = list => list.reduce((sum, i) => sum + i.sizeBytes, 0);
const pending = i => !i.archived && !i.staleArchive;
const backup = i => /backup/i.test(i.category);
const safe = i => i.riskTier === 'safe' && !backup(i) && !i.unarchivedWarning && !i.staleArchive;
const available = i => !i.locked;
const selected = new Set(), drafts = new Map();
let data, projects, sessions, docs, garbage, scope = '', mode = 'projects';
let tool = '', includeEmpty = false, filter = 0, page = 0, busy = false;
let conflict = 'version', stub = true, selectionControls = [];

function bytes(n) {
  let unit = 0;
  while (n >= 1024 && unit < 4) { n /= 1024; unit++; }
  return Number(n.toFixed(1)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][unit];
}

function el(tag, cls = '', ...children) {
  const node = document.createElement(tag);
  node.className = cls;
  if (children.length === 1 && typeof children[0] === 'string') {
    node.textContent = children[0];
    return node;
  }
  for (const child of children) {
    if (child instanceof Node) node.append(child);
    else if (child != null) node.append(document.createTextNode(String(child)));
  }
  return node;
}
const box = (cls, ...children) => el('div', cls, ...children);
const span = (text, cls = '') => el('span', cls, text);
const icon = name => el('i', 'icon ' + name);
const badge = id => span(tools[id], 'badge ' + id);
const empty = message => box('empty', icon('folder'), message);
function button(label, action, cls = '', disabled = false) {
  const b = el('button', cls, label);
  b.disabled = disabled;
  b.onclick = action;
  return b;
}
function check(label, checked, change, disabled = false) {
  const input = el('input');
  input.type = 'checkbox';
  input.setAttribute('aria-label', label);
  input.checked = checked;
  input.disabled = disabled;
  input.onchange = () => change(input.checked);
  return input;
}
function field(placeholder, value = '', tag = 'input') {
  const input = el(tag);
  input.placeholder = placeholder;
  input.setAttribute('aria-label', placeholder);
  input.value = value;
  return input;
}
function select(entries, value, label) {
  const input = el('select');
  input.setAttribute('aria-label', label);
  for (const [id, name] of entries) {
    const option = el('option', '', name);
    option.value = id;
    input.append(option);
  }
  input.value = value;
  return input;
}
function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  $('theme').replaceChildren(icon(dark ? 'sun' : 'moon'), dark ? '浅色' : '深色');
}
setTheme(localStorage.getItem('theme') === 'dark');
$('theme').onclick = () => {
  setTheme(document.documentElement.dataset.theme !== 'dark');
  localStorage.setItem('theme', document.documentElement.dataset.theme);
};

async function request(path, body) {
  const response = await fetch('/api/' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(response.status === 401 ? '请重新从终端登录。' : result.error || '请求失败，请重试');
  return result;
}

function notice(text, extra) {
  $('notice').hidden = false;
  $('notice').replaceChildren(span(text, 'grow'), ...(extra ? [extra] : []),
    button('×', () => { $('notice').hidden = true; }, 'close'));
}

async function run(task, message = '正在处理…') {
  if (busy) return;
  busy = true;
  const surfaces = [$('sidebar'), $('canvas'), $('batch'), drawer, modal, viewer];
  for (const node of surfaces) node.inert = true;
  search.disabled = $('scan').disabled = true;
  $('progress').hidden = false;
  $('progress').textContent = message;
  try { await task(); }
  catch (error) {
    const target = modal.open ? modal : viewer.open ? viewer : drawer.open ? drawer : null;
    if (target) target.querySelector('.error').textContent = error.message;
    else notice(error.message);
  } finally {
    for (const node of surfaces) node.inert = false;
    search.disabled = !data;
    $('scan').disabled = busy = false;
    $('progress').hidden = true;
  }
}

function isDocument(item) {
  if (backup(item) || /^(state|cache|logs?|telemetry|database|config|settings|sessions|crashes|temp|runtime|plugins|identity)$/i.test(item.category)) return false;
  if (/(^|\/)(\.system_generated|browser_sandbox|\.user_uploaded|file-history|blobs|node_modules|changes-detail|changes-index|artifact-index|tasks|conversations|archived_sessions|presence|workspace\/sessions|modify_backup|__workbuddy_cli_[^/]*)(\/|$)/i.test(item.displayPath)) return false;
  if (/(^|\/)(step_\d+(_hud)?\.(json|txt|png)|.*\.metadata\.json|.*\.resolved(\.\d+)?|snapfile|\.modify_backup_meta|excluded_backup_roots\.json|permission\.json|center\.backup\.lock|.*\.(pb|bin|jsonl|lock|sqlite|db|wal|shm))$/i.test(item.displayPath)) return false;
  if (item.isDirectoryGroup) return true;
  return /\.(md|markdown|txt|pdf|docx?|xlsx?|pptx?|csv|html?|json|ya?ml|xml|sql|py|[jt]sx?|css|vue|sh|ps1|png|jpe?g|gif|webp|svg|zip)$/i.test(item.displayPath);
}

function indexData(snapshot) {
  data = snapshot;
  projects = new Map(data.projects.map(p => [p.projectId, { ...p, docs: [] }]));
  projects.delete('unclaimed');
  projects.set('unclaimed', { ...data.projects.find(p => p.projectId === 'unclaimed'),
    projectId: 'unclaimed', name: '未归类文档', docs: [] });
  sessions = new Map(data.sessions.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(s => [sessionKey(s), { ...s, docs: [] }]));
  docs = [];
  garbage = [];
  for (const item of data.items) {
    const session = item.sessionId && sessions.get(sessionKey(item));
    if (session?.locked && item.toolId !== 'workbuddy') item.locked = true;
    if (item.riskTier === 'protected') continue;
    if (safe(item)) { if (!item.locked) garbage.push(item); continue; }
    if (!isDocument(item)) continue;
    docs.push(item);
    if (session) session.docs.push(item);
    for (const id of item.projectIds) projects.get(id)?.docs.push(item);
  }
  if (scope && !(mode === 'projects' ? projects : sessions).has(scope)) scope = '';
}

async function scan() {
  drawer.close();
  modal.close();
  viewer.close();
  selected.clear();
  $('batch').hidden = true;
  $('actions').replaceChildren();
  $('content').replaceChildren(...Array.from({length: 6}, () => box('skeleton')));
  try {
    indexData(await request('scan', {}));
    render();
  } catch (error) {
    data = null;
    for (const id of ['modes','scopes','filters']) $(id).replaceChildren();
    $('summary').textContent = '扫描未完成';
    $('content').replaceChildren(empty('扫描失败，请重新扫描。' + error.message));
  }
}
$('scan').onclick = () => run(scan, '正在扫描本机文档…');
$('menu').onclick = () => $('sidebar').classList.toggle('expanded');
$('hideMenu').onclick = () => $('sidebar').classList.remove('expanded');
$('history').onclick = () => { if (data) navigate('history'); };
$('history').prepend(icon('clock'));

function navigate(next, id = '') {
  if (next !== mode) { tool = ''; includeEmpty = false; }
  mode = next;
  scope = id;
  search.value = '';
  page = filter = 0;
  $('sidebar').classList.remove('expanded');
  render();
}

function navigation() {
  const allSessions = [...sessions.values()];
  const visibleProjects = [...projects.values()].filter(p =>
    p.projectId !== 'unclaimed' && (p.docs.length > 0 || scope === p.projectId)
  );
  const unclaimed = projects.get('unclaimed');
  const counts = { projects: visibleProjects.length, sessions: allSessions.filter(s => s.docs.length).length,
    clean: bytes(size(garbage)) };
  $('modes').replaceChildren(...Object.entries(modes).map(([id, name]) => {
    const b = button(icon(id), () => navigate(id), mode === id ? 'active' : '');
    b.append(span(name, 'grow'), span(counts[id], 'count'));
    return b;
  }));
  $('history').classList.toggle('active', mode === 'history');
  const filters = $('filters'), list = $('scopes');
  filters.replaceChildren();
  const fragment = document.createDocumentFragment();
  function choice(id, name, items, toolId) {
    const b = button(null, () => navigate(mode, id), scope === id ? 'chosen' : '');
    b.title = name + ' · ' + count(items) + ' 份文档 · ' + bytes(size(items));
    b.append(toolId ? span('', 'dot ' + toolId) : icon(id ? 'folder' : 'grid'),
      span(name, 'grow clip'), span(count(items), 'count'));
    if (mode === 'projects') b.append(el('small', '', bytes(size(items))));
    fragment.append(b);
  }
  if (mode === 'projects') {
    filters.append('项目列表 · 共 ' + count(docs) + ' 份文档');
    choice('', '全部项目', docs);
    for (const p of visibleProjects) choice(p.projectId, p.name, p.docs);
    if (unclaimed && (unclaimed.docs.length > 0 || scope === 'unclaimed')) {
      choice(unclaimed.projectId, unclaimed.name, unclaimed.docs);
    }
  } else if (mode === 'sessions') {
    const chips = box('chips');
    for (const [id, name] of Object.entries({ '': '全部', ...tools })) {
      chips.append(button(name, () => { tool = id; navigate(mode); }, tool === id ? 'active' : ''));
    }
    filters.append(chips, el('label', '', check('显示空对话', includeEmpty, value => {
      includeEmpty = value; navigate(mode);
    }), '显示没有文档的对话'));
    choice('', '全部对话', sessionDocs());
    for (const s of allSessions) {
      if ((!tool || s.toolId === tool) && (includeEmpty || s.docs.length))
        choice(sessionKey(s), titleOf(s), s.docs, s.toolId);
    }
  }
  list.replaceChildren(fragment);
}
const sessionDocs = () => docs.filter(i => i.sessionId && sessions.has(sessionKey(i)) && (!tool || i.toolId === tool));
function render() {
  navigation();
  const project = mode === 'projects' && projects.get(scope);
  const session = mode === 'sessions' && sessions.get(scope);
  const items = project?.docs || session?.docs || (mode === 'sessions' ? sessionDocs() : docs);
  $('title').textContent = project?.name || (session ? titleOf(session) : {
    projects: '全部项目', sessions: '全部对话', clean: '清理垃圾', history: '会话治理与历史记录'
  }[mode]);
  $('title').title = $('title').textContent;
  $('summary').textContent = mode === 'clean' ? '只清理你确认的内容' : mode === 'history'
    ? sessions.size + ' 个对话 · 查看近期操作与归档' :
    '共 ' + count(items) + ' 份文档（' + bytes(size(items)) + '）· ' + count(items.filter(pending)) + ' 份未归档';
  search.closest('label').hidden = mode === 'clean';
  $('actions').replaceChildren();
  if (project) $('actions').append(settings(project));
  if (session) $('actions').append(sessionActions(session));
  renderContent(items);
  search.oninput = () => { page = 0; renderContent(items); };
}
function renderContent(items) {
  selected.clear();
  selectionControls = [];
  $('batch').hidden = true;
  $('canvas').scrollTop = 0;
  $('content').replaceChildren();
  if (mode === 'clean') return cleanup();
  const query = search.value.trim().toLowerCase();
  const matches = (...parts) => parts.join(' ').toLowerCase().includes(query);
  if (mode === 'history') return historyView([...sessions.values()].filter(s => matches(titleOf(s), s.toolId)));
  const results = query ? items.filter(i => {
    const s = sessions.get(sessionKey(i));
    return matches(i.displayPath, i.toolId, s && titleOf(s), ...i.projectIds.map(id => projects.get(id)?.name));
  }) : items;
  documents(results);
}

function selector(items, label) {
  const allowed = items.filter(available);
  const input = check(label, false, value => {
    for (const i of allowed) value ? selected.add(i) : selected.delete(i);
    updateSelection();
  }, !allowed.length);
  selectionControls.push({ input, allowed });
  return input;
}
function updateSelection() {
  for (const { input, allowed } of selectionControls) {
    const n = allowed.filter(i => selected.has(i)).length;
    input.checked = n > 0 && n === allowed.length;
    input.indeterminate = n > 0 && n < allowed.length;
  }
  const items = [...selected];
  const bar = $('batch');
  bar.hidden = !items.length;
  if (!items.length) return;
  bar.replaceChildren(span('已选 ' + count(items) + (mode === 'clean' ? ' 个文件' : ' 份文档') +
    ' · ' + bytes(size(items)), 'grow'), button('清空勾选', () => {
      selected.clear(); updateSelection();
    }, 'plain'), button('移入回收站（删除）', () => trash(items), 'danger'));
  if (mode !== 'clean') bar.append(button('归档到项目', () => archive(items), 'primary'));
}

function documents(items) {
  const groups = [items, items.filter(pending), items.filter(i => i.staleArchive)];
  const rows = groups[filter], limit = 100;
  page = Math.min(page, Math.max(0, Math.ceil(rows.length / limit) - 1));
  const current = rows.slice(page * limit, (page + 1) * limit);
  const chips = box('chips');
  ['全部文档', '未归档', '文件已更新'].forEach((name, n) => {
    const b = button(name, () => { filter = n; page = 0; render(); }, filter === n ? 'active' : '');
    b.append(span(count(groups[n]), 'count'));
    chips.append(b);
  });
  const bar = box('line tabs', chips, el('label', '', selector(current, '全选本页'), '全选本页'));
  $('content').append(bar, ...current.map(fileRow));
  if (!rows.length) $('content').append(empty(search.value ? '没有匹配的文档，试试其他关键词' : '这里暂时没有文档'));
  if (rows.length > limit) $('content').append(box('line pager',
    button('上一页', () => { page--; render(); }, '', !page),
    span((page + 1) + ' / ' + Math.ceil(rows.length / limit)),
    button('下一页', () => { page++; render(); }, '', (page + 1) * limit >= rows.length)));
}

function fileTypeInfo(i) {
  const name = filename(i);
  if (i.isDirectoryGroup) return { label: '文件夹', ext: '', kind: 'folder' };
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : '';
  const map = {
    '.md': 'Markdown 文档', '.markdown': 'Markdown 文档', '.txt': '纯文本文件',
    '.pdf': 'PDF 文档', '.doc': 'Word 文档', '.docx': 'Word 文档',
    '.xls': 'Excel 表格', '.xlsx': 'Excel 表格', '.csv': 'CSV 表格',
    '.ppt': 'PPT 演示文稿', '.pptx': 'PPT 演示文稿',
    '.json': 'JSON 数据', '.yaml': 'YAML 配置', '.yml': 'YAML 配置', '.xml': 'XML 文档',
    '.html': '网页文件', '.htm': '网页文件', '.css': '样式表',
    '.js': 'JavaScript 脚本', '.mjs': 'JavaScript 脚本', '.cjs': 'JavaScript 脚本', '.jsx': 'React 脚本',
    '.ts': 'TypeScript 文件', '.tsx': 'TypeScript 文件', '.py': 'Python 脚本',
    '.sql': 'SQL 脚本', '.sh': 'Shell 脚本', '.ps1': 'PowerShell 脚本', '.vue': 'Vue 组件',
    '.zip': '压缩包',
    '.png': 'PNG 图片', '.jpg': 'JPG 图片', '.jpeg': 'JPG 图片', '.gif': 'GIF 图片', '.webp': 'WebP 图片', '.svg': 'SVG 矢量图',
  };
  const kind = /\.(png|gif|webp|jpe?g|svg)$/i.test(name) ? 'image' : 'file';
  const base = map[ext] || (ext ? ext.slice(1).toUpperCase() + ' 文件' : '普通文件');
  return { label: ext ? base + ' (' + ext + ')' : base, ext, kind };
}

function fileRow(i) {
  const name = filename(i);
  const type = fileTypeInfo(i);
  const session = sessions.get(sessionKey(i));
  const project = i.projectIds.map(id => projects.get(id)?.name).join('、');
  const owner = session && mode === 'projects' ? titleOf(session) :
    session && !scope ? titleOf(session) + ' · ' + project : project;
  const path = i.displayPath.split('/').slice(-3, -1).join('/');
  const subtitle = box('line meta', badge(i.toolId), span([owner, path].filter(Boolean).join(' · '), 'clip'));
  const info = box('grow', box('line', el('strong', 'clip', name),
    i.isDirectoryGroup ? span('· ' + i.fileCount + ' 个文件') : null), subtitle);
  info.title = i.displayPath;
  const status = i.locked ? ['使用中','muted'] : i.staleArchive ? ['原文件已更新','red'] :
    i.archived ? ['已归档','green'] : ['未归档','orange'];
  const input = selector([i], name);
  const row = box('card line row', input, box('tile ' + type.kind, icon(type.kind)), info,
    span(bytes(i.sizeBytes), 'size'), span(status[0], 'badge ' + status[1]),
    button('查看', () => inspect(i)));
  row.onclick = event => { if (!event.target.closest('input,button')) inspect(i); };
  return row;
}

function closeButton(dialog) {
  const b = button('×', () => dialog.close(), 'close');
  b.setAttribute('aria-label', '关闭');
  return b;
}
for (const d of [modal, drawer, viewer]) {
  d.oncancel = event => { if (busy) event.preventDefault(); };
  d.onclick = e => {
    const r = d.getBoundingClientRect();
    if (!busy && e.target === d && (e.clientX < r.left || e.clientX > r.right ||
      e.clientY < r.top || e.clientY > r.bottom)) d.close();
  };
}
function popup(title, ...children) {
  const h = el('h2', 'grow', title);
  h.id = 'caption';
  modal.replaceChildren(box('line', h, closeButton(modal)), ...children, box('error'));
  if (!modal.open) modal.showModal();
}
function inspect(i) {
  const name = filename(i);
  const type = fileTypeInfo(i);
  const status = i.locked ? ['使用中','muted'] : i.staleArchive ? ['原文件已更新','red'] :
    i.archived ? ['已归档','green'] : ['未归档','orange'];
  const openLocal = reveal => run(() => request('items/' + encodeURIComponent(i.itemId) + '/open', { reveal }), '正在打开…');
  const h = el('h2', 'grow clip', name);
  h.id = 'filename';

  const card = el('button', 'file-card',
    box('tile ' + type.kind, icon(type.kind)),
    box('grow', el('strong', 'clip', name), el('small', '', type.label)),
    span('点击预览', 'badge'));
  card.type = 'button';
  card.onclick = () => openPreview(i);

  const basic = box('basic-info',
    box('', el('small', '', '文件名'), el('strong', '', name)),
    box('', el('small', '', '修改时间'), el('strong', '', formatTime(i.modifiedAt))),
    box('', el('small', '', '文件大小'), el('strong', '', bytes(i.sizeBytes))));

  drawer.replaceChildren(
    box('line', h, closeButton(drawer)),
    box('line meta', badge(i.toolId), span(status[0], 'badge ' + status[1])),
    card,
    basic,
    box('line',
      button('预览文件内容', () => openPreview(i), 'primary'),
      button('用本机软件打开', () => openLocal(false)),
      button('打开所在文件夹', () => openLocal(true))),
    box('error'),
    box('grow'),
    box('line',
      button('归档此文档', () => archive([i]), '', i.locked),
      button('删除（移入回收站）', () => trash([i]), 'danger', i.locked)));
  drawer.showModal();
}
function openPreview(i) {
  const url = 'items/' + encodeURIComponent(i.itemId);
  const type = fileTypeInfo(i);
  const openLocal = reveal => run(() => request(url + '/open', { reveal }), '正在打开…');
  const h = el('h2', 'grow clip', filename(i));
  h.id = 'viewerTitle';
  const body = box('preview', '正在读取预览…');
  viewer.replaceChildren(
    box('line', h, span(type.label, 'badge'), span(bytes(i.sizeBytes), 'size'),
      button('用本机软件打开', () => openLocal(false), 'primary'),
      button('打开所在文件夹', () => openLocal(true)),
      closeButton(viewer)),
    box('error'),
    body);
  viewer.showModal();
  request(url + '/preview').then(result => {
    if (!body.isConnected) return;
    body.replaceChildren();
    if (result.kind === 'text') {
      body.append(el('pre', '', result.content || '空文件'));
      if (result.truncated) body.append(el('small', '', '仅显示前 128 KB，请用本机软件查看全文。'));
    } else if (result.kind === 'image') {
      const image = el('img');
      image.alt = result.fileName;
      image.src = result.dataUrl;
      body.append(image);
    } else if (result.kind === 'directory') {
      body.append(el('small', '', '共 ' + result.fileCount + ' 个文件 · 显示 ' + result.entries.length + ' 个'));
      for (const entry of result.entries) body.append(box('line detail', span(entry.name, 'grow'), bytes(entry.sizeBytes)));
    } else body.textContent = result.message;
  }).catch(error => { body.textContent = error.message; });
}

function trash(items) {
  run(async () => {
    const allowConfirmItems = items.some(i => i.riskTier === 'confirm' || backup(i));
    const plan = await request('dry-run', { itemIds: items.map(i => i.itemId), allowConfirmItems });
    const byId = new Map(items.map(i => [i.itemId, i]));
    const accepted = plan.items.filter(e => e.action === 'trash_clean').map(e => byId.get(e.itemId));
    const details = box('details');
    for (const entry of plan.items) {
      const i = byId.get(entry.itemId);
      const warning = i.staleArchive ? '原文件已更新' : pending(i) && !safe(i) ? '尚未归档' : '';
      details.append(box('detail', box('', i.displayPath),
        el('small', warning ? 'red' : '', [tools[i.toolId], entry.action === 'trash_clean' ? '移入回收站' : '跳过', warning,
          i.fileCount && i.fileCount + ' 个文件', bytes(i.sizeBytes)].filter(Boolean).join(' · '))));
    }
    popup('清理前确认', el('strong', '', '将移入系统回收站 ' + count(accepted) + ' 个文件 · ' +
      bytes(size(accepted)) + '，跳过 ' + (items.length - accepted.length) + ' 项'),
      box('', '误删可从回收站找回。请先核对文件，尤其是没有归档的文档和备份。'), details,
      box('line end', button('取消', () => modal.close()), button('确认移入回收站', () => run(async () => {
        const r = await request('clean', { planId: plan.planId, allowConfirmItems });
        notice('已移入回收站 ' + r.trashedCount + ' 项 · 跳过 ' + r.skippedCount + ' 项 · 失败 ' + r.failedCount + ' 项');
        await scan();
      }, '正在移入回收站…'), 'danger', !accepted.length)));
  }, '正在核对文件…');
}

function cleanup() {
  const o = data.overview;
  const metric = (name, value) => box('grow', el('small', '', name), el('strong', '', value));
  $('content').append(box('hero card', box('line', box('grow', '可安全清理',
    box('amount', (size(garbage) / 1024 ** 3).toFixed(2), span(' GB 缓存垃圾')),
    el('small', '', count(garbage) + ' 个文件 · ' + bytes(size(garbage)))),
    button('一键清理全部安全垃圾', () => trash(garbage), 'primary', !garbage.length)),
    box('line metrics', metric('已归档文档', o.archivedCount + ' 份'), metric('本次已移入回收站', bytes(o.trashedBytes)),
      metric('实际释放空间', bytes(o.actualFreedBytes))), el('small', '', '清空系统回收站后才会释放空间。')));
  const cards = box('cards');
  function section(name, list) {
    const rows = el('details');
    rows.append(el('summary', '', count(list) + ' 个文件 · ' + bytes(size(list))));
    for (const i of list) {
      const b = button(i.displayPath, () => inspect(i), 'plain clip grow');
      b.title = i.displayPath;
      rows.append(box('line', selector([i], i.displayPath), b, span(i.locked ? '使用中' : bytes(i.sizeBytes))));
    }
    return box('section', el('label', '', selector(list, name), name), rows);
  }
  for (const id of Object.keys(tools)) {
    const items = data.items.filter(i => i.toolId === id);
    const caches = items.filter(safe);
    const history = items.filter(i => i.riskTier !== 'protected' && (backup(i) || i.riskTier === 'history'));
    cards.append(box('card tool', box('line', span(tools[id][0], 'mark ' + id), el('h3', '', tools[id])),
      section('可安全清理的缓存与日志', caches), section('备份与历史文件（需确认）', history),
      el('small', '', '🛡 已自动保护 ' + items.filter(i => i.riskTier === 'protected').length +
        ' 项账号、记忆与核心数据库（禁止清理）')));
  }
  $('content').append(cards);
}

function archiveOptions() {
  const options = select([['version','自动保留新版本'],['skip','跳过同名文件']], conflict, '同名文件处理');
  options.onchange = () => { conflict = options.value; };
  return box('line options', options, el('label', '', check('原处留搬家纸条', stub, v => { stub = v; }), '原处留搬家纸条'));
}
async function saveTarget(project, value) {
  const saved = await request('projects/' + encodeURIComponent(project.projectId) + '/target', { archiveTargetDir: value });
  project.archiveTargetDir = saved.archiveTargetDir;
  delete project.draft;
}
function settings(p) {
  const path = field('例如 ~/Documents/AI 归档', p.draft ?? p.archiveTargetDir);
  path.className = 'grow';
  path.oninput = () => { p.draft = path.value; };
  return box('line card settings', el('strong', '', '归档文件夹'), path,
    button('保存位置', () => run(async () => {
      await saveTarget(p, path.value.trim());
      path.value = p.archiveTargetDir;
      notice('归档位置已保存');
    }), '', !p.docs.length && p.projectId === 'unclaimed'), archiveOptions());
}

function archive(items) {
  const choices = [...projects.values()].filter(p => items.every(i =>
    i.projectIds.includes(p.projectId) || i.projectIds.includes('unclaimed')));
  if (!choices.length) return popup('归档到项目', box('', '所选文档来自不同项目，请按项目分别归档。'));
  const preferred = choices.find(p => mode === 'projects' && scope === p.projectId) ||
    choices.find(p => items[0].projectIds.includes(p.projectId)) || choices[0];
  const picker = select(choices.map(p => [p.projectId, p.name]), preferred.projectId, '归档项目');
  const path = field('归档文件夹，例如 ~/Documents/AI 归档');
  picker.onchange = () => {
    const p = projects.get(picker.value);
    path.value = p.draft ?? p.archiveTargetDir ?? '';
  };
  picker.onchange();
  popup('归档到项目', box('', '复制 ' + count(items) + ' 份文档，保留原文件。新位置会保存为项目归档文件夹。'),
    picker, path, archiveOptions(), button('确认归档', () => run(async () => {
      const p = projects.get(picker.value);
      if (!path.value.trim()) throw new Error('请填写归档文件夹。');
      if (path.value.trim() !== p.archiveTargetDir) await saveTarget(p, path.value.trim());
      const r = await request('archive', { itemIds: items.map(i => i.itemId), projectId: p.projectId,
        onConflict: conflict, writeRedirectStub: stub });
      notice('已归档 ' + r.archivedCount + ' 份 · 跳过 ' + (r.skippedConflictCount + r.skippedDedupeCount) +
        ' 份 · 失败 ' + r.failedCount + ' 份', r.handoffNoticeText && copyButton('复制告知对话文本', r.handoffNoticeText));
      await scan();
    }, '正在复制并校验文档…'), 'primary'));
}
function copyButton(label, value) {
  const b = button(label, async () => {
    try { await navigator.clipboard.writeText(value); b.textContent = '已复制'; }
    catch { popup('请手动复制', el('pre', '', value)); }
  });
  return b;
}

function sessionActions(s) {
  return box('line shortcuts', button('重命名', () => rename([s])), button('生成续聊包', () => handoff(s), 'primary'));
}
function rename(list, batch = false) {
  const input = field(batch ? '改名模板' : '新对话名', batch ? '{MMDD}|{type}|{topic}' : titleOf(list[0]));
  popup(batch ? '批量重命名' : '重命名对话', input, button('预览新名称', () => run(async () => {
    const value = input.value.trim();
    if (!value) throw new Error('名称不能为空');
    const rows = await request('rename/preview', { sessionIds: list.map(s => s.sessionId),
      ...(batch ? { template: value } : { overrides: { [list[0].sessionId]: { customTitle: value } } }) });
    const chosen = new Set(rows);
    const details = box('details');
    for (const row of rows) details.append(el('label', 'detail',
      check(row.proposedTitle, true, v => v ? chosen.add(row) : chosen.delete(row)),
      box('grow', row.currentCanonicalTitle + ' → ' + row.proposedTitle,
        el('small', '', row.willNativeRename ? '同步到原对话' : '仅在本机显示'))));
    popup('确认新名称', details, button('应用改名', () => run(async () => {
      if (!chosen.size) throw new Error('请先选择对话');
      const items = [...chosen].map(row => ({ sessionId: row.sessionId, newTitle: row.proposedTitle }));
      const result = await request('rename/apply', { items });
      notice('已同步 ' + result.nativeRenamed + ' 个 · 本机改名 ' + result.localAliased + ' 个 · 失败 ' + result.failed + ' 个');
      await scan();
    }), 'primary', !rows.length));
  }), 'primary'));
}

function handoff(s) {
  const key = sessionKey(s);
  const fields = ['简述对话进展（选填）','已做决定，每行一条','待办事项，每行一条'].map((label, i) =>
    field(label, drafts.get(key)?.[i], 'textarea'));
  for (const input of fields) input.oninput = () => drafts.set(key, fields.map(f => f.value));
  const lines = input => input.value.split('\n').map(v => v.trim()).filter(Boolean);
  popup('生成续聊包', box('', titleOf(s)), ...fields, button('生成', () => run(async () => {
    const r = await request('handoff', { sessionId: s.sessionId, summary: fields[0].value.trim() || undefined,
      decisions: lines(fields[1]), todos: lines(fields[2]) });
    popup('续聊包', el('pre', '', r.markdown), copyButton('复制续聊包', r.markdown));
  }), 'primary'));
}

function historyView(list) {
  $('content').append(box('line tabs', el('h2', 'grow', '对话管理'),
    button('批量重命名', () => rename(list, true), '', !list.length),
    button('查看操作与归档历史', () => run(records))));
  for (const s of list) $('content').append(box('line card row', badge(s.toolId),
    box('grow', el('strong', 'clip', titleOf(s)), el('small', '', (s.isLocalAlias ? '本机别名 · ' : '') +
      new Date(s.updatedAt).toLocaleDateString() + ' · ' + count(s.docs) + ' 份文档')), sessionActions(s)));
  if (!list.length) $('content').append(empty('没有匹配的对话'));
}
async function records() {
  const { projectIds } = await request('archives');
  const picker = select([['','最近操作'], ...projectIds.map(id =>
    [id, projects.get(id)?.name || id])], '', '选择历史记录');
  const details = box('details');
  const ops = { archive_copy:'复制归档', trash_clean:'移入回收站', rename:'改名' };
  const statuses = { completed:'已完成', skipped:'已跳过', pending:'待完成', failed:'失败' };
  async function load() {
    const rows = picker.value ? (await request('archives?projectId=' + encodeURIComponent(picker.value))).archives.reverse()
      : (await request('ledger')).entries;
    details.replaceChildren(...rows.map(r => box('detail', r.archivedPath || ops[r.opType] + ' · ' + statuses[r.status],
      el('small', '', new Date(r.archivedAt || r.createdAt).toLocaleString()))));
    if (!rows.length) details.append('暂无记录');
  }
  picker.onchange = () => run(load);
  await load();
  popup('操作与归档历史', picker, details);
}
run(scan, '正在扫描本机文档…');
