'use strict';

const $ = id => document.getElementById(id);
const aiTools = { antigravity: 'Antigravity', codex: 'Codex', workbuddy: 'WorkBuddy' };
const tools = { ...aiTools, workspace: '本地项目' };
const search = $('search'), drawer = $('drawer'), modal = $('modal'), viewer = $('viewer');
const modes = { projects: '按项目看', sessions: '按对话看', clean: '存储管理' };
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
const pending = i => AgentBayLogic.pending(i);
const backup = i => AgentBayLogic.backup(i);
const safe = i => AgentBayLogic.safe(i);
const canReview = i => !i.locked && !i.isDirectoryGroup && i.riskTier !== 'protected' &&
  !i.staleArchive && !i.copyUnavailable && ((safe(i) && !i.isWorkspaceFile) || i.archived);
const available = i => !i.locked && (mode !== 'clean' || canReview(i));
const selected = new Set(), drafts = new Map();
let data, projects, sessions, docs, garbage, scope = '', mode = 'projects';
let showTemporary = localStorage.getItem('showTemporaryProjects') === 'true';
let onlyWithDocs = false, page = 0, busy = false;
let fileDay = '', visibleFiles = new Set();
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
    if (child === false) continue;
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
    if (response.status === 404 && path === 'archive-jobs') throw new Error('请在 AgentBay 托盘菜单中重启服务，加载任务中心。');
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
  return AgentBayLogic.isDocument(item);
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
    if (safe(item)) { if (canReview(item)) garbage.push(item); continue; }
    if (!isDocument(item)) continue;
    docs.push(item);
    if (session) session.docs.push(item);
    for (const id of item.projectIds) projects.get(id)?.docs.push(item);
  }
  garbage = AgentBayLogic.uniqueStorageItems(data.items)
    .filter(i => i.riskTier !== 'protected' && safe(i) && canReview(i));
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
    originalStates.clear();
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
  fileDay = '';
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
const formattedTitle = /^\d{4}[|｜][^|｜]+[|｜].+$/;
const needsFormatting = s => !s.titleConfirmed && !!(s.nativeTitle || s.suggestedTopic ||
    (s.canonicalTitle && s.canonicalTitle !== s.sessionId)) &&
  !formattedTitle.test((s.canonicalTitle || '').trim());
function render() {
  navigation();
  const project = mode === 'projects' && projects.get(scope);
  const scopedSession = mode === 'sessions' && scope ? sessions.get(scope) : null;
  const session = scopedSession && isMainSession(scopedSession) ? scopedSession : null;
  const items = project?.docs || session?.docs || (mode === 'sessions' ? sessionDocs() : docs);
  $('title').textContent = project?.name || (session ? titleOf(session) : {
    projects: '全部项目', sessions: '全部对话', clean: '存储管理', history: '会话治理与历史记录'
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
      ...(project && project.projectId !== 'unclaimed' ? ['归档项目资料', '汇总项目产出'].map((label, index) =>
        button(label, () => run(async () => {
          const materials = await request('projects/' + encodeURIComponent(project.projectId) + '/materials');
          collectOutputs(project, materials, index === 1);
        }, '正在读取项目资料…'), index ? '' : 'primary')) : []),
      addDirectoryButton()));
  }
  if (mode === 'projects' && !scope) {
    const all=[...sessions.values()].filter(isMainSession);
    const counts=AgentBayLogic.organizeCounts(data.items, projects);
    $('actions').append(workbenchPanel(counts));
    $('actions').append(box('line settings',
      el('strong','grow','待整理 · '+counts.total+' 份文件 · '+all.filter(needsFormatting).length+' 条标题待核对'),
      button('开始整理',()=>run(()=>organize(all,counts.waiting),'正在生成本地整理方案…'),'primary')));
  }
  if (mode === 'sessions' && !scope) {
    const visibleSessions = [...sessions.values()].filter(s => isMainSession(s) && visibleSession(s));
    const needsFormat = visibleSessions.filter(needsFormatting);
    $('actions').append(renameActions(visibleSessions, needsFormat), conversationActions(visibleSessions));
  }
  if (project) $('actions').append(settings(project), conversationActions([...sessions.values()].filter(s => isMainSession(s) && s.projectIds.includes(project.projectId)), project));
  if (project?.archiveTargetDir && project.projectId!=='unclaimed')
    $('actions').append(button('核对归档版本',()=>run(()=>versionView(project),'正在核对原件和归档内容…')));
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
    }, 'plain'), button('预览回收', () => trash(items), 'danger', !items.some(canReview)));
  if (mode !== 'clean') bar.append(button('归档到项目', () => archive(items), 'primary'));
}

const statusOptions = {
  '': ['全部状态', () => true],
  available: ['仅看可预览回收', canReview],
  pending: ['未归档', pending],
  archived: ['已归档（回收前需核验）', i => i.archived && !i.copyUnavailable && !i.staleArchive && !i.locked],
  missing: ['归档副本异常', i => i.copyUnavailable],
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
  const matches = items.filter(i => AgentBayLogic.matchesDay(i.modifiedAt, fileDay) && (!tool || tool === i.toolId) && statusOptions[statusFilter][1](i));
  const groups = { doc: [], image: [], code: [], all: matches };
  for (const item of matches) groups[fileGroup(item)]?.push(item);
  const rows = groups[docType].sort(sortOptions[order][1]), limit = 100;
  page = Math.min(page, Math.max(0, Math.ceil(rows.length / limit) - 1));
  const current = rows.slice(page * limit, (page + 1) * limit);
  visibleFiles = new Set(current.map(i=>i.itemId));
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
  const date = field('修改日期',fileDay);
  date.type='date';
  date.setAttribute('aria-label','修改日期');
  date.onchange=()=>{fileDay=date.value;page=0;render();};
  const bar = box('line filter-bar', status, source, date, sort,
    button('重置筛选', () => { resetFilters(); render(); }, 'plain'),
    el('label', '', selector(current, '全选本页'), '全选本页'),
    ...(rows.length>limit ? [el('label','',selector(rows,'选择全部匹配项'),'选择全部匹配项（'+rows.length+'）')] : []));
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
  const status = i.locked ? ['使用中','muted'] : i.copyUnavailable ? ['归档副本异常','red'] : i.staleArchive ? ['原文件已更新','red'] :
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
  modal.replaceChildren(box('line', h, closeButton(modal)), ...children.filter(child=>child!=null && child!==false), box('error'));
  if (!modal.open) modal.showModal();
}
function inspect(i) {
  const name = filename(i);
  const type = fileTypeInfo(i);
  const status = i.locked ? ['使用中','muted'] : i.copyUnavailable ? ['归档副本异常','red'] : i.staleArchive ? ['原文件已更新','red'] :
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
    basic, el('small','',tools[i.toolId]+' · '+i.displayPath),
    i.archived ? button('打开已核验的归档副本',()=>request('items/'+encodeURIComponent(i.itemId)+'/archive-open',{reveal:false}).catch(e=>fail(e.message))) : '' ,
    box('line',
      button('预览文件内容', () => openPreview(i), 'primary'),
      button('用本机软件打开', () => openLocal(false))),
    box('error'),
    box('grow'),
    box('line',
      button('归档此文档', () => archive([i]), '', i.locked),
      button('预览回收', () => trash([i]), 'danger', !canReview(i))));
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
function applyRenameResult(result, close=true) {
  if (close) modal.close();
  const stored = new Map((data?.sessions || []).map(s => [sessionKey(s), s]));
  for (const row of result.results) {
    if (row.error !== undefined) continue;
    const key = row.toolId + ':' + row.sessionId;
    const live = sessions?.get(key);
    if (live) {
      live.canonicalTitle = row.newTitle;
      live.isLocalAlias = row.isLocalAlias;
      live.titleConfirmed = true;
    }
    const base = stored.get(key);
    if (base) {
      base.canonicalTitle = row.newTitle;
      base.isLocalAlias = row.isLocalAlias;
      base.titleConfirmed = true;
    }
  }
  render();
}

