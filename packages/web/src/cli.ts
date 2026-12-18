#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from './server.js';

const token = randomBytes(32).toString('hex');
const port = Number(process.env.PORT || 4318);
const { app, getPort } = createServer({ token, port });
await app.listen({ host: '127.0.0.1', port });
const url = `http://127.0.0.1:${getPort()}/?token=${token}`;
console.log(url);
if (process.platform==='win32' && process.argv.includes('--open') && process.env.SystemRoot) {
  const child=spawn(process.env.SystemRoot+'\\explorer.exe',[url],{stdio:'ignore',windowsHide:true});
  child.on('error',()=>console.warn('请手动打开上方本机地址。'));
  child.unref();
}
