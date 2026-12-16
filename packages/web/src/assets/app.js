'use strict';

const $ = id => document.getElementById(id);
const aiTools = { antigravity: 'Antigravity', codex: 'Codex', workbuddy: 'WorkBuddy' };
const tools = { ...aiTools, workspace: '本地项目' };
const search = $('search'), drawer = $('drawer'), modal = $('modal'), viewer = $('viewer');
const modes = { projects: '按项目看', sessions: '按对话看', clean: '清理垃圾' };
const sessionKey = s => s.toolId + ':' + s.sessionId;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const sessionName = s => [s.canonicalTitle, s.nativeTitle].map(name => name?.trim())
  .find(name => name && name !== s.sessionId && !uuid.test(name));
const titleOf = s => {
  const title = sessionName(s);
  if (title) return title;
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
let showTemporary = localStorage.getItem('showTemporaryProjects') === 'true';
let onlyWithDocs = false, page = 0, busy = false;
let docType = 'doc', tool = '', statusFilter = '', order = 'size';
let conflict = 'version', stub = false, selectionControls = [];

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

async function request(path, body, method = 'POST') {
  const response = await fetch('/api/' + path, body === undefined ? {} : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(response.status === 401 ? '请重新从终端登录。' : result.error || '请求失败，请重试');
    error.status = response.status;
    throw error;
  }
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

function fileGroup(item) {
  if (item.isDirectoryGroup) return 'other';
  if (/\.(md|markdown|html?|docx?|xlsx?|csv|pptx?|pdf|txt)$/i.test(item.displayPath)) return 'doc';
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(item.displayPath)) return 'image';
  if (/\.(json|ya?ml|xml|sql|py|[mc]?js|jsx|tsx?|css|vue|sh|ps1)$/i.test(item.displayPath)) return 'code';
  return 'other';
}
const isOutput = i => fileGroup(i) === 'doc';

function isDocument(item) {
  // External files can have names like tasks/report.md or extensions unknown to fileGroup.
  if (item.toolId === 'workspace' || item.isWorkspaceFile) return true;
  if (backup(item) || /^(state|cache|logs?|telemetry|database|config|settings|sessions|crashes|temp|runtime|plugins|identity)$/i.test(item.category)) return false;
  if (/(^|\/)(\.system_generated|browser_sandbox|\.user_uploaded|file-history|blobs|node_modules|changes-detail|changes-index|artifact-index|tasks|conversations|archived_sessions|presence|modify_backup|__workbuddy_cli_[^/]*)(\/|$)/i.test(item.displayPath)) return false;
  if (/(^|\/)workspace\/sessions(\/|$)/i.test(item.displayPath) && !isOutput(item)) return false;
  if (/(^|\/)(step_\d+(_hud)?\.(json|txt|png)|.*\.metadata\.json|.*\.resolved(\.\d+)?|snapfile|\.modify_backup_meta|excluded_backup_roots\.json|permission\.json|center\.backup\.lock|.*\.(pb|bin|jsonl|lock|sqlite|db|wal|shm))$/i.test(item.displayPath)) return false;
  return item.isDirectoryGroup || fileGroup(item) !== 'other' || /\.zip$/i.test(item.displayPath);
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
  if (mode === 'sessions' && scope) {
    const current = sessions.get(scope);
    if (!current || !visibleSession(current)) scope = '';
  } else if (mode === 'projects' && !projects.has(scope)) scope = '';
}

async function loadScan(reuse) {
  const started = Date.now();
  const progress = $('progress');
  const timer = setInterval(() => {
    const seconds = Math.floor((Date.now() - started) / 1000);
    progress.textContent = '正在等待后台任务和扫描完成 · ' + seconds + ' 秒，请勿重复归档或重启服务';
  }, 1000);
  try {
    for (;;) {
      try { return await request(reuse ? 'scan?reuse=1' : 'scan', {}); }
      catch (error) {
        // Older servers reject scans while a different tab is archiving. Only retry the scan.
        if (error.status !== 409 || error.message !== '操作进行中') throw error;
        if (Date.now() - started > 300000) throw new Error('后台操作仍在进行，请稍后点击重新扫描，无需重复归档。');
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    }
  } finally { clearInterval(timer); }
}

async function scan(reuse = false) {
  drawer.close();
  modal.close();
  viewer.close();
  selected.clear();
  $('batch').hidden = true;
  $('actions').replaceChildren();
  $('content').replaceChildren(...Array.from({length: 6}, () => box('skeleton')));
  try {
    indexData(await loadScan(reuse));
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
$('systemSettings').onclick = () => run(async () => {
  const settings = await request('ai/settings');
  $('sidebar').classList.remove('expanded');
  modelSettings(settings);
}, '正在读取模型配置…');

function resetFilters() {
  docType = 'doc';
  tool = statusFilter = search.value = '';
  order = 'size';
  page = 0;
  onlyWithDocs = false;
}
function navigate(next, id = '') {
  if (next !== mode) resetFilters();
  mode = next;
  scope = id;
  search.value = '';
  page = 0;
  $('sidebar').classList.remove('expanded');
  render();
}

function navigation() {
  const allSessions = [...sessions.values()].filter(isMainSession);
  const allProjects = [...projects.values()].filter(p =>
    p.projectId !== 'unclaimed' && (p.docs.length || p.sessionCount || p.isScanDir)
  );
  const temporaryCount = allProjects.filter(p => p.isTemporary).length;
  const visibleProjects = allProjects.filter(p => showTemporary || !p.isTemporary);
  const unclaimed = projects.get('unclaimed');
  const counts = { projects: visibleProjects.length, sessions: allSessions.length,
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
    b.title = name + ' · ' + count(items) + ' 个文件 · ' + bytes(size(items));
    b.append(toolId ? span('', 'dot ' + toolId) : icon(id ? 'folder' : 'grid'),
      span(name, 'grow clip'), span(count(items), 'count'));
    if (mode === 'projects') {
      const project = projects.get(id);
      if (project?.isScanDir) b.classList.add('local-project');
      b.append(el('small', '', project?.sessionCount ? project.sessionCount + ' 对话' : bytes(size(items))));
    }
    fragment.append(b);
  }
  if (mode === 'projects') {
    filters.append('项目列表 · 共 ' + visibleProjects.length + ' 个项目', addDirectoryButton());
    if (temporaryCount) filters.append(el('label', 'line',
      check('显示临时项目', showTemporary, value => {
        showTemporary = value;
        localStorage.setItem('showTemporaryProjects', String(value));
        if (!value && projects.get(scope)?.isTemporary) navigate('projects');
        else navigation();
      }), '显示临时项目（' + temporaryCount + '）'));
    choice('', '全部项目', docs);
    for (const p of visibleProjects) choice(p.projectId, p.name, p.docs);
    if (unclaimed && (unclaimed.docs.length > 0 || scope === 'unclaimed')) {
      choice(unclaimed.projectId, unclaimed.name, unclaimed.docs);
    }
  } else if (mode === 'sessions') {
    const chips = box('chips');
    for (const [id, name] of Object.entries({ '': '全部', ...aiTools })) {
      chips.append(button(name, () => { tool = id; navigate(mode); }, tool === id ? 'active' : ''));
    }
    filters.append(chips, el('label', '', check('仅看有产出文档的对话', onlyWithDocs, value => {
      onlyWithDocs = value; navigate(mode);
    }), '仅看有产出文档的对话'));
    choice('', '全部对话', sessionDocs());
    for (const s of allSessions) {
      if (visibleSession(s))
        choice(sessionKey(s), titleOf(s), s.docs, s.toolId);
    }
  }
  list.replaceChildren(fragment);
}
const isMainSession = s => !s.isSubagent;
const visibleSession = s => isMainSession(s) && (!tool || s.toolId === tool) && (!onlyWithDocs || s.docs.some(isOutput));
const sessionDocs = () => [...sessions.values()].filter(visibleSession).flatMap(s => s.docs);
const formattedTitle = /^\d{4}\|[^|]+\|.+$/;
const needsFormatting = s => !!(s.nativeTitle || s.suggestedTopic ||
    (s.canonicalTitle && s.canonicalTitle !== s.sessionId)) &&
  !formattedTitle.test((s.canonicalTitle || '').trim());
function render() {
  navigation();
  const project = mode === 'projects' && projects.get(scope);
  const scopedSession = mode === 'sessions' && scope ? sessions.get(scope) : null;
  const session = scopedSession && isMainSession(scopedSession) ? scopedSession : null;
  const items = project?.docs || session?.docs || (mode === 'sessions' ? sessionDocs() : docs);
  $('title').textContent = project?.name || (session ? titleOf(session) : {
    projects: '全部项目', sessions: '全部对话', clean: '清理垃圾', history: '会话治理与历史记录'
  }[mode]);
  $('title').title = $('title').textContent;
  $('summary').textContent = mode === 'clean' ? '只清理你确认的内容' : mode === 'history'
    ? [...sessions.values()].filter(isMainSession).length + ' 个对话 · 查看近期操作与归档' :
    '共 ' + count(items) + ' 个文件（' + bytes(size(items)) + '）· ' + count(items.filter(pending)) + ' 个未归档';
  search.closest('label').hidden = mode === 'clean';
  $('actions').replaceChildren();
  if (mode === 'projects') {
    const label = project ? (project.isScanDir ? '本地项目' : '关联项目') + ' · ' +
      (project.sessionCount || 0) + ' 个对话' : '项目与文档';
    $('actions').append(box('line', el('h3', 'grow', label),
      project && project.projectId !== 'unclaimed' ? button('归档全部项目资料', () => run(async () => {
        const materials = await request('projects/' + encodeURIComponent(project.projectId) + '/materials');
        collectOutputs(project, materials);
      }, '正在读取项目资料…'), 'primary') : null,
      project && project.projectId !== 'unclaimed' ? button('汇总项目产出', () => collectOutputs(project)) : null,
      addDirectoryButton()));
  }
  if (mode === 'sessions' && !scope) {
    const visibleSessions = [...sessions.values()].filter(s => isMainSession(s) && visibleSession(s));
    const needsFormat = visibleSessions.filter(needsFormatting);
    $('actions').append(renameActions(visibleSessions, needsFormat));
  }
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
  if (mode === 'history') return historyView([...sessions.values()].filter(s =>
    isMainSession(s) && matches(titleOf(s), s.toolId)));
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
  bar.replaceChildren(span('已选 ' + count(items) + ' 个文件' +
    ' · ' + bytes(size(items)), 'grow'), button('清空勾选', () => {
      selected.clear(); updateSelection();
    }, 'plain'), button('移入回收站（删除）', () => trash(items), 'danger'));
  if (mode !== 'clean') bar.append(button('归档到项目', () => archive(items), 'primary'));
}

const statusOptions = {
  '': ['全部状态', () => true],
  available: ['仅看可删除（未锁定）', available],
  pending: ['未归档', pending],
  archived: ['已归档（可删原件）', i => i.archived && !i.staleArchive && !i.locked],
  stale: ['原文件已更新', i => i.staleArchive],
  locked: ['使用中', i => i.locked],
};
const compareTime = (a, b) => (a.modifiedAt || '').localeCompare(b.modifiedAt || '');
const nameOrder = new Intl.Collator('zh-CN', { numeric: true });
const sortOptions = {
  size: ['按大小从大到小', (a, b) => b.sizeBytes - a.sizeBytes],
  newest: ['按最新修改', (a, b) => compareTime(b, a)],
  oldest: ['按最早修改', compareTime],
  name: ['按文件名', (a, b) => nameOrder.compare(filename(a), filename(b))],
};
function documents(items) {
  const matches = items.filter(i => (!tool || tool === i.toolId) && statusOptions[statusFilter][1](i));
  const groups = { doc: [], image: [], code: [], all: matches };
  for (const item of matches) groups[fileGroup(item)]?.push(item);
  const rows = groups[docType].sort(sortOptions[order][1]), limit = 100;
  page = Math.min(page, Math.max(0, Math.ceil(rows.length / limit) - 1));
  const current = rows.slice(page * limit, (page + 1) * limit);
  const chips = box('chips');
  const labels = { doc: '文档', image: '图片媒体', code: '代码与数据', all: '全部类型' };
  for (const [id, name] of Object.entries(labels)) {
    const b = button(name, () => { docType = id; page = 0; render(); }, docType === id ? 'active' : '');
    b.append(span(count(groups[id]), 'count'));
    chips.append(b);
  }
  const choices = options => Object.entries(options).map(([id, [name]]) => [id, name]);
  const status = select(choices(statusOptions), statusFilter, '文件状态');
  const source = select([['', '全部工具'], ...Object.entries(mode === 'sessions' ? aiTools : tools)], tool, '工具');
  const sort = select(choices(sortOptions), order, '排序');
  status.onchange = () => { statusFilter = status.value; page = 0; render(); };
  source.onchange = () => {
    tool = source.value;
    if (mode === 'sessions' && scope && tool && sessions.get(scope)?.toolId !== tool) scope = '';
    page = 0;
    render();
  };
  sort.onchange = () => { order = sort.value; page = 0; render(); };
  const bar = box('line filter-bar', status, source, sort,
    button('重置筛选', () => { resetFilters(); render(); }, 'plain'),
    el('label', '', selector(current, '全选本页'), '全选本页'));
  $('content').append(box('line tabs', chips, span('匹配 ' + count(rows) + ' 份 · ' + bytes(size(rows)))), bar,
    ...current.map(fileRow));
  if (!rows.length) $('content').append(empty(matches.length ? '此类型没有匹配的文件，可切换至「全部类型」' :
    search.value || statusFilter || tool ? '没有匹配的文件，试试重置筛选' : '这里暂时没有文件'));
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
  const subtitle = box('line meta', badge(i.toolId),
    span([owner, path].filter(Boolean).join(' · '), 'grow clip'), i.modifiedAt && el('time', '', formatTime(i.modifiedAt)));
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
  const fail = message => { const box = drawer.querySelector('.error'); if (box) box.textContent = message; else notice(message); };
  const openLocal = reveal => request('items/' + encodeURIComponent(i.itemId) + '/open', { reveal })
    .catch(error => fail(error.message));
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
    box('line', h, button('打开所在文件夹', () => openLocal(true), 'top-action'), closeButton(drawer)),
    box('line meta', badge(i.toolId), span(status[0], 'badge ' + status[1])),
    card,
    basic,
    box('line',
      button('预览文件内容', () => openPreview(i), 'primary'),
      button('用本机软件打开', () => openLocal(false))),
    box('error'),
    box('grow'),
    box('line',
      button('归档此文档', () => archive([i]), '', i.locked),
      button('删除（移入回收站）', () => trash([i]), 'danger', i.locked)));
  drawer.showModal();
}
function openPreview(i) {
  // Keep only one dialog on screen; a drawer left behind a modal preview looks visible but ignores clicks.
  drawer.close();
  const url = 'items/' + encodeURIComponent(i.itemId);
  const type = fileTypeInfo(i);
  const fail = message => { const box = viewer.querySelector('.error'); if (box) box.textContent = message; else notice(message); };
  const openLocal = reveal => request(url + '/open', { reveal }).catch(error => fail(error.message));
  const h = el('h2', 'grow clip', filename(i));
  h.id = 'viewerTitle';
  const body = box('preview', '正在读取预览…');
  viewer.replaceChildren(
    box('line', h, span(type.label, 'badge'), span(bytes(i.sizeBytes), 'size'),
      button('打开所在文件夹', () => openLocal(true), 'top-action'),
      button('用本机软件打开', () => openLocal(false), 'primary'),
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

function applyCleanResult(r) {
  const gone = new Set(r.removedItemIds || []);
  modal.close();
  drawer.close();
  viewer.close();
  selected.clear();
  $('batch').hidden = true;
  if (!gone.size) return;
  data.items = data.items.filter(i => !gone.has(i.itemId));
  data.overview.trashedBytes = (data.overview.trashedBytes || 0) + (r.trashedBytes || 0);
  indexData(data);
  render();
}
function applyRenameResult(result) {
  modal.close();
  const stored = new Map((data?.sessions || []).map(s => [sessionKey(s), s]));
  for (const row of result.results) {
    if (row.error !== undefined) continue;
    const key = row.toolId + ':' + row.sessionId;
    const live = sessions?.get(key);
    if (live) {
      live.canonicalTitle = row.newTitle;
      live.isLocalAlias = row.isLocalAlias;
    }
    const base = stored.get(key);
    if (base) {
      base.canonicalTitle = row.newTitle;
      base.isLocalAlias = row.isLocalAlias;
    }
  }
  render();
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
        notice('已移入回收站 ' + r.trashedCount + ' 项 · 跳过 ' + r.skippedCount + ' 项 · 失败 ' + r.failedCount + ' 项' +
          (r.failedCount ? '。请重新扫描并核对回收站后再操作。' : ''));
        applyCleanResult(r);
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
    let filled = false;
    rows.ontoggle = () => {
      if (!rows.open || filled) return;
      filled = true;
      for (const i of list) {
        const b = button(i.displayPath, () => inspect(i), 'plain clip grow');
        b.title = i.displayPath;
        rows.append(box('line', selector([i], i.displayPath), b, span(i.locked ? '使用中' : bytes(i.sizeBytes))));
      }
      updateSelection();
    };
    return box('section', el('label', '', selector(list, name), name), rows);
  }
  for (const id of Object.keys(aiTools)) {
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

function addDirectoryButton() {
  return button('+ 添加本地项目目录', () => run(async () => {
    const { dirs } = await request('scan-dirs');
    const path = field('项目目录的完整路径');
    const name = field('项目名称（选填，默认使用目录名）');
    const list = box('details directory-list');
    for (const dir of dirs) {
      list.append(box('line detail', box('grow', el('strong', '', dir.name), el('small', '', dir.dirPath)),
        button('移除扫描', () => run(async () => {
          await request('scan-dirs', { dirPath: dir.dirPath }, 'DELETE');
          notice('已停止扫描该目录，原文件保留。');
          await scan();
        }))));
    }
    popup('本地项目目录', el('small', '', '扫描已有文件，最多 6 层、5,000 个文件。移除扫描不会删除原文件。'),
      path, name, button('添加并扫描', () => run(async () => {
        if (!path.value.trim()) throw new Error('请填写项目目录的完整路径。');
        await request('scan-dirs', { dirPath: path.value.trim(), name: name.value.trim() || undefined });
        resetFilters();
        scope = '';
        $('sidebar').classList.remove('expanded');
        notice('已添加本地项目目录。');
        await scan();
      }, '正在扫描本地项目…'), 'primary'),
      el('strong', '', '已添加目录（' + dirs.length + '）'), list);
  }, '正在读取项目目录…'), 'add-dir');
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

function modelSettings(saved) {
  const presets = [
    ['', '自定义 · OpenAI 兼容'],
    ['https://api.openai.com/v1', 'OpenAI'],
    ['https://api.deepseek.com/v1', 'DeepSeek'],
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', '阿里云百炼'],
    ['http://127.0.0.1:11434/v1', 'Ollama · 本机'],
    ['http://127.0.0.1:1234/v1', 'LM Studio · 本机']
  ];
  const normalize = s => (s || '').trim().replace(/\/+$/, '');
  const current = normalize(saved.baseUrl);
  const provider = select(presets, presets.some(([url]) => url === current) ? current : '', '服务商');
  const base = field('https://…/v1', current);
  const key = field('请输入密钥');
  key.type = 'password';
  key.autocomplete = 'new-password';
  key.spellcheck = false;
  const title = field('输入或选择模型 ID', saved.titleModel);
  const archive = field('留空沿用对话命名模型', saved.archiveModel);
  const choices = el('datalist');
  choices.id = 'modelChoices';
  for (const input of [title, archive]) input.setAttribute('list', choices.id);
  const row = (text, input) => {
    input.setAttribute('aria-label', text);
    return el('label', 'model-field', span(text), input);
  };
  const status = el('small', 'muted');
  status.setAttribute('role', 'status');
  const clear = check('清除密钥', false, () => {
    key.value = '';
    key.disabled = clear.checked;
  });
  const clearLabel = el('label', '', clear, '清除密钥');
  function updateEndpoint() {
    key.value = '';
    clear.checked = key.disabled = false;
    const reuse = saved.hasKey && normalize(base.value) === current;
    clearLabel.hidden = !reuse;
    key.placeholder = reuse ? '已配置 · 留空保留原密钥' : '使用本地免密服务时可留空';
    choices.replaceChildren();
  }
  updateEndpoint();
  provider.onchange = () => {
    base.value = provider.value;
    title.value = archive.value = '';
    updateEndpoint();
  };
  base.oninput = () => {
    provider.value = presets.some(([url]) => url === normalize(base.value)) ? normalize(base.value) : '';
    updateEndpoint();
  };
  const source = { env: '来自环境变量', file: '已保存到本机', none: '未配置', error: '读取失败，请重新配置' };
  function action(path, message) {
    return () => run(async () => {
      modal.querySelector('.error').textContent = '';
      status.textContent = '';
      const body = { baseUrl: normalize(base.value), key: key.value.trim(), clearKey: clear.checked,
        titleModel: title.value.trim(), archiveModel: archive.value.trim() };
      if (!body.baseUrl) throw new Error('请填写 API 地址');
      if (path !== 'models' && !body.titleModel) throw new Error('请填写对话命名模型');
      status.textContent = message;
      let response;
      try { response = await request('ai/' + path, body); }
      finally { status.textContent = ''; }
      if (path === 'models') {
        choices.replaceChildren(...response.models.map(id => new Option(id, id)));
        status.textContent = response.models.length
          ? '已获取 ' + response.models.length + ' 个模型，点击模型输入框选择或手动填写。'
          : '服务未返回模型列表，可手动输入模型 ID。';
      } else if (path === 'test') {
        status.textContent = '连接成功，当前填写的模型可用。';
      } else {
        key.value = '';
        modal.close();
        notice('大模型配置已保存，立即生效。');
      }
    }, message);
  }
  const form = box('model-form',
    box('line', el('strong', 'grow', '大模型配置'), span(source[saved.source], 'badge')),
    row('服务商', provider), row('API 地址', base), row('API 密钥', key),
    box('line', el('small', 'grow', '密钥在本机加密保存。更换地址后请重新填写。'), clearLabel),
    box('line model-heading', el('strong', 'grow', '模型分配'), button('获取模型列表', action('models', '正在获取模型列表…'))),
    choices, row('对话命名模型', title), row('归档分析模型', archive),
    el('small', '', '获取列表和测试会访问上方地址。测试仅发送示例文本，可能产生费用。'),
    status);
  form.oninput = form.onchange = () => {
    status.textContent = modal.querySelector('.error').textContent = '';
  };
  popup('系统设置', form, box('line end', button('测试连接', action('test', '正在测试连接…')),
    button('保存配置', action('settings', '正在保存配置…'), 'primary')));
  modal.addEventListener('close', () => { key.value = ''; }, { once: true });
}

async function modelSuggestions(task, ids, projectId) {
  if (!ids.length) throw new Error('请先勾选需要分析的对话或文档');
  const config = await request('ai?task=' + task);
  if (!config.origin) throw new Error('请先在左下角「系统设置」中完成大模型配置。');
  const content = task === 'title' ? '助手回答节选（每条最多 2000 字符）' : '可读文档节选（每份最多 1500 字符）';
  if (!window.confirm('本次选中 ' + ids.length + ' 项，将发送' + content + '到 ' + config.origin +
    '，模型为 ' + config.model + '。可能包含敏感内容并产生费用。仅生成建议，是否继续？')) return;
  const results = new Map();
  for (let offset = 0; offset < ids.length; offset += 4) {
    $('progress').textContent = '正在分析 ' + (offset + 1) + ' / ' + ids.length;
    const rows = await request('ai/suggest', { task, ids: ids.slice(offset, offset + 4), projectId, revision: config.revision });
    for (const row of rows) results.set(row.id, row);
  }
  return results;
}


function downloadMaterialReport(project, records) {
  const escape = value => String(value ?? '').replace(/[\r\n\t]+/g, ' ')
    .replace(/[\\`*_{}[\]()<>#+.!|~&=-]/g, '\\$&');
  const lines = ['# ' + escape(project.name) + ' · 项目资料分析', '',
    '导出于 ' + formatTime(new Date()) + '，共 ' + records.size + ' 份。仅包含已分析的文件。', '',
    '模型判断仅供参考。Office 和 PDF 只分析元数据。归档时保留原件。', ''];
  for (const { item, result, model, time } of records.values()) {
    lines.push('## ' + escape(item.displayPath), '',
      '- 来源工具 · ' + escape(tools[item.toolId]) + ' · 修改时间 ' + formatTime(item.modifiedAt),
      '- 分析模型 · ' + escape(model) + ' · 分析时间 ' + time);
    if (result.error) lines.push('- 分析失败 · ' + escape(result.error));
    else lines.push('- 来源判断 · ' + escape(result.origin), '- 时效性 · ' + escape(result.freshness),
      '- 资料价值 · ' + escape(result.value), '- 依据 · ' + escape(result.reason));
    lines.push('');
  }
  const link = el('a');
  link.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }));
  link.download = project.name.replace(/[\\/:*?"<>|]/g, '_') + '_资料分析_' + Date.now() + '.md';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

function materialAnalysis(project, chosen, recommendations, status, show) {
  const records = new Map();
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    stop.disabled = true;
    if (!stop.hidden) status.textContent = '已取消后续批次，当前批次完成后停止。';
  };
  modal.addEventListener('close', cancel, { once: true });
  const stop = button('停止后续批次', cancel);
  stop.hidden = true;
  const save = button('下载分析 Markdown', () => downloadMaterialReport(project, records), '', true);
  const start = button('AI 分析所选资料', async () => {
    const items = [...chosen].sort((a, b) => filename(a).localeCompare(filename(b), 'zh-CN', { numeric: true }));
    if (!items.length) { status.textContent = '请先勾选资料。'; return; }
    start.disabled = true;
    cancelled = false;
    let done = 0, failed = 0;
    try {
      const config = await request('ai?task=archive');
      if (cancelled || !modal.open) return;
      if (!config.origin) throw new Error('请先在左下角「系统设置」中完成大模型配置。');
      if (!window.confirm('将发送所选 ' + items.length + ' 份资料的文件名、大小、修改时间、来源线索及可读文本片段（每份最多 750 字）到 ' +
          config.origin + ' 的归档模型 ' + config.model + '。Office 和 PDF 只发送元数据。可能涉及敏感信息和费用。分析不会改变勾选或删除原件。是否继续？')) return;
      stop.hidden = stop.disabled = false;
      for (let offset = 0; offset < items.length && !cancelled && modal.open; offset += 20) {
        const batch = items.slice(offset, offset + 20);
        status.textContent = '已分析 ' + done + ' / ' + items.length + ' 份 · 失败 ' + failed + ' 份，正在处理下一批…';
        const { results } = await request('ai/materials', { projectId: project.projectId,
          ids: batch.map(i => i.itemId), revision: config.revision });
        const byId = new Map(results.map(row => [row.itemId, row]));
        for (const item of batch) {
          const result = byId.get(item.itemId) ?? { error: '未返回分析结果' };
          if (result.error) failed++;
          records.set(item.itemId, { item, result, model: config.model, time: formatTime(new Date()) });
          recommendations.set(item.itemId, result.error ? '分析失败 · ' + result.error :
            [result.category, '来源判断 ' + result.origin, '时效性 ' + result.freshness, '资料价值 ' + result.value, result.reason].join(' · '));
        }
        done += batch.length;
        save.disabled = false;
      }
      status.textContent = (cancelled ? '已停止' : '已完成') + ' · 已处理 ' + done + ' / ' + items.length +
        ' 份 · 失败 ' + failed + ' 份。勾选不变，可在归档前下载分析记录。';
    } catch (error) {
      status.textContent = '分析暂停，已处理 ' + done + ' 份。' + error.message + ' 仍可继续归档。';
    } finally {
      start.disabled = false;
      stop.hidden = true;
      if (done && modal.open) show();
    }
  });
  return { controls: box('line', start, stop, save), cancel };
}

function collectOutputs(project, materials) {
  const title = materials ? '归档全部项目资料' : '汇总项目产出';
  const groups = materials ? { all: materials.items } : { output: [], review: [], source: [], archived: [] };
  if (!materials) for (const item of data.items) {
    if (!item.projectIds?.includes(project.projectId) || item.output.kind === 'excluded') continue;
    const kind = item.archived && !item.staleArchive ? 'archived' :
      item.output.kind === 'output' && item.projectIds.length > 1 ? 'review' : item.output.kind;
    groups[kind].push(item);
  }
  const recommendations = new Map();
  const aiStatus = el('small');
  const analyse = button('AI 归档建议', () => run(async () => {
    const ids = [...chosen].filter(i => ['output','review'].includes(i.output.kind)).map(i => i.itemId);
    const rows = await modelSuggestions('archive', ids, project.projectId);
    if (!rows) return;
    const names = { keep: '建议归档', review: '建议复核', skip: '建议暂缓' };
    let valid = 0;
    for (const row of rows.values()) {
      if (row.decision) valid++;
      recommendations.set(row.id, row.decision ? names[row.decision] + ' · ' + row.reason :
        row.failed ? '模型请求失败' : '无可用文本');
    }
    aiStatus.textContent = '已获得 ' + valid + ' 条建议，勾选保持不变。请核对后复制。';
    show();
  }));
  const defaults = (materials ? groups.all : groups.output).filter(available);
  const chosen = new Set(defaults);
  const analysis = materials && materialAnalysis(project, chosen, recommendations, aiStatus, show);
  const target = field('项目归档文件夹', project.draft ?? project.archiveTargetDir ?? '');
  const labels = { all: '全部资料', output: '建议汇总', review: '待确认', source: '代码与工程文件', archived: '已归档' };
  const tabs = select(Object.entries(groups).map(([k, list]) => [k, labels[k] + ' · ' + list.length]),
    Object.keys(groups).find(k => groups[k].length) || (materials ? 'all' : 'output'), '文件分类');
  const list = box('details'), total = el('strong', 'grow');
  const confirm = button('确认复制', () => run(async () => {
    const value = target.value.trim();
    if (!value || !chosen.size) throw new Error('请选择文件并填写项目归档文件夹');
    analysis?.cancel();
    if (value !== project.archiveTargetDir) await saveTarget(project, value);
    const r = await request('archive', {
      projectId: project.projectId, itemIds: [...chosen].map(i => i.itemId),
      ...(materials ? { projectMaterials: true } : {}),
      onConflict: 'version', writeRedirectStub: false, trashSourceAfterVerify: false
    });
    notice((materials ? '已归档 ' : '已汇总 ') + r.archivedCount + ' 份 · 跳过 ' + (r.skippedDedupeCount + r.skippedConflictCount) +
      ' 份 · 失败 ' + r.failedCount + ' 份，原件保留');
    await scan();
  }, '正在复制并校验项目文件…'), 'primary');
  function update() {
    total.textContent = '已选 ' + chosen.size + ' 份 · ' + bytes(size([...chosen]));
    confirm.disabled = !chosen.size || !target.value.trim();
  }
  function show() {
    const rows = groups[tabs.value];
    list.replaceChildren();
    if (!rows.length) list.append(empty('当前分类没有文件'));
    let offset = 0;
    function more() {
      for (const item of rows.slice(offset, offset + 100)) {
        const toggle = check(item.displayPath, chosen.has(item), yes => {
          if (yes) chosen.add(item); else chosen.delete(item);
          update();
        }, item.locked);
        const reason = [tools[item.toolId], materials ? item.archived && !item.staleArchive && '已归档' : item.output.reason, item.projectIds.length > 1 && '关联多个项目',
          item.staleArchive && '原件已更新', item.locked && '使用中', bytes(item.sizeBytes)].filter(Boolean).join(' · ');
        list.append(el('label', 'line detail', toggle, box('grow', item.displayPath, el('small', '', reason),
          recommendations.has(item.itemId) ? el('strong', '', recommendations.get(item.itemId)) : null)));
      }
      offset += 100;
      if (rows.length > offset) {
        const next = button('继续显示（剩余 ' + (rows.length - offset) + ' 份）', () => { next.remove(); more(); });
        list.append(next);
      }
    }
    more();
    list.scrollTop = 0;
    update();
  }
  tabs.onchange = show;
  target.oninput = update;
  show();
  popup(title + ' · ' + project.name,
    el('small', '', materials
      ? '已跨页选中当前项目可归档的关联文件和已添加本地目录中的资料，包含原始文件和 AI 产出，不受列表筛选影响。'
      : '覆盖当前项目全部分页。只预选来源明确的新产出和更新版本，其他文件可手选。'),
    ...(materials && !project.isScanDir ? [el('small', '', '还有未关联的文件？请先通过「添加本地项目目录」补充资料。')] : []),
    ...(materials?.truncated ? [el('strong', 'orange', '扫描已达 5,000 份上限或部分目录无法读取，本次仅含已扫描资料。')] : []),
    box('line settings', materials ? null : tabs, button(materials ? '全选' : '只选建议项', () => {
      chosen.clear(); defaults.forEach(i => chosen.add(i)); show();
    }), button('清空选择', () => { chosen.clear(); show(); }), materials ? analysis.controls : analyse), aiStatus, list,
    el('small', '', '保存为此项目的归档文件夹。同名保留版本，原文件不变，不写入跳转说明。'), target,
    box('line', total, confirm));
}

function archive(items) {
  const outputs = items.filter(isOutput);
  const others = count(items) - count(outputs);
  const breakdown = '已选 ' + count(items) + ' 份：文档 ' + count(outputs) + ' 份 · 代码/图片/其他 ' + others + ' 份';
  const picker = select([], '', '归档项目');
  const path = field('归档文件夹，例如 ~/Documents/AI 归档');
  const warning = box('orange', '所选文件来自不同项目，请按项目分别归档。');
  let batch = items;
  picker.onchange = () => {
    const p = projects.get(picker.value);
    path.value = p?.draft ?? p?.archiveTargetDir ?? '';
  };
  const archiveMode = select([
    ['direct', '单文档直接归档（适合 MD / HTML / Office / PDF）'],
    ['folder', '按子目录整批归档（适合代码 / JSON 打包）'],
  ], outputs.length ? 'direct' : 'folder', '归档方式');
  const today = formatTime(new Date()).slice(0, 10).replaceAll('-', '');
  const folder = field('归档子目录名', '归档_' + today);
  archiveMode.onchange = () => { folder.hidden = archiveMode.value !== 'folder'; };
  archiveMode.onchange();
  const keepOnlyDocs = '仅归档文档（跳过代码/JSON与图片）';
  const autoTrash = '归档校验通过后自动将原文件移入回收站';
  const trashSource = check(autoTrash, false, updateConfirm);
  const confirm = button('', () => run(async () => {
    const p = projects.get(picker.value);
    const subdir = archiveMode.value === 'folder' ? folder.value.trim() : '';
    if (!path.value.trim()) throw new Error('请填写归档文件夹。');
    if (archiveMode.value === 'folder' && (!subdir || /[\\/:*?"<>|]|\.$/.test(subdir))) {
      throw new Error('请输入一个有效的子目录名，不要包含路径。');
    }
    if (trashSource.checked) {
      if (!window.confirm('归档校验后将把本次新复制的原件移入回收站（最多 ' + count(batch) + ' 份）。确定继续？')) return;
      $('progress').textContent = '正在归档、校验并回收原件，处理期间请勿重复提交或重启服务…';
    }
    if (path.value.trim() !== p.archiveTargetDir) await saveTarget(p, path.value.trim());
    const targetDir = subdir ? p.archiveTargetDir.replace(/[\\/]+$/, '') + '/' + subdir : p.archiveTargetDir;
    const r = await request('archive', { itemIds: batch.map(i => i.itemId), projectId: p.projectId,
      targetDir, onConflict: conflict, writeRedirectStub: stub, trashSourceAfterVerify: trashSource.checked });
    notice('已归档 ' + r.archivedCount + ' 份 · 跳过 ' + (r.skippedConflictCount + r.skippedDedupeCount) +
      ' 份 · 失败 ' + r.failedCount + ' 份 · 原文件移入回收站 ' + r.trashedSourceCount + ' 份' +
      (r.trashFailedCount ? ' · 移入失败 ' + r.trashFailedCount + ' 份' : ''),
      r.handoffNoticeText && copyButton('复制告知对话文本', r.handoffNoticeText));
    await scan(r.refreshed === true);
  }, '正在复制并校验文件…'), 'primary');
  function updateConfirm() {
    confirm.textContent = '确认归档 ' + count(batch) + ' 份' + (trashSource.checked ? '，校验后回收原件' : '，保留原件');
  }
  function updateBatch(onlyDocs) {
    batch = onlyDocs ? outputs : items;
    const choices = [...projects.values()].filter(p => batch.every(i =>
      i.projectIds.includes(p.projectId) || i.projectIds.includes('unclaimed')));
    const preferred = choices.find(p => p.projectId === picker.value) ||
      choices.find(p => mode === 'projects' && scope === p.projectId) ||
      choices.find(p => batch[0].projectIds.includes(p.projectId)) || choices[0];
    confirm.disabled = picker.disabled = path.disabled = !preferred;
    warning.hidden = !!preferred;
    const previous = picker.value;
    picker.replaceChildren(...choices.map(p => new Option(p.name, p.projectId)));
    picker.value = preferred?.projectId || '';
    if (previous !== picker.value) picker.onchange();
    updateConfirm();
  }
  updateBatch(false);
  popup('归档到项目', el('strong', '', breakdown),
    ...(outputs.length && others ? [el('label', '', check(keepOnlyDocs, false, updateBatch), keepOnlyDocs)] : []),
    warning, picker, path, el('small', '', '此位置将保存为项目归档文件夹。'),
    archiveMode, folder, archiveOptions(), el('label', '', trashSource, autoTrash),
    el('small', '', '仅回收本次成功复制并校验的单个文件。跳过、失败、使用中或成组目录的原件将保留。'), confirm);
}
function copyButton(label, value) {
  const b = button(label, async () => {
    try { await navigator.clipboard.writeText(value); b.textContent = '已复制'; }
    catch { popup('请手动复制', el('pre', '', value)); }
  });
  return b;
}

function sessionActions(s) {
  return box('line shortcuts', button('重命名对话', () => rename([s])), button('生成续聊包', () => handoff(s), 'primary'));
}
const renameTemplate = '{MMDD}|{type}|{topic}';
function renameActions(visibleSessions, needsFormat) {
  return box('line card settings', box('grow', el('strong', '', '共 ' + visibleSessions.length + ' 个对话 · ' +
    needsFormat.length + ' 个待规范命名'), el('small', '', '范围为当前筛选，预览后可逐条编辑并勾选。')),
    button('一键规范对话名 (' + needsFormat.length + ')', () =>
      previewRename(needsFormat, { template: renameTemplate }), 'primary', !needsFormat.length),
    button('手动批量重命名 (' + visibleSessions.length + ')', () => rename(visibleSessions, true),
      '', !visibleSessions.length));
}

function rename(list, batch = false) {
  if (batch) list = list.filter(isMainSession);
  const input = field(batch ? '改名模板' : '新对话名', batch ? renameTemplate : sessionName(list[0]));
  popup(batch ? '批量重命名' : '重命名对话', input, button('预览新名称', () => {
    const value = input.value.trim();
    if (!value) return input.focus();
    previewRename(list, batch ? { template: value } : { overrides: { [sessionKey(list[0])]: { customTitle: value } } });
  }, 'primary'));
}
function previewRename(list, options) {
  run(async () => {
    const rows = await request('rename/preview', { sessionIds: list.map(sessionKey), ...options });
    const details = box('details rename-list');
    const controls = [];
    let preChecked = 0;
    for (const row of rows) {
      const preselected = !!(row.hasRealTopic && row.proposedTitle &&
        row.proposedTitle !== row.currentCanonicalTitle);
      if (preselected) preChecked++;
      const current = sessions.get(sessionKey(row));
      const oldTitle = current ? titleOf(current) : (row.currentCanonicalTitle || row.sessionId || '');
      const input = field('新对话名', row.proposedTitle || '');
      input.className = 'rename-input';
      const state = { row, input, checked: preselected };
      const checkbox = check(row.proposedTitle || oldTitle || '选择对话', preselected, value => {
        state.checked = value;
      });
      state.checkbox = checkbox;
      input.oninput = () => {
        const hasText = input.value.trim().length > 0;
        checkbox.checked = hasText;
        state.checked = hasText;
      };
      controls.push(state);
      details.append(box('detail rename-row', checkbox,
        box('grow rename-field',
          box('line rename-title', span(oldTitle, 'clip rename-old'), span('→', 'muted'), input),
          el('small', '', tools[row.toolId] + ' · ' + (row.willNativeRename ? '将同步写入原工具' : '仅在本机显示')),
          row.hasRealTopic ? null : el('small', 'orange rename-hint', '无自动摘要（请手填新名称后勾选）'))));
    }
    const summary = box('line rename-summary',
      span('已预勾选 ' + preChecked + ' 个', 'badge green'),
      span('跳过 ' + (rows.length - preChecked) + ' 个', 'badge muted'));
    const aiStatus = el('small');
    const generate = button('AI 阅读回答拟标题', () => run(async () => {
      const batch = controls.filter(c => c.checked);
      const rows = await modelSuggestions('title', batch.map(c => sessionKey(c.row)));
      if (!rows) return;
      let updated = 0, failed = 0;
      for (const control of batch) {
        const suggestion = rows.get(sessionKey(control.row));
        if (suggestion?.title) {
          control.input.value = suggestion.title;
          updated++;
        } else if (suggestion?.failed) failed++;
      }
      aiStatus.textContent = '已拟标题 ' + updated + ' 个 · 缺少回答 ' + (batch.length - updated - failed) +
        ' 个 · 请求失败 ' + failed + ' 个。未生成的保留原预览。';
    }));
    popup('确认新名称', summary, box('line', generate, aiStatus), details, button('应用改名', () => run(async () => {
      const items = controls.filter(control => control.checked).map(control => ({
        toolId: control.row.toolId,
        sessionId: control.row.sessionId,
        newTitle: control.input.value.trim(),
      }));
      if (!items.length) throw new Error('请先选择对话');
      if (items.some(item => !item.newTitle)) throw new Error('请填写新对话名');
      const result = await request('rename/apply', { items });
      applyRenameResult(result);
      const reasons = [...new Set(result.results.filter(row => row.error).map(row => tools[row.toolId] + ' ' + row.error))];
      notice(['已同步 ' + result.nativeRenamed + ' 个 · 本机改名 ' + result.localAliased + ' 个 · 失败 ' + result.failed + ' 个',
        ...reasons].join(' · '));
    }), 'primary', !rows.length));
  }, '正在生成改名预览…');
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
      new Date(s.updatedAt).toLocaleDateString() + ' · ' + count(s.docs) + ' 个文件')), sessionActions(s)));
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