function trash(items, keeper) {
  run(async () => {
    const allowConfirmItems = items.some(i => i.riskTier === 'confirm' || backup(i));
    const plan = await request('dry-run', { itemIds: items.map(i => i.itemId), allowConfirmItems, keepId:keeper?.itemId });
    const byId = new Map(items.map(i => [i.itemId, i]));
    const accepted = plan.items.filter(e => e.action === 'trash_clean').map(e => byId.get(e.itemId));
    const details = box('details');
    for (const entry of plan.items) {
      const i = byId.get(entry.itemId);
      const warning = i.staleArchive ? '原文件已更新' : pending(i) && !safe(i) ? '尚未归档' : '';
      details.append(box('detail', box('', i.displayPath),
        el('small', warning ? 'red' : '', [tools[i.toolId], entry.action === 'trash_clean' ? '移入回收站' : '跳过', entry.reason, warning,
          i.fileCount && i.fileCount + ' 个文件', bytes(i.sizeBytes)].filter(Boolean).join(' · '))));
    }
    popup('清理前确认', keeper && el('strong','','指定保留 · '+tools[keeper.toolId]+' · '+keeper.displayPath),
      el('small','','涉及文件大小 '+bytes(size(items))+' · 预计可回收 '+bytes(size(accepted))+'。移入回收站后可从系统回收站恢复。'),
      el('strong', '', '将移入系统回收站 ' + count(accepted) + ' 个文件 · ' +
      bytes(size(accepted)) + '，跳过 ' + (items.length - accepted.length) + ' 项'),
      box('', '回收后原路径将失效。仍需原工具读写时请取消。预览有效期 2 分钟。'), details,
      box('line end', button('取消', () => modal.close()), button('确认回收 '+count(accepted)+' 份文件', () => run(async () => {
        if (accepted.some(i => !safe(i)) && !window.confirm('再次确认回收已核验的原件？原工具可能无法继续访问。')) return;
        const r = await request('clean', { planId: plan.planId, allowConfirmItems });
        notice('已移入回收站 ' + r.trashedCount + ' 项 · 跳过 ' + r.skippedCount + ' 项 · 失败 ' + r.failedCount + ' 项' +
          (r.failedCount ? '。请重新扫描并核对回收站后再操作。' : ''));
        applyCleanResult(r);
        if (r.errors.length) popup('清理结果 · 请核对',el('small','','已回收 '+r.trashedCount+' · 未处理 '+r.skippedCount+' · 失败 '+r.failedCount),
          box('details',...r.errors.map(msg=>{const [id,...rest]=msg.split(' ');return box('detail',byId.get(id)?.displayPath||id,' · '+rest.join(' '));})));
      }, '正在移入回收站…'), 'danger', !accepted.length)));
  }, '正在核对文件…');
}

function toolState(id) {
  return ({available:'可用',missing:'未发现',denied:'无权限',partial:'部分可读',unsupported:'格式不支持'})[data.toolStatus?.[id]] || '状态未知';
}

function locateItem(i) {
  if (!i || i.riskTier === 'protected') {
    notice('保护项不展示路径，也不提供定位或归档操作。');
    return;
  }
  request('items/' + encodeURIComponent(i.itemId) + '/open', { reveal: true })
    .catch(error => notice(error.message));
}

function showWorkbenchDetails(projectName, category, items) {
  const rows = box('details workbench-details');
  rows.open = true;
  for (const item of items) {
    if (item.riskTier === 'protected') {
      rows.append(box('line detail', span('受保护项', 'badge'), span('不展示路径和正文', 'grow clip'), span(bytes(item.sizeBytes))));
      continue;
    }
    const open = button(item.displayPath, () => { modal.close(); inspect(item); }, 'plain clip grow');
    open.title = item.displayPath;
    const row = box('detail', box('line', span(tools[item.toolId] || item.toolId || '未知工具', 'badge'),
      open, span(bytes(item.sizeBytes), 'size')));
    const reason = AgentBayLogic.exceptionReason(item, projects);
    if (category === '异常' && reason) row.append(el('small', 'orange', reason));
    rows.append(row);
  }
  if (!items.length) rows.append(el('small', '', '该分类当前没有匹配项。'));
  popup(projectName + ' · ' + category + '明细',
    el('strong', '', items.length + ' 份文件 · ' + bytes(size(items))),
    el('small', '', '数字与下方明细使用同一筛选条件；时间筛选只影响浏览，不会抹掉遗留任务。'), rows);
}

