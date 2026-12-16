import { analyzeMaterials } from './materialAI.js';
import os from 'node:os';
import { answerExcerpt, documentExcerpt } from './excerpts.js';
import { registerAiSettings } from './aiSettings.js';
import { suggest } from './model.js';
import path from 'node:path';
import { lstat, open, opendir, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  AgentBayLedger, classifyProjectOutput, archiveItems, assertSafeArchiveTargetDir, portablePath, createDryRunPlan, displayItem, executeTrashClean, scanAllTools, searchWorkspace,
  applyRenames, generateHandoffCard, previewTemplateRenames,
  assertPathWithinAllowedRoots, rejectSymlinkOrJunction, isRedirectStub,
  contains, projectKey, type ScanItem, type SessionRecord, type DryRunPlan, type ToolId,
} from '@agentbay/core';
import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { cookieToken, createSecurityHook, matchesToken } from './securityMiddleware.js';

interface ServerOptions {
  token?: string;
  port?: number;
  ledgerDbPath?: string;
  rulesDir?: string;
  homeDir?: string;
  rootOverrides?: Partial<Record<ToolId, string>>;
  allowedArchiveRoots?: string[];
  antigravityRenameFn?: (sessionId: string, title: string) => Promise<void>;
  codexRenameFn?: (sessionId: string, title: string) => Promise<void>;
  workbuddyRenameFn?: (sessionId: string, title: string) => Promise<void>;
  trashFn?: (paths: string[]) => Promise<void>;
  openFileFn?: (targetPath: string, reveal: boolean) => Promise<void>;
}

export function openInvocation(targetPath: string, reveal: boolean, platform: NodeJS.Platform = process.platform) {
  if (platform === 'win32') {
    // explorer.exe does not accept a whole `/select,path` argument wrapped in quotes once the
    // path contains spaces. The switch and the quoted path must reach the command line verbatim.
    const quoted = '"' + targetPath + '"';
    return { command: 'explorer.exe', args: [reveal ? '/select,' + quoted : quoted], verbatim: true };
  }
  if (platform === 'darwin') {
    return { command: 'open', args: reveal ? ['-R', targetPath] : [targetPath], verbatim: false };
  }
  return { command: 'xdg-open', args: [reveal ? path.dirname(targetPath) : targetPath], verbatim: false };
}

async function openFile(targetPath: string, reveal: boolean) {
  const { command, args, verbatim } = openInvocation(targetPath, reveal);
  const child = spawn(command, args, {
    detached: true, stdio: 'ignore', shell: false, windowsVerbatimArguments: verbatim,
  });
  child.unref();
  await once(child, 'spawn');
}

async function directoryEntries(root: string) {
  const entries: { name: string; sizeBytes: number }[] = [];
  const dirs = [root];
  while (dirs.length) {
    const dir = dirs.pop()!;
    await rejectSymlinkOrJunction(dir);
    for await (const entry of await opendir(dir)) {
      if (entry.isSymbolicLink()) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(file);
      if (!entry.isFile()) continue;
      const stat = await lstat(file).catch(() => undefined);
      if (!stat?.isFile() || await isRedirectStub(file)) continue;
      entries.push({ name: path.relative(root, file).split(path.sep).join('/'), sizeBytes: stat.size });
      if (entries.length === 60) return entries;
    }
  }
  return entries;
}

const imageTypes = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'],
]);
// Only these groups have per-file archive checks in core/adapters.ts.
const archiveFolders = /(^|\/)(brain|sessions|attachments|plans|generated_images|file-history|workspace)\//i;
const textExtension = /^\.(md|markdown|txt|json|jsonl|ts|tsx|js|jsx|mjs|cjs|py|sql|csv|ya?ml|xml|html?|css|log|sh|ps1|toml|ini|rs|go|java|c|h|cpp|cs|rb|php|vue)$/i;

async function filePreview(targetPath: string, sizeBytes: number) {
  const extension = path.extname(targetPath).toLowerCase();
  const mimeType = imageTypes.get(extension);
  const limit = mimeType ? 4 * 1024 * 1024 : 128 * 1024;
  if (mimeType ? sizeBytes > limit : !textExtension.test(extension)) {
    return { kind: 'binary', message: '该格式暂不支持页内预览，请点击「用本机软件打开」查看。' };
  }
  const handle = await open(targetPath, 'r');
  try {
    const data = Buffer.alloc(Math.min(sizeBytes, limit));
    const { bytesRead } = await handle.read(data);
    const bytes = data.subarray(0, bytesRead);
    if (mimeType) return { kind: 'image', mimeType, dataUrl: 'data:' + mimeType + ';base64,' + bytes.toString('base64') };
    const truncated = bytesRead < sizeBytes;
    return { kind: 'text', content: new TextDecoder().decode(bytes, { stream: truncated }), truncated };
  } finally {
    await handle.close();
  }
}

