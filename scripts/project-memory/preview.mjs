import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ProjectMemory } from '@agentbay/core';
import { syntheticBase } from '../../packages/core/dist/phase2Probe.js';
import { createServer } from '../../packages/web/dist/server.js';

const base = syntheticBase();
const project = mkdtempSync(join(base, 'agentbay-preview-'));
const store = join(base, 'agentbay-memory-' + createHash('sha256').update(project).digest('hex'));
const token = randomBytes(32).toString('hex');
let app;
try {
  const memory = new ProjectMemory(project, true);
  writeFileSync(join(project,'盘点表.md'),'已完成桌面核对。');
  memory.save({work:'月末盘点', progress:'B 版已核对',next:'手机端验收',artifact:'盘点表.md'},'codex');
  memory.save({work:'入职培训',progress:'课件初稿完成',next:'补充练习题'},'workbuddy');
  app = createServer({token,port:0,homeDir:project,memoryProject:project,isolatedMemory:true}).app;
  const address = await app.listen({host:'127.0.0.1',port:0});
  if (process.argv.includes('--check')) {
    const cookie = 'agentbay_token=' + token;
    const response = await fetch(address + '/api/project-memory',{headers:{cookie}});
    if (!response.ok || (await response.json()).rows.length !== 2) throw Error('Preview failed');
    console.log('Preview OK');
  } else {
    console.log(address + '/?token=' + token);
    console.log('仅限合成数据。按 Ctrl+C 结束并清理本次预览。');
    await new Promise(resolve => {
      process.once('SIGINT',resolve);
      process.once('SIGTERM',resolve);
    });
  }
} finally {
  await app?.close();
  for (const dir of [project,store]) {
    if (existsSync(dir) && dirname(dir) === base && realpathSync.native(dir) === dir) {
      rmSync(dir,{recursive:true});
    }
  }
}