function workbenchPanel(counts) {
  const card = box('card workbench');
  const badgeClass = counts.complete ? 'green' : counts.noNew ? 'orange' : '';
  card.append(box('line', el('h3', 'grow', '工作台 · 按项目查看'),
    span(counts.message || ('待整理 ' + counts.total + ' 项'), 'badge ' + badgeClass)));
  const scanStatus = Object.keys(aiTools).map(id => tools[id] + '：' + toolState(id)).join('　');
  card.append(box('line meta', span('扫描状态 · ' + scanStatus, 'grow clip'),
    span('上次整理 ' + (data.lastReview ? formatTime(data.lastReview) : '暂无'))));
  if (counts.complete) card.append(el('small', 'green', '已整理完毕：当前没有待整理的文件。'));
  else if (counts.noNew) card.append(el('small', 'orange', '本次没有新增，仍有 ' + counts.total + ' 项未处理。'));
  else card.append(el('small', '', '点击任一数字查看匹配明细。主按钮“开始整理”只为勾选的条目生成方案。'));
  const added = counts.addedItems || counts.waiting.filter(i => !i.seenBefore);
  const changed = counts.changedItems || counts.waiting.filter(i => i.staleArchive || i.copyUnavailable);
  const legacy = counts.legacyItems || counts.waiting.filter(i => i.seenBefore);
  const exceptions = counts.exceptionItems || counts.waiting.filter(i => !!AgentBayLogic.exceptionReason(i, projects));
  card.append(box('line workbench-metrics',
    button('新增 ' + added.length, () => showWorkbenchDetails('全部项目', '新增', added), 'plain'),
    button('变化 ' + changed.length, () => showWorkbenchDetails('全部项目', '变化', changed), 'plain'),
    button('遗留 ' + legacy.length, () => showWorkbenchDetails('全部项目', '遗留', legacy), 'plain'),
    button('异常 ' + exceptions.length, () => showWorkbenchDetails('全部项目', '异常', exceptions), 'plain')));
  const stats = AgentBayLogic.projectCounts(data.items, projects);
  for (const project of projects.values()) {
    if (stats[project.projectId]) continue;
    if (project.projectId === 'unclaimed') continue;
    if (!project.docs.length && !project.sessionCount && !project.isScanDir) continue;
    stats[project.projectId] = {
      projectId: project.projectId, name: project.name,
      total: 0, added: 0, changed: 0, legacy: 0, exceptions: 0,
      items: { all: [], added: [], changed: [], legacy: [], exceptions: [] },
      complete: true, noNew: false, state: 'complete', message: '已整理完毕',
    };
  }
  const rows = Object.values(stats)
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'zh-CN'));
  if (rows.length) {
    const projectList = box('workbench-projects');
    for (const row of rows) {
      const projectName = row.name || projects.get(row.projectId)?.name || row.projectId;
      const metric = (category, key, list) => button(category + ' ' + row[key],
        () => showWorkbenchDetails(projectName, category, list), 'plain');
      projectList.append(box('line workbench-row',
        box('grow', el('strong', 'clip', projectName), el('small', '', row.message || ('待整理 ' + row.total + ' 项'))),
        metric('新增', 'added', row.items.added),
        metric('变化', 'changed', row.items.changed),
        metric('遗留', 'legacy', row.items.legacy),
        metric('异常', 'exceptions', row.items.exceptions)));
    }
    card.append(projectList);
  }
  return card;
}

function storageSummary() {
  const stats = AgentBayLogic.storageStats(data.items);
  const groups = (title, pairs, filterOf, labelOf = value => value) => {
    const group = box('storage-stat-group', el('small', '', title));
    const line = box('line storage-stats');
    if (!pairs.length) line.append(span('暂无数据', 'muted'));
    for (const [key, value] of pairs) {
      const label = labelOf(key);
      line.append(button(label + ' · ' + bytes(value),
        () => showStorageDetails(filterOf(key), title + ' · ' + label), 'plain'));
    }
    group.append(line);
    return group;
  };
  const incomplete = Object.keys(aiTools).filter(id => data.toolStatus?.[id] && data.toolStatus[id] !== 'available');
  const scope = '统计范围：' + Object.keys(aiTools).map(id => tools[id] + ' ' + toolState(id)).join('、') +
    (incomplete.length ? '；' + incomplete.map(id => tools[id]).join('、') + ' 未完整读取，未读取部分不计入，也不代表为零。' : '。');
  return box('card storage-summary', el('strong', '', '已扫描 ' + bytes(stats.totalBytes) + ' · 按路径去重 · ' + stats.count + ' 个路径'),
    groups('按磁盘', stats.byDisk, key => ({ dimension: 'disk', value: key })),
    groups('按类别', stats.byType, key => ({ dimension: 'type', value: key })),
    groups('按工具', stats.byTool, key => ({ dimension: 'tool', value: key }), key => tools[key] || key),
    el('small', '', '点击任一统计查看匹配明细。分类、大文件和重复组有重叠，不累计为可释放空间。'),
    el('small', '', scope));
}

function showStorageDetails(filter, title) {
  const items = AgentBayLogic.storageDetails(data.items, filter);
  const rows = box('details storage-details');
  rows.open = true;
  for (const item of items) {
    if (item.masked || item.riskTier === 'protected') {
      rows.append(box('line detail', span(tools[item.toolId] || item.toolId || '未知工具', 'badge'),
        span('受保护项 · 不展示路径和正文', 'grow clip'), span(bytes(item.sizeBytes), 'size')));
      continue;
    }
    const open = button(item.displayPath, () => { modal.close(); inspect(item); }, 'plain clip grow');
    open.title = item.displayPath;
    rows.append(box('line detail', span(tools[item.toolId] || item.toolId || '未知工具', 'badge'),
      open, span(bytes(item.sizeBytes), 'size')));
  }
  if (!items.length) rows.append(el('small', '', '该统计下没有匹配的路径。'));
  popup(title + ' · 匹配明细',
    el('strong', '', items.length + ' 个路径 · ' + bytes(size(items))),
    el('small', '', '同一物理路径只计一次。受保护项仅显示工具与占用，不展示路径和正文。'), rows);
}

