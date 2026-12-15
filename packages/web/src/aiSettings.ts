import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { rejectSymlinkOrJunction } from '@agentbay/core';
import { protectKey, unprotectKey } from './vault.js';

interface Settings {
  baseUrl: string;
  titleModel: string;
  archiveModel: string;
  key: string;
}
class ConfigError extends Error {}

function normalize(input: unknown, requireModel = true): Settings {
  if (!input || typeof input !== 'object') throw new ConfigError('配置格式无效');
  const fields = input as Record<string, unknown>;
  function field(name: string, limit: number) {
    const value = fields[name] ?? '';
    if (typeof value !== 'string' || value.length > limit || /[\x00-\x1f]/.test(value)) {
      throw new ConfigError('配置项过长或包含无效字符');
    }
    return value.trim();
  }
  const base = field('baseUrl', 2048);
  let url: URL;
  try { url = new URL(base); } catch { throw new ConfigError('请填写完整的 API 基础地址'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || /[?#]/.test(base) ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new ConfigError('远程服务需使用 HTTPS，地址不能包含凭据、查询参数或片段');
  }
  const baseUrl = url.href.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  const titleModel = field('titleModel', 256);
  if (requireModel && !titleModel) throw new ConfigError('请填写对话命名模型');
  const key = field('key', 8192);
  if (key && !/^[!-~]+$/.test(key)) throw new ConfigError('API 密钥含有无效字符');
  return { baseUrl, titleModel, archiveModel: field('archiveModel', 256), key };
}

function forTask(settings: Settings, task: unknown) {
  return { url: new URL(settings.baseUrl + '/chat/completions'), key: settings.key,
    model: task === 'archive' && settings.archiveModel || settings.titleModel };
}

async function probe(settings: Settings, model?: string) {
  const response = await fetch(new URL(settings.baseUrl + (model ? '/chat/completions' : '/models')), {
    method: model ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { ...(settings.key ? { Authorization: 'Bearer ' + settings.key } : {}),
      ...(model ? { 'Content-Type': 'application/json' } : {}) },
    ...(model ? { body: JSON.stringify({ model, max_tokens: 32,
      messages: [{ role: 'user', content: 'Reply only with OK.' }] }) } : {}),
  });
  if (!response.ok) {
    const reason = [401,403].includes(response.status) ? '请检查密钥和模型权限' :
      response.status === 429 ? '请检查额度或稍后重试' : '请检查接口地址及模型名';
    throw new ConfigError('服务返回 HTTP ' + response.status + '，' + reason);
  }
  const data = await response.json();
  if (model) {
    if (!data?.choices?.[0]?.message) throw new ConfigError('未收到兼容的对话响应');
    return;
  }
  const entries: unknown[] = Array.isArray(data?.data) ? data.data : [];
  const ids = entries.map(entry => (entry as { id?: unknown })?.id)
    .filter((id): id is string => typeof id === 'string' && !!id.trim() && id.length <= 256 &&
      (!settings.key || !id.includes(settings.key)));
  if (!ids.length) throw new ConfigError('没有可用的模型列表，请手动填写模型名称');
  return [...new Set(ids)].sort();
}

export function registerAiSettings(app: FastifyInstance, home = homedir()) {
  const dir = path.join(home, '.agentbay');
  const file = path.join(dir, 'ai-settings.json');
  let source: 'file' | 'env' | 'none' | 'error' = 'none';
  let active: Settings | undefined;
  let revision = randomUUID();
  let saving = false;
  async function load() {
    let raw: string;
    try {
      await rejectSymlinkOrJunction(file);
      raw = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (process.env.AGENTBAY_AI_BASE_URL && process.env.AGENTBAY_AI_MODEL) {
        active = normalize({ baseUrl: process.env.AGENTBAY_AI_BASE_URL,
          titleModel: process.env.AGENTBAY_AI_MODEL, key: process.env.AGENTBAY_AI_API_KEY });
        source = 'env';
      }
      return;
    }
    const saved = JSON.parse(raw);
    if (saved.version !== 1 || typeof saved.cipher !== 'string') throw new Error();
    const secret = saved.cipher ? JSON.parse(await unprotectKey(saved.cipher)) : undefined;
    if (secret && secret.baseUrl !== saved.baseUrl) throw new Error();
    active = normalize({ ...saved, key: secret?.key ?? '' });
    source = 'file';
  }
  const ready = load().catch(() => { source = 'error'; });
  function view() {
    return { source, baseUrl: active?.baseUrl ?? '', titleModel: active?.titleModel ?? '',
      archiveModel: active?.archiveModel ?? '', hasKey: !!active?.key };
  }
  app.get('/api/ai/settings', async () => { await ready; return view(); });
  app.get<{ Querystring: { task?: string } }>('/api/ai', async req => {
    await ready;
    if (!active) return {};
    const { url, model } = forTask(active, req.query.task);
    return { origin: url.origin, model, revision };
  });
  for (const action of ['settings', 'models', 'test']) {
    app.post('/api/ai/' + action, async (req, reply) => {
      await ready;
      if (saving) return reply.code(409).send({ error: '正在保存设置，请稍后重试' });
      const save = action === 'settings';
      if (save) saving = true;
      try {
        const config = normalize(req.body, action !== 'models');
        const clear = (req.body as { clearKey?: boolean }).clearKey;
        if (clear !== undefined && typeof clear !== 'boolean') throw new ConfigError('清除选项无效');
        if (clear) config.key = '';
        else if (!config.key && active?.baseUrl === config.baseUrl) config.key = active.key;
        if (action === 'models') return { models: await probe(config) };
        if (action === 'test') {
          await probe(config, config.titleModel);
          if (config.archiveModel && config.archiveModel !== config.titleModel) await probe(config, config.archiveModel);
          return { ok: true };
        }
        const { key, ...fields } = config;
        const cipher = key ? await protectKey(JSON.stringify({ baseUrl: config.baseUrl, key })) : '';
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await rejectSymlinkOrJunction(dir);
        const temp = file + '.' + randomUUID() + '.tmp';
        try {
          await writeFile(temp, JSON.stringify({ version: 1, ...fields, cipher }), { flag: 'wx', mode: 0o600 });
          await rename(temp, file);
        } finally { await unlink(temp).catch(() => undefined); }
        active = config;
        source = 'file';
        revision = randomUUID();
        return view();
      } catch (error) {
        if (error instanceof ConfigError) return reply.code(400).send({ error: error.message });
        return reply.code(save ? 500 : 502).send({ error: save ?
          '保存失败，请检查 Windows 密钥加密服务及本地目录权限，原配置已保留' :
          '服务连接失败，请检查基础地址、网络及接口兼容性' });
      } finally { if (save) saving = false; }
    });
  }
  return async (task: unknown, expected: unknown) => {
    await ready;
    if (!active || (expected !== undefined && expected !== revision)) return;
    return forTask(active, task);
  };
}