function validBody(body: unknown, keys: string[]): body is Record<string, unknown> {
  return !!body && typeof body === 'object' && !Array.isArray(body) &&
    Object.keys(body).every(key => keys.includes(key)) &&
    (!('allowConfirmItems' in body) || typeof body.allowConfirmItems === 'boolean');
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

// Keep bare IDs for older clients, but never guess when tools share an ID.
const sessionKey = (s: Pick<SessionRecord, 'toolId' | 'sessionId'>) => s.toolId + ':' + s.sessionId;
function indexSessions(sessions: SessionRecord[]) {
  const index = new Map<string, SessionRecord | undefined>();
  for (const session of sessions) {
    for (const id of [session.sessionId, sessionKey(session)]) {
      index.set(id, index.has(id) ? undefined : session);
    }
  }
  return index;
}

function validOverrides(value: unknown, index: ReturnType<typeof indexSessions>):
    value is Record<string, { type?: string; topic?: string; customTitle?: string }> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([id, fields]) => index.get(id) &&
      validBody(fields, ['type', 'topic', 'customTitle']) &&
      Object.values(fields).every(field => typeof field === 'string'));
}

function asset(name: string) {
  return readFile(new URL('../src/assets/' + name, import.meta.url), 'utf8');
}

export function createServer(options: ServerOptions = {}) {
  const app = Fastify();
  const token = options.token ?? randomBytes(32).toString('hex');
  const port = options.port ?? 4318;
  if (!token) throw new Error('Token cannot be empty');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');

  function getPort(): number {
    const address = app.server.address();
    return address && typeof address === 'object' ? address.port : port;
  }

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: '资源不存在' }));
  app.setErrorHandler((error, _req, reply) => {
    const code = (error as { statusCode?: number }).statusCode;
    return reply.code(code && code >= 400 && code < 500 ? code : 500).send({ error: '请求处理失败' });
  });
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'");
  });

  app.addHook('onRequest', createSecurityHook({
    expectedToken: token,
    get allowedPort() { return getPort() || undefined; },
  }));

  app.get<{ Querystring: { token?: string } }>('/', async (req, reply) => {
    if (matchesToken(req.query.token, token)) {
      reply.header('Set-Cookie', 'agentbay_token=' + encodeURIComponent(token) +
        '; HttpOnly; SameSite=Strict; Path=/');
      return reply.redirect('/', 302);
    }
    reply.type('text/html; charset=utf-8');
    if (!matchesToken(cookieToken(req.headers.cookie), token)) {
      return reply.code(401).send('<!doctype html><meta charset="utf-8"><p>请使用终端中的登录链接访问。</p>');
    }
    return reply.send(await asset('index.html'));
  });

  app.get('/favicon.ico', async (_req, reply) => reply.code(204).send());
  app.get('/assets/app.js', async (_req, reply) =>
    reply.type('text/javascript; charset=utf-8').send(await asset('app.js')));
  app.get('/assets/styles.css', async (_req, reply) =>
    reply.type('text/css; charset=utf-8').send(await asset('styles.css')));

  app.get('/api/health', async () => ({ ok: true, service: 'agentbay-web', version: '0.1.0' }));

  let ledger: AgentBayLedger | undefined;
  let snapshot: Awaited<ReturnType<typeof scanAllTools>> | undefined;
  let pending: DryRunPlan | undefined;
  let busy = false;
  let trashedBytes = 0;
  app.addHook('onClose', async () => { ledger?.close(); });

  function getLedger() {
    return ledger ??= new AgentBayLedger(options.ledgerDbPath);
  }

  function scan() {
    pending = undefined;
    return scanAllTools({
      homeDir: options.homeDir, rulesDir: options.rulesDir, rootOverrides: options.rootOverrides,
      allowedArchiveRoots: options.allowedArchiveRoots, ledger: getLedger(),
    });
  }

  function renameBridges() {
    return {
      toolRoots: snapshot?.toolRoots, antigravityRenameFn: options.antigravityRenameFn,
      codexRenameFn: options.codexRenameFn, workbuddyRenameFn: options.workbuddyRenameFn,
    };
  }

  function overview() {
    return {
      projectCount: 0, reclaimableBytes: 0, pendingArchives: 0, unnamedSessions: 0,
      ...snapshot?.overview, archivedCount: ledger?.countArchives() ?? 0, trashedBytes, actualFreedBytes: 0,
    };
  }

  function removeSnapshotItems(trashedIds: string[]) {
    if (!snapshot || !trashedIds.length) return [] as string[];
    const trashed = new Set(trashedIds);
    const removed = new Set(trashedIds);
    const trashedDirs = snapshot.items
      .filter(item => trashed.has(item.itemId) && item.isDirectoryGroup)
      .map(item => path.resolve(item.path));
    if (trashedDirs.length) {
      for (const item of snapshot.items) {
        if (removed.has(item.itemId)) continue;
        const target = path.resolve(item.path);
        if (trashedDirs.some(dir => target === dir || target.startsWith(dir + path.sep))) removed.add(item.itemId);
      }
    }
    const projectDelta = new Map<string, { count: number; bytes: number }>();
    let pendingDelta = 0;
    let reclaimDelta = 0;
    for (const item of snapshot.items) {
      if (!removed.has(item.itemId)) continue;
      snapshot.registry.remove(item.itemId);
      if (item.unarchivedWarning) pendingDelta++;
      if (!item.locked && !item.unarchivedWarning && item.riskTier === 'safe' && !/backup/i.test(item.category)) {
        reclaimDelta += item.sizeBytes;
      }
      for (const id of item.projectIds ?? []) {
        const delta = projectDelta.get(id) ?? { count: 0, bytes: 0 };
        delta.count++;
        delta.bytes += item.sizeBytes;
        projectDelta.set(id, delta);
      }
    }
    snapshot.items = snapshot.items.filter(item => !removed.has(item.itemId));
    snapshot.unclaimed = snapshot.unclaimed.filter(item => !removed.has(item.itemId));
    snapshot.overview.pendingArchives = Math.max(0, snapshot.overview.pendingArchives - pendingDelta);
    snapshot.overview.reclaimableBytes = Math.max(0, snapshot.overview.reclaimableBytes - reclaimDelta);
    for (const project of snapshot.projects) {
      const delta = projectDelta.get(project.projectId);
      if (!delta) continue;
      project.itemCount = Math.max(0, project.itemCount - delta.count);
      project.sizeBytes = Math.max(0, project.sizeBytes - delta.bytes);
    }
    return [...removed];
  }

  app.get('/api/overview', async () => overview());
  function scanView() {
    if (!snapshot) throw new Error('Scan unavailable');
    const scanLedger = getLedger();
    const items = snapshot.items.map(item => {
      const fields = displayItem(item);
      const archived = item.isDirectoryGroup
        ? archiveFolders.test(fields.displayPath + '/') && item.unarchivedWarning === false
        : scanLedger.hasArchive(item.toolId, item.path);
      return { ...fields, isDirectoryGroup: !!item.isDirectoryGroup, archived, output: classifyProjectOutput(item) };
    });
    return {
      overview: overview(),
      archivedCount: scanLedger.countArchives(),
      projects: snapshot.projects.map(({ projectId, name, itemCount, sizeBytes, sessionCount, archiveTargetDir, isScanDir, isTemporary }) =>
        ({ projectId, name, itemCount, sizeBytes, sessionCount, isScanDir, isTemporary,
          archiveTargetDir: archiveTargetDir && portablePath(archiveTargetDir) })),
      unclaimed: items.filter(item => item.projectId === 'unclaimed'),
      items,
      sessions: searchWorkspace({ ...snapshot, items: [] }, '').sessions,
    };
  }

  let activeScan: Promise<ReturnType<typeof scanView>> | undefined;
  let activeArchive: Promise<boolean> | undefined;

  async function refreshView() {
    busy = true;
    snapshot = undefined;
    try {
      snapshot = await scan();
      return scanView();
    } finally {
      busy = false;
      activeScan = undefined;
    }
  }

  app.post<{ Querystring: { reuse?: string } }>('/api/scan', async (req, reply) => {
    if (req.body != null && !validBody(req.body, [])) return reply.code(400).send({ error: '无需扫描参数' });
    // A refresh or second tab must not invalidate IDs during a copy or repeat its cleanup.
    const refreshed = activeArchive ? await activeArchive : false;
    if (activeScan) return activeScan;
    if (busy) return reply.code(409).send({ error: '操作进行中' });
    if ((refreshed || req.query.reuse === '1') && snapshot) return scanView();
    activeScan = refreshView();
    return activeScan;
  });

  app.get<{ Querystring: { q?: string } }>('/api/search', async (req, reply) => {
    const q = req.query.q ?? '';
    if (typeof q !== 'string') return reply.code(400).send({ error: '搜索参数无效' });
    return snapshot ? searchWorkspace(snapshot, q) : { items: [], sessions: [] };
  });

  async function resolveItem(itemId: string) {
    if (!snapshot || busy) return { status: 409, error: '请先完成扫描' };
    const item = snapshot.registry.getById(itemId);
    if (!item) return { status: 404, error: '未找到扫描条目' };
    if (item.riskTier === 'protected') return { status: 403, error: '受保护条目禁止访问' };
    try {
      const targetPath = assertPathWithinAllowedRoots(item.path, snapshot.allowedRoots);
      await rejectSymlinkOrJunction(targetPath);
      const stat = await lstat(targetPath);
      if (stat.isDirectory() || (stat.isFile() && !item.isDirectoryGroup)) return { item, targetPath, stat };
    } catch {
      // Keep system errors and absolute paths out of responses.
    }
    return { status: 403, error: '条目已失效或不可访问' };
  }

  app.get<{ Params: { itemId: string } }>('/api/items/:itemId/preview', async (req, reply) => {
    const result = await resolveItem(req.params.itemId);
    if (result.status !== undefined) return reply.code(result.status).send({ error: result.error });
    const { item, targetPath, stat } = result;
    const base = { fileName: path.basename(targetPath), displayPath: displayItem(item).displayPath };
    if (stat.isDirectory()) {
      const entries = await directoryEntries(targetPath);
      return { ...base, kind: 'directory', fileCount: item.fileCount ?? entries.length, sizeBytes: item.sizeBytes, entries };
    }
    return { ...base, sizeBytes: stat.size, ...await filePreview(targetPath, stat.size) };
  });

  app.post<{ Params: { itemId: string } }>('/api/items/:itemId/open', async (req, reply) => {
    const body = req.body ?? {};
    if (!validBody(body, ['reveal']) || (body.reveal !== undefined && typeof body.reveal !== 'boolean')) {
      return reply.code(400).send({ error: '打开参数无效' });
    }
    const result = await resolveItem(req.params.itemId);
    if (result.status !== undefined) return reply.code(result.status).send({ error: result.error });
    await (options.openFileFn ?? openFile)(result.targetPath, body.reveal === true);
    return { ok: true };
  });

  function projectFolder(target: string) {
    return snapshot?.allowedRoots.find(root => contains(root, target) && path.relative(root, target));
  }

  function safeTarget(value: unknown, scanDir = false, id?: string) {
    if (typeof value !== 'string' || !value.trim() || !snapshot) return;
    try {
      const raw = value.trim();
      const localDrive = process.platform === 'win32' && /^[a-z]:[\\/]/i.test(raw) &&
        path.parse(raw).root.toLowerCase() !== path.parse(os.homedir()).root.toLowerCase();
      const extra = localDrive ? [raw] : undefined;
      const target = assertSafeArchiveTargetDir(raw, options.allowedArchiveRoots ?? extra);
      if (/(?:^|[\\/])(?:\.git|\.ssh|\.aws|\.gnupg|node_modules|\$Recycle\.Bin|System Volume Information)(?:[\\/]|$)/i.test(target)) return;
      const projectRoot = projectFolder(target);
      if (id && projectKey(target) === id) return;
      for (const root of snapshot.scanRoots) {
        if (contains(target, root)) return;
        if (contains(root, target) && (!projectRoot || scanDir || Object.values(snapshot.toolRoots).includes(root))) return;
      }
      if (!scanDir && snapshot.allowedRoots.some(root => contains(root, target) &&
          (!projectRoot || !path.relative(root, target)))) return;
      return target;
    } catch {
      return;
    }
  }

  app.get('/api/scan-dirs', async () => ({ dirs: getLedger().listScanDirs() }));

  app.post('/api/scan-dirs', async (req, reply) => {
    const body = req.body;
    if (!validBody(body, ['dirPath', 'name']) || typeof body.dirPath !== 'string' ||
        (body.name !== undefined && typeof body.name !== 'string')) {
      return reply.code(400).send({ error: '目录参数无效' });
    }
    if (busy) return reply.code(409).send({ error: '操作进行中' });
    busy = true;
    try {
      snapshot ??= await scan();
      const dirPath = safeTarget(body.dirPath, true);
      if (!dirPath) return reply.code(400).send({ error: '请选择允许范围内且与现有扫描目录不重叠的目录' });
      try {
        await rejectSymlinkOrJunction(dirPath);
        if (!(await lstat(dirPath)).isDirectory()) throw new Error();
      } catch {
        return reply.code(400).send({ error: '目录不存在或不可访问' });
      }
      getLedger().addScanDir(dirPath, body.name?.trim() || path.basename(dirPath));
      snapshot = undefined;
      snapshot = await scan();
      return { dirs: getLedger().listScanDirs() };
    } finally {
      busy = false;
    }
  });

  app.delete('/api/scan-dirs', async (req, reply) => {
    const body = req.body;
    if (!validBody(body, ['dirPath']) || typeof body.dirPath !== 'string' || !body.dirPath.trim()) {
      return reply.code(400).send({ error: '目录参数无效' });
    }
    if (busy) return reply.code(409).send({ error: '操作进行中' });
    // Remove only the registration, even if the directory has since disappeared.
    const dir = getLedger().listScanDirs().find(d => d.dirPath === body.dirPath);
    if (!dir) return reply.code(404).send({ error: '未找到扫描目录' });
    busy = true;
    try {
      getLedger().removeScanDir(dir.dirPath);
      snapshot = undefined;
      snapshot = await scan();
      return { dirs: getLedger().listScanDirs() };
    } finally {
      busy = false;
    }
  });

  function findProject(id: unknown) {
    return snapshot?.projects.find(project => project.projectId === id) ??
      (id === 'unclaimed' && snapshot?.unclaimed.length ? {
        projectId: 'unclaimed', name: '待认领区', itemCount: snapshot.unclaimed.length,
        sessionCount: 0, sizeBytes: 0, archiveTargetDir: undefined,
      } : undefined);
  }

  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/target', async (req, reply) => {
    if (!snapshot || !ledger || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const project = findProject(req.params.projectId);
    if (!project) return reply.code(404).send({ error: '未找到项目' });
    const body = req.body;
    if (!validBody(body, ['name', 'archiveTargetDir']) ||
        (body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim()))) {
      return reply.code(400).send({ error: '项目参数无效' });
    }
    const archiveTargetDir = safeTarget(body.archiveTargetDir, false, project.projectId);
    if (!archiveTargetDir) return reply.code(400).send({ error: '请选择允许范围内、工具目录外的普通目录' });
    if (archiveTargetDir !== project.archiveTargetDir && snapshot.items.some(item =>
      contains(archiveTargetDir, item.path) && !ledger!.hasArchive(item.toolId, item.path))) {
      return reply.code(400).send({ error: '目标文件夹包含已扫描的原始资料，请另选一个专用子目录' });
    }
    const name = body.name?.trim() ?? project.name;
    const { projectId } = project;
    const workspacePath = ledger.getProject(projectId)?.workspacePath;
    ledger.upsertProject({ projectId, name, workspacePath, archiveTargetDir });
    Object.assign(project, { name, archiveTargetDir });
    if (!snapshot.projects.includes(project)) snapshot.projects.push(project);
    return { projectId, name, archiveTargetDir: portablePath(archiveTargetDir) };
  });

  function isMaterial(item: ScanItem, projectId: string) {
    return item.projectIds?.includes(projectId) && item.riskTier !== 'safe' &&
      classifyProjectOutput(item).kind !== 'excluded' &&
      !snapshot?.projects.some(p => p.archiveTargetDir && contains(p.archiveTargetDir, item.path));
  }

  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/materials', async (req, reply) => {
    if (!snapshot || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const { projectId } = req.params;
    if (!findProject(projectId)) return reply.code(404).send({ error: '未找到项目' });
    const seen = new Set<string>();
    const items = snapshot.items.filter(item => {
      if (!isMaterial(item, projectId)) return false;
      const key = process.platform === 'win32' ? item.path.toLowerCase() : item.path;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).map(item => ({ ...displayItem(item), archived: getLedger().hasArchive(item.toolId, item.path),
      output: classifyProjectOutput(item) }));
    return { items, truncated: snapshot.partialProjects.has(projectId) };
  });

  app.post('/api/archive', async (req, reply) => {
    if (!snapshot || !ledger || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const body = req.body;
    if (!validBody(body, ['itemIds', 'projectId', 'targetDir', 'onConflict', 'writeRedirectStub', 'trashSourceAfterVerify', 'projectMaterials']) ||
        (body.projectMaterials !== undefined && typeof body.projectMaterials !== 'boolean') ||
        (body.projectMaterials && (body.trashSourceAfterVerify || body.writeRedirectStub)) ||
        (body.trashSourceAfterVerify !== undefined && typeof body.trashSourceAfterVerify !== 'boolean') ||
        typeof body.projectId !== 'string' || !Array.isArray(body.itemIds) || !body.itemIds.length ||
        (body.onConflict !== undefined && body.onConflict !== 'version' && body.onConflict !== 'skip') ||
        (body.writeRedirectStub !== undefined && typeof body.writeRedirectStub !== 'boolean')) {
      return reply.code(400).send({ error: '归档参数无效' });
    }
    const project = findProject(body.projectId);
    if (!project || !body.itemIds.every(id => {
      const item = typeof id === 'string' && snapshot?.registry.getById(id);
      return item && (!body.projectMaterials || isMaterial(item, project.projectId)) && (item.projectIds ?? [item.projectId ?? 'unclaimed'])
        .some(projectId => projectId === project.projectId || projectId === 'unclaimed');
    })) return reply.code(400).send({ error: '请使用当前项目的扫描条目' });
    const targetDir = safeTarget(body.targetDir === undefined ? project.archiveTargetDir : body.targetDir, false, project.projectId);
    if (!targetDir) return reply.code(400).send({ error: '请先设置有效归档目录' });
    const projectRoot = projectFolder(targetDir);
    if (body.itemIds.some(id => {
      const item = snapshot!.registry.getById(String(id))!;
      return contains(targetDir, item.path) || (item.isDirectoryGroup && contains(item.path, targetDir));
    })) return reply.code(400).send({ error: '归档目录与所选文件重叠，请重新扫描或选择空的子目录' });
    busy = true;
    pending = undefined;
    let finishArchive!: (refreshed: boolean) => void;
    activeArchive = new Promise(resolve => { finishArchive = resolve; });
    let refreshed = false;
    try {
      const result = await archiveItems({
        projectId: project.projectId, itemIds: body.itemIds, targetDir,
        onConflict: body.onConflict ?? 'version', writeRedirectStub: body.projectMaterials ? false : body.writeRedirectStub ?? true,
        trashSourceAfterVerify: body.trashSourceAfterVerify === true,
      }, snapshot.registry, ledger, {
        projectRoot, allowedArchiveRoots: options.allowedArchiveRoots ?? [targetDir],
        allowedRoots: snapshot.allowedRoots, trashFn: options.trashFn,
      });
      const { archivedCount, skippedDedupeCount, skippedConflictCount, versionedCount, failedCount,
        trashedSourceCount, trashFailedCount, manifestPath, handoffNoticeText } = result;
      if (trashedSourceCount) {
        trashedBytes += result.trashedBytes;
        snapshot = await scan().catch(() => undefined);
        refreshed = !!snapshot;
      }
      return { refreshed, archivedCount, skippedDedupeCount, skippedConflictCount, versionedCount, failedCount,
        trashedSourceCount, trashFailedCount,
        manifestPath: result.entries.length ? portablePath(manifestPath) : undefined, handoffNoticeText };
    } finally {
      activeArchive = undefined;
      finishArchive(refreshed);
      busy = false;
    }
  });

  app.get<{ Querystring: { projectId?: string } }>('/api/archives', async (req, reply) => {
    ledger ??= new AgentBayLedger(options.ledgerDbPath);
    const { projectId } = req.query;
    if (projectId === undefined) return { projectIds: ledger.listAuthorizedProjects() };
    if (typeof projectId !== 'string' || !projectId.trim()) return reply.code(400).send({ error: '项目无效' });
    return { archives: ledger.listProjectArchives(projectId).map(({ archivedPath, archivedAt, toolId, sha256 }) =>
      ({ archivedPath: portablePath(archivedPath), archivedAt, toolId, sha256 })) };
  });

  app.get('/api/ledger', async () => {
    ledger ??= new AgentBayLedger(options.ledgerDbPath);
    return { entries: ledger.listLedgerEntries(50).map(({ status, opType, sha256, createdAt }) =>
      ({ status, opType, sha256, createdAt })) };
  });

  app.post('/api/handoff', async (req, reply) => {
    if (!snapshot || !ledger || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const body = req.body;
    if (!validBody(body, ['sessionId', 'summary', 'decisions', 'todos']) ||
        typeof body.sessionId !== 'string' || !body.sessionId.trim() ||
        (body.summary !== undefined && typeof body.summary !== 'string') ||
        (body.decisions !== undefined && !stringList(body.decisions)) ||
        (body.todos !== undefined && !stringList(body.todos))) {
      return reply.code(400).send({ error: '交接参数无效' });
    }
    const session = indexSessions(snapshot.sessions).get(body.sessionId);
    if (!session) return reply.code(400).send({ error: '请选择唯一的已扫描会话' });
    const archivedEntries = ledger.listSessionArchives(session.toolId, session.sessionId);
    return generateHandoffCard({
      session, project: findProject(session.projectIds[0]), archivedEntries,
      summary: body.summary, decisions: body.decisions, todos: body.todos,
    });
  });

  const currentModel = registerAiSettings(app, options.homeDir);
  app.post('/api/ai/materials', async (req, reply) => {
    const body = req.body;
    if (!validBody(body, ['projectId', 'ids', 'revision']) || !stringList(body.ids) ||
        !body.ids.length || body.ids.length > 20 || typeof body.projectId !== 'string' ||
        typeof body.revision !== 'string') return reply.code(400).send({ error: '资料分析参数无效' });
    const model = await currentModel('archive', body.revision);
    if (!model) return reply.code(409).send({ error: '模型未配置或设置已更改，请重新确认' });
    if (!snapshot || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const items: ScanItem[] = [];
    for (const id of new Set(body.ids)) {
      const item = snapshot.registry.getById(id);
      if (!item || !isMaterial(item, body.projectId)) return reply.code(400).send({ error: '请选择本项目有效资料' });
      items.push(item);
    }
    return { results: await analyzeMaterials(items, snapshot.allowedRoots, model) };
  });

  app.post('/api/ai/suggest', async (req, reply) => {
    const body = req.body;
    if (!validBody(body, ['task', 'ids', 'projectId', 'revision']) || !stringList(body.ids) ||
        !body.ids.length || body.ids.length > 4 || (body.task !== 'title' && body.task !== 'archive')) {
      return reply.code(400).send({ error: '建议参数无效' });
    }
    const model = await currentModel(body.task, body.revision);
    if (!model) return reply.code(409).send({ error: '模型未配置或设置已更改，请重新确认' });
    if (!snapshot || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const current = snapshot;
    const index = indexSessions(current.sessions);
    const task = body.task;
    return Promise.all(body.ids.map(async id => {
      try {
        if (task === 'title') {
          const session = index.get(id);
          if (!session || session.isSubagent || id !== sessionKey(session)) return { id };
          const text = await answerExcerpt(session, current.items, current.allowedRoots);
          if (!text) return { id };
          const fields = await suggest(model, 'title', text);
          const [preview] = previewTemplateRenames([session], { overrides: { [id]: fields } });
          return { id, title: preview.proposedTitle };
        }
        const item = current.registry.getById(id);
        if (task !== 'archive' || !item || item.locked || typeof body.projectId !== 'string' ||
            !item.projectIds?.includes(body.projectId) ||
            !['output', 'review'].includes(classifyProjectOutput(item).kind)) return { id };
        const text = await documentExcerpt(item, current.allowedRoots);
        if (!text) return { id };
        return { id, ...await suggest(model, 'archive', text) };
      } catch { return { id, failed: true }; }
    }));
  });

  app.post('/api/rename/preview', async (req, reply) => {
    if (!snapshot || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const body = req.body ?? {};
    const index = indexSessions(snapshot.sessions);
    if (!validBody(body, ['sessionIds', 'template', 'overrides']) ||
        (body.template !== undefined && typeof body.template !== 'string') ||
        (body.sessionIds !== undefined && (!stringList(body.sessionIds) ||
          !body.sessionIds.every(id => index.get(id)))) ||
        (body.overrides !== undefined && !validOverrides(body.overrides, index))) {
      return reply.code(400).send({ error: '改名预览参数无效' });
    }
    const selected = body.sessionIds && new Set(body.sessionIds.map(id => index.get(id)));
    const sessions = snapshot.sessions.filter(s => !selected || selected.has(s));
    return previewTemplateRenames(sessions, {
      ...renameBridges(), template: body.template, overrides: body.overrides,
    });
  });

  app.post('/api/rename/apply', async (req, reply) => {
    if (!snapshot || !ledger || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const body = req.body;
    if (!validBody(body, ['items']) || !Array.isArray(body.items) || !body.items.length) {
      return reply.code(400).send({ error: '改名参数无效' });
    }
    const index = indexSessions(snapshot.sessions);
    const requests = [];
    const seen = new Set<string>();
    for (const item of body.items) {
      if (!validBody(item, ['toolId', 'sessionId', 'newTitle']) || typeof item.sessionId !== 'string' ||
          (item.toolId !== undefined && typeof item.toolId !== 'string') ||
          typeof item.newTitle !== 'string' || !item.newTitle.trim()) {
        return reply.code(400).send({ error: '改名条目无效或重复' });
      }
      const session = index.get(item.toolId === undefined ? item.sessionId : item.toolId + ':' + item.sessionId);
      if (!session || seen.has(sessionKey(session)) || session.sessionId !== item.sessionId ||
          (item.toolId !== undefined && session.toolId !== item.toolId)) {
        return reply.code(400).send({ error: '请选择唯一的已扫描会话' });
      }
      const { sessionId, toolId, nativeTitle } = session;
      seen.add(sessionKey(session));
      requests.push({ sessionId, toolId, nativeTitle, previousTitle: session.canonicalTitle, newTitle: item.newTitle.trim() });
    }
    busy = true;
    try {
      const result = await applyRenames(requests, ledger, renameBridges());
      for (const row of result.results) {
        const session = index.get(sessionKey(row));
        if (!session || row.error !== undefined) continue;
        session.canonicalTitle = row.newTitle;
        session.isLocalAlias = row.isLocalAlias;
      }
      snapshot.overview.unnamedSessions = snapshot.sessions.filter(s => !s.nativeTitle && !s.isLocalAlias && s.canonicalTitle === s.sessionId).length;
      return { ...result, results: result.results.map(row =>
        row.error === undefined ? row : { ...row, error:
          row.error === 'Antigravity service required' ? '请打开 Antigravity 后重试' :
          row.error === 'Antigravity update pending' ? 'Antigravity 尚未确认标题，请稍后重新扫描' :
          row.error === 'Codex thread not found' ? 'Codex 中找不到该会话' :
          row.error === 'Antigravity conversation missing' ? 'Antigravity 中找不到该会话' : '改名失败' }) };
    } finally {
      busy = false;
    }
  });

  app.post('/api/dry-run', async (req, reply) => {
    if (!snapshot || busy) return reply.code(409).send({ error: '请先完成扫描' });
    const body = req.body;
    if (!validBody(body, ['itemIds', 'allowConfirmItems']) || !Array.isArray(body.itemIds) ||
        !body.itemIds.length || !body.itemIds.every(id => typeof id === 'string' && snapshot?.registry.getById(id))) {
      return reply.code(400).send({ error: '请使用当前扫描中的条目' });
    }
    pending = createDryRunPlan(snapshot.registry, body.itemIds, { allowConfirmItems: body.allowConfirmItems === true });
    return pending;
  });

  app.post('/api/clean', async (req, reply) => {
    const body = req.body;
    if (!validBody(body, ['planId', 'allowConfirmItems']) || typeof body.planId !== 'string') {
      return reply.code(400).send({ error: '预演参数无效' });
    }
    if (busy || !snapshot || !ledger || !pending || pending.planId !== body.planId) {
      return reply.code(409).send({ error: '请重新预演' });
    }
    const plan = pending;
    pending = undefined;
    busy = true;
    try {
      const result = await executeTrashClean(plan, snapshot.registry, ledger, {
        allowedRoots: snapshot.allowedRoots, trashFn: options.trashFn,
        allowConfirmItems: body.allowConfirmItems === true,
      });
      trashedBytes += result.trashedBytes;
      const removedItemIds = result.trashedCount ? removeSnapshotItems(result.trashedItemIds) : [];
      return { ...result, removedItemIds };
    } finally {
      busy = false;
    }
  });

  return { app, token, getPort };
}