function cleanup() {
  const o = data.overview;
  const metric = (name, value) => box('grow', el('small', '', name), el('strong', '', value));
  $('content').append(box('hero card', box('line', box('grow', '可预览的缓存与日志',
    box('amount', (size(garbage) / 1024 ** 3).toFixed(2), span(' GB 缓存垃圾')),
    el('small', '', count(garbage) + ' 个文件 · ' + bytes(size(garbage)))),
    button('预览所选缓存', () => {const batch=garbage.filter(i=>selected.has(i));if(batch.length)trash(batch);else notice('请先展开工具类别并勾选缓存');}, 'primary', !garbage.length)),
    box('line metrics', metric('已归档文档', o.archivedCount + ' 份'), metric('本次已移入回收站', bytes(o.trashedBytes)),
      metric('实际释放空间', '未测量')), el('small', '', '清空系统回收站后才会释放空间。')));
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
    const items = AgentBayLogic.uniqueStorageItems(data.items).filter(i => i.toolId === id);
    const caches = items.filter(i => safe(i) && canReview(i));
    const history = items.filter(i => i.riskTier !== 'protected' && (backup(i) || i.riskTier === 'history'));
    cards.append(box('card tool', box('line', span(tools[id][0], 'mark ' + id), el('h3', '', tools[id]), span(toolState(id) + (items.length?' · '+bytes(size(items)):''))),
      section('可安全清理的缓存与日志', caches), section('备份与历史文件（有效归档才可选）', history),
      el('small', '', '🛡 已自动保护 ' + items.filter(i => i.riskTier === 'protected').length +
        ' 项账号、记忆与核心数据库（禁止清理）')));
  }
  $('content').append(storageSummary(),cards,button('按保留期限查看对话',retentionView),button('检查重复成果',()=>run(async()=>{
    const {groups,skipped}=await request('duplicates',{});
    const byId=new Map(data.items.map(i=>[i.itemId,i]));
    const results=box('details');
    for(const [n,ids] of groups.entries()){
      results.append(el('strong','','第 '+(n+1)+' 组 · '+ids.length+' 份'));
      const group=ids.map(id=>byId.get(id)).filter(Boolean);
      const chosen=new Set();
      const keeper=select([['','指定保留文件'],...group.map(i=>[i.itemId,tools[i.toolId]+' · '+i.displayPath])],'','指定保留文件');
      const preview=button('预览回收所选副本',()=>trash([...chosen],byId.get(keeper.value)),'',true);
      const controls=[];
      function refresh() {
        for(const [item,toggle] of controls) {
          const keep=item.itemId===keeper.value;
          toggle.disabled=keep||!canReview(item);
          if (keep) { chosen.delete(item);toggle.checked=false; }
        }
        preview.disabled=!keeper.value||!chosen.size;
      }
      for(const item of group) {
        const toggle=check(item.displayPath,false,on=>{if(on)chosen.add(item);else chosen.delete(item);refresh();},!canReview(item));
        controls.push([item,toggle]);
        const refs=item.projectIds.map(id=>projects.get(id)?.name).filter(Boolean);
        results.append(el('label','line detail',toggle,box('grow',tools[item.toolId]+' · '+item.displayPath,
          el('small','',bytes(item.sizeBytes)+' · '+refs.join('、')+' · '+(canReview(item)?'已归档，回收前复核':'不可回收')))));
      }
      keeper.onchange=refresh;
      results.append(box('line',keeper,preview));
    }
    popup('重复成果 · '+groups.length+' 组',el('small','','仅核对可读的成果文件。无法核实 '+skipped+' 份。内容相同不代表可以删除。'),results);
  },'正在本地核对同大小文件的内容…')));
  const largest = AgentBayLogic.largeFiles(data.items, 10);
  const large = box('card large-files', el('h3', '', '大文件占用前 10'),
    el('small', '', '按大小排序，同一物理路径只列一次。可定位到原文件，或复用现有归档预览加入归档。保护项不在此处展示路径。'));
  for (const i of largest) {
    const row = box('line detail large-row', span(tools[i.toolId] || i.toolId || '未知工具', 'badge'),
      span(i.displayPath, 'grow clip'), span(bytes(i.sizeBytes), 'size'),
      button('定位', () => locateItem(i), 'plain'),
      button('加入归档', () => archive([i]), 'primary', !!i.locked),
      button('查看', () => inspect(i), 'plain'));
    row.title = i.displayPath;
    large.append(row);
  }
  if (largest.length) $('content').append(large);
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
async function saveTarget(project, value, confirmed=false) {
  if(!confirmed && value!==project.archiveTargetDir && !window.confirm('保存项目归档位置 '+value+'？只影响后续写入。明文档案可能含敏感信息，请核对同步和共享范围。')) throw Error('已取消位置变更');
  const saved = await request('projects/' + encodeURIComponent(project.projectId) + '/target', { archiveTargetDir: value });
  project.archiveTargetDir = saved.archiveTargetDir;
  delete project.draft;
}
function settings(p) {
  const path = field('例如 ~/Documents/AI 归档', p.draft ?? p.archiveTargetDir);
  path.className = 'grow';
  path.oninput = () => { p.draft = path.value; };
  return box('line card settings', el('strong', '', '归档文件夹'), path,
    button('从归档根目录生成',()=>run(async()=>{
      const preview=await request('projects/'+encodeURIComponent(p.projectId)+'/library',{archiveTargetDir:path.value.trim()});
      if (!window.confirm('项目目录将设为 '+preview.archiveTargetDir+'，所在磁盘可用 '+bytes(preview.free)+
        '。确认执行归档时才创建文件夹，已有档案不会移动。问答以明文保存，请检查同步和共享范围。')) return;
      await saveTarget(p,preview.archiveTargetDir,true);
      path.value=p.archiveTargetDir;
      notice('项目归档位置已保存');
    })),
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


const adviceLabels = { keep: '建议归档', review: '需复核', skip: '建议暂缓' };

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
    else lines.push('- 归档建议 · ' + (adviceLabels[result.decision] || '需复核'), '- 类型 · ' + escape(result.category), '- 来源判断 · ' + escape(result.origin), '- 时效性 · ' + escape(result.freshness),
      '- 资料价值 · ' + escape(result.value), '- 依据 · ' + escape(result.reason));
    lines.push('');
  }
  const link = el('a');
  link.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }));
  link.download = project.name.replace(/[\\/:*?"<>|]/g, '_') + '_资料分析_' + Date.now() + '.md';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

function materialAnalysis(project, candidates, chosen, recommendations, status, show, decisions, others) {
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
  const apply = button('采用文档建议', () => {
    for (const item of candidates) {
      const decision = decisions.get(item.itemId);
      if (decision === 'keep') chosen.add(item);
      if (decision === 'skip') chosen.delete(item);
    }
    status.textContent = '已选中建议归档的文档，取消了建议暂缓的文档。其余勾选不变，请核对后提交。';
    show();
  });
  apply.hidden = true;
  const scope = select([['docs','待归档文档 · '+candidates.length],['other','非文档元数据 · '+others.length],['all','全部待归档资料 · '+(candidates.length+others.length)]],
    candidates.length ? 'docs' : 'other','AI 分析范围');
  const start = button('AI 分析', async () => {
    const items = (scope.value==='docs' ? [...candidates] : scope.value==='other' ? [...others] : [...candidates,...others]).sort((a, b) => filename(a).localeCompare(filename(b), 'zh-CN', { numeric: true }));
    if (!items.length) { status.textContent='该范围没有待分析资料'; return; }
    start.disabled = true;
    cancelled = false;
    let done = 0, failed = 0;
    try {
      const config = await request('ai?task=archive');
      if (cancelled || !modal.open) return;
      if (!config.origin) throw new Error('请先在左下角「系统设置」中完成大模型配置。');
      if (!window.confirm('将分析「' + scope.selectedOptions[0].textContent + '」共 ' + items.length + ' 份资料，与当前勾选无关。发送文档的文件名、大小、修改时间、来源线索及可读文本片段（每份最多 750 字）到 ' +
          config.origin + ' 的归档模型 ' + config.model + '。Office 和 PDF 只发送元数据。可能涉及敏感信息和费用。分析不会改变勾选或删除原件。是否继续？')) return;
      records.clear(); decisions.clear(); recommendations.clear();
      apply.hidden = true;
      save.hidden = save.disabled = true;
      show();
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
          else decisions.set(item.itemId, result.decision || 'review');
          records.set(item.itemId, { item, result, model: config.model, time: formatTime(new Date()) });
          recommendations.set(item.itemId, result.error ? '分析失败 · ' + result.error :
            [adviceLabels[result.decision] || '需复核', result.category, '来源判断 ' + result.origin, '时效性 ' + result.freshness, '资料价值 ' + result.value, result.reason].join(' · '));
        }
        done += batch.length;
        save.hidden = save.disabled = false;
      }
      status.textContent = (cancelled ? '已停止' : '已完成') + ' · 已处理 ' + done + ' / ' + items.length +
        ' 份 · 失败 ' + failed + ' 份。勾选不变，可在归档前下载分析记录。';
    } catch (error) {
      status.textContent = '分析暂停，已处理 ' + done + ' 份。' + error.message + ' 仍可继续归档。';
    } finally {
      start.disabled = false;
      stop.hidden = true;
      if (done && modal.open) {
        const counts = { keep: 0, skip: 0, review: 0 };
        for (const decision of decisions.values()) counts[decision]++;
        status.textContent += ' 建议归档 ' + counts.keep + ' · 需复核 ' + counts.review + ' · 建议暂缓 ' + counts.skip;
        apply.hidden = !candidates.some(i=>['keep','skip'].includes(decisions.get(i.itemId)));
        show();
      }
    }
  });
  save.hidden = true;
  return { controls: box('line settings', scope, start, stop, apply, save), cancel };
}

