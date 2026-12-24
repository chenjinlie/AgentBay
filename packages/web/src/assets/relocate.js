'use strict';

function relocateProject(project) {
  if (!project || !project.projectId) {
    notice('请先选择要重定位的项目。');
    return;
  }
  const url = 'projects/' + encodeURIComponent(project.projectId) + '/relocate';
  const currentRoot = project.archiveTargetDir || '';
  let token = null;
  let undo = null;

  const statusInfo = {
    match: ['匹配', 'green'],
    copy: ['待复制', 'orange'],
    missing: ['缺失', 'red'],
    conflict: ['冲突', 'red'],
    unknown: ['未知', 'orange'],
  };
  const statusKeys = Object.keys(statusInfo);
  const statusKey = value => Object.prototype.hasOwnProperty.call(statusInfo, value) ? value : 'unknown';

  const modeSelect = select([
    ['copy', '换盘复制 · 复制到新空目录，保留旧库'],
    ['locate', '重新定位 · 核对已搬走文件，更新映射'],
  ], currentRoot ? 'copy' : 'locate', '重定位方式');
  const modeHint = el('small', '');
  const from = field('旧根目录（项目当前登记的归档位置）', currentRoot);
  from.className = 'grow';
  const to = field('新根目录（完整路径）');
  to.className = 'grow';
  const fillCurrent = button('填入当前归档位置', () => {
    from.value = currentRoot;
    invalidate('已填入当前归档位置，请重新核对。');
  });
  const applyBtn = button('再次确认并应用', apply, '', true);
  const resultBox = box('details');
  const staleHint = el('small', '');
  const undoBox = box('section');

  function updateModeHint() {
    modeHint.textContent = modeSelect.value === 'copy'
      ? '只复制项目已登记的归档文件和可核验的问答封档到新空目录，并重建归档清单。不改助手活动目录，自行放入的其他文件不迁移，旧库保留。'
      : '只核对已搬走的归档文件、问答封档和清单并更新映射。不改助手活动目录，不移动或删除任何文件。';
  }

  function invalidate(message = '') {
    token = null;
    applyBtn.disabled = true;
    resultBox.replaceChildren();
    staleHint.textContent = message;
  }

  function renderPreview(result) {
    resultBox.replaceChildren();
    staleHint.textContent = '';
    const rows = Array.isArray(result?.rows) ? result.rows : [];
    const stats = { match: 0, copy: 0, missing: 0, conflict: 0, unknown: 0 };
    let knownSize = 0;
    let unknownSizes = 0;
    for (const row of rows) {
      stats[statusKey(row.status)]++;
      if (Number.isFinite(row.size) && row.size >= 0) knownSize += row.size;
      else unknownSizes++;
    }
    const blocking = stats.missing + stats.conflict + stats.unknown;
    const hasToken = result?.token != null && result.token !== '';
    const allow = blocking === 0 && result?.canApply === true && hasToken;
    token = allow ? result.token : null;
    applyBtn.disabled = !allow;

    const summary = box('line', el('strong', '', '核对结果'), span('共 ' + rows.length + ' 项', 'badge'),
      span('已知大小 ' + bytes(knownSize), 'size'),
      unknownSizes ? span('另有 ' + unknownSizes + ' 项大小未知', 'badge orange') : '');
    const statLine = box('line');
    for (const key of statusKeys) statLine.append(span(statusInfo[key][0] + ' ' + stats[key], 'badge ' + statusInfo[key][1]));

    let hint;
    if (blocking > 0) {
      hint = el('strong', 'orange', '存在 ' + blocking + ' 项缺失、冲突或未知，核对未全部通过，不能应用。请补齐或核对文件后重新核对。');
    } else if (result?.canApply !== true || !hasToken) {
      hint = el('strong', 'orange', '核对结果未允许应用，请重新核对。');
    } else {
      hint = el('strong', 'green', '全部项目均为匹配或待复制，可再次确认并应用。');
    }

    const list = el('details');
    list.open = true;
    list.append(el('summary', '', '分类统计与完整明细（' + rows.length + ' 项）'));
    if (!rows.length) list.append(el('small', '', '没有返回任何文件明细。'));
    for (const row of rows) {
      const key = statusKey(row.status);
      const relative = span(row.relative || '—', 'grow clip');
      relative.title = row.relative || '';
      const size = span(Number.isFinite(row.size) && row.size >= 0 ? bytes(row.size) : '—', 'size');
      list.append(box('line detail', span(statusInfo[key][0], 'badge ' + statusInfo[key][1]), relative, size));
    }
    resultBox.append(summary, statLine, hint, list);
  }

  function preview() {
    run(async () => {
      token = null;
      applyBtn.disabled = true;
      staleHint.textContent = '';
      const errBox = modal.querySelector('.error');
      if (errBox) errBox.textContent = '';
      const oldRoot = from.value.trim();
      const newRoot = to.value.trim();
      const chosenMode = modeSelect.value;
      if (!oldRoot) throw new Error('请填写旧根目录（项目当前登记的归档位置）。');
      if (!newRoot) throw new Error('请填写新根目录。');
      resultBox.replaceChildren(el('small', '', '正在核对旧根与新根的文件…'));
      try {
        const result = await request(url, { action: 'preview', mode: chosenMode, from: oldRoot, to: newRoot });
        if (!modal.open) return;
        renderPreview(result);
      } catch (error) {
        resultBox.replaceChildren(el('small', 'orange', '核对未完成，请修正后重新核对。'));
        throw error;
      }
    }, '正在核对归档文件…');
  }

  function apply() {
    if (!token) return;
    const oldRoot = from.value.trim();
    const newRoot = to.value.trim();
    const modeText = modeSelect.value === 'copy'
      ? '复制到新目录并切换映射（旧库保留，不删除旧文件）'
      : '重新定位到新目录并更新映射与归档清单（不移动、不删除原件）';
    if (!window.confirm('再次确认应用？\n方式：' + modeText + '\n旧根：' + oldRoot + '\n新根：' + newRoot +
      '\n不接管原工具，不保证原路径可读写。')) return;
    const applyToken = token;
    run(async () => {
      try {
        await request(url, { action: 'apply', token: applyToken });
      } catch (error) {
        token = null;
        applyBtn.disabled = true;
        resultBox.replaceChildren(el('small', 'orange', '应用失败：可能已产生部分副本，请重新核对旧根、新根和文件明细后再处理，不要直接删除旧文件。'));
        throw error;
      }
      token = null;
      applyBtn.disabled = true;
      modal.close();
      await scan();
      notice('项目归档位置已重定位并重新扫描。若失败或存在部分副本，请核对明细。');
    }, '正在应用重定位…');
  }

  function renderUndo(boxNode, value) {
    if (!value || (!value.from && !value.to)) {
      boxNode.replaceChildren(el('small', 'muted', '当前没有可撤销的重定位映射。'));
      return;
    }
    undo = value;
    boxNode.replaceChildren(box('card',
      box('line', el('strong', 'grow', '检测到可撤销的重定位映射'),
        button('撤销映射', () => {
          if (!window.confirm('撤销重定位映射？\n旧根：' + (undo.from || '—') + '\n新根：' + (undo.to || '—') +
            '\n只恢复映射，不移动或删除文件。')) return;
          run(async () => {
            await request(url, { action: 'undo' });
            undo = null;
            modal.close();
            await scan();
            notice('已撤销重定位映射并重新扫描。');
          }, '正在撤销重定位映射…');
        })),
      el('small', '', '旧根：' + (value.from || '—')),
      el('small', '', '新根：' + (value.to || '—')),
      el('small', '', '撤销只恢复映射，不移动或删除文件。')));
  }

  modeSelect.onchange = () => { updateModeHint(); invalidate('重定位方式已变更，请重新核对。'); };
  from.oninput = () => invalidate('旧根目录已变更，请重新核对。');
  to.oninput = () => invalidate('新根目录已变更，请重新核对。');
  updateModeHint();

  popup('重定位项目归档 · ' + (project.name || project.projectId),
    el('small', '', '仅处理当前项目已登记的归档库，不接管原工具，不改助手活动目录，不迁移活动数据，也不保证原路径可读写。'),
    undoBox,
    modeSelect,
    modeHint,
    box('line', from, fillCurrent),
    box('line', to),
    box('line', button('核对文件', preview, 'primary'), applyBtn),
    staleHint,
    resultBox,
    el('small', '', '先只读核对，确认后才应用；旧文件不会删除。'),
    el('small', 'orange', '失败时可能已经复制出部分副本：请重新核对明细和两个目录中的文件，不要直接删除旧文件。'));

  request(url, undefined, 'GET').then(result => {
    if (!undoBox.isConnected || !modal.open) return;
    renderUndo(undoBox, result?.undo ?? null);
  }).catch(error => {
    if (!undoBox.isConnected || !modal.open) return;
    undoBox.replaceChildren(el('small', 'orange', '读取撤销状态失败：' + error.message));
  });
}

