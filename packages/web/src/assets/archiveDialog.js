'use strict';

function collectOutputs(project, materials) {
  const title = '归档项目资料';
  const groups = { doc: [], code: [], image: [], other: [], all: materials.items };
  const labels = { doc: '文档', code: '代码与配置', image: '图片与媒体', other: '其他文件', all: '所有类型' };
  const archived = item => item.archived && !item.copyUnavailable && !item.staleArchive;
  const suggested = item => item.output?.kind === 'output' && item.projectIds.length === 1;
  for (const item of materials.items) {
    const kind = item.output?.kind === 'source' ? 'code' :
      /\.(rtf|od[stp]|wps|et|dps|xlsm|docm|pptm)$/i.test(item.displayPath) ? 'doc' :
      /\.(mp[34]|wav|mov|webm|avi|m4a|flac|bmp|tiff?|heic)$/i.test(item.displayPath) ? 'image' : fileGroup(item);
    groups[kind].push(item);
  }
  const candidates = groups.doc.filter(i => available(i) && !archived(i));
  const outputDefaults = candidates.filter(suggested);
  const allDefaults = candidates;
  const modeDefaults = { outputs: outputDefaults, all: allDefaults };
  const modeNames = { outputs: '明确产出', all: '全部项目资料', custom: '自定义选择' };
  let rangeMode = 'outputs';
  const chosen = new Set(outputDefaults);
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
    ['output','明确产出'], ['reviewSource','来源待确认'],
    ...Object.entries(adviceLabels).map(([k,v]) => [k, 'AI · ' + v])], 'all', '文件状态');
  const modeSelect = select([['outputs', modeNames.outputs], ['all', modeNames.all], ['custom', modeNames.custom]],
    rangeMode, '归档范围');
  const modeInfo = el('small', 'muted');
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
  function sameSet(set, list) {
    if (set.size !== list.length) return false;
    for (const item of list) if (!set.has(item)) return false;
    return true;
  }
  function setCustomMode() {
    rangeMode = 'custom';
    modeSelect.value = 'custom';
  }
  function syncMode() {
    if (rangeMode !== 'custom' && !sameSet(chosen, modeDefaults[rangeMode])) setCustomMode();
  }
  function refreshModeLabels() {
    const optionLabels = {
      outputs: modeNames.outputs + ' · 默认 ' + outputDefaults.length + ' 份',
      all: modeNames.all + ' · 默认 ' + allDefaults.length + ' 份',
      custom: modeNames.custom + ' · 当前 ' + chosen.size + ' 份',
    };
    for (const option of modeSelect.options) option.textContent = optionLabels[option.value] || option.textContent;
    modeInfo.textContent = rangeMode === 'custom'
      ? '自定义选择 · 当前勾选 ' + chosen.size + ' 份'
      : modeNames[rangeMode] + ' · 默认选中 ' + modeDefaults[rangeMode].length + ' 份';
  }
  modeSelect.onchange = () => {
    const next = modeSelect.value;
    if (next === 'custom') {
      rangeMode = 'custom';
      modeSelect.value = rangeMode;
      update();
      return;
    }
    const defaults = modeDefaults[next];
    const manualChanged = rangeMode === 'custom' || !sameSet(chosen, modeDefaults[rangeMode]);
    if (manualChanged && !sameSet(chosen, defaults)) {
      const nextItems = new Set(defaults);
      const removed = [...chosen].filter(i => !nextItems.has(i)).length;
      const added = defaults.filter(i => !chosen.has(i)).length;
      if (!window.confirm('切换为「' + modeNames[next] + '」将按默认选中 ' + defaults.length +
          ' 份；当前勾选 ' + chosen.size + ' 份，其中 ' + removed + ' 份将被取消、' + added +
          ' 份将新增。人工选择会发生变化，是否继续？')) {
        modeSelect.value = rangeMode;
        update();
        return;
      }
    }
    rangeMode = next;
    modeSelect.value = next;
    chosen.clear();
    for (const item of defaults) chosen.add(item);
    show();
  };
  const selectVisible = button('全选当前结果', () => {
    let changed = false;
    for (const item of visible().filter(available)) {
      if (!chosen.has(item)) { chosen.add(item); changed = true; }
    }
    if (changed) setCustomMode();
    show();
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
    refreshModeLabels();
    const counts = ['doc','code','image','other'].map(k => [labels[k], groups[k].filter(i => chosen.has(i)).length]);
    total.textContent = '已选 ' + chosen.size + ' 份 · ' + bytes(size([...chosen])) + '  ' +
      counts.filter(([,n]) => n).map(([label,n]) => label + ' ' + n).join(' / ');
    confirm.disabled = !chosen.size || !target.value.trim();
  }
  function show() {
    syncMode();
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
          setCustomMode();
          update();
        }, item.locked);
        const reason = [tools[item.toolId], archived(item) && '已归档', item.output?.reason, item.projectIds.length > 1 && '关联多个项目',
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
    el('small', '', '「明确产出」预选来源明确的单项目文档。「全部项目资料」预选新增或更新的文档，代码和图片需手动勾选。'),
    ...(materials && !project.isScanDir ? [el('small', '', '还有未关联的文件？请先通过「添加本地项目目录」补充资料。')] : []),
    ...(materials?.truncated ? [el('strong', 'orange', '扫描已达 5,000 份上限或部分目录无法读取，本次仅含已扫描资料。')] : []),
    box('line settings', modeSelect, tabs, filter, selectVisible, button('清空全部', () => { chosen.clear(); setCustomMode(); show(); })),
    modeInfo,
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
  const advanced = el('details', '',
    el('summary', '', '高级选项 · 暂存原件（有风险）'),
    el('label', '', trashSource, autoTrash),
    el('strong', 'orange', '风险：校验成功后会把本次新复制的单文件原件移出原位置，同盘暂存 7 天后移入系统回收站；原位置将不再保留该文件。'),
    el('small', '', '仅暂存本次新复制并校验的单个文件。跳过、失败、使用中的原件均保留。目录组只复制，不支持自动撤销。撤销时不自动删除搬家纸条。'));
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
    archiveMode, folder, archiveOptions(), advanced, confirm);
}
