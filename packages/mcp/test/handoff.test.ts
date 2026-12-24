import assert from 'node:assert/strict';
import { copyFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createFixture } from '../../../scripts/phase2-probe.mjs';
import { syntheticBase } from '../../core/src/phase2Probe.ts';

const serverEntry = fileURLToPath(new URL('../dist/index.js', import.meta.url));

async function connect(root: string, clientName: string, clients: Client[]) {
  assert.ok(existsSync(serverEntry), 'compiled MCP server is missing');
  const client = new Client({ name: 'agentbay-handoff-test', version: '0.1.0' });
  clients.push(client);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry, '--isolated-handoff'],
    cwd: join(root, clientName),
  });
  await client.connect(transport);
  return client;
}

async function callTool(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  if (!('content' in result)) assert.fail('expected tool result content');
  const [first] = result.content;
  assert.ok(first && first.type === 'text', 'expected text tool result');
  return { isError: result.isError === true, value: JSON.parse(first.text) };
}

async function closeClients(clients: Client[]) {
  for (const client of clients.splice(0)) {
    try {
      await client.close();
    } catch {
      // Closing every client matters more than the first close error.
    }
  }
}

function removeFixtures(roots: string[]) {
  const base = syntheticBase();
  assert.ok(isAbsolute(base), 'syntheticBase must be absolute');
  for (const root of roots) {
    assert.ok(isAbsolute(root), 'fixture root must be absolute');
    assert.equal(dirname(root), base);
    assert.match(basename(root), /^agentbay-probe-[a-f0-9]{32}$/);
    assert.equal(realpathSync.native(root), root);
  }
  for (const root of roots) rmSync(root, { recursive: true });
}

test('isolated handoff MCP server lists only handoff tools', async () => {
  const { root } = createFixture('codex');
  const clients: Client[] = [];
  try {
    const client = await connect(root, 'codex', clients);
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map(tool => tool.name).sort(),
      ['resume_handoff', 'save_handoff']);
  } finally {
    await closeClients(clients);
    removeFixtures([root]);
  }
});

for (const [writer, reader] of [['codex', 'workbuddy'], ['workbuddy', 'codex']] as const) {
  test(`isolated handoff MCP: ${writer} -> ${reader} saves and resumes verified artifact`,
    async () => {
      const { root, prompt } = createFixture(writer);
      const marker = prompt.slice(-35);
      const clients: Client[] = [];
      try {
        const writerClient = await connect(root, writer, clients);
        const readerClient = await connect(root, reader, clients);

        const missing = await callTool(readerClient, 'resume_handoff', {});
        assert.equal(missing.isError, true);
        assert.deepEqual(missing.value, { error: 'missing' });

        const saved = await callTool(writerClient, 'save_handoff',
          { marker, adopted: 'B', pending: '手机验收' });
        assert.equal(saved.isError, false);
        assert.equal(saved.value.op, 'write');
        assert.equal(saved.value.client, writer);
        assert.deepEqual(saved.value.record, {
          client: writer, work: '盘点表', marker, adopted: 'B', pending: '手机验收', status: '有效',
        });
        assert.equal(saved.value.artifact.status, 'verified');
        assert.equal(saved.value.artifact.sha256, saved.value.artifact.expected);

        for (const [name, client] of [[writer, writerClient], [reader, readerClient]] as const) {
          const resumed = await callTool(client, 'resume_handoff', {});
          assert.equal(resumed.isError, false);
          assert.equal(resumed.value.op, 'read');
          assert.equal(resumed.value.client, name);
          assert.deepEqual(resumed.value.record, saved.value.record);
          assert.equal(resumed.value.sha256, saved.value.sha256);
          assert.deepEqual(resumed.value.artifact, saved.value.artifact);
          assert.equal(resumed.value.artifact.status, 'verified');
          assert.equal(resumed.value.artifact.sha256, resumed.value.artifact.expected);
        }
      } finally {
        await closeClients(clients);
        removeFixtures([root]);
      }
    });
}

test('isolated handoff MCP rejects handoff.md copied from another fixture root', async () => {
  const source = createFixture('codex');
  const roots = [source.root];
  const clients: Client[] = [];
  try {
    const target = createFixture('workbuddy');
    roots.push(target.root);
    const sourceClient = await connect(source.root, 'codex', clients);
    const targetClient = await connect(target.root, 'workbuddy', clients);

    const saved = await callTool(sourceClient, 'save_handoff',
      { marker: source.prompt.slice(-35), adopted: 'B', pending: '手机验收' });
    assert.equal(saved.isError, false);
    assert.equal(saved.value.artifact.status, 'verified');

    copyFileSync(join(source.root, 'handoff.md'), join(target.root, 'handoff.md'));
    const resumed = await callTool(targetClient, 'resume_handoff', {});
    assert.equal(resumed.isError, true);
    assert.deepEqual(resumed.value, { error: 'rejected' });
  } finally {
    await closeClients(clients);
    removeFixtures(roots);
  }
});