function renderMigrationPage() {
  const all=[...projects.values()].filter(p=>p.projectId!=='unclaimed');
  const ready=all.filter(p=>p.archiveTargetDir);
  const pending=all.filter(p=>!p.archiveTargetDir);
  $('title').textContent=modes.migrate;
  $('title').title=modes.migrate;
  $('summary').textContent='仅处理已登记归档库换盘或重新定位 · '+ready.length+' 个项目可迁移';
  $('canvas').scrollTop=0;
  const content=box('migration-page',box('card migration-note',
    el('strong','','仅支持真实归档库换盘或重新定位'),
    el('small','','处理范围仅限 AgentBay 已登记的归档文件、可核验的问答封档和归档清单；不改助手活动目录，不迁移工具数据，也不移动或删除旧文件。'),
    el('small','','换盘复制保留旧库；手动搬走后重新定位只更新映射。自行放入的其他文件不自动迁移，不保证原路径可读写。')));
  if(!ready.length&&!pending.length) content.append(empty('暂无可迁移的项目'));
  if(ready.length) {
    content.append(el('h3','','可迁移的归档库'));
    for(const p of ready) content.append(box('line card migration-row '+projectTone(p.projectId,p.name),
      box('grow',projectBadge(p.projectId,p.name),el('small','',p.archiveTargetDir),
        el('small','',(p.sessionCount||0)+' 条对话')),
      button('核对迁移',()=>relocateProject(p),'primary')));
  }
  if(pending.length) {
    content.append(el('h3','','尚未设置归档位置'));
    for(const p of pending) content.append(box('line card migration-row '+projectTone(p.projectId,p.name),
      box('grow',projectBadge(p.projectId,p.name),el('small','','请先在项目中设置归档文件夹。')),
      button('去项目设置',()=>navigate('projects',p.projectId))));
  }
  content.append(el('small','','「核对迁移」只读打开核对窗口，确认后才复制或更新映射；失败可能留下部分副本，旧文件不要直接删除。'));
  $('content').replaceChildren(content);
}