function collectOutputs(project, materials, outputsOnly = false) {
  const title = outputsOnly ? '汇总项目产出' : '归档项目资料';
  const groups = { doc: [], code: [], image: [], other: [], all: materials.items };
  const labels = { doc: '文档', code: '代码与配置', image: '图片与媒体', other: '其他文件', all: '所有类型' };
  const archived = item => item.archived && !item.copyUnavailable && !item.staleArchive;
  const suggested = item => item.output.kind === 'output' && item.projectIds.length === 1;
  for (const item of materials.items) {
    const kind = item.output.kind === 'source' ? 'code' :
      /\.(rtf|od[stp]|wps|et|dps|xlsm|docm|pptm)$/i.test(item.displayPath) ? 'doc' :
      /\.(mp[34]|wav|mov|webm|avi|m4a|flac|bmp|tiff?|heic)$/i.test(item.displayPath) ? 'image' : fileGroup(item);
    groups[kind].push(item);
  }
  const candidates = groups.doc.filter(i => available(i) && !archived(i));
  const defaults = candidates.filter(i => !outputsOnly || suggested(i));
  const chosen = new Set(defaults);
  const recommendations = new Map(), decisions = new Map();
  const aiStatus = el('small', '', candidates.length
    ? '手动发起后仅提供归档建议，不参与清理。'
    : '没有待归档文档。可分析非文档的文件名和来源线索，仅供复核。');
  const others = [...groups.code,...groups.image,...groups.other].filter(i=>available(i)&&!archived(i));
  const analysis = materialAnalysis(project, candidates, chosen, recommendations, aiStatus, show, decisions, others);
  const target = field('项目归档文件夹', project.draft ?? project.archiveTargetDir ?? '');
  const tabs = select(Object.entries(groups).map(([k, list]) => [k, labels[k] + ' · ' + list.length]),
    groups.doc.length ? 'doc' : 'all', '文件分类');
  const filter = select([['all','全部状态'], ['new','新增或更新'], ['archived','已归档'], ['selected','已勾选'],
    ...(outputsOnly ? [['output','明确产出'], ['reviewSource','来源待确认']] : []),
    ...Object.entries(adviceLabels).map(([k,v]) => [k, 'AI · ' + v])], 'all', '文件状态');
  function visible() {
    return groups[tabs.value].filter(i => {
      switch (filter.value) {
        case 'all': return true;
        case 'selected': return chosen.has(i);
        case 'new': return !archived(i);
        case 'archived': return archived(i);
        case 'output': return suggested(i);
        case 'reviewSource': return !suggested(i);
        default: return decisions.get(i.itemId) === filter.value;
      }
    });
  }
  const selectVisible = button('全选当前结果', () => {
    visible().filter(available).forEach(i => chosen.add(i)); show();
  });
  const list = box('details'), total = el('strong', 'grow');
  const confirm = button('确认复制', () => run(async () => {
    const value = target.value.trim();
    if (!value || !chosen.size) throw new Error('请选择文件并填写项目归档文件夹');
    analysis?.cancel();
    const hidden=[...chosen].filter(i=>!visible().includes(i)).length;
    if(hidden) {tabs.value='all';filter.value='selected';show();throw Error('有 '+hidden+' 份勾选在筛选外，已列出全部勾选，请再次核对。');}
    if (value !== project.archiveTargetDir) await saveTarget(project, value);
    const selectedItems = [...chosen];
    await queueArchive({
      projectId: project.projectId, itemIds: selectedItems.map(i => i.itemId),
      projectMaterials: true, classify: true, expectedTarget:project.archiveTargetDir,
      onConflict: 'version', writeRedirectStub: false, trashSourceAfterVerify: false
    }, selectedItems);
  }, '正在生成归档预览…'), 'primary');
  function update() {
    const counts = ['doc','code','image','other'].map(k => [labels[k], groups[k].filter(i => chosen.has(i)).length]);
    total.textContent = '已选 ' + chosen.size + ' 份 · ' + bytes(size([...chosen])) + '  ' +
      counts.filter(([,n]) => n).map(([label,n]) => label + ' ' + n).join(' / ');
    confirm.disabled = !chosen.size || !target.value.trim();
  }
  function show() {
    const rows = visible();
    selectVisible.disabled = !rows.length;
    selectVisible.textContent = '全选当前结果（' + rows.length + '）';
    list.replaceChildren();
    if (!rows.length) list.append(empty('当前分类没有文件'));
    let offset = 0;
    function more() {
      for (const item of rows.slice(offset, offset + 100)) {
        const toggle = check(item.displayPath, chosen.has(item), yes => {
          if (yes) chosen.add(item); else chosen.delete(item);
          update();
        }, item.locked);
        const reason = [tools[item.toolId], archived(item) && '已归档', item.output.reason, item.projectIds.length > 1 && '关联多个项目',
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
  filter.onchange = () => { if (['keep','review','skip'].includes(filter.value)) tabs.value='all'; show(); };
  target.oninput = update;
  show();
  popup(title + ' · ' + project.name,
    el('strong','',title+'，共 '+materials.items.length+' 项，其中 '+materials.items.filter(i=>!visibleFiles.has(i.itemId)).length+' 项未在当前列表显示'),
    el('small', '', outputsOnly
      ? '默认只选来源明确的新增或更新文档。AI 同时分析来源待确认的文档。'
      : '默认选择新增或更新的文档，包含原始资料和 AI 产出。切换分类保留勾选。'),
    ...(materials && !project.isScanDir ? [el('small', '', '还有未关联的文件？请先通过「添加本地项目目录」补充资料。')] : []),
    ...(materials?.truncated ? [el('strong', 'orange', '扫描已达 5,000 份上限或部分目录无法读取，本次仅含已扫描资料。')] : []),
    box('line settings', tabs, filter, selectVisible, button('清空全部', () => { chosen.clear(); show(); })),
    ...(candidates.length || others.length ? [analysis.controls] : []), aiStatus, list,
    el('small', '', '按文件类型分目录复制，保留原件。同名不同内容保留版本，不写入跳转说明。'), target,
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
    ['classified','按文件类型分目录归档'],
    ['direct', '单文档直接归档（适合 MD / HTML / Office / PDF）'],
    ['folder', '按子目录整批归档（适合代码 / JSON 打包）'],
  ], 'classified', '归档方式');
  const today = formatTime(new Date()).slice(0, 10).replaceAll('-', '');
  const folder = field('归档子目录名', '归档_' + today);
  archiveMode.onchange = () => { folder.hidden = archiveMode.value !== 'folder'; };
  archiveMode.onchange();
  const keepOnlyDocs = '仅归档文档（跳过代码/JSON与图片）';
  const autoTrash = '校验后同盘暂存原件，7 天后移入系统回收站';
  const trashSource = check(autoTrash, false, updateConfirm);
  const confirm = button('', () => run(async () => {
    const p = projects.get(picker.value);
    const subdir = archiveMode.value === 'folder' ? folder.value.trim() : '';
    if (!path.value.trim()) throw new Error('请填写归档文件夹。');
    if (archiveMode.value === 'folder' && (!subdir || /[\\/:*?"<>|]|\.$/.test(subdir))) {
      throw new Error('请输入一个有效的子目录名，不要包含路径。');
    }
    if (trashSource.checked) {
      if (!window.confirm('校验后将把本次新复制的单文件原件移出原位置，同盘暂存 7 天后移入系统回收站（最多 ' + count(batch) + ' 份）。确定继续？')) return;
      $('progress').textContent = '正在生成归档预览…';
    }
    if (path.value.trim() !== p.archiveTargetDir) await saveTarget(p, path.value.trim());
    const targetDir = subdir ? p.archiveTargetDir.replace(/[\\/]+$/, '') + '/' + subdir : p.archiveTargetDir;
    const selectedItems = [...batch];
    await queueArchive({ itemIds: selectedItems.map(i => i.itemId), projectId: p.projectId,
      targetDir, classify:archiveMode.value==='classified', onConflict: conflict, writeRedirectStub: stub, trashSourceAfterVerify: trashSource.checked }, selectedItems);
  }, '正在生成归档预览…'), 'primary');
  function updateConfirm() {
    confirm.textContent = '确认归档 ' + count(batch) + ' 份' + (trashSource.checked ? '，校验后暂存原件' : '，保留原件');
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
    el('small', '', '仅暂存本次新复制并校验的单个文件。跳过、失败、使用中的原件均保留。目录组只复制，不支持自动撤销。撤销时不自动删除搬家纸条。'), confirm);
}
function copyButton(label, value) {
  const b = button(label, async () => {
    try { await navigator.clipboard.writeText(value); b.textContent = '已复制'; }
    catch { popup('请手动复制', el('pre', '', value)); }
  });
  return b;
}

function sessionActions(s) {
  return box('line shortcuts', button('整理对话', () => sessionCleanup([s])), button('重命名对话', () => rename([s])), button('生成续聊包', () => handoff(s), 'primary'));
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
      const current = sessions.get(sessionKey(row));
      const confirmed = !!(row.titleConfirmed || current?.titleConfirmed);
      const preselected = !!(!confirmed && !row.alreadyFormatted && !row.needsConfirmation && row.hasRealTopic && row.proposedTitle &&
        row.proposedTitle !== row.currentCanonicalTitle);
      if (preselected) preChecked++;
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
          row.needsConfirmation || !row.hasRealTopic ? el('small', 'orange rename-hint', '日期或主题待确认，请核对后勾选') : null)));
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
        toolId: control.row.toolId, willNativeRename:control.row.willNativeRename,
        sessionId: control.row.sessionId,
        newTitle: control.input.value.trim(),
      }));
      if (!items.length) throw new Error('请先选择对话');
      if (items.some(item => !item.newTitle)) throw new Error('请填写新对话名');
      const result = await request('rename/apply', { items });
      applyRenameResult(result);
      const reasons = [...new Set(result.results.filter(row => row.error).map(row => tools[row.toolId] + ' ' + row.error))];
      notice(['已同步 ' + result.nativeRenamed + ' 个 · 本机改名 ' + result.localAliased + ' 个 · 失败 ' + result.failed + ' 个 · 未验证 '+(result.unverified||0)+' 个',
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
    const r = await request('handoff', { sessionId: sessionKey(s), summary: fields[0].value.trim() || undefined,
      decisions: lines(fields[1]), todos: lines(fields[2]) });
    popup('续聊包', el('pre', '', r.markdown), copyButton('复制续聊包', r.markdown));
  }), 'primary'));
}

