#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { createServer } from './server.js';

const token = randomBytes(32).toString('hex');
const port = Number(process.env.PORT || 4318);
const { app, getPort } = createServer({ token, port });
await app.listen({ host: '127.0.0.1', port });
console.log(`http://127.0.0.1:${getPort()}/?token=${token}`);
