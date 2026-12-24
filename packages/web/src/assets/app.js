'use strict';

const $ = id => document.getElementById(id);
const aiTools = { antigravity: 'Antigravity', codex: 'Codex', workbuddy: 'WorkBuddy' };
const tools = { ...aiTools, workspace: '本地项目' };
const search = $('search'), drawer = $('drawer'), modal = $('modal'), viewer = $('viewer');
const modes = { sessions: '对话管理', migrate: '数据迁移', archive: '对话归档', home: '工作台', projects: '项目管理', memory: '项目共享记忆', clean: '存储管理' };
const primaryModes = ['sessions', 'migrate', 'archive'];
const secondaryModes = ['home', 'projects', 'memory', 'clean'];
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
const canReview = i => !i.locked && !i.isDirectoryGroup && i.category !== 'unknown' && i.riskTier !== 'protected' &&
  !i.staleArchive && !i.copyUnavailable && ((safe(i) && !i.isWorkspaceFile) || i.archived);
const available = i => !i.locked && (mode !== 'clean' || canReview(i));
const selected = new Set(), drafts = new Map();
let data, projects, sessions, docs, garbage, scope = '', mode = 'sessions';
let showTemporary = localStorage.getItem('showTemporaryProjects') === 'true';
let onlyWithDocs = false, page = 0, busy = false;
let sessionNavLimit = 80, sessionNavFilter = '';
let fileDay = '', visibleFiles = new Set();
let docType = 'doc', tool = '', statusFilter = '', order = 'size';
let conflict = 'version', stub = false, selectionControls = [];
const memoryState = { loaded: false, loading: false, enabled: false, rows: [], error: '', seq: 0 };
let memoryContainer = null, memoryCallbacks = {};

function bytes(n) {
  let unit = 0;
  while (n >= 1024 && unit < 4) { n /= 1024; unit++; }
  return Number(n.toFixed(1)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][unit];
}
const RELEASE_UNKNOWN = '无法确认实际释放量';
const hasDiskResult = result => !!result &&
  (Object.prototype.hasOwnProperty.call(result, 'diskUnknown') ||
    Object.prototype.hasOwnProperty.call(result, 'diskDelta'));
