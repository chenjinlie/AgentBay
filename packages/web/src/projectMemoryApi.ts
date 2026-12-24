import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ProjectMemory } from '@agentbay/core';
import { Readable } from 'node:stream';

export function registerProjectMemory(app: FastifyInstance, memory: ProjectMemory | undefined,
    project: string | undefined, excluded: () => boolean) {
  function run(reply: FastifyReply, action: (m: ProjectMemory) => unknown) {
    reply.header('Cache-Control', 'no-store');
    if (!memory || excluded()) return reply.code(403).send({error:'当前项目未启用共享记忆或已排除'});
    try { return action(memory); }
    catch (error) {
      const reason = error instanceof Error ? error.message : '';
      if (reason === 'conflict' || reason === 'withdrawn') {
        return reply.code(409).send({error:'记录已变更或撤销，请刷新核对后再保存'});
      }
      if (reason === 'missing') return reply.code(404).send({error:'未找到记录或成果文件'});
      return reply.code(400).send({error:'请检查记录格式和成果路径，操作未完成'});
    }
  }
  app.get('/api/project-memory', async (_, reply) => memory
    ? run(reply, m => ({enabled:true, project, rows:m.list(), verification:'sha256'}))
    : {enabled:false, rows:[]});

  app.post('/api/project-memory/experiences', {bodyLimit:65536}, async (req,reply) => run(reply, m => {
    const {op,...input} = req.body as
      | {op:'list'}
      | ({op:'submit'} & Parameters<ProjectMemory['submitExperience']>[0])
      | ({op:'review'} & Parameters<ProjectMemory['reviewExperience']>[0])
      | ({op:'recall'} & Parameters<ProjectMemory['recallExperiences']>[0]);
    if (op === 'list' && !Object.keys(input).length) return {rows:m.listExperiences()};
    if (op === 'submit' && 'practice' in input) return m.submitExperience(input);
    if (op === 'review' && 'action' in input) return m.reviewExperience(input);
    if (op === 'recall' && 'context' in input) return {rows:m.recallExperiences(input)};
    throw Error('invalid');
  }));

  const preferences = '/api/project-memory/preferences';
  app.get(preferences, async (req, reply) => run(reply, m => {
    if (req.headers.accept !== 'text/event-stream') return {rows:m.listPreferences()};
    // One-shot invalidation. Never send preference data over a long-lived connection.
    const stream = new Readable({read() {}});
    const close = () => stream.push(null);
    const stop = m.watchPreferences(() => {
      stream.push('data: refresh\n\n');
      close();
    });
    const timeout = setTimeout(close, 25000);
    reply.raw.once('close', () => { clearTimeout(timeout); stop(); stream.destroy(); });
    reply.type('text/event-stream');
    stream.push('retry: 250\n\n');
    return stream;
  }));
  app.post(preferences, {bodyLimit:16384}, async (req, reply) => run(reply, m => {
    const {op, ...input} = req.body as
      | ({op:'save'} & Parameters<ProjectMemory['savePreference']>[0])
      | ({op:'grant'|'revoke'} & Parameters<ProjectMemory['grantPreference']>[0]);
    if (op === 'save' && 'text' in input) return m.savePreference(input);
    if ('target' in input) {
      if (op === 'grant') return m.grantPreference(input);
      if (op === 'revoke') return m.revokePreference(input);
    }
    throw Error('invalid');
  }));

  for (const op of ['save','withdraw'] as const) {
    app.post('/api/project-memory/' + op, {bodyLimit: 65536}, async (req, reply) => {
      const body = req.body as Record<string, string>;
      const required = op === 'save' ? ['work','progress','next'] : ['work','revision'];
      const allowed = op === 'save' ? [...required,'artifact','revision'] : required;
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          required.some(k => !Object.hasOwn(body,k)) ||
          Object.entries(body).some(([k,v]) => !allowed.includes(k) || typeof v !== 'string')) {
        return reply.code(400).send({error:'请求字段不正确'});
      }
      return run(reply, m => {
        const {work,revision,progress,next,artifact} = body;
        if (op === 'withdraw') {
          m.withdraw(work,revision);
          return {ok:true};
        }
        return m.save({work,progress,next,...(revision !== undefined && {revision}),
          ...(artifact !== undefined && {artifact})},'web');
      });
    });
  }
}