function historyView(list) {
  $('content').append(conversationActions(list), box('line tabs', el('h2', 'grow', '对话管理'),
    button('批量重命名', () => rename(list, true), '', !list.length),
    button('查看操作与归档历史', () => run(records))));
  for (const s of list) $('content').append(box('line card row', badge(s.toolId),
    box('grow', el('strong', 'clip', titleOf(s)), el('small', '', (s.isLocalAlias ? '本机别名 · ' : '') +
      '创建 '+formatTime(s.createdAt)+' · 活跃 '+formatTime(s.updatedAt) + ' · ' + count(s.docs) + ' 个文件')), sessionActions(s)));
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

const center = $('jobCenter');
const jobStates = {
  queued: '等待中', running: '归档中', paused: '已暂停', cancelled: '已取消', completed: '已完成',
  failed: '失败', partial: '部分完成', undoing: '撤销中', undone: '已撤销',
};
const fileStates = { ...jobStates, pending: '待处理', copied: '已复制', staged: '原件已暂存',
  skipped: '已跳过', retired: '旧版已回收', retiring: '旧版待复核', expired: '暂存已到期', unconfirmed: '回收待核对' };
const activeJob = job => ['queued', 'running', 'undoing'].includes(job.status);
const jobs = new Map(), jobChanges = new Map(), originalStates = new Map();
let pollTimer, pollGeneration = 0;
const jobActions = new Set();

function scheduleJobs(ms) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(refreshJobs, ms);
}

const archivePreviewStates = {
  new: ['新增', 'green'],
  update: ['更新已有归档', 'orange'],
  conflict: ['冲突', 'red'],
  duplicate: ['已存在相同副本', 'muted'],
  skip: ['跳过', 'muted'],
  unavailable: ['不可用', 'red'],
};

