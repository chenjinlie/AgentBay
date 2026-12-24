#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createServer } from './server.js';

function detectMemoryProject(): string | undefined {
  const candidates = [process.cwd(), path.resolve(import.meta.dirname, '../../..')];
  for (const dir of candidates) {
    if (
      existsSync(path.join(dir, '.agents', 'skills', 'agentbay-project-memory')) ||
      existsSync(path.join(dir, '.workbuddy', 'skills', 'agentbay-project-memory'))
    ) {
      return dir;
    }
  }
  return undefined;
}

const token = randomBytes(32).toString('hex');
const port = Number(process.env.PORT || 4318);
const args = process.argv.slice(2).filter(arg => arg !== '--open');
if (args.length && (args.length !== 2 || args[0] !== '--project-memory' || !args[1])) {
  throw Error('Usage: agentbay [--open] [--project-memory PROJECT]');
}
const { app, getPort } = createServer({ token, port, memoryProject: args[1] ?? detectMemoryProject() });
await app.listen({ host: '127.0.0.1', port });
const url = `http://127.0.0.1:${getPort()}/?token=${token}`;
console.log(url);
if (process.platform==='win32' && process.argv.includes('--open') && process.env.SystemRoot) {
  const child=spawn(process.env.SystemRoot+'\\explorer.exe',[url],{stdio:'ignore',windowsHide:true});
  child.on('error',()=>console.warn('请手动打开上方本机地址。'));
  child.unref();
}
