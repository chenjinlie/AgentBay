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

  // "70 legacy + 50 new = 120 waiting" as shown on the workbench.
  function organizeCounts(items) {
    const waiting = organizeTasks(items).filter(i => pending(i) || i.staleArchive);
    const legacy = waiting.filter(i => i.seenBefore).length;
    return {
      waiting,
      total: waiting.length,
      legacy,
      added: waiting.length - legacy,
      changed: waiting.filter(i => i.staleArchive || i.copyUnavailable).length,
    };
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

  function storageStats(items) {
    const unique = new Map();
    for (const i of items) if (!unique.has(i.storageId)) unique.set(i.storageId, i);
    const byDisk = new Map(), byType = new Map();
    let totalBytes = 0;
    for (const i of unique.values()) {
      const kind = i.riskTier === 'protected' ? '受保护' : /log/i.test(i.category || '') ? '日志'
        : safe(i) ? '缓存与临时文件' : /session|conversation/i.test(i.category || '') ? '会话'
        : isDocument(i) ? '成果与资料' : '其他';
      byType.set(kind, (byType.get(kind) || 0) + i.sizeBytes);
      byDisk.set(i.disk, (byDisk.get(i.disk) || 0) + i.sizeBytes);
      totalBytes += i.sizeBytes;
    }
    return { count: unique.size, totalBytes, byDisk: [...byDisk], byType: [...byType] };
  }

  function largeFiles(items, limit = 10) {
    return organizeTasks(items).filter(i => !i.isDirectoryGroup)
      .sort((a, b) => b.sizeBytes - a.sizeBytes).slice(0, limit);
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

  root.AgentBayLogic = {
    backup, pending, safe, fileGroup, isDocument, organizeTasks, organizeCounts,
    matchesFilter, visibleTasks, selectable, selectRange, clearSelection,
    planState, authorize, storageStats, largeFiles, dayKey, matchesDay,
  };
})(typeof window === 'undefined' ? globalThis : window);
