#!/usr/bin/env node
import { readPrivacy, ScopedLedger } from '@agentbay/core';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { listArchives, lookupFile, rebuildProjectIndex } from './tools.js';

const ledger = new ScopedLedger(undefined, readPrivacy());
function currentLedger() {
  ledger.changeScope(readPrivacy());
  return ledger;
}
const server = new McpServer({ name: 'agentbay', version: '0.1.0' });
const projectId = z.string().regex(/\S/, 'Non-empty projectId required');

function result(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

server.tool('list_project_archives', 'List project IDs or read one project archive manifest.',
  { projectId: projectId.optional() },
  async args => result(listArchives(currentLedger(), args.projectId)));

server.tool('lookup_archived_file', 'Find original or archived paths within one project.',
  { projectId, query: z.string().min(1) },
  async args => result(lookupFile(currentLedger(), args.projectId, args.query)));

server.tool('rebuild_archive_index', 'Rebuild the archive index from explicitly authorized project archive directories.',
  { manifestDirs: z.array(z.string().regex(/\S/)).min(1) },
  async args => result({ indexed: rebuildProjectIndex(currentLedger(), args.manifestDirs) }));

process.once('exit', () => ledger.close());
await server.connect(new StdioServerTransport());
