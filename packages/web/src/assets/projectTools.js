(function () {
  'use strict';

  const TEXT_VERSION = /\.(txt|md|markdown)$/i;
  const PAGE_SIZE = 6;
  const NOTE_FIELDS = [
    ['goal', '目标', '这次续聊希望继续推进的目标是什么？'],
    ['constraints', '约束', '必须遵守的范围、边界、禁止事项或已知限制。'],
    ['summary', '摘要', '用几句话交代当前进展和关键背景。'],
    ['decisions', '已做决定', '已经确认的方案、取舍及原因。'],
    ['todos', '待办', '下一步需要完成的事项、顺序或检查点。'],
  ];
  // Kept while a version picker is overlaid on the handoff form, so switching
  // dialogs never discards a drafted note or a selection.
  const handoffDrafts = new Map();

  function fileName(file) {
    return String(file && (file.name || file.path || file.id) || '未命名版本');
  }

  function timeText(value) {
    if (value === undefined || value === null || value === '') return '';
    let date = new Date(value);
    if (typeof value === 'number' && value > 0 && value < 10000000000) date = new Date(value * 1000);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
  }

  function isTextVersion(file) {
    return TEXT_VERSION.test(String(file && file.name || '')) || TEXT_VERSION.test(String(file && file.path || ''));
  }

  function toolName(id) {
    return typeof tools !== 'undefined' && tools[id] ? tools[id] : (id || '未知工具');
  }

  function downloadJson(name, value) {
    const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = el('a');
    anchor.href = url;
    anchor.download = name;
    anchor.style.display = 'none';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // One selector serves both tools. Selection is a Map keyed by version id, not a
  // visible-row set: search and page changes therefore never clear earlier choices.
  function openVersionPicker(options) {
    const projectId = options.project.projectId;
    const accept = options.accept || isTextVersion;
    const minimum = options.minimum === undefined ? 1 : options.minimum;
    const maximum = options.maximum === undefined ? null : options.maximum;
    let files = [];
    let keyword = '';
    let page = 0;
    let ready = false;
    let selected = new Map(options.initial instanceof Map ? options.initial : []);

    const description = options.description || '勾选文件版本。搜索或翻页后，之前在其他页或筛选之外的勾选仍会保留。';
    const searchInput = field('搜索文件名、路径、工具、类型或校验和', '', 'input');
    searchInput.className = 'grow';
    const hintNode = el('small', 'orange');
    hintNode.hidden = true;
    const listNode = box('preview');
    listNode.style.maxHeight = '38vh';
    listNode.style.minHeight = '76px';
    listNode.append(el('small', 'muted', '正在读取文件版本…'));
    const pageLabel = span('第 1 / 1 页', 'badge');
    const statusNode = box('line');
    const previous = button('上一页', () => { if (page > 0) { page--; renderList(); } }, '', true);
    const next = button('下一页', () => { page++; renderList(); }, '', true);
    const cancel = button('取消', () => {
      const target = document.getElementById('modal');
      if (target && target.open) target.close();
      if (typeof options.onCancel === 'function') options.onCancel();
    });
    const confirm = button(options.confirmLabel || '使用所选版本', () => {
      const chosen = [...selected.values()];
      if (chosen.length < minimum || (maximum !== null && chosen.length > maximum)) return;
      const hidden = chosen.filter(file => !matches(file));
      if (hidden.length) {
        const names = hidden.slice(0, 4).map(fileName).join('、') + (hidden.length > 4 ? ' 等' : '');
        const agreed = window.confirm('当前搜索“' + keyword.trim() + '”隐藏了 ' + hidden.length +
          ' 个已勾选版本：' + names + '。\n这些勾选项仍会保留并提交。确定继续吗？');
        if (!agreed) return;
      }
      if (typeof options.onConfirm === 'function') options.onConfirm(chosen);
    }, 'primary', true);

    function matches(file) {
      const term = keyword.trim().toLowerCase();
      if (!term) return true;
      return [fileName(file), file.path, file.toolId, file.kind, file.sha256]
        .some(value => String(value || '').toLowerCase().includes(term));
    }

    function updateFooter(pages, visibleCount) {
      statusNode.replaceChildren(
        el('strong', '', '已选 ' + selected.size + (maximum === null ? ' 项' : ' / ' + maximum + ' 项')),
        span('当前搜索匹配 ' + visibleCount + ' 项 · 共 ' + files.length + ' 项', 'badge'));
      const hidden = [...selected.values()].filter(file => !matches(file));
      hintNode.hidden = hidden.length === 0;
      hintNode.textContent = hidden.length
        ? '有 ' + hidden.length + ' 个已勾选版本被当前搜索隐藏；它们仍然保留，确认时会再次提示。'
        : '';
      pageLabel.textContent = '第 ' + (page + 1) + ' / ' + pages + ' 页';
      previous.disabled = page <= 0;
      next.disabled = page >= pages - 1;
      confirm.disabled = !ready || selected.size < minimum || (maximum !== null && selected.size > maximum);
    }

    function renderList() {
      const filtered = files.filter(matches);
      const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
      if (page >= pages) page = pages - 1;
      if (page < 0) page = 0;
      const shown = filtered.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);
      if (!ready) {
        pageLabel.textContent = '第 1 / 1 页';
        previous.disabled = next.disabled = confirm.disabled = true;
        return;
      }
      if (!files.length) {
        listNode.replaceChildren(el('small', 'muted', '暂无可选择的文件版本。'));
      } else if (!filtered.length) {
        listNode.replaceChildren(el('small', 'muted', '没有符合当前搜索的文件版本。已勾选项仍保留。'));
      } else {
        const rows = document.createDocumentFragment();
        for (const file of shown) {
          const eligible = accept(file);
          const checked = selected.has(file.id);
          const atLimit = maximum !== null && selected.size >= maximum;
          const input = check('选择版本 ' + fileName(file), checked, on => {
            if (on) {
              if (!eligible) return;
              if (maximum !== null && selected.size >= maximum && !selected.has(file.id)) return;
              selected.set(file.id, file);
            } else {
              selected.delete(file.id);
            }
            renderList();
          }, !eligible || (!checked && atLimit));
          const meta = [
            file.kind ? String(file.kind) : '',
            toolName(file.toolId),
            timeText(file.time),
          ].filter(Boolean).join(' · ');
          const detail = box('grow');
          detail.append(el('strong', 'clip', fileName(file)), el('small', '', meta || '版本文件'));
          if (file.path) {
            const location = el('small', '', String(file.path));
            location.style.overflowWrap = 'anywhere';
            detail.append(location);
          }
          if (file.sha256) detail.append(el('small', 'muted', 'SHA-256 ' + String(file.sha256).slice(0, 16) + '…'));
          const row = box('line' + (checked ? ' chosen' : ''), input, detail);
          row.style.gap = '9px';
          row.style.padding = '7px 9px';
          row.style.borderRadius = '8px';
          if (!eligible) row.append(span(options.restrictionText || '当前工具不支持此文件类型', 'badge orange'));
          rows.append(row);
        }
        listNode.replaceChildren(rows);
      }
      updateFooter(pages, filtered.length);
    }

    const close = button('取消', () => {
      const target = document.getElementById('modal');
      if (target && target.open) target.close();
      if (typeof options.onCancel === 'function') options.onCancel();
    });
    // Use the same handler as the named cancel control above; the earlier binding
    // stays simple while popup also supplies its own close button in the caption.
    cancel.onclick = close.onclick;
    searchInput.oninput = () => { keyword = searchInput.value; page = 0; renderList(); };
    popup(options.title || '选择文件版本', el('small', '', description), searchInput, hintNode, listNode,
      box('line', previous, pageLabel, next), statusNode, box('line end', cancel, confirm));

    run(async () => {
      let result;
      try {
        result = await request('projects/' + encodeURIComponent(projectId) + '/versions', undefined, 'GET');
      } catch (error) {
        listNode.replaceChildren(el('small', 'error', '读取版本失败：' + error.message));
        throw error;
      }
      if (!result || !Array.isArray(result.files)) {
        listNode.replaceChildren(el('small', 'error', '版本列表响应格式无效。'));
        throw new Error('版本列表响应格式无效');
      }
      const seen = new Set();
      files = result.files.filter(file => file && typeof file.id === 'string' && !seen.has(file.id) && seen.add(file.id));
      const available = new Set(files.map(file => file.id));
      selected = new Map([...selected].filter(([id, file]) => available.has(id) && accept(file)));
      ready = true;
      renderList();
    }, '正在读取文件版本…');
  }

  function openCompare(project) {
    openVersionPicker({
      project,
      title: '对比版本 · 选择两个文本版本',
      description: '只能比较两个 .txt、.md 或 .markdown 文件版本，且两个版本必须属于当前项目。先勾选的作为左侧，后勾选的作为右侧。',
      confirmLabel: '开始对比',
      restrictionText: '仅支持 .txt / .md / .markdown',
      accept: isTextVersion,
      minimum: 2,
      maximum: 2,
      onConfirm(chosen) {
        run(async () => {
          const result = await request('projects/' + encodeURIComponent(project.projectId) + '/compare',
            { ids: chosen.map(file => file.id) });
          if (!result || !Array.isArray(result.lines)) throw new Error('版本对比响应格式无效');
          showCompare(chosen, result.lines);
        }, '正在对比两个文本版本…');
      },
    });
  }

  function showCompare(chosen, lines) {
    let changesOnly = false;
    let added = 0;
    let removed = 0;
    let unchanged = 0;
    for (const line of lines) {
      if (line && line.type === 'add') added++;
      else if (line && line.type === 'remove') removed++;
      else unchanged++;
    }
    const diff = box('preview');
    diff.style.maxHeight = '54vh';
    diff.style.minHeight = '100px';
    const mode = span('', 'badge');
    const toggle = button('只看变化', () => { changesOnly = !changesOnly; paint(); });
    const counts = box('line',
      span('新增 ' + added, 'badge green'),
      span('删除 ' + removed, 'badge red'),
      span('未变化 ' + unchanged, 'badge'));
    const names = box('line',
      box('grow', el('small', '', '左侧版本'), el('strong', '', fileName(chosen[0]))),
      box('grow', el('small', '', '右侧版本'), el('strong', '', fileName(chosen[1]))));
    names.style.alignItems = 'flex-start';

    function paint() {
      const visible = changesOnly ? lines.filter(line => line && line.type !== 'same') : lines;
      mode.textContent = changesOnly ? '当前：只看变化' : '当前：逐行显示';
      toggle.textContent = changesOnly ? '逐行显示' : '只看变化';
      toggle.setAttribute('aria-pressed', changesOnly ? 'true' : 'false');
      if (!visible.length) {
        diff.replaceChildren(el('small', 'muted', changesOnly ? '没有变化行。' : '对比结果没有文本行。'));
        return;
      }
      const fragment = document.createDocumentFragment();
      for (const line of visible) {
        const kind = line.type === 'add' ? 'add' : line.type === 'remove' ? 'remove' : 'same';
        const row = box('line diff-' + kind);
        row.style.alignItems = 'flex-start';
        row.style.gap = '8px';
        row.style.padding = '2px 6px';
        row.style.borderRadius = '4px';
        row.style.fontFamily = 'Consolas, monospace';
        row.style.whiteSpace = 'pre-wrap';
        if (kind === 'add') {
          row.style.background = 'color-mix(in srgb, var(--green) 13%, transparent)';
          row.style.color = 'var(--green)';
        } else if (kind === 'remove') {
          row.style.background = 'color-mix(in srgb, var(--red) 13%, transparent)';
          row.style.color = 'var(--red)';
        }
        const number = value => {
          const cell = span(value === undefined || value === null ? '' : String(value), 'muted');
          cell.style.width = '42px';
          cell.style.flex = 'none';
          cell.style.textAlign = 'right';
          cell.style.whiteSpace = 'nowrap';
          return cell;
        };
        const marker = span(kind === 'add' ? '+' : kind === 'remove' ? '−' : ' ', kind === 'same' ? 'muted' : '');
        marker.style.width = '14px';
        marker.style.flex = 'none';
        marker.setAttribute('aria-label', kind === 'add' ? '新增行' : kind === 'remove' ? '删除行' : '未变化行');
        const text = el('span', 'grow', line.text === undefined || line.text === null ? '' : String(line.text));
        text.style.whiteSpace = 'pre-wrap';
        text.style.overflowWrap = 'anywhere';
        row.append(number(line.left), number(line.right), marker, text);
        fragment.append(row);
      }
      diff.replaceChildren(fragment);
    }

    popup('版本对比', names, box('line', toggle, mode, counts), diff,
      el('small', '', '绿色为右侧新增，红色为左侧删除/被替换的内容。逐行显示保留两侧未变化的行。'));
    toggle.onclick = () => { changesOnly = !changesOnly; paint(); };
    paint();
  }

  function sessionTitle(session) {
    return String(session.canonicalTitle || session.title || session.nativeTitle || session.sessionId || '未命名对话');
  }

  function openHandoffForm(draft) {
    const project = draft.project;
    const related = draft.related;
    const sessionsBox = box('');
    sessionsBox.style.display = 'flex';
    sessionsBox.style.flexDirection = 'column';
    sessionsBox.style.gap = '5px';
    if (!related.length) sessionsBox.append(el('small', 'muted', '该项目没有关联的主会话，可以只选择文件版本。'));
    for (const session of related) {
      const key = sessionKey(session);
      const checked = draft.selectedSessions.has(key);
      const full = draft.selectedSessions.size >= 20;
      const input = check('纳入对话 ' + sessionTitle(session), checked, on => {
        if (on) {
          if (!checked && draft.selectedSessions.size >= 20) return;
          draft.selectedSessions.add(key);
        } else draft.selectedSessions.delete(key);
        refreshSelectionSummary();
      }, !checked && full);
      const row = box('line', input, box('grow', el('strong', 'clip', sessionTitle(session)),
        el('small', '', toolName(session.toolId) + ' · 主会话' + (session.updatedAt ? ' · ' + timeText(session.updatedAt) : ''))));
      row.style.padding = '5px 0';
      sessionsBox.append(row);
    }

    const filesNode = box('');
    filesNode.style.display = 'flex';
    filesNode.style.flexDirection = 'column';
    filesNode.style.gap = '3px';
    const sessionCount = span('', 'badge');
    const fileCount = span('', 'badge');
    const filesHint = el('small', 'muted', '尚未选择文件版本。可以只整理对话，也可以组合任意多个版本文件。');

    function refreshSelectionSummary() {
      sessionCount.textContent = '已选对话 ' + draft.selectedSessions.size + ' / 20';
      fileCount.textContent = '已选文件 ' + draft.selectedFiles.size;
      filesNode.replaceChildren();
      const chosen = [...draft.selectedFiles.values()];
      if (!chosen.length) filesNode.append(filesHint);
      else {
        for (const file of chosen) {
          filesNode.append(box('line', span('✓', 'green'), box('grow', el('strong', 'clip', fileName(file)),
            el('small', '', [file.kind, toolName(file.toolId), file.path].filter(Boolean).join(' · ')))));
        }
      }
    }

    function chooseVersions() {
      openVersionPicker({
        project,
        title: '组合续聊包 · 选择文件版本',
        description: '可多选当前项目已有的文件版本。版本选择与对话选择相互独立，两者至少选择一项。',
        confirmLabel: '保留所选版本',
        initial: draft.selectedFiles,
        minimum: 0,
        maximum: 100,
        accept: () => true,
        onConfirm(chosen) {
          draft.selectedFiles = new Map(chosen.map(file => [file.id, file]));
          openHandoffForm(draft);
        },
        onCancel() { openHandoffForm(draft); },
      });
    }

    const textareas = [];
    const noteBoxes = NOTE_FIELDS.map(([key, label, placeholder]) => {
      const input = field(placeholder, draft.notes[key] || '', 'textarea');
      input.rows = key === 'summary' || key === 'constraints' ? 3 : 2;
      input.oninput = () => { draft.notes[key] = input.value; };
      const wrap = el('label');
      wrap.style.display = 'flex';
      wrap.style.flexDirection = 'column';
      wrap.style.alignItems = 'stretch';
      wrap.style.gap = '3px';
      wrap.style.marginBottom = '8px';
      wrap.append(span(label, 'section-label'), input);
      textareas.push(input);
      return wrap;
    });

    const form = box('preview');
    form.style.maxHeight = '56vh';
    form.style.minHeight = '180px';
    const conversationSection = box('section', box('line', el('strong', 'grow', '主会话'), sessionCount), el('small', 'muted', '只列出与当前项目关联的主会话，不包含子代理。最多选择 20 条。'), sessionsBox);
    const filesSection = box('section', box('line', el('strong', 'grow', '文件版本'), fileCount,
      button('选择文件版本', chooseVersions)), filesHint, filesNode);
    filesHint.remove();
    const notesSection = box('section', el('strong', '', '续聊说明（五项均为可选，可稍后修改）'), ...noteBoxes);
    form.append(conversationSection, filesSection, notesSection);
    refreshSelectionSummary();

    const submit = button('生成续聊包', () => {
      run(async () => {
        const relatedByKey = new Map(draft.related.map(session => [sessionKey(session), session]));
        const sessionIds = [...draft.selectedSessions].filter(key => relatedByKey.has(key));
        const ids = [...draft.selectedFiles.keys()];
        if (!sessionIds.length && !ids.length) throw new Error('请至少选择一条主会话或一个文件版本。');
        if (sessionIds.length > 20) throw new Error('最多选择 20 条主会话。');
        const payload = { sessionIds, ids };
        for (const [key] of NOTE_FIELDS) payload[key] = String(draft.notes[key] || '').trim();
        const result = await request('projects/' + encodeURIComponent(project.projectId) + '/handoff', payload);
        if (!result || typeof result.markdown !== 'string' || !result.packet || typeof result.packet !== 'object')
          throw new Error('续聊包响应格式无效');
        handoffDrafts.delete(project.projectId);
        showHandoffResult(project, result);
      }, '正在本地整理问答片段与路径…');
    }, 'primary');
    popup('组合续聊包', box('line', span('仅整理本地问答片段与路径，不调用 AI。', 'badge green')),
      el('small', '', '只读取选中的本地对话问答摘录和文件版本元数据、路径，加上您填写的说明，生成可带走的续聊材料；不会上传、分析或生成新的 AI 内容。'),
      form, box('line end', button('取消', () => {
        const target = document.getElementById('modal');
        if (target && target.open) target.close();
      }), submit));
  }

  function openHandoff(project, related) {
    const pid = project.projectId;
    let draft = handoffDrafts.get(pid);
    const mainSessions = (Array.isArray(related) ? related : []).filter(session => session && !session.isSubagent);
    if (!draft) {
      draft = { project, related: mainSessions, selectedSessions: new Set(), selectedFiles: new Map(), notes: {} };
      handoffDrafts.set(pid, draft);
    } else {
      draft.project = project;
      // Recompute the relationship without throwing away explicit selections for
      // sessions that are still present.
      const available = new Set(mainSessions.map(session => sessionKey(session)));
      draft.selectedSessions = new Set([...draft.selectedSessions].filter(key => available.has(key)));
      draft.related = mainSessions;
    }
    openHandoffForm(draft);
  }

  function showHandoffResult(project, result) {
    const safeName = String(project.name || 'project').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, '-').slice(0, 60) || 'project';
    const preview = box('preview');
    preview.style.maxHeight = '48vh';
    preview.style.minHeight = '120px';
    preview.append(el('pre', '', result.markdown));
    popup('组合续聊包 · 生成结果',
      box('line', span('仅本地整理，未调用 AI', 'badge green')),
      el('small', '', '已生成本地续聊材料。复制 Markdown 可直接粘贴到下一次对话；下载 JSON 可保存结构化 packet，便于之后导入或检查。'),
      box('line', copyButton('复制 Markdown', result.markdown),
        button('下载 JSON', () => downloadJson('agentbay-handoff-' + safeName + '.json', result.packet))),
      preview);
  }

  window.projectTools = function projectTools(project, related) {
    if (!project || !project.projectId) return box('line project-tools');
    return box('line project-tools',
      button('对比版本', () => openCompare(project)),
      button('组合续聊包', () => openHandoff(project, related), 'primary'));
  };
})();