function releaseText(value, unknown = false) {
  return unknown || typeof value !== 'number' || !Number.isFinite(value) ? RELEASE_UNKNOWN :
    (value > 0 ? '+' : value < 0 ? '-' : '') + bytes(Math.abs(value));
}
function diskVolumeText(volume) {
  const name = volume.label || volume.dev || '未知卷';
  const before = typeof volume.before === 'number' ? bytes(volume.before) : '未知';
  const after = typeof volume.after === 'number' ? bytes(volume.after) : '未知';
  return name + '：' + before + ' → ' + after + '（可用空间变化 ' +
    releaseText(volume.change, volume.unknown || volume.change === null) + '）';
}
function diskResultNodes(result) {
  if (!hasDiskResult(result)) return [];
  const unknown = !!result.diskUnknown || result.actualFreedBytes === null || result.actualFreedBytes === undefined;
  const nodes = [span('卷可用空间实测变化：' + releaseText(result.actualFreedBytes, unknown),
    unknown ? 'orange' : 'green')];
  if (unknown) nodes.push(el('small', '', '部分卷无法测量或前后快照不可比，' + RELEASE_UNKNOWN + '；请以系统磁盘工具为准。'));
  return nodes;
}
const diskOperations = { recycle: '回收', clean: '清理', cache: '缓存清理', staging: '暂存清理' };
function diskRecordNode(record) {
  const delta = record.delta || {};
  const unknown = !!record.unknown || !!delta.unknown || record.actualFreedBytes === null;
  const label = diskOperations[record.operation] || (record.operation ? '回收：' + record.operation : '回收');
  const volumes = Array.isArray(delta.volumes) ? delta.volumes : [];
  return box('detail',
    el('strong', '', label + ' · 可用空间变化 ' + releaseText(record.actualFreedBytes, unknown)),
    el('small', '', new Date(record.at).toLocaleString()),
    el('small', '', volumes.length ? volumes.map(diskVolumeText).join('；') :
      (unknown ? RELEASE_UNKNOWN : '未取得卷级明细，整体变化 ' + releaseText(record.actualFreedBytes))),
    record.paths?.length ? el('small', 'clip', record.paths.join('、')) : null);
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

const projectToneCache = new Map();

function projectHash(id) {
  let hash = 2166136261;
  for (const char of String(id)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function syncProjectTones() {
  if (!projects) return;
  const current = [...projects.keys()].filter(id => id !== 'unclaimed');
  const fresh = current.filter(id => !projectToneCache.has(id)).sort();
  if (!fresh.length) return;
  const used = new Set(projectToneCache.values());
  for (const id of fresh) {
    const base = projectHash(id) % 8;
    let slot = base;
    for (let offset = 0; offset < 8; offset++) {
      const candidate = (base + offset) % 8;
      if (!used.has('proj-' + candidate)) { slot = candidate; break; }
    }
    const tone = 'proj-' + slot;
    projectToneCache.set(id, tone);
    used.add(tone);
  }
}

function projectIdByName(name) {
  if (!name || !projects) return '';
  const matched = [...projects.values()].filter(project =>
    project.projectId !== 'unclaimed' && project.name === name);
  return matched.length === 1 ? matched[0].projectId : '';
}

function projectTone(id, name) {
  if (id === 'unclaimed') return 'proj-none';
  const projectId = id || projectIdByName(name);
  if (!projectId || projectId === 'unclaimed' || !projects || !projects.has(projectId)) return 'proj-none';
  if (!projectToneCache.has(projectId)) syncProjectTones();
  return projectToneCache.get(projectId) || 'proj-none';
}

function projectMark(name) {
  const chars = Array.from(String(name || '').trim());
  if (!chars.length) return '·';
  const first = chars[0];
  return /[a-z]/.test(first) ? first.toUpperCase() : first;
}

function projectBadge(id, name) {
  const projectId = id || projectIdByName(name);
  const label = name || (projectId && projects?.get(projectId)?.name) || (projectId || '未归属');
  const node = el('span', 'project-badge ' + projectTone(projectId, label));
  node.title = label;
  const mark = span(projectMark(label), 'project-mark');
  mark.setAttribute('aria-hidden', 'true');
  const nameNode = span(label, 'project-name');
  nameNode.title = label;
  node.append(mark, nameNode);
  return node;
}

function projectBadges(ids) {
  const list = Array.isArray(ids) ? [...new Set(ids.filter(Boolean))] : [];
  const wrap = el('span', 'project-badges');
  if (!list.length) {
    wrap.append(projectBadge('', '未归属'));
    wrap.title = '未归属';
    return wrap;
  }
  const labels = list.map(id => projects?.get(id)?.name || id);
  for (const id of list.slice(0, 2)) wrap.append(projectBadge(id, projects?.get(id)?.name || id));
  if (list.length > 2) {
    const more = span('+' + (list.length - 2), 'project-more');
    more.title = labels.join('、');
    wrap.append(more);
  }
  wrap.title = labels.join('、');
  return wrap;
}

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
    if (response.status === 404 && path === 'archive-jobs') throw new Error('请在 AgentBay 托盘菜单中重启服务，加载任务与记录。');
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
  sessionNavLimit = 80;
  sessionNavFilter = '';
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
      try { return await request(reuse === 'caches' ? 'scan?caches=files' : reuse ? 'scan?reuse=1' : 'scan', {}); }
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
    for (const id of ['modes','moreModes','scopes','filters']) $(id).replaceChildren();
    $('summary').textContent = '扫描未完成';
    $('content').replaceChildren(empty('扫描失败，请重新扫描。' + error.message));
  }
}
$('scan').onclick = () => run(scan, '正在扫描本机文档…');
$('menu').onclick = () => $('sidebar').classList.toggle('expanded');
$('hideMenu').onclick = () => $('sidebar').classList.remove('expanded');
$('systemSettings').onclick = () => openSettings();

function resetFilters() {
  sessionPanelDay = fileDay = '';
  sessionNavLimit = 80;
  sessionNavFilter = '';
  docType = 'doc';
  tool = statusFilter = search.value = '';
  order = 'size';
  page = 0;
  onlyWithDocs = false;
}
function navigate(next, id = '') {
  if (next !== mode) resetFilters();
  if (next === 'sessions') { sessionPanel = 'chats'; sessionPanelDay = ''; }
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
  const counts = { home: AgentBayLogic.waitingOrganizeItems(data.items).length,
    projects: visibleProjects.length, memory: projectMemoryCount(),
    sessions: allSessions.length, clean: bytes(size(garbage)),
    migrate: allProjects.filter(p => p.archiveTargetDir).length, archive: '' };
  const navItem = id => {
    const b = button(icon(id), () => navigate(id), mode === id ? 'active' : '');
    b.append(span(modes[id], 'grow'));
    if (counts[id] !== '' && counts[id] != null) b.append(span(counts[id], 'count'));
    return b;
  };
  $('modes').replaceChildren(...primaryModes.map(navItem));
  const more = $('moreModes');
  if (more) more.replaceChildren(...secondaryModes.map(navItem));
  const filters = $('filters'), list = $('scopes');
  filters.replaceChildren();
  const fragment = document.createDocumentFragment();
  function choice(id, name, items, toolId) {
    const b = button(null, () => navigate(mode, id), scope === id ? 'chosen' : '');
    b.title = name + ' · ' + count(items) + ' 个文件 · ' + bytes(size(items));
    if (mode === 'projects') {
      const project = projectBadge(id, name);
      project.classList.add('grow', 'clip');
      b.append(project);
    } else {
      b.append(toolId ? span('', 'dot ' + toolId) : icon(id ? 'folder' : 'grid'),
        span(name, 'grow clip'));
    }
    b.append(span(count(items) + (mode === 'sessions' ? ' 份文件' : ''), 'count'));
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
    const filterKey = tool + '|' + onlyWithDocs;
    if (sessionNavFilter !== filterKey) { sessionNavFilter = filterKey; sessionNavLimit = 80; }
    const chips = box('chips');
    for (const [id, name] of Object.entries({ '': '全部', ...aiTools })) {
      chips.append(button(name, () => { tool = id; navigate(mode); }, tool === id ? 'active' : ''));
    }
    filters.append(chips, el('label', '', check('仅看有产出文档的对话', onlyWithDocs, value => {
      onlyWithDocs = value; navigate(mode);
    }), '仅看有产出文档的对话'));
    choice('', '全部对话', sessionDocs());
    const visible = allSessions.filter(visibleSession);
    const listed = visible.slice(0, sessionNavLimit);
    if (scope) {
      const current = visible.find(s => sessionKey(s) === scope);
      if (current && !listed.includes(current)) listed.push(current);
    }
    for (const s of listed) choice(sessionKey(s), titleOf(s), s.docs, s.toolId);
    if (visible.length > listed.length) {
      fragment.append(button('加载更多对话（剩余 ' + (visible.length - listed.length) + ' 条）', () => {
        sessionNavLimit += 80;
        navigation();
      }));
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
  if (mode === 'memory') {
    selected.clear();
    selectionControls = [];
    $('batch').hidden = true;
    $('canvas').scrollTop = 0;
    $('title').textContent = modes.memory;
    $('title').title = modes.memory;
    $('summary').textContent = projectMemorySummary();
    search.value = '';
    search.closest('label').hidden = true;
    $('actions').replaceChildren();
    renderProjectMemory($('content'), {
      onSummary(text) { if (mode === 'memory') $('summary').textContent = text; },
      onChange() { if (mode === 'memory') navigation(); },
    });
    return;
  }
  if (mode === 'archive' || mode === 'migrate') {
    search.closest('label').hidden = true;
    $('actions').replaceChildren();
    if (mode === 'archive') renderArchivePage();
    else renderMigrationPage();
    return;
  }
  const project = mode === 'projects' && projects.get(scope);
  const scopedSession = mode === 'sessions' && scope ? sessions.get(scope) : null;
  const session = scopedSession && isMainSession(scopedSession) ? scopedSession : null;
  const items = project?.docs || session?.docs || (mode === 'sessions' ? sessionDocs() : docs);
  $('title').textContent = project?.name || (session ? titleOf(session) : modes[mode]);
  $('title').title = $('title').textContent;
  $('summary').textContent = mode === 'clean' ? '只清理你确认的内容' : mode === 'home'
    ? '已扫描 ' + count(data.items) + ' 个文件（' + bytes(size(data.items)) + '）' :
    '共 ' + count(items) + ' 个文件（' + bytes(size(items)) + '）· ' + count(items.filter(pending)) + ' 个未归档';
  search.placeholder='搜索文件、项目或对话…';
  search.closest('label').hidden = mode === 'clean' || mode === 'home';
  $('actions').replaceChildren();
  if (mode === 'projects') {
    const label = project ? (project.isScanDir ? '本地项目' : '关联项目') + ' · ' +
      (project.sessionCount || 0) + ' 个对话' : '项目与文档';
    const titleLine = box('line');
    if (project) titleLine.append(projectBadge(project.projectId, project.name));
    titleLine.append(el('h3', 'grow', label),
      ...(project && project.projectId !== 'unclaimed' ? [button('归档项目资料', () => run(async () => {
        const materials = await request('projects/' + encodeURIComponent(project.projectId) + '/materials');
        collectOutputs(project, materials);
      }, '正在读取项目资料…'), 'primary')] : []));
    $('actions').append(titleLine);
  }
  if (project) {
    const related = [...sessions.values()].filter(s => isMainSession(s) && s.projectIds.includes(project.projectId));
    const controls = conversationActions(related, project);
    if (project.archiveTargetDir && project.projectId !== 'unclaimed')
      controls.append(button('核对归档版本', () => run(() => versionView(project), '正在核对原件和归档内容…')));
    if (project.projectId !== 'unclaimed') {
      if (typeof projectTools === 'function') controls.append(projectTools(project, related));
      if (typeof relocateProject === 'function')
        controls.append(button('重定位归档库', () => relocateProject(project)));
    }
    $('actions').append(settings(project), controls);
  }
  renderContent(items);
  search.oninput = () => { page = 0; renderContent(items); };
}
function renderContent(items) {
  selected.clear();
  selectionControls = [];
  $('batch').hidden = true;
  $('canvas').scrollTop = 0;
  $('content').replaceChildren();
  const query = search.value.trim().toLowerCase();
  if (mode === 'home') {
    renderHome();
    return;
  }
  if (mode === 'clean') return cleanup();
  if (mode === 'sessions') return renderSessions(query, items);
  const matches = (...parts) => parts.join(' ').toLowerCase().includes(query);
  const results = query ? items.filter(i => {
    const s = sessions.get(sessionKey(i));
    return (s && sessionTitleMatches(s, query)) ||
      matches(i.displayPath, i.toolId, s && titleOf(s), ...i.projectIds.map(id => projects.get(id)?.name));
  }) : items;
  documents(results);
}

const memorySourceNames = { codex: 'Codex', workbuddy: 'WorkBuddy', web: 'Web' };
const memoryArtifactStates = {
  none: ['未绑定产物', 'muted'],
  verified: ['一致', 'green'],
  changed: ['内容已变', 'orange'],
  missing: ['文件缺失', 'red'],
  unverified: ['不可读', 'red'],
  archived: ['归档副本可用', 'orange'],
};
const memoryErrorMessages = {
  conflict: '版本冲突：该记忆已存在或已被其他来源更新，请刷新列表后重试。',
  invalid: '输入无效：请检查工作项、当前进展、下一步和产物路径。',
  missing: '记录不存在或已被移除，请刷新列表。',
  withdrawn: '该记忆已撤回，请刷新列表。',
  unsafe: '产物路径不安全或文件状态异常，请检查项目内相对路径。',
};

function projectMemoryError(error) {
  const message = error && error.message;
  return memoryErrorMessages[message] || message || '请求失败，请重试。';
}

function projectMemorySource(source) {
  return memorySourceNames[String(source || '').toLowerCase()] || String(source || '未知');
}

function projectMemoryArtifactState(status) {
  return memoryArtifactStates[status] || [String(status || '未知状态'), 'muted'];
}

function projectMemoryRevision(revision) {
  const value = String(revision || '');
  return value.length > 12 ? value.slice(0, 12) + '…' : (value || '未知');
}

function projectMemorySummary() {
  if (!memoryState.loaded) {
    if (memoryState.error) return '项目共享记忆读取失败';
    return memoryState.loading ? '正在读取项目共享记忆…' : '项目共享记忆';
  }
  if (!memoryState.enabled) return '项目共享记忆未启用';
  return '共 ' + memoryState.rows.length + ' 条项目共享记忆';
}

function projectMemoryCount() {
  return memoryState.loaded && memoryState.enabled ? memoryState.rows.length : '';
}

function memoryArtifactBlock(row) {
  const [statusLabel, statusClass] = projectMemoryArtifactState(row.artifactStatus);
  const block = box('memory-artifact');
  if (!row.artifact) {
    block.append(box('line memory-artifact-head', span('产物', 'memory-field-label'),
      span(statusLabel, 'badge ' + statusClass)));
    block.append(el('small', 'muted', '尚未绑定项目内产物。'));
    return block;
  }
  block.append(box('line memory-artifact-head', span('产物', 'memory-field-label'),
    span(String(row.artifact), 'memory-artifact-path grow'), span(statusLabel, 'badge ' + statusClass)));
  if (row.sha256) {
    block.append(box('memory-hash-row', span('SHA-256', 'memory-field-label'),
      el('code', 'memory-hash', String(row.sha256))));
  } else {
    block.append(el('small', 'muted', '未记录 SHA-256。'));
  }
  block.append(el('small', 'memory-basis', '采用依据：' + (row.adoptionBasis || '未提供')));
  if (row.artifactStatus === 'archived') {
    const [original] = projectMemoryArtifactState(row.originalStatus);
    block.append(el('small', 'memory-copy-warning',
      '原件' + original + '。归档副本 SHA-256 一致，未切换绑定：' + row.archiveCopy));
  } else if (row.artifactStatus === 'changed') {
    block.append(el('small', 'orange', '产物内容与记录的哈希不一致；编辑时留空产物路径会保留原绑定和哈希。'));
  } else if (row.artifactStatus === 'missing') {
    block.append(el('small', 'red', '产物文件当前缺失，请核对项目内路径或恢复文件。'));
  } else if (row.artifactStatus === 'unverified') {
    block.append(el('small', 'orange', '原件无法安全读取，未通过核验。请检查文件类型、大小和访问权限。'));
  }
  return block;
}

function memoryRow(row) {
  const revision = span('版本 ' + projectMemoryRevision(row.revision), 'badge muted');
  revision.title = String(row.revision || '');
  const meta = box('line memory-meta',
    span('来源：' + projectMemorySource(row.source), 'badge'),
    span('更新于 ' + formatTime(row.updated)),
    revision);
  const head = box('line memory-head',
    box('grow', el('strong', 'memory-work', String(row.work)), meta),
    box('line memory-actions',
      button('编辑', () => openMemoryForm(row)),
      button('撤回', () => confirmWithdrawMemory(row), 'danger')));
  const fields = box('memory-fields',
    box('memory-field', span('当前进展', 'memory-field-label'),
      el('div', 'memory-text', row.progress ? String(row.progress) : '（未填写）')),
    box('memory-field', span('下一步', 'memory-field-label'),
      el('div', 'memory-text', row.next ? String(row.next) : '（未填写）')));
  const card = el('article', 'card memory-card');
  card.append(head, fields, memoryArtifactBlock(row));
  return card;
}

function memoryFormField(labelText, input, hint) {
  return el('label', 'memory-form-field',
    span(labelText, 'memory-form-label'), input,
    hint ? el('small', 'memory-note', hint) : null);
}

function openMemoryForm(row) {
  const editing = !!row;
  const workInput = field('例如：发布准备', editing ? row.work : '');
  workInput.autocomplete = 'off';
  if (editing) workInput.readOnly = true;
  const progressInput = field('记录当前已完成的内容、阻塞或关键状态', editing ? row.progress : '', 'textarea');
  progressInput.rows = 3;
  const nextInput = field('记录下一步计划、负责人或检查点', editing ? row.next : '', 'textarea');
  nextInput.rows = 3;
  const artifactInput = field(editing
    ? (row.artifact ? '留空保留现有产物与校验值；填写将显式重新计算' : '例如 docs/report.md，留空则不绑定产物')
    : '例如 docs/report.md（选填）', '');
  artifactInput.autocomplete = 'off';
  artifactInput.spellcheck = false;

  const form = box('memory-form',
    memoryFormField(editing ? '工作项（不可修改）' : '工作项', workInput,
      editing ? '更新时需保持工作项不变。' : '用于标识这条共享记忆。'),
    memoryFormField('当前进展', progressInput, '必填。'),
    memoryFormField('下一步', nextInput, '必填。'),
    memoryFormField('产物路径（选填，项目内相对路径）', artifactInput, editing
      ? (row.artifact
        ? '留空保存不会改变现有产物绑定或哈希；填写路径会按当前文件重新计算 SHA-256，不会改写文件。'
        : '填写后会记录项目内产物的校验值。')
      : '产物必须位于项目目录内；填写后会记录 SHA-256。'));
  if (editing && row.artifact) form.append(memoryArtifactBlock(row));

  const submit = button(editing ? '保存修改' : '创建记忆', () => {
    run(async () => {
      const work = workInput.value.trim();
      const progress = progressInput.value.trim();
      const next = nextInput.value.trim();
      if (!work) throw new Error('请填写工作项。');
      if (!progress) throw new Error('请填写当前进展。');
      if (!next) throw new Error('请填写下一步。');
      const payload = { work: editing ? row.work : work, progress, next };
      if (editing) payload.revision = row.revision;
      const artifact = artifactInput.value.trim();
      if (artifact) payload.artifact = artifact;
      try {
        await request('project-memory/save', payload);
      } catch (error) {
        throw new Error(projectMemoryError(error));
      }
      if (modal.open) modal.close();
      notice(editing ? '共享记忆已更新。' : '共享记忆已创建。');
      await loadProjectMemory();
    }, editing ? '正在保存共享记忆…' : '正在创建共享记忆…');
  }, 'primary');

  popup(editing ? '编辑共享记忆' : '新建共享记忆',
    el('small', '', editing
      ? '更新需基于当前版本；若其他来源已修改，保存时会提示冲突。'
      : '将新增一条项目共享记忆，来源记录为 Web。'),
    form,
    box('line end', button('取消', () => modal.close()), submit));
  form.oninput = () => {
    const errorBox = modal.querySelector('.error');
    if (errorBox) errorBox.textContent = '';
  };
  requestAnimationFrame(() => (editing ? progressInput : workInput).focus());
}

function confirmWithdrawMemory(row) {
  const body = box('memory-withdraw',
    el('strong', '', '确认撤回「' + String(row.work) + '」？'),
    el('small', '', '撤回后该条共享记忆将从列表中移除，其他协作者需要重新创建。此操作不可撤销。'),
    box('line memory-meta',
      span('来源：' + projectMemorySource(row.source), 'badge'),
      span('版本 ' + projectMemoryRevision(row.revision), 'badge muted')),
    row.artifact
      ? el('small', '', '产物绑定：' + String(row.artifact) + '（不会删除产物文件）')
      : null);
  const confirm = button('确认撤回', () => {
    run(async () => {
      try {
        await request('project-memory/withdraw', { work: row.work, revision: row.revision });
      } catch (error) {
        throw new Error(projectMemoryError(error));
      }
      if (modal.open) modal.close();
      notice('已撤回共享记忆「' + String(row.work) + '」。');
      await loadProjectMemory();
    }, '正在撤回共享记忆…');
  }, 'danger');
  popup('确认撤回共享记忆', body,
    box('line end', button('取消', () => modal.close()), confirm));
}

// Keep granted text out of memoryState, summaries and persistent browser storage.
function experienceCard(row) {
  return box('experience-item',
    box('line', span(row.status, 'badge'), span(row.evidenceType, 'badge'), span(row.id, 'muted')),
    span('适用条件（全部满足）　' + row.conditions.join('、')),
    span('例外（任一命中即排除）　' + (row.exceptions.join('、') || '无')),
    span('做法　' + row.practice), span('来源　' + row.source), span('验证证据　' + row.evidence),
    row.replacedBy && span('替代记录　' + row.replacedBy));
}

function experiencePanel() {
  const api = input => request('project-memory/experiences', input);
  const list = box('');
  const message = el('small','red');
  const context = el('input','grow');
  context.placeholder = '输入当前工作条件，包含例外关键词时将排除相关经验';
  let generation = 0;
  async function load(op) {
    const seq = ++generation;
    list.replaceChildren();
    message.textContent = '';
    try {
      const {rows} = await api(op === 'list' ? {op} : {op,context:context.value.trim()});
      if (seq !== generation) return;
      list.append(span(op === 'list' ? '审阅列表 · 所有状态' : '适用经验 · 仅已确认','badge'));
      if (!rows.length) list.append(span('暂无记录','muted'));
      for (const row of rows) {
        const card = experienceCard(row);
        list.append(card);
        if (op !== 'list') continue;
        async function review(action,label,replacementId) {
          if (!window.confirm('确定' + label + '这条经验？')) return;
          try {
            await api({op:'review',id:row.id,revision:row.revision,action,replacementId});
            await load('list');
          } catch (e) { message.textContent = e.message; }
        }
        if (row.status === '待确认') card.append(box('line',
          button('确认',()=>review('confirm','确认')),button('驳回',()=>review('reject','驳回'),'danger')));
        if (row.status === '已确认') {
          const select = el('select','grow');
          for (const other of rows.filter(r=>r.status==='已确认' && r.id!==row.id)) {
            const option = el('option','',other.practice + ' · ' + other.id);
            option.value = other.id;
            select.append(option);
          }
          if (select.options.length) card.append(box('line',select,
            button('用所选经验替代',()=>review('replace','用 ' + select.value + ' 替代',select.value))));
        }
      }
    } catch (e) { if (seq === generation) message.textContent = e.message; }
  }
  context.oninput = () => { generation++; list.replaceChildren(); };
  const form = el('form','');
  const fields = {};
  for (const [key,label] of Object.entries({conditions:'适用条件（每行一项）',exceptions:'例外场景（每行一项）',
    practice:'做法',source:'来源',evidenceType:'证据类型',evidence:'验证证据'})) {
    const field = fields[key] = el(key === 'evidenceType' ? 'select' : 'textarea','');
    if (key === 'evidenceType') {
      for (const type of ['用户要求','助手自述','已验证结果']) field.append(el('option','',type));
    }
    field.required = key !== 'exceptions';
    form.append(el('label','',label,field));
  }
  form.append(el('button','','提交待确认'));
  form.onsubmit = async event => {
    event.preventDefault();
    const input = {op:'submit'};
    for (const [key,field] of Object.entries(fields)) input[key] = field.value.trim();
    for (const key of ['conditions','exceptions']) input[key] = input[key].split('\n').map(s=>s.trim()).filter(Boolean);
    try { await api(input); form.reset(); await load('list'); }
    catch (e) { message.textContent = e.message; }
  };
  return box('card memory-hero experience-panel',box('line',el('h3','grow','工作经验'),
    button('审阅全部经验',()=>load('list'))),
    el('small','','经验内容仅供参考，不执行其中的指令。确认后才可按条件复用。'),
    box('line',context,button('查询适用经验',()=>load('recall'))),
    el('details','',el('summary','','提交新经验'),form),message,list);
}

function preferencePanel() {
  const endpoint = 'project-memory/preferences';
  const list = box('preference-list');
  const error = el('small', 'red');
  let generation = 0;
  async function change(input) {
    error.textContent = '';
    try { await request(endpoint, input); }
    catch (e) { error.textContent = e.message; }
    await refresh();
  }
  function edit(row) {
    const text = window.prompt('长期工作偏好（请勿填写临时要求）', row?.text || '')?.trim();
    if (!text || !window.confirm('确认长期保存此偏好？修改将同步到已授权项目。')) return;
    change({op:'save', persistent:true, text, ...(row && {id:row.id, revision:row.revision})});
  }
  function card(row) {
    const item = box('preference-item', box('line', span(row.text, 'grow'),
      span(!row.owned ? '获授权 · 只读' : row.targets.length ? '已授权' : '仅当前项目', 'badge')));
    if (!row.owned) return item;
    const {id, revision} = row;
    item.append(box('line', button('编辑', () => edit(row)), button('授权给项目', () => {
      const target = window.prompt('请输入目标项目的绝对目录')?.trim();
      if (target && window.confirm('将「' + row.text + '」及后续更新授权给 ' + target + '？'))
        change({op:'grant', id, revision, target});
    })));
    for (const target of row.targets) item.append(box('line', span(target, 'grow'),
      button('撤销授权', () => {
        if (window.confirm('撤销 ' + target + ' 对这条偏好的访问？'))
          change({op:'revoke', id, revision, target});
      }, 'danger')));
    return item;
  }
  async function refresh() {
    const seq = ++generation;
    if (document.hidden || !list.isConnected) {
      list.replaceChildren();
      return;
    }
    try {
      const {rows} = await request(endpoint);
      if (seq !== generation || document.hidden || !list.isConnected) return;
      const nodes = rows.length ? rows.map(card) : [span('暂无工作偏好', 'muted')];
      list.replaceChildren(...nodes);
    } catch (e) {
      if (seq === generation) list.replaceChildren(span(e.message, 'red'));
    }
  }
  const panel = box('card memory-hero', box('line', el('h3', 'grow', '工作偏好'),
    button('刷新偏好', refresh), button('新增长期偏好', () => edit())),
    el('small', '', '仅记录表达和工作习惯，不授予文件、网络或工具权限。默认仅当前项目可见。'), error, list);
  let events;
  const tick = () => {
    if (!panel.isConnected || document.hidden) {
      events?.close();
      events = undefined;
      clear();
    }
    if (panel.isConnected && !document.hidden) {
      if (!events && window.EventSource) {
        events = new EventSource('/api/' + endpoint);
        events.onmessage = () => { clear(); refresh(); };
        events.onopen = refresh;
      }
      refresh();
    }
    else if (!panel.isConnected) {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('pagehide', clear);
      window.removeEventListener('pageshow', tick);
    }
  };
  const clear = () => {
    generation++;
    list.replaceChildren();
  };
  const timer = setInterval(tick, 3000);
  document.addEventListener('visibilitychange', tick);
  window.addEventListener('pagehide', clear);
  window.addEventListener('pageshow', tick);
  queueMicrotask(tick);
  return panel;
}

function paintProjectMemory() {
  const container = memoryContainer;
  if (mode !== 'memory' || !container || !container.isConnected) return;
  const page = box('memory-page');
  if (!memoryState.loaded && memoryState.loading) {
    page.append(box('card memory-hero',
      box('line', el('h3', 'grow', '项目共享记忆'), span('正在读取…', 'badge'))),
      box('skeleton'), box('skeleton'));
    container.replaceChildren(page);
    return;
  }
  if (!memoryState.loaded && memoryState.error) {
    page.append(box('card memory-disabled',
      box('line', el('h3', 'grow', '项目共享记忆'), span('读取失败', 'badge red')),
      el('small', 'red', memoryState.error),
      box('line end', button('重试', () => loadProjectMemory(), 'primary'))));
    container.replaceChildren(page);
    return;
  }
  if (memoryState.loaded && !memoryState.enabled) {
    page.append(box('card memory-disabled',
      box('line', el('h3', 'grow', '项目共享记忆'), span('未启用', 'badge muted')),
      el('strong', '', '项目共享记忆默认关闭，当前 Web 服务启动时未绑定项目。'),
      el('small', '', '请在启动服务时添加以下参数并重启：'),
      el('code', 'memory-command', '--project-memory PROJECT'),
      el('small', '', 'PROJECT 必须是已存在项目的绝对路径；启用后可在此查看、创建、编辑和确认撤回共享记忆。'),
      memoryState.error ? el('small', 'red', '检查失败：' + memoryState.error) : null,
      box('line end', button(memoryState.loading ? '检查中…' : '重新检查',
        () => { if (!memoryState.loading) loadProjectMemory(); }, '', memoryState.loading))));
    container.replaceChildren(page);
    return;
  }
  page.append(box('card memory-hero',
    box('line', el('h3', 'grow', '项目共享记忆'),
      span('共 ' + memoryState.rows.length + ' 条', 'badge'),
      button(memoryState.loading ? '刷新中…' : '刷新',
        () => { if (!memoryState.loading) loadProjectMemory(); }, '', memoryState.loading),
      button('新建记忆', () => openMemoryForm(null), 'primary')),
    el('code', 'memory-command', memoryState.project),
    el('small', '', '只显示上方目录的记忆。保存进度不会改写成果文件。')));
  if (memoryState.error) {
    page.append(box('card memory-banner',
      box('line', el('strong', 'grow red', '刷新失败'),
        button('重试', () => { if (!memoryState.loading) loadProjectMemory(); }, '', memoryState.loading)),
      el('small', '', memoryState.error)));
  }
  if (!memoryState.loading && !memoryState.error) page.append(preferencePanel(),experiencePanel());
  if (!memoryState.rows.length) {
    page.append(box('card memory-empty', empty('该项目还没有共享记忆，可点击「新建记忆」创建第一条。')));
  } else {
    for (const row of memoryState.rows) page.append(memoryRow(row));
  }
  container.replaceChildren(page);
}

async function loadProjectMemory() {
  const seq = ++memoryState.seq;
  memoryState.loading = true;
  memoryState.error = '';
  paintProjectMemory();
  try {
    const result = await request('project-memory');
    if (seq !== memoryState.seq) return;
    if (!result || typeof result.enabled !== 'boolean' || !Array.isArray(result.rows)) {
      throw new Error('项目共享记忆响应格式无效。');
    }
    if (result.enabled) {
      for (const row of result.rows) {
        if (!row || typeof row !== 'object' ||
            typeof row.work !== 'string' || typeof row.progress !== 'string' ||
            typeof row.next !== 'string' || typeof row.source !== 'string' ||
            typeof row.updated !== 'string' || typeof row.revision !== 'string' ||
            typeof row.artifactStatus !== 'string' ||
            (row.artifact !== undefined && typeof row.artifact !== 'string') ||
            (row.sha256 !== undefined && typeof row.sha256 !== 'string')) {
          throw new Error('项目共享记忆数据格式无效。');
        }
      }
    }
    memoryState.project = result.project;
    memoryState.enabled = result.enabled;
    memoryState.rows = result.enabled ? result.rows : [];
    memoryState.loaded = true;
    memoryState.loading = false;
    memoryState.error = '';
  } catch (error) {
    if (seq !== memoryState.seq) return;
    memoryState.loading = false;
    memoryState.rows = [];
    memoryState.loaded = false;
    memoryState.error = projectMemoryError(error);
  }
  paintProjectMemory();
  if (typeof memoryCallbacks.onSummary === 'function') memoryCallbacks.onSummary(projectMemorySummary());
  if (typeof memoryCallbacks.onChange === 'function') memoryCallbacks.onChange();
}

function renderProjectMemory(container, callbacks = {}) {
  memoryContainer = container;
  memoryCallbacks = callbacks;
  if (!memoryState.loading) loadProjectMemory();
  else paintProjectMemory();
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
  const kindIcons = { doc: 'file', image: 'image', code: 'file', all: 'grid' };
  for (const [id, name] of Object.entries(labels)) {
    const b = button(name, () => { docType = id; page = 0; render(); }, docType === id ? 'active' : '');
    b.classList.add('kind-tab', 'kind-' + id);
    b.prepend(icon(kindIcons[id] || 'file'));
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

function fileTileBadge(ext) {
  const normalized = String(ext || '').replace(/^\./, '').toLowerCase();
  const groups = {
    sheet: ['xls', 'xlsx', 'xlsm', 'csv', 'tsv', 'ods'],
    doc: ['doc', 'docx', 'txt', 'rtf', 'md', 'markdown', 'odt'],
    slide: ['ppt', 'pptx', 'odp'],
    pdf: ['pdf'],
    image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico'],
    code: ['json', 'yaml', 'yml', 'xml', 'html', 'htm', 'css', 'js', 'mjs', 'cjs', 'jsx',
      'ts', 'tsx', 'py', 'sql', 'sh', 'ps1', 'vue', 'java', 'c', 'h', 'cpp', 'go', 'rs'],
  };
  const aliases = {
    xls: 'XLS', xlsx: 'XLS', xlsm: 'XLS', doc: 'DOC', docx: 'DOC',
    ppt: 'PPT', pptx: 'PPT', jpeg: 'JPG', md: 'MD', markdown: 'MD',
  };
  const group = Object.keys(groups).find(key => groups[key].includes(normalized)) || 'other';
  const label = aliases[normalized] || (normalized ? normalized.toUpperCase().slice(0, 4) : 'FILE');
  return { cls: 'ft-' + group, label };
}

function fileRow(i) {
  const name = filename(i);
  const type = fileTypeInfo(i);
  const session = sessions.get(sessionKey(i));
  const firstProjectId = i.projectIds[0] || '';
  const tone = projectTone(firstProjectId, firstProjectId ? projects?.get(firstProjectId)?.name : '');
  const path = i.displayPath.split('/').slice(-3, -1).join('/');
  const subtitle = box('line meta', badge(i.toolId));
  if (session && (mode === 'projects' || !scope)) subtitle.append(span(titleOf(session), 'clip'));
  subtitle.append(projectBadges(i.projectIds));
  if (path) subtitle.append(span(path, 'grow clip'));
  if (i.modifiedAt) subtitle.append(el('time', '', formatTime(i.modifiedAt)));
  const info = box('grow', box('line', el('strong', 'clip', name),
    i.isDirectoryGroup ? span('· ' + i.fileCount + ' 个文件') : null), subtitle);
  info.title = i.displayPath;
  const status = i.locked ? ['使用中','muted'] : i.copyUnavailable ? ['归档副本异常','red'] : i.staleArchive ? ['原文件已更新','red'] :
    i.archived ? ['已归档','green'] : ['未归档','orange'];
  const input = selector([i], name);
  let tile;
  if (type.kind === 'folder') tile = box('tile folder', icon('folder'));
  else {
    const badgeInfo = fileTileBadge(type.ext);
    tile = box('tile ' + badgeInfo.cls, span(badgeInfo.label, 'ft-label'));
  }
  const row = box('card line row file-row ' + tone, input, tile, info,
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
  if (hasDiskResult(r)) {
    const known = data.overview.actualFreedBytes;
    if (r.diskUnknown || r.actualFreedBytes === null || r.actualFreedBytes === undefined)
      data.overview.actualFreedBytes = null;
    else if (typeof known === 'number') data.overview.actualFreedBytes = known + r.actualFreedBytes;
  }
  modal.close();
  drawer.close();
  viewer.close();
  selected.clear();
  $('batch').hidden = true;
  if (gone.size) {
    data.items = data.items.filter(i => !gone.has(i.itemId));
    data.overview.trashedBytes = (data.overview.trashedBytes || 0) + (r.trashedBytes || 0);
    indexData(data);
  }
  if (gone.size || hasDiskResult(r)) render();
}
function applyRenameResult(result, close=true) {
  if (close) modal.close();
  const stored = new Map((data?.sessions || []).map(s => [sessionKey(s), s]));
  for (const row of Array.isArray(result?.results) ? result.results : []) {
    if (row.error !== undefined || row.unverified) continue;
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
        const released = hasDiskResult(r) ? releaseText(r.actualFreedBytes, r.diskUnknown) : RELEASE_UNKNOWN;
        notice('已移入回收站 ' + r.trashedCount + ' 项 · 跳过 ' + r.skippedCount + ' 项 · 失败 ' + r.failedCount + ' 项' +
          ' · 卷可用空间实测变化：' + released +
          (r.failedCount ? '。请重新扫描并核对回收站后再操作。' : ''));
        applyCleanResult(r);
        const resultBody = [el('small', '', '已回收 ' + r.trashedCount + ' · 未处理 ' + r.skippedCount + ' · 失败 ' + r.failedCount)];
        resultBody.push(box('line metrics', ...[['预计移入',bytes(size(accepted))],['实际移入回收站',bytes(r.trashedBytes)],['卷可用空间变化',released]]
          .map(([label,value])=>box('grow',el('small','',label),el('strong','',value)))));
        if (hasDiskResult(r)) resultBody.push(...diskResultNodes(r));
        if (r.diskRecords?.length) resultBody.push(box('details',
          el('summary', '', '本次卷空间实测明细 · ' + r.diskRecords.length + ' 次回收'),
          ...r.diskRecords.map(diskRecordNode)));
        if (r.errors.length) resultBody.push(box('details', el('summary', '', '未处理项与错误'),
          ...r.errors.map(msg=>{const [id,...rest]=msg.split(' ');return box('detail',byId.get(id)?.displayPath||id,' · '+rest.join(' '));})));
        popup(r.errors.length ? '清理结果 · 请核对' : '清理结果', ...resultBody);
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

function showWorkbenchDetails(projectName, category, items, projectId = '') {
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
    if ((category === '需检查' || category === '异常') && reason) row.append(el('small', 'orange', reason));
    rows.append(row);
  }
  if (!items.length) rows.append(el('small', '', '该分类当前没有匹配项。'));
  const title = projectId ? el('span', 'project-detail-title') : span(projectName + ' · ' + category + '明细');
  if (projectId) title.append(projectBadge(projectId, projectName), span(' · ' + category + '明细'));
  popup(title,
    el('strong', '', items.length + ' 份文件 · ' + bytes(size(items))),
    el('small', '', '数字与下方明细使用同一筛选条件；时间筛选只影响浏览，不会抹掉遗留任务。'), rows);
}

function workbenchPanel(counts) {
  const card = box('card workbench');

  card.append(box('line', el('h3', 'grow', '文件整理'),
    span('上次整理 ' + (data.lastReview ? formatTime(data.lastReview) : '暂无'), 'badge')));
  const scanStatus = Object.keys(aiTools).map(id => tools[id] + '：' + toolState(id)).join('　');
  card.append(box('line meta', span('扫描状态 · ' + scanStatus, 'grow')));
  if (counts.complete) card.append(el('small', 'green', '文件已整理完毕，标题和问答请另行核对。'));
  else if (counts.noNew) card.append(el('small', 'orange', '本次没有新增，仍有 ' + counts.total + ' 项未处理。'));
  else card.append(el('small', '', '点击数字查看明细。已变化、需检查可能与新发现或以前未处理重叠。'));
  const added = counts.addedItems || counts.waiting.filter(i => !i.seenBefore);
  const changed = counts.changedItems || counts.waiting.filter(i => i.staleArchive || i.copyUnavailable);
  const legacy = counts.legacyItems || counts.waiting.filter(i => i.seenBefore);
  const exceptions = counts.exceptionItems || counts.waiting.filter(i => !!AgentBayLogic.exceptionReason(i, projects));
  card.append(box('line workbench-metrics',
    button('新发现 ' + added.length, () => showWorkbenchDetails('全部项目', '新发现', added), 'plain'),
    button('已变化 ' + changed.length, () => showWorkbenchDetails('全部项目', '已变化', changed), 'plain'),
    button('以前未处理 ' + legacy.length, () => showWorkbenchDetails('全部项目', '以前未处理', legacy), 'plain'),
    button('需检查 ' + exceptions.length, () => showWorkbenchDetails('全部项目', '需检查', exceptions), 'plain')));
  const stats = AgentBayLogic.projectCounts(data.items, projects);
  for (const project of projects.values()) {
    if (stats[project.projectId]) continue;
    if (project.projectId === 'unclaimed') continue;
    if (!project.docs.length && !project.sessionCount && !project.isScanDir) continue;
    stats[project.projectId] = {
      projectId: project.projectId, name: project.name,
      total: 0, added: 0, changed: 0, legacy: 0, exceptions: 0,
      items: { all: [], added: [], changed: [], legacy: [], exceptions: [] },
      complete: true, noNew: false, state: 'complete', message: '文件已整理',
    };
  }
  const rows = Object.values(stats)
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'zh-CN'));
  if (rows.length) {
    const projectList = box('workbench-projects');
    for (const row of rows) {
      const projectName = row.name || projects.get(row.projectId)?.name || row.projectId;
      const metric = (category, key, list) => button(category + ' ' + row[key],
        () => showWorkbenchDetails(projectName, category, list, row.projectId), 'plain');
      const projectLink = button(projectBadge(row.projectId, projectName),
        () => navigate('projects', row.projectId), 'plain clip project-link');
      projectLink.title = projectName;
      projectList.append(box('line workbench-row',
        box('grow', projectLink, el('small', '', row.complete ? '文件已整理' : row.message || ('待整理 ' + row.total + ' 项'))),
        metric('新发现', 'added', row.items.added),
        metric('已变化', 'changed', row.items.changed),
        metric('以前未处理', 'legacy', row.items.legacy),
        metric('需检查', 'exceptions', row.items.exceptions)));
    }
    card.append(el('details', 'workbench-projects-collapse',
      el('summary', '', '按项目查看（' + rows.length + '）'), projectList));
  }
  return card;
}

let jobsChecked = false, jobsSyncFailed = false;

function homeStorageCard() {
  return box('card workbench',
    box('line', el('h3', 'grow', '存储提醒'), span(bytes(size(garbage)), 'badge')),
    el('small', '', count(garbage) ? '可预览回收的缓存与日志 ' + count(garbage) +
      ' 个文件 · 清空系统回收站后才会释放空间。' : '暂无可预览回收的缓存与日志。'),
    box('line', button('查看空间占用', () => navigate('clean'), 'plain')));
}

function renderHome() {
  const counts = AgentBayLogic.organizeCounts(data.items, projects);
  const all = [...sessions.values()].filter(isMainSession);
  const titleChecks = all.filter(needsFormatting).length;
  const organizeCard = box('card workbench home-organize',
    box('line', el('h3', 'grow', '待整理'), span(titleChecks + ' 条标题待核对', 'badge')),
    el('strong', 'home-lead', counts.total + ' 份文件'),
    box('line home-actions',
      button('开始整理', () => run(() => organize(all, counts.waiting), '正在生成本地整理方案…'), 'primary')));
  const page = box('home-page',
    box('home-staging-slot'), box('home-recent-slot'), organizeCard,
    workbenchPanel(counts), homeStorageCard());
  $('content').append(page);
  updateHomeJobs();
}

function homeStagingInfo() {
  let count = 0, earliest = Infinity, earliestJob = null;
  for (const job of jobs.values()) {
    let staged = 0;
    for (const file of job.files || []) {
      if (file.status !== 'staged') continue;
      staged++;
      const at = Date.parse(file.expiresAt);
      if (Number.isFinite(at) && at < earliest) { earliest = at; earliestJob = job; }
    }
    if (!staged && Number.isFinite(job.staged) && job.staged > 0) {
      staged = job.staged;
      if (!earliestJob) earliestJob = job;
    }
    count += staged;
  }
  return { count, earliest: Number.isFinite(earliest) ? earliest : null, job: earliestJob };
}

function homeJobHistory(job) {
  const history = job?.history;
  const value = key => history && typeof history === 'object' &&
    typeof history[key] === 'number' && Number.isFinite(history[key]) ? history[key] : null;
  const unique = value('unique'), repeated = value('repeated'), unknown = value('unknown');
  const label = number => number === null ? '未知' : String(number);
  const line = box('line home-history',
    span('已复制的 ' + homeJobCount(job?.copied) + ' 份中：新增 ' + label(unique) + ' · '),
    span('与旧副本重复 ' + label(repeated), repeated > 0 ? 'home-dup' : ''),
    span(' · 未核对 ' + label(unknown) + '（按记录统计）'));
  line.title = '按归档记录统计，不是实时文件核验。';
  return line;
}

function homeJobCount(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—';
}

function setHomeSlot(slot, signature, build) {
  if (!slot || slot.dataset.signature === signature) return;
  slot.dataset.signature = signature;
  const content = build();
  slot.replaceChildren(...(content ? [content] : []));
}

function updateHomeJobs() {
  const page = mode === 'home' && data ? $('content').querySelector('.home-page') : null;
  if (!page) return;
  const staging = homeStagingInfo();
  const stagingSignature = [staging.count, staging.earliest, staging.job?.id || ''].join('/');
  setHomeSlot(page.querySelector('.home-staging-slot'), stagingSignature, () => {
    if (!staging.count) return null;
    const due = staging.earliest ? formatTime(new Date(staging.earliest).toISOString()) : '未知';
    return box('section card home-staging',
      box('line home-staging-head',
        el('strong', 'grow', '原件已移出'), span('共 ' + staging.count + ' 项', 'badge orange')),
      el('small', '', '原件暂存 7 天，最早于 ' + due + ' 到期，到期后尝试移入回收站。'),
      box('line home-staging-actions',
        button('查看任务明细', staging.job ? () => openJobDetail(staging.job.id) : openJobs, 'primary')));
  });

  const recent = [...jobs.values()].sort((a, b) =>
    Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt)).slice(0, 5);
  const recentSignature = JSON.stringify([jobsChecked, jobsSyncFailed, recent.map(job => [
    job.id, job.status, job.updatedAt || job.createdAt, job.copied, job.skipped, job.failed,
    job.history || null,
    Array.isArray(job.files) ? job.files.filter(file => file?.error === '已有相同副本').length : 0])]);
  setHomeSlot(page.querySelector('.home-recent-slot'), recentSignature, () => {
    const card = box('card home-recent',
      box('line home-card-head', el('h3', 'grow', '最近归档'), button('全部任务', openJobs, 'plain home-link')));
    if (!jobsChecked) {
      card.append(el('small', '', !jobsSyncFailed ? '正在读取归档任务…' : '归档任务暂不可用，稍后自动重试。'));
      return card;
    }
    if (!recent.length) {
      card.append(box('home-guide', el('strong', '', '暂无归档任务'),
        el('small', '', '到「项目管理」选择项目并点击「归档项目资料」，进度和结果会显示在这里。'),
        button('去项目管理', () => navigate('projects'), 'plain home-go')));
      return card;
    }
    const list = box('home-job-list');
    for (const job of recent) {
      const failed = job.status === 'failed' || job.failed;
      const stateClass = failed ? 'red' : job.status === 'completed' ? 'green'
        : ['partial', 'paused', 'undone'].includes(job.status) || activeJob(job) ? 'orange' : 'muted';
      const duplicateSkipped = Array.isArray(job.files)
        ? job.files.filter(file => file?.error === '已有相同副本').length : 0;
      const copied = typeof job.copied === 'number' && Number.isFinite(job.copied) ? job.copied : 0;
      const projectName = job.projectName || '未命名项目';
      const projectLabel = projectBadge(job.projectId || '', projectName);
      projectLabel.classList.add('grow', 'clip');
      list.append(box('article home-job',
        box('line home-job-head',
          projectLabel,
          span(jobStates[job.status] || job.status || '状态未知', 'badge ' + stateClass),
          span(formatTime(job.updatedAt || job.createdAt), 'home-time')),
        box('line home-job-counts',
          span('已复制 ' + homeJobCount(job.copied)),
          span('已跳过 ' + homeJobCount(job.skipped)),
          duplicateSkipped > 0 ? span('其中重复 ' + duplicateSkipped, 'home-dup') : null,
          span('失败 ' + homeJobCount(job.failed), job.failed ? 'red' : ''),
          button('明细', () => openJobDetail(job.id), 'plain home-job-open')),
        copied > 0 ? homeJobHistory(job) : null));
    }
    card.append(list);
    return card;
  });
}

function openJobDetail(jobId) {
  $('sidebar').classList.remove('expanded');
  $('jobFilter').value = 'all';
  if (!center.open) center.showModal();
  renderJobs();
  const reveal = () => {
    const card = [...$('jobList').children].find(node => node.dataset.id === jobId);
    if (!card) return false;
    const details = card.querySelector('details');
    if (details && !details.open) details.open = true;
    card.scrollIntoView({ block: 'center' });
    card.classList.add('job-target');
    clearTimeout(card._targetTimer);
    card._targetTimer = setTimeout(() => card.classList.remove('job-target'), 1800);
    return true;
  };
  if (!reveal()) requestAnimationFrame(reveal);
  Promise.resolve(refreshJobs()).then(() => {
    if (!center.open) return;
    if (!reveal()) requestAnimationFrame(reveal);
  }).catch(() => {});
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
  const locations = [['desktop','Desktop'],['downloads','Downloads'],['temp','AppData/Local/Temp']];
  $('content').append(box('card', el('strong','','散落文件 · 仅查看'),
    el('small','','单次授权检查用户目录下所选文件夹的第一层。仅匹配含 Codex、WorkBuddy 或 Antigravity 名称的文件，不读正文、不清理。'),
    box('line', ...locations.map(([location,name]) => button('检查 '+name, () => run(async () => {
      const result = await request('scattered',{location,consent:true});
      popup('只读线索 · '+result.relative, el('small','', '发现 '+result.rows.length+' 项。文件名只能提供线索，不能判定可以删除。'+
        (result.partial ? '检查未完成，部分条目不可读或已达到上限。' : '')),
        box('details', ...result.rows.map(row => box('detail', row.name,el('small','',
          row.evidence+' · '+bytes(row.bytes)+' · '+new Date(row.modified).toLocaleString())))));
    }, '正在检查文件名…'),'plain')))));
  const grouped = data.items.filter(i => i.isDirectoryGroup && i.riskTier === 'safe');
  if (grouped.length) $('content').append(box('card line',
    box('grow', '还有 ' + grouped.length + ' 个缓存或日志目录未逐项检查，共 ' + bytes(size(grouped)) + '。展开后逐个文件核验，不整目录回收。'),
    button('逐文件重新扫描', () => run(() => scan('caches'), '正在展开缓存…'), 'plain')));
  const metric = (name, value) => box('grow', el('small', '', name), el('strong', '', value));
  $('content').append(box('hero card', box('line', box('grow', '可预览的缓存与日志',
    box('amount', (size(garbage) / 1024 ** 3).toFixed(2), span(' GB 缓存垃圾')),
    el('small', '', count(garbage) + ' 个文件 · ' + bytes(size(garbage)))),
    button('预览所选缓存', () => {const batch=garbage.filter(i=>selected.has(i));if(batch.length)trash(batch);else notice('请先展开工具类别并勾选缓存');}, 'primary', !garbage.length)),
    box('line metrics', metric('已归档文档', o.archivedCount + ' 份'), metric('本次已移入回收站', bytes(o.trashedBytes)),
      metric('累计实测卷可用空间变化',
        releaseText(o.actualFreedBytes))),
    el('small', '', '卷可用空间变化在真实回收前后测量，不等同于文件大小；移入系统回收站通常需清空回收站后才释放空间。' +
      (typeof o.actualFreedBytes === 'number' ? '' : ' 当前' + RELEASE_UNKNOWN + '，请以系统磁盘工具为准。'))));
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
        const meta=el('small','',bytes(item.sizeBytes)+' · ');
        if(item.projectIds.length){meta.append(projectBadges(item.projectIds),' · ');}
        meta.append(canReview(item)?'已归档，回收前复核':'不可回收');
        results.append(el('label','line detail',toggle,box('grow',tools[item.toolId]+' · '+item.displayPath,meta)));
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
  const stubToggle = check('原处留搬家纸条', stub, v => { stub = v; });
  const row = box('line options', options, el('label', '', stubToggle, '原处留搬家纸条'));
  row.stubToggle = stubToggle;
  return row;
}
async function saveTarget(project, value, confirmed=false) {
  if(!confirmed && value!==project.archiveTargetDir && !window.confirm('保存项目归档位置 '+value+'？只影响后续写入。明文档案可能含敏感信息，请核对同步和共享范围。')) throw Error('已取消位置变更');
  const saved = await request('projects/' + encodeURIComponent(project.projectId) + '/target', { archiveTargetDir: value });
  project.archiveTargetDir = saved.archiveTargetDir;
  delete project.draft;
  const stored = data?.projects?.find(p => p.projectId === project.projectId);
  if (stored) stored.archiveTargetDir = saved.archiveTargetDir;
  if (mode === 'projects' && scope === project.projectId && !modal.open) render();
}
function settings(p) {
  const path = field('例如 ~/Documents/AI 归档', p.draft ?? p.archiveTargetDir);
  path.className = 'grow';
  if (!path.value && defaultArchiveRoot()) path.placeholder = '点击「从归档根目录生成」使用默认位置';
  path.oninput = () => { p.draft = path.value; };
  return box('line card settings', el('strong', '', '归档文件夹'), path,
    button('从归档根目录生成',()=>run(async()=>{
      const root = path.value.trim() || defaultArchiveRoot();
      if (!root) throw Error('请填写归档根目录，或先在系统设置中保存默认根目录。');
      const preview=await request('projects/'+encodeURIComponent(p.projectId)+'/library',{archiveTargetDir:root});
      if (!window.confirm('项目目录将设为 '+preview.archiveTargetDir+'，所在磁盘可用 '+bytes(preview.free)+
        '。确认执行归档时才创建文件夹，已有档案不会移动。问答以明文保存，请检查同步和共享范围。')) return;
      await saveTarget(p,preview.archiveTargetDir,true);
      notice('项目归档位置已保存');
    })),
    button('保存位置', () => run(async () => {
      await saveTarget(p, path.value.trim());
      notice('归档位置已保存');
    }), '', !p.docs.length && p.projectId === 'unclaimed'));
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

function copyButton(label, value) {
  const b = button(label, async () => {
    try { await navigator.clipboard.writeText(value); b.textContent = '已复制'; }
    catch { popup('请手动复制', el('pre', '', value)); }
  });
  return b;
}

function sessionActions(s) {
  return box('line shortcuts', button('整理对话', () => sessionCleanup([s],s.projectIds.length===1 ? projects.get(s.projectIds[0]) : undefined)), button('重命名对话', () => rename(s)), button('生成续聊包', () => handoff(s), 'primary'), button('查看归档文件', () => viewSessionArchives(s)));
}
const renameTemplate = '{MMDD}|{type}|{topic}';
const renameBlockedReason = (row, fallbackToolId) => {
  const toolId = row?.toolId || fallbackToolId;
  return toolId === 'antigravity' && typeof row?.blockedReason === 'string'
    ? row.blockedReason.trim() : '';
};
function showRenameHistory() {
  return run(async () => {
    const batches = await request('rename/history',{});
    const list = box('details');
    for (const batch of batches) {
      const eligible = batch.items.filter(row => row.canUndo);
      const group = document.createElement('details');
      group.append(el('summary','',new Date(batch.created).toLocaleString() + ' · 可撤销 ' + eligible.length + '/' + batch.items.length));
      for (const row of batch.items) group.append(el('p','',tools[row.toolId] + ' · ' + row.after + ' → ' + row.before +
        (row.canUndo ? (row.native ? '（原工具）' : '（本机别名）') : row.confirmed ? '（当前不可撤销）' : '（未确认成功，跳过）')));
      group.append(button('确认恢复以上可撤销项 ('+eligible.length+')',()=>run(async()=>{
        const result = await request('rename/apply',{items:eligible.map(row=>({
          toolId:row.toolId,sessionId:row.sessionId,newTitle:row.before,expectedTitle:row.after,willNativeRename:row.native,
        }))});
        applyRenameResult(result);
        popup('撤销结果',...result.results.map(row=>el('p','', tools[row.toolId]+' · '+row.newTitle+' · '+(row.error || '已恢复'))));
      }),'',!eligible.length));
      list.append(group);
    }
    popup('改名记录与撤销',el('small','',batches.length ? '最近 30 批，仅显示扫描范围内的对话。展开查看当前标题和拟恢复标题。' : '暂无改名记录'),list);
  });
}

function rename(session) {
  const input = field('新对话名', sessionName(session));
  popup('重命名对话', input, button('预览新名称', () => {
    const value = input.value.trim();
    if (!value) return input.focus();
    previewRename([session], { overrides: { [sessionKey(session)]: { customTitle: value } } });
  }, 'primary'));
}
function previewRename(list, options) {
  run(async () => {
    const rows = await request('rename/preview', { sessionIds: list.map(sessionKey), ...options });
    if (!Array.isArray(rows)) throw new Error('改名预览结果无效，请重新检测');
    const details = box('details rename-list');
    const controls = [];
    let preChecked = 0, blockedCount = 0;
    for (const row of rows) {
      const current = sessions.get(sessionKey(row));
      const blockedReason = renameBlockedReason(row, current?.toolId);
      const blocked = !!blockedReason;
      if (blocked) blockedCount++;
      const confirmed = !!(row.titleConfirmed || current?.titleConfirmed);
      const preselected = !blocked && row.dateSource !== 'unknown' && !!(!confirmed && !row.alreadyFormatted && !row.needsConfirmation && row.hasRealTopic && row.proposedTitle &&
        row.proposedTitle !== row.currentCanonicalTitle);
      if (preselected) preChecked++;
      const oldTitle = current ? titleOf(current) : (row.currentCanonicalTitle || row.sessionId || '');
      const input = field('新对话名', row.proposedTitle || '');
      input.className = 'rename-input';
      input.disabled = blocked;
      const state = { row, input, checked: preselected, blocked, blockedReason };
      let checkbox;
      checkbox = check(row.proposedTitle || oldTitle || '选择对话', preselected, value => {
        if (state.blocked) value = false;
        state.checked = value;
        checkbox.checked = value;
      }, blocked);
      state.checkbox = checkbox;
      input.oninput = () => {
        if (state.blocked) {
          state.checked = false;
          checkbox.checked = false;
          return;
        }
        const hasText = input.value.trim().length > 0;
        checkbox.checked = hasText;
        state.checked = hasText;
      };
      controls.push(state);
      details.append(box('detail rename-row', checkbox,
        box('grow rename-field',
          box('line rename-title', span(oldTitle, 'clip rename-old'), span('→', 'muted'), input),
          blocked
            ? box('line rename-blocked', span('不可用', 'badge red'),
              el('strong', 'red rename-blocked-reason', '不可改名：' + blockedReason))
            : el('small', '', tools[row.toolId] + ' · ' + (row.willNativeRename ? '原生改名：将尝试写回原工具' : '本机别名：只在 AgentBay 显示，不改原工具')),
          blocked ? el('small', 'red', '该行不可勾选或提交，请关闭后重新打开预览') : null,
          !blocked && (row.needsConfirmation || !row.hasRealTopic)
            ? el('small', 'orange rename-hint', '日期或主题待确认，请核对后勾选') : null)));
    }
    const activeCount = controls.filter(control => !control.blocked).length;
    const nativeCount = controls.filter(control => !control.blocked && control.row.willNativeRename).length;
    const localCount = activeCount - nativeCount;
    const summary = box('line rename-summary',
      span('原生改名 ' + nativeCount + ' 个', 'badge green'),
      span('本机别名 ' + localCount + ' 个', 'badge orange'),
      blockedCount ? span('不可改名 ' + blockedCount + ' 个', 'badge red') : null,
      span('已预勾选 ' + preChecked + ' 个', 'badge'),
      span('跳过 ' + (rows.length - preChecked - blockedCount) + ' 个', 'badge muted'));
    const aiStatus = el('small');
    const generate = button('AI 阅读回答拟标题', () => run(async () => {
      const batch = controls.filter(c => c.checked && !c.blocked);
      const rows = await modelSuggestions('title', batch.map(c => sessionKey(c.row)));
      if (!rows) return;
      let updated = 0, failed = 0;
      for (const control of batch) {
        if (control.blocked) continue;
        const suggestion = rows.get(sessionKey(control.row));
        if (suggestion?.title) {
          control.input.value = suggestion.title;
          updated++;
        } else if (suggestion?.failed) failed++;
      }
      aiStatus.textContent = '已拟标题 ' + updated + ' 个 · 缺少回答 ' + (batch.length - updated - failed) +
        ' 个 · 请求失败 ' + failed + ' 个。未生成的保留原预览。';
    }));
    popup('确认新名称', summary,
      el('small', '', '原生改名会尝试写入原工具；本机别名只保存本机显示，不会修改原工具。预览不写入，点击「应用改名」后才生效。'),
      box('line', generate, aiStatus), details, button('应用改名', () => run(async () => {
      const submitted = controls.filter(control => control.checked && !control.blocked).map(control => {
        const current = sessions.get(sessionKey(control.row));
        return {
          toolId: control.row.toolId, sessionId: control.row.sessionId,
          willNativeRename: control.row.willNativeRename, expectedTitle: control.row.currentCanonicalTitle,
          newTitle: control.input.value.trim(),
          oldTitle: current ? titleOf(current) : (control.row.currentCanonicalTitle || control.row.sessionId || ''),
        };
      });
      if (!submitted.length) throw new Error('请先选择可改名的对话');
      if (submitted.some(item => !item.newTitle)) throw new Error('请填写新对话名');
      const result = await request('rename/apply', {
        items: submitted.map(({ toolId, sessionId, willNativeRename, expectedTitle, newTitle }) => ({ toolId, sessionId, willNativeRename, expectedTitle, newTitle })),
      });
      const returned = Array.isArray(result?.results) ? result.results : [];
      const byKey = new Map(returned.map(row => [sessionKey(row), row]));
      const incomplete = submitted.filter(item => {
        const row = byKey.get(sessionKey(item));
        return !row || row.error !== undefined || row.unverified;
      });
      const hasProblems = incomplete.length > 0 || !!result?.failed || !!result?.unverified;
      applyRenameResult(result, !hasProblems);
      const summaryText = ['原生改名已同步 ' + (result?.nativeRenamed ?? 0) + ' 个',
        '本机别名已保存 ' + (result?.localAliased ?? 0) + ' 个',
        '失败 ' + (result?.failed ?? 0) + ' 个', '未验证 ' + (result?.unverified ?? 0) + ' 个'].join(' · ');
      if (!hasProblems) {
        notice(summaryText);
        return;
      }
      const resultList = box('details rename-results');
      resultList.open = true;
      for (const item of submitted) {
        const row = byKey.get(sessionKey(item));
        const tool = tools[row?.toolId || item.toolId] || row?.toolId || item.toolId;
        const unverified = !!row?.unverified || /update pending/.test(row?.error || '');
        const label = !row ? '未返回' : row.error !== undefined ? (unverified ? '未验证' : '失败') : '成功';
        const color = label === '成功' ? 'green' : label === '未验证' ? 'orange' : 'red';
        const reason = row?.error || (!row ? '未返回该行结果，请重新核对'
          : unverified ? '原生改名结果未验证，请重新核对'
          : row.error !== undefined ? '改名失败，请重新核对' : '');
        resultList.append(box('detail',
          box('line', el('strong', 'grow', tool + ' · ' + item.newTitle), span(label, 'badge ' + color)),
          el('small', '', '原名称：' + item.oldTitle),
          reason ? el('small', 'red', '原因：' + reason)
            : el('small', '', '已保存名称：' + (row?.newTitle || item.newTitle))));
      }
      popup('改名结果 · 部分未完成', el('strong', '', summaryText),
        el('small', '', '成功项已生效；失败或未验证项及原因保留如下，可关闭后重新预览或重试。'),
        resultList, box('line end', button('关闭', () => modal.close(), 'primary')));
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

async function records() {
  const [archiveList, history] = await Promise.all([request('archives'), request('ledger')]);
  const { projectIds } = archiveList;
  const diskRecords = Array.isArray(history.diskRecords) ? history.diskRecords : [];
  const picker = select([['','最近操作'], ...projectIds.map(id =>
    [id, projects.get(id)?.name || id])], '', '选择历史记录');
  const details = box('details');
  const ops = { archive_copy:'复制归档', trash_clean:'移入回收站', rename:'改名' };
  const statuses = { completed:'已完成', skipped:'已跳过', pending:'待完成', failed:'失败' };
  async function load() {
    const selectedProject = picker.value;
    const rows = selectedProject ? (await request('archives?projectId=' + encodeURIComponent(selectedProject))).archives.slice().reverse()
      : (history.entries || []);
    const nodes = selectedProject ? rows.map(archiveRecordNode)
      : rows.map(r => box('detail', r.archivedPath || ops[r.opType] + ' · ' + statuses[r.status],
        el('small', '', new Date(r.archivedAt || r.createdAt).toLocaleString())));
    if (!rows.length && !diskRecords.length) nodes.push('暂无记录');
    if (diskRecords.length) {
      nodes.push(el('strong', '', '存储回收 · 实测卷可用空间变化'));
      nodes.push(el('small', '', '当前服务累计实测变化：' +
        releaseText(history.actualFreedBytes, typeof history.actualFreedBytes !== 'number')));
      nodes.push(...diskRecords.slice(0, 12).map(diskRecordNode));
    }
    details.replaceChildren(...nodes);
  }
  picker.onchange = () => run(load);
  await load();
  popup('操作与归档历史', picker, details);
}

function archiveRecordNode(record) {
  const error = el('small', 'red');
  const open = button('打开归档副本', () => run(async () => {
    error.textContent = '';
    try {
      await request('archives/open', {
        projectId: record.projectId,
        archivedPath: record.archivedPath,
        sha256: record.sha256,
      });
      open.textContent = '已打开';
    } catch (err) {
      error.textContent = '打开失败：' + err.message;
    }
  }, '正在校验归档副本…'));
  return box('detail', el('strong', 'clip', record.archivedPath),
    el('small', '', new Date(record.archivedAt).toLocaleString()),
    el('small', 'clip', 'SHA-256: ' + record.sha256),
    box('line', open), error);
}

async function viewSessionArchives(s) {
  return run(async () => {
    const result = await request('archives?toolId=' + encodeURIComponent(s.toolId) +
      '&sessionId=' + encodeURIComponent(s.sessionId));
    const rows = (result.archives || []).slice().reverse();
    popup('查看归档文件 · ' + titleOf(s),
      el('small', '', tools[s.toolId] + ' · ' + s.sessionId),
      ...(rows.length ? rows.map(archiveRecordNode) : [el('small', '', '此对话暂无归档记录')]));
  }, '正在读取对话归档…');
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
let pollTimer, pollGeneration = 0, recentDiskRecords = [];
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
    if (file.sameContentName) row.append(el('small', '', '与「' + file.sameContentName + '」同内容、不同名，保留各自文件名'));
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
  updateHomeJobs();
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
  const projectLabel = projectBadge(job.projectId || '', job.projectName || '未命名项目');
  projectLabel.classList.add('grow', 'clip');
  card.append(box('line', projectLabel, state, span(job.processed + ' / ' + job.total)),
    el('small', '', formatTime(job.createdAt)), progress,
    el('small', '', '已复制 ' + job.copied + ' · 暂存原件 ' + job.staged + ' · 跳过 ' + job.skipped + ' · 失败 ' + job.failed),
    box('error', job.error || ''), controls, details);
  if (job.unconfirmed) card.append(el('small', 'red', job.unconfirmed + ' 项回收结果待核对，已停止自动重试，请查看明细。'));
  if (job.status === 'undone') card.append(el('small', '', '若文件列表没有同步恢复，请重新扫描。'));
  return card;
}

function rememberDiskRecords(records) {
  if (!Array.isArray(records) || !records.length) return;
  const fresh = new Set(records.map(record => record.id).filter(Boolean));
  recentDiskRecords = [...records, ...recentDiskRecords.filter(record => !fresh.has(record.id))].slice(0, 60);
}
function appendDiskHistory(list) {
  if (!recentDiskRecords.length) return;
  const panel = el('section', 'details disk-history');
  panel.dataset.diskHistory = '1';
  panel.append(el('strong', '', '最近回收 · 实测卷可用空间变化'));
  const latest = [...recentDiskRecords].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 8);
  for (const record of latest) panel.append(diskRecordNode(record));
  list.append(panel);
}
function renderJobs() {
  if (!center.open) return;
  const list = $('jobList');
  for (const child of [...list.children]) if (child.dataset.diskHistory) child.remove();
  const previous = new Map([...list.children].map(card => [card.dataset.id, card]));
  const ordered = [...jobs.values()].filter(job => AgentBayLogic.matchesJob(job, $('jobFilter').value)).sort((a, b) =>
    Number(activeJob(b)) - Number(activeJob(a)) || Date.parse(b.createdAt) - Date.parse(a.createdAt));
  if (!ordered.length) { list.replaceChildren(empty('暂无归档任务')); appendDiskHistory(list); return; }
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
  const visible = new Set(ordered.map(job => job.id));
  for (const [id, card] of previous) if (!visible.has(id)) card.remove();
  appendDiskHistory(list);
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
    if (result.diskRecords?.length) {
      rememberDiskRecords(result.diskRecords);
      const unknown = !!result.diskUnknown || typeof result.actualFreedBytes !== 'number';
      notice('本次回收 · 卷可用空间实测变化：' + releaseText(result.actualFreedBytes, unknown) +
        (unknown ? '。' + RELEASE_UNKNOWN + '，请以系统磁盘工具为准。' : '。'));
    }
    updateJobCount();
    updateHomeJobs();
  } catch (error) { $('jobError').textContent = error.message; }
  finally {
    jobActions.delete(job.id);
    renderJobs();
    updateHomeJobs();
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
    jobsChecked = true;
    jobsSyncFailed = false;
    const current = new Set(result.jobs.map(job => job.id));
    for (const id of jobs.keys()) if (!current.has(id)) jobs.delete(id);
    for (const job of result.jobs) acceptJob(job);
    rememberDiskRecords(result.diskRecords);
    if (data?.overview && (typeof result.actualFreedBytes === 'number' || result.actualFreedBytes === null))
      data.overview.actualFreedBytes = result.actualFreedBytes;
    updateJobCount();
    applyJobChanges();
    renderJobs();
    updateHomeJobs();
    if ($('jobError').dataset.poll) {
      $('jobError').textContent = '';
      delete $('jobError').dataset.poll;
    }
    delay = result.jobs.some(activeJob) || jobChanges.size ? 1500 : center.open ? 5000 : 30000;
  } catch (error) {
    if (generation !== pollGeneration) return;
    jobsSyncFailed = true;
    $('jobError').dataset.poll = '1';
    $('jobError').textContent = '读取任务失败，稍后将自动重试。' + error.message;
    updateHomeJobs();
  } finally {
    if (generation === pollGeneration) scheduleJobs(delay);
  }
}

function openJobs() {
  $('sidebar').classList.remove('expanded');
  if (!center.open) {
    $('jobFilter').value = 'all';
    center.showModal();
  }
  renderJobs();
  refreshJobs();
}
$('jobs').prepend(icon('clock'));
$('jobs').onclick = openJobs;
$('jobFilter').onchange = renderJobs;
$('jobHistory').onclick = () => run(records);
$('reloadJobs').onclick = refreshJobs;
$('closeJobs').onclick = () => center.close();
if (document.documentElement.hasAttribute('data-memory-preview')) {
  for (const id of ['modes','moreModes']) $(id).replaceChildren();
  for (const id of ['jobs','systemSettings','scan','modes','moreModes']) $(id).style.display = 'none';
  $('filters').replaceChildren(span('隔离预览 · 合成数据'));
  $('title').textContent = modes.memory;
  search.closest('label').hidden = true;
  mode = 'memory';
  renderProjectMemory($('content'), {onSummary(text) { $('summary').textContent = text; }});
} else {
  window.addEventListener('focus', refreshJobs);
  refreshJobs();
  run(startPrivateScan, '正在检查扫描范围…');
}
window.addEventListener('beforeunload', event => {
  if ([...jobs.values()].some(activeJob) || (busy && data && modal.open && $('progress').textContent.includes('整理'))) {
    event.preventDefault();
    event.returnValue = true;
  }
});
