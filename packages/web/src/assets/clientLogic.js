'use strict';

// Pure view logic shared by the workbench pages and the isolated acceptance tests.
// This file must not touch the DOM: it only classifies scanned items and builds
// the review/selection plan that the organize and storage pages render.
(function (root) {
  const backup = i => /backup/i.test(i.category || '');
  const pending = i => !!i.copyUnavailable || (!i.archived && !i.staleArchive);
  const safe = i => i.riskTier === 'safe' && !backup(i) && !i.unarchivedWarning && !i.staleArchive;

  function fileGroup(i) {
    if (i.isDirectoryGroup) return 'other';
    if (/\.(md|markdown|html?|docx?|xlsx?|csv|pptx?|pdf|txt)$/i.test(i.displayPath)) return 'doc';
    if (/\.(png|jpe?g|gif|webp|svg)$/i.test(i.displayPath)) return 'image';
    if (/\.(json|ya?ml|xml|sql|py|[mc]?js|jsx|tsx?|css|vue|sh|ps1)$/i.test(i.displayPath)) return 'code';
    return 'other';
  }

  function isDocument(item) {
    // External files can have names like tasks/report.md or extensions unknown to fileGroup.
    if (item.toolId === 'workspace' || item.isWorkspaceFile) return true;
    if (backup(item) || /^(state|cache|logs?|telemetry|database|config|settings|sessions|crashes|temp|runtime|plugins|identity)$/i.test(item.category || '')) return false;
    if (/(^|\/)(\.system_generated|browser_sandbox|\.user_uploaded|file-history|blobs|node_modules|changes-detail|changes-index|artifact-index|tasks|conversations|archived_sessions|presence|modify_backup|__workbuddy_cli_[^/]*)(\/|$)/i.test(item.displayPath)) return false;
    if (/(^|\/)workspace\/sessions(\/|$)/i.test(item.displayPath) && fileGroup(item) !== 'doc') return false;
    if (/(^|\/)(step_\d+(_hud)?\.(json|txt|png)|.*\.metadata\.json|.*\.resolved(\.\d+)?|snapfile|\.modify_backup_meta|excluded_backup_roots\.json|permission\.json|center\.backup\.lock|.*\.(pb|bin|jsonl|lock|sqlite|db|wal|shm))$/i.test(item.displayPath)) return false;
    return item.isDirectoryGroup || fileGroup(item) !== 'other' || /\.zip$/i.test(item.displayPath);
  }

  // Documents the organize / storage pages treat as user results. Protected and
  // cache items are handled by their own guarded sections and never enter here.
  function organizeTasks(items) {
    return items.filter(i => i.riskTier !== 'protected' && !safe(i) && isDocument(i));
  }

  function waitingOrganizeItems(items) {
    return organizeTasks(items).filter(i => pending(i) || i.staleArchive);
  }

  function lookupProject(projects, id) {
    if (!projects || !id) return null;
    if (typeof projects.get === 'function') return projects.get(id) || null;
    if (Array.isArray(projects)) return projects.find(p => p.projectId === id) || null;
    return projects[id] || null;
  }

  // A waiting file is an exception when the organizer could not safely build a
  // default task for it: in use, a directory group, explicitly excluded, need-
  // ing a project decision, or missing the project's independent archive target.
  function exceptionReason(item, projects) {
    if (!item) return '';
    if (item.riskTier === 'protected') return '受保护项不进入整理';
    if (item.copyUnavailable) return '归档副本异常，请保留旧版并核对';
    if (item.locked) return '正在使用，需稍后重试';
    if (item.isDirectoryGroup) return '目录组请单独核对';
    if (item.output?.kind === 'excluded') return '已排除或不可收集';
    const ids = item.projectIds || [];
    if (ids.length !== 1 || !ids[0] || ids[0] === 'unclaimed') return '请先核对项目归属';
    if (projects) {
      const project = lookupProject(projects, ids[0]);
      if (!project) return '请先核对项目归属';
      if (!project.archiveTargetDir) return '请先设置独立归档目录';
    }
    return '';
  }

  function workbenchStatus(counts) {
    if (!counts || !counts.total) return { state: 'complete', message: '已整理完毕' };
    if (!counts.added) return { state: 'no-new', message: '本次没有新增，仍有 ' + counts.total + ' 项未处理' };
    return { state: 'pending', message: '' };
  }

  // "70 legacy + 50 new = 120 waiting" as shown on the workbench.
  function organizeCounts(items, projects) {
    const waiting = waitingOrganizeItems(items);
    const legacyItems = waiting.filter(i => i.seenBefore);
    const addedItems = waiting.filter(i => !i.seenBefore);
    const changedItems = waiting.filter(i => i.staleArchive || i.copyUnavailable);
    const exceptionItems = waiting.filter(i => !!exceptionReason(i, projects));
    const counts = {
      waiting,
      total: waiting.length,
      legacy: legacyItems.length,
      added: addedItems.length,
      changed: changedItems.length,
      exceptions: exceptionItems.length,
      legacyItems, addedItems, changedItems, exceptionItems,
      complete: waiting.length === 0,
      allDone: waiting.length === 0,
      noNew: waiting.length > 0 && addedItems.length === 0,
      noChanges: waiting.length > 0 && addedItems.length === 0 && changedItems.length === 0,
      byProject: projectCounts(items, projects),
    };
    const status = workbenchStatus(counts);
    counts.state = status.state;
    counts.message = status.message;
    return counts;
  }

  // Per-project counts for the workbench. Each category keeps the exact item
  // list used for its number so clicking a count can show the matching rows.
  function projectCounts(items, projects) {
    const result = {};
    const ensure = id => result[id] || (result[id] = {
      projectId: id,
      name: lookupProject(projects, id)?.name || (id === 'unclaimed' ? '未归类文档' : id),
      total: 0, added: 0, changed: 0, legacy: 0, exceptions: 0,
      items: { all: [], added: [], changed: [], legacy: [], exceptions: [] },
    });
    for (const item of waitingOrganizeItems(items)) {
      const ids = [...new Set((item.projectIds || []).length ? item.projectIds : ['unclaimed'])];
      const reason = exceptionReason(item, projects);
      for (const id of ids) {
        const bucket = ensure(id);
        bucket.items.all.push(item);
        bucket.total++;
        if (item.seenBefore) {
          bucket.items.legacy.push(item);
          bucket.legacy++;
        } else {
          bucket.items.added.push(item);
          bucket.added++;
        }
        if (item.staleArchive || item.copyUnavailable) {
          bucket.items.changed.push(item);
          bucket.changed++;
        }
        if (reason) {
          bucket.items.exceptions.push(item);
          bucket.exceptions++;
        }
      }
    }
    for (const bucket of Object.values(result)) {
      const status = workbenchStatus(bucket);
      bucket.state = status.state;
      bucket.message = status.message;
      bucket.complete = bucket.total === 0;
      bucket.noNew = bucket.total > 0 && bucket.added === 0;
    }
    return result;
  }

  function projectDetailItems(items, projectId, category, projects) {
    const key = ({ '新增': 'added', '变化': 'changed', '遗留': 'legacy', '异常': 'exceptions' })[category] || category;
    const bucket = projectCounts(items, projects)[projectId];
    return bucket?.items?.[key] || [];
  }

  function matchesFilter(task, filter, now) {
    if (filter.age && !(task.kind === '归档' && (filter.age === 'changed'
      ? task.item.staleArchive || task.item.copyUnavailable
      : Boolean(task.item.seenBefore) === (filter.age === 'old')))) return false;
    if (filter.kind && filter.kind !== '全部' && task.kind !== filter.kind) return false;
    if (filter.project && !(task.item.projectIds || []).includes(filter.project)) return false;
    if (filter.date && String(filter.date) !== '0' && !(Date.parse(task.date) >= now - Number(filter.date) * 86400000)) return false;
    if (filter.selectedOnly && !task.checked) return false;
    return true;
  }

  function visibleTasks(tasks, filter, now) {
    return tasks.filter(t => matchesFilter(t, filter, now));
  }

  function selectable(task) {
    return !task.blocked && !task.preview?.needsConfirmation;
  }

  // mode 'page' is "选择本页/已展开项" (only what is currently rendered);
  // mode 'all' is "选择全部匹配项" (the whole filtered set, including rows not rendered yet).
  function selectRange(shown, limit, mode) {
    const scope = mode === 'page' ? shown.slice(0, limit) : shown;
    for (const t of scope) if (selectable(t)) t.checked = true;
  }

  function clearSelection(tasks) {
    for (const t of tasks) t.checked = false;
  }

  function planState(tasks, shown, limit) {
    const picked = tasks.filter(t => t.checked);
    const hidden = picked.length - shown.filter(t => t.checked).length;
    return {
      picked,
      hidden,
      notExpanded: shown.slice(limit).filter(t => t.checked).length,
      canExecute: picked.length > 0 && hidden === 0 &&
        !picked.some(t => t.kind === '改名' && !String(t.edit || '').trim()),
    };
  }

  // The execute set must be identical to what the user authorized: every checked
  // task still has to be visible under the current filters and unblocked. A filter
  // change that hides a checked task invalidates the whole execution instead of
  // silently executing a different range.
  function authorize(tasks, shown) {
    const picked = tasks.filter(t => t.checked);
    const visible = new Set(shown);
    return picked.length > 0 && !picked.some(t => t.blocked || !visible.has(t));
  }

  function normalizePath(value) {
    return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  // A physical path is identified by storageId when the scanner provides one.
  // Synthetic/older rows without storageId fall back to disk + path (and then
  // the tool's visible path) so the same path is never counted twice.
  function physicalKey(item) {
    if (item.storageId !== undefined && item.storageId !== null && item.storageId !== '') {
      return 'id:' + item.storageId;
    }
    const disk = normalizePath(item.disk || '');
    if (item.path) return 'path:' + disk + ':' + normalizePath(item.path);
    return 'tool:' + disk + ':' + (item.toolId || '') + ':' + normalizePath(item.displayPath || '');
  }

  function uniqueStorageItems(items) {
    // Shared physical paths are counted once. If any copy is protected, the
    // protected classification wins so no view can accidentally expose it.
    const unique = new Map();
    for (const item of items || []) {
      const key = physicalKey(item);
      const current = unique.get(key);
      if (!current || (current.riskTier !== 'protected' && item.riskTier === 'protected')) {
        unique.set(key, item);
      }
    }
    return [...unique.values()];
  }

  function storageKind(item) {
    if (item.riskTier === 'protected') return '受保护项';
    const category = String(item.category || '');
    if (/log|日志/i.test(category)) return '日志';
    if (safe(item) || /cache|temp|缓存|临时/i.test(category)) return '缓存';
    if (/session|conversation|会话|对话/i.test(category)) return '会话';
    if (isDocument(item)) return '成果';
    return '其他';
  }

  function storageStats(items) {
    const unique = uniqueStorageItems(items);
    const byDisk = new Map(), byType = new Map(), byTool = new Map(), byCategory = new Map();
    let totalBytes = 0;
    const add = (map, key, bytes) => map.set(key, (map.get(key) || 0) + bytes);
    for (const item of unique) {
      const bytes = Number(item.sizeBytes) || 0;
      const disk = item.disk || '未知磁盘';
      const kind = storageKind(item);
      const tool = item.toolId || '未知工具';
      add(byType, kind, bytes);
      add(byCategory, kind, bytes);
      add(byDisk, disk, bytes);
      add(byTool, tool, bytes);
      totalBytes += bytes;
    }
    return {
      count: unique.length, totalBytes,
      byDisk: [...byDisk], byType: [...byType], byCategory: [...byCategory], byTool: [...byTool],
    };
  }

  function storageMatches(item, filter) {
    let f = filter || {};
    if (typeof f === 'string') f = { type: f };
    if (f.dimension) {
      if (f.dimension === 'disk') f = { ...f, disk: f.value };
      else if (f.dimension === 'tool') f = { ...f, tool: f.value };
      else f = { ...f, type: f.value };
    }
    const kind = storageKind(item);
    if (f.disk !== undefined && String(item.disk || '未知磁盘') !== String(f.disk)) return false;
    if (f.tool !== undefined && String(item.toolId || '未知工具') !== String(f.tool)) return false;
    if (f.type !== undefined && kind !== f.type) return false;
    if (f.kind !== undefined && kind !== f.kind) return false;
    if (f.category !== undefined && kind !== f.category && item.category !== f.category) return false;
    return true;
  }

  // Returns matching unique rows for the storage statistics popup. Protected
  // rows are reduced to a whitelist: no path, filename, excerpt or body text.
  function storageDetails(items, filter, limit) {
    const rows = uniqueStorageItems(items).filter(item => storageMatches(item, filter))
      .sort((a, b) => (Number(b.sizeBytes) || 0) - (Number(a.sizeBytes) || 0));
    const chosen = limit === undefined ? rows : rows.slice(0, limit);
    return chosen.map(item => item.riskTier === 'protected' ? {
      itemId: item.itemId,
      toolId: item.toolId,
      disk: item.disk,
      sizeBytes: Number(item.sizeBytes) || 0,
      riskTier: 'protected',
      protected: true,
      masked: true,
      category: '受保护项',
      displayPath: '受保护项（不展示路径和正文）',
    } : item);
  }

  function largeFiles(items, limit = 10) {
    return uniqueStorageItems(items)
      .filter(i => !i.isDirectoryGroup && i.riskTier !== 'protected')
      .sort((a, b) => (Number(b.sizeBytes) || 0) - (Number(a.sizeBytes) || 0))
      .slice(0, limit);
  }

  function dayKey(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const pad = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function matchesDay(iso, day) {
    return !day || dayKey(iso).startsWith(day);
  }

  function matchesJob(job, filter) {
    switch (filter) {
      case 'active': return ['queued', 'running', 'paused', 'undoing'].includes(job.status);
      case 'completed': return job.status === 'completed' || job.status === 'undone';
      case 'error': return !!job.unconfirmed || ['failed', 'partial'].includes(job.status);
      case 'undo': return !!job.canUndo && !['queued', 'running', 'undoing'].includes(job.status);
      default: return true;
    }
  }

  root.AgentBayLogic = {
    matchesJob,
    backup, pending, safe, fileGroup, isDocument, organizeTasks, organizeCounts,
    waitingOrganizeItems, exceptionReason, workbenchStatus, projectCounts, projectDetailItems,
    workbenchCounts: projectCounts, projectStats: projectCounts,
    matchesFilter, visibleTasks, selectable, selectRange, clearSelection,
    planState, authorize, uniqueStorageItems, storageItems: uniqueStorageItems,
    physicalKey, storageKind, storageCategory: storageKind, storageStats,
    storageMatches, storageDetails, largeFiles, dayKey, matchesDay,
  };
})(typeof window === 'undefined' ? globalThis : window);
