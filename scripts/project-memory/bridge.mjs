import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export const TOOL_ALLOWLIST = Object.freeze([
  'list_handoffs', 'resume_handoff', 'save_handoff',
  'list_preferences', 'save_preference', 'grant_preference', 'revoke_preference',
  'submit_experience', 'list_experiences', 'review_experience', 'recall_experiences',
]);
const serverEntry = fileURLToPath(new URL('../../packages/mcp/dist/index.js', import.meta.url));

class BridgeError extends Error {
  constructor(code, payload) {
    super(code);
    this.code = code;
    this.payload = payload;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateConfig(config) {
  if (!isPlainObject(config) ||
      typeof config.project !== 'string' || config.project.includes('\0') ||
      !path.isAbsolute(config.project) ||
      (config.client !== 'codex' && config.client !== 'workbuddy') ||
      typeof config.isolated !== 'boolean') {
    throw new BridgeError('invalid');
  }
  return config;
}

function parseRequest(argv) {
  if (!Array.isArray(argv) || argv.length !== 1 || typeof argv[0] !== 'string') {
    throw new BridgeError('invalid');
  }
  let request;
  try {
    request = JSON.parse(argv[0]);
  } catch {
    throw new BridgeError('invalid');
  }
  if (!isPlainObject(request) ||
      Object.keys(request).length !== 2 ||
      !Object.hasOwn(request, 'tool') ||
      !Object.hasOwn(request, 'arguments') ||
      typeof request.tool !== 'string' ||
      !TOOL_ALLOWLIST.includes(request.tool) ||
      !isPlainObject(request.arguments)) {
    throw new BridgeError('invalid');
  }
  return { tool: request.tool, arguments: request.arguments };
}

function resultText(result) {
  if (!result || !Array.isArray(result.content) || result.content.length !== 1) {
    throw new BridgeError('invalid');
  }
  const [item] = result.content;
  if (!item || item.type !== 'text' || typeof item.text !== 'string') {
    throw new BridgeError('invalid');
  }
  return item.text;
}

export async function runBridge(config, argv) {
  const { project, client: source, isolated } = validateConfig(config);
  const request = parseRequest(argv);
  let client;
  try {
    client = new Client({ name: 'agentbay-project-memory-bridge', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        serverEntry,
        '--project-memory',
        project,
        source,
        ...(isolated ? ['--isolated'] : []),
      ],
      cwd: project,
    });
    await client.connect(transport);

    const listed = await client.listTools();
    const names = Array.isArray(listed?.tools) ? listed.tools.map(tool => tool?.name) : [];
    if (names.length !== TOOL_ALLOWLIST.length ||
        new Set(names).size !== names.length ||
        !TOOL_ALLOWLIST.every(name => names.includes(name))) {
      throw new BridgeError('invalid');
    }

    const result = await client.callTool({ name: request.tool, arguments: request.arguments });
    const text = resultText(result);
    if (result.isError === true) throw new BridgeError('tool', text);
    return text;
  } finally {
    if (client) {
      try {
        await client.close();
      } catch {
        // Closing the client must not hide the tool result or error.
      }
    }
  }
}

export async function runBridgeCli(config, argv = process.argv.slice(2)) {
  try {
    const text = await runBridge(config, argv);
    process.stdout.write(text.endsWith('\n') ? text : text + '\n');
  } catch (error) {
    const output = error instanceof BridgeError && error.code === 'tool'
      ? error.payload
      : JSON.stringify({ error: error instanceof BridgeError ? error.code : 'invalid' });
    process.stderr.write(output.endsWith('\n') ? output : output + '\n');
    process.exitCode = 1;
  }
}
