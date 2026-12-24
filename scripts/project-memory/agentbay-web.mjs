import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createServer } from '../../packages/web/dist/server.js';

const project = realpathSync.native(new URL('../../', import.meta.url));
const token = randomBytes(32).toString('hex');
const { app } = createServer({ token, port: 0, memoryProject: project,
  homeDir: project, ledgerDbPath: ':memory:' });
const allowed = new Set(['/api/project-memory', '/api/project-memory/save',
  '/api/project-memory/withdraw', '/api/project-memory/preferences', '/api/project-memory/experiences', '/', '/favicon.ico']);
app.addHook('onRequest', async (req, reply) => {
  const route = req.routeOptions.url;
  if (!allowed.has(route) && !route?.startsWith('/assets/')) return reply.code(403).send();
});
// Reuse the focused layout without switching the store to synthetic data.
app.addHook('onSend', async (req, reply, body) => {
  if (req.routeOptions.url === '/' && reply.statusCode === 200) {
    if (!body.includes('<html ')) throw Error('Unexpected page layout');
    return body.replace('<html ', '<html data-memory-preview ');
  }
  if (req.routeOptions.url === '/assets/app.js') {
    if (!body.includes('data-memory-preview')) throw Error('Missing memory layout');
    return body.replace('隔离预览 · 合成数据', 'AgentBay · 正式项目');
  }
  return body;
});
const address = await app.listen({ host: '127.0.0.1', port: 0 });
if (process.argv.includes('--check')) {
  try {
    const headers = { cookie: 'agentbay_token=' + token };
    const get = path => fetch(address + path, { headers });
    const data = await (await get('/api/project-memory')).json();
    if (data.project !== project || !data.enabled ||
        !(await (await get('/')).text()).includes('data-memory-preview') ||
        !(await (await get('/assets/app.js')).text()).includes('AgentBay · 正式项目') ||
        (await get('/api/health')).status !== 403) throw Error('Memory check failed');
    console.log(data.rows.map(({revision, source, artifactStatus}) => ({revision, source, artifactStatus})));
  } finally {
    await app.close();
  }
} else console.log(address + '/?token=' + token);