function showArchivePreview(body, files, ids, byId, directoryGroups) {
  const allowed = new Set(ids), returned = new Set(), groups = new Set(directoryGroups);
  for (const file of files) {
    if (!file || !allowed.has(file.itemId) || (!groups.has(file.itemId) && returned.has(file.itemId)) ||
        !Object.hasOwn(archivePreviewStates,file.status) || !file.path) throw Error('预览内容与选择不一致，请重新扫描');
    returned.add(file.itemId);
  }
  if (returned.size !== allowed.size) throw Error('预览不完整，请重新扫描');
  const rows = files;
  const counts = new Map();
  for (const row of rows) counts.set(row.status, (counts.get(row.status) || 0) + 1);
  const summary = Object.entries(archivePreviewStates)
    .filter(([status]) => counts.get(status))
    .map(([status, [label]]) => label + ' ' + counts.get(status))
    .concat([...counts].filter(([status]) => !archivePreviewStates[status])
      .map(([status, n]) => status + ' ' + n))
    .join(' · ');
  const list = box('details archive-preview-list');
  list.style.maxHeight = '42vh';
  for (const file of rows) {
    const item = byId.get(file.itemId);
    const [label, color] = archivePreviewStates[file.status] || [file.status || '未知状态', 'muted'];
    const source = item?.displayPath || file.itemId;
    const row = box('detail', box('line', span(source, 'grow clip'), span(label, 'badge ' + color)));
    if (file.path) row.append(el('small', '', '新路径：' + file.path));
    if (file.previousPath) row.append(el('small', '', '旧副本：' + file.previousPath));
    if (file.status === 'update') {
      row.append(el('small', 'orange', '将新建已核验副本。旧副本需另行确认回收，问答可能无法还原旧内容。'));
    } else if (file.status === 'conflict') {
      row.append(el('small', 'red', '冲突：保留已有资料，不会自动覆盖。'));
    } else if (file.status === 'duplicate') {
      row.append(el('small', '', '已存在相同内容副本，将复用或跳过，不会重复写入。'));
    } else if (file.status === 'unavailable') {
      row.append(el('small', 'red', '当前不可归档，不会覆盖旧副本。'));
    }
    list.append(row);
  }
  const unavailable = rows.some(file => file.status === 'unavailable');
  let submitting = false;
  const cancel = button('取消，不归档', () => modal.close());
  const confirm = button('确认提交归档', async () => {
    if (submitting) return;
    submitting = true;
    confirm.disabled = cancel.disabled = true;
    await run(async () => { await submitArchiveJob(body); }, '正在提交归档任务…');
    if (modal.open) {
      submitting = false;
      confirm.disabled = cancel.disabled = false;
    }
  }, 'primary');
  confirm.disabled = unavailable;
  popup('核对归档内容',
    el('strong', '', '共 ' + rows.length + ' 项待核对' + (summary ? ' · ' + summary : '')),
    el('strong', 'orange', '请核对旧副本与新路径，问答可能无法还原旧内容。'),
    ...(unavailable ? [el('small', 'orange', '有项目不可用，请取消后重新扫描或调整选择。')] : []),
    list,
    box('line', cancel, confirm));
}

async function queueArchive(body, contextItems = []) {
  const ids = [...new Set((body?.itemIds || []).filter(id => typeof id === 'string'))];
  if (!ids.length) throw new Error('请先选择要归档的文件。');
  const byId = new Map();
  for (const item of (typeof data !== 'undefined' && data?.items) || []) {
    if (item?.itemId) byId.set(item.itemId, item);
  }
  for (const item of contextItems || []) {
    if (item?.itemId) byId.set(item.itemId, item);
  }
  const directoryGroups = ids.filter(id => byId.get(id)?.isDirectoryGroup);
  let files;
  try {
    const preview = await request('archive-preview', body);
    if (!preview || !Array.isArray(preview.files) || !preview.files.length) {
      throw new Error('归档预览未返回待核对文件，请重试。');
    }
    files = preview.files;
  } catch (error) {
    const message = error?.message || '归档预览失败，请重试。';
    const hint = directoryGroups.length && !message.includes('单独按原流程核对')
      ? ' 所选包含目录组，目录组未支持逐项预览，请单独按原流程核对。' : '';
    const wrapped = new Error(message + hint);
    if (error?.status) wrapped.status = error.status;
    throw wrapped;
  }
  const confirmedFiles=files.map(({itemId,path,status})=>({itemId,path,status}));
  showArchivePreview({...body,confirmedFiles}, files, ids, byId, directoryGroups);
}

async function submitArchiveJob(body) {
  const { job } = await request('archive-jobs', body);
  modal.close();
  selected.clear();
  updateSelection();
  notice('归档任务已提交 · ' + job.total + ' 项，后台处理中', button('查看进度', openJobs));
  pollGeneration++;
  jobs.set(job.id, job);
  if (!activeJob(job)) jobChanges.set(job.id, job);
  updateJobCount();
  scheduleJobs(250);
}

function updateJobCount() {
  const active = [...jobs.values()].filter(activeJob);
  const count = $('jobCount');
  count.hidden = !active.length;
  count.textContent = active.length === 1 ? active[0].processed + ' / ' + active[0].total : active.length + ' 项进行中';
}

function applyJobChanges() {
  // Leave an open dialog, an in-progress selection or an edited settings field untouched.
  if (!data || busy || modal.open || viewer.open || drawer.open || selected.size ||
      $('actions').contains(document.activeElement) || !jobChanges.size) return;
  const items = new Map(data.items.map(item => [item.itemId, item]));
  let changed = false;
  for (const job of jobChanges.values()) {
    for (const file of job.files) {
      const id = file.itemId;
      const item = items.get(id);
      const key = job.id + '/' + id;
      if (file.status === 'undone') {
        const previous = originalStates.get(key);
        if (previous) {
          items.set(id, previous);
          changed = true;
        }
        originalStates.delete(key);
      } else if (item && ['copied','staged','expired'].includes(file.status)) {
        if (!originalStates.has(key)) originalStates.set(key, item);
        if (file.status === 'copied') items.set(id, {
          ...item, archived: true, copyUnavailable:false, staleArchive: false, unarchivedWarning: false
        });
        else items.delete(id);
        changed = true;
      }
    }
  }
  jobChanges.clear();
  if (!changed) return;
  const scroll = $('canvas').scrollTop;
  data.items = [...items.values()];
  indexData(data);
  render();
  $('canvas').scrollTop = scroll;
}

function jobCard(job) {
  const card = el('article', 'card jobCard');
  card.dataset.id = job.id;
  const state = span(jobStates[job.status] || job.status, 'badge ' +
    (job.failed ? 'red' : job.status === 'completed' ? 'green' : 'muted'));
  const progress = el('progress');
  progress.max = Math.max(1, job.total);
  progress.value = job.processed;
  progress.setAttribute('aria-label', job.projectName + ' 归档进度');
  const controls = box('line jobTools');
  const action = (name, label, cls = '') => {
    const b = button(label, () => changeJob(job, name), cls, jobActions.has(job.id));
    b.dataset.action = name;
    controls.append(b);
  };
  if (['queued','running'].includes(job.status)) action('pause', '暂停');
  if (job.status === 'paused') action('resume', '继续', 'primary');
  if (['queued','running','paused'].includes(job.status)) action('cancel', '取消任务', 'danger');
  if (['partial','failed'].includes(job.status) && (job.failed || job.status === 'failed')) action('retry', '重试失败项', 'primary');
  if (job.canUndo && !activeJob(job)) action('undo', '撤销归档');
  const details = el('details', '', el('summary', '', '文件明细 · ' + job.files.length + ' 项'));
  details.ontoggle = () => {
    if (!details.open || details.children.length > 1) return;
    const files = [...job.files].sort((a, b) => Number(!!b.error) - Number(!!a.error));
    for (const file of files) details.append(box('detail', box('line', span(file.name, 'grow'),
      span(fileStates[file.status] || file.status, file.error ? 'red' : 'muted'),
      job.canUndo && file.canUndo ? button('撤销此项', () => changeJob(job, 'undo', file), '', jobActions.has(job.id)) : null),
      file.expiresAt && el('small', '', '暂存到期 ' + formatTime(file.expiresAt)),
      file.error && el('small', 'red', file.error)));
  };
  card.append(box('line', el('strong', 'grow', job.projectName), state, span(job.processed + ' / ' + job.total)),
    el('small', '', formatTime(job.createdAt)), progress,
    el('small', '', '已复制 ' + job.copied + ' · 暂存原件 ' + job.staged + ' · 跳过 ' + job.skipped + ' · 失败 ' + job.failed),
    box('error', job.error || ''), controls, details);
  if (job.unconfirmed) card.append(el('small', 'red', job.unconfirmed + ' 项回收结果待核对，已停止自动重试，请查看明细。'));
  if (job.status === 'undone') card.append(el('small', '', '若文件列表没有同步恢复，请重新扫描。'));
  return card;
}

function renderJobs() {
  if (!center.open) return;
  const list = $('jobList');
  const previous = new Map([...list.children].map(card => [card.dataset.id, card]));
  const ordered = [...jobs.values()].sort((a, b) =>
    Number(activeJob(b)) - Number(activeJob(a)) || Date.parse(b.createdAt) - Date.parse(a.createdAt));
  if (!ordered.length) { list.replaceChildren(empty('暂无归档任务')); return; }
  for (const [index, job] of ordered.entries()) {
    const prev = previous.get(job.id);
    const version = [job.updatedAt, job.processed, job.status, job.canUndo, jobActions.has(job.id)].join('/');
    let card = prev;
    if (!prev || prev.dataset.version !== version) {
      card = jobCard(job);
      card.dataset.version = version;
      const details = prev?.querySelector('details');
      if (details?.open) {
        const scroll = details.scrollTop;
        const next = card.querySelector('details');
        next.open = true;
        next.ontoggle();
        requestAnimationFrame(() => { next.scrollTop = scroll; });
      }
      prev?.replaceWith(card);
    }
    if (list.children[index] !== card) list.insertBefore(card, list.children[index] || null);
  }
  for (const [id, card] of previous) if (!jobs.has(id)) card.remove();
}

async function changeJob(job, action, file) {
  if (jobActions.has(job.id)) return;
  if (action === 'undo' && !window.confirm((file ? '撤销「' + file.name + '」？' : '撤销此批次？') + '将尝试恢复暂存原件并移除本次新增且未修改的归档副本。目录组和搬家纸条需手动处理。')) return;
  if (action === 'cancel' && !window.confirm('停止后续处理？已完成的文件保留，需要时可另行撤销。')) return;
  jobActions.add(job.id);
  $('jobError').textContent = '';
  delete $('jobError').dataset.poll;
  renderJobs();
  try {
    const result = await request('archive-jobs/' + encodeURIComponent(job.id) + '/' + action, file ? { itemId: file.itemId } : {});
    pollGeneration++;
    acceptJob(result.job);
    updateJobCount();
  } catch (error) { $('jobError').textContent = error.message; }
  finally {
    jobActions.delete(job.id);
    renderJobs();
    scheduleJobs(300);
  }
}

function acceptJob(job) {
  const old = jobs.get(job.id);
  jobs.set(job.id, job);
  if (!old || activeJob(job) || (old.status === job.status && old.updatedAt === job.updatedAt)) return;
  jobChanges.set(job.id, job);
  if (job.status !== 'paused' && !center.open && !busy) {
    notice(job.projectName + ' · ' + jobStates[job.status] + ' · 已复制 ' + job.copied +
      ' · 暂存 ' + job.staged + ' · 失败 ' + job.failed, button('查看任务', openJobs));
  }
}

async function refreshJobs() {
  const generation = ++pollGeneration;
  clearTimeout(pollTimer);
  let delay = 10000;
  try {
    const result = await request('archive-jobs');
    if (generation !== pollGeneration) return;
    const current = new Set(result.jobs.map(job => job.id));
    for (const id of jobs.keys()) if (!current.has(id)) jobs.delete(id);
    for (const job of result.jobs) acceptJob(job);
    updateJobCount();
    applyJobChanges();
    renderJobs();
    if ($('jobError').dataset.poll) {
      $('jobError').textContent = '';
      delete $('jobError').dataset.poll;
    }
    delay = result.jobs.some(activeJob) || jobChanges.size ? 1500 : center.open ? 5000 : 30000;
  } catch (error) {
    if (generation !== pollGeneration) return;
    $('jobError').dataset.poll = '1';
    $('jobError').textContent = '读取任务失败，稍后将自动重试。' + error.message;
  } finally {
    if (generation === pollGeneration) scheduleJobs(delay);
  }
}

function openJobs() {
  $('sidebar').classList.remove('expanded');
  if (!center.open) center.showModal();
  renderJobs();
  refreshJobs();
}
$('jobs').prepend(icon('clock'));
$('jobs').onclick = openJobs;
$('reloadJobs').onclick = refreshJobs;
$('closeJobs').onclick = () => center.close();
window.addEventListener('focus', refreshJobs);
refreshJobs();
run(startPrivateScan, '正在检查扫描范围…');
window.addEventListener('beforeunload', event => {
  if ([...jobs.values()].some(activeJob) || (busy && data && modal.open && $('progress').textContent.includes('整理'))) {
    event.preventDefault();
    event.returnValue = true;
  }
});
