import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const USAGE = 'Usage: node scripts/project-memory/setup.mjs PROJECT [--isolated]';

function fail(message) {
  throw new Error(message);
}

function driveCase(value) {
  return process.platform === 'win32'
    ? value.replace(/^[a-z](?=:[\\/])/, letter => letter.toUpperCase())
    : value;
}

function parseArgs(argv) {
  if (argv.length < 1 || argv.length > 2) fail('invalid: ' + USAGE);
  const [project, flag] = argv;
  if (flag !== undefined && flag !== '--isolated') fail('invalid: ' + USAGE);
  if (!project || project.includes('\0') || !path.isAbsolute(project)) {
    fail('invalid: PROJECT must be an existing absolute real project path');
  }
  return { project, isolated: flag === '--isolated' };
}

function validateProject(project) {
  const resolved = path.resolve(project);
  const root = path.parse(resolved).root;
  if (resolved === root) fail('unsafe: filesystem root rejected');

  let current = root;
  for (const part of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      fail('invalid: project path does not exist');
    }
    if (stat.isSymbolicLink()) fail('unsafe: symlink ancestor rejected');
    if (current === resolved && !stat.isDirectory()) {
      fail('invalid: project path must be a directory');
    }
  }

  let real;
  try {
    real = realpathSync.native(resolved);
  } catch {
    fail('invalid: project path does not exist');
  }
  if (driveCase(real) !== driveCase(resolved)) {
    fail('unsafe: project path must be the real path');
  }
  return resolved;
}

function inspectDestination(projectRoot, destination) {
  const relative = path.relative(projectRoot, destination);
  if (!relative || relative === '..' ||
      relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    fail('unsafe: invalid destination');
  }
  let current = projectRoot;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) fail('unsafe: symlink in destination');
    if (current === destination) fail('conflict: skill already exists: ' + destination);
    if (!stat.isDirectory()) fail('unsafe: destination parent is not a directory');
  }
}

function assertFile(file, label) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
    fail('invalid: missing ' + label);
  }
}

function assertResolvedFile(specifier) {
  try {
    const resolved = fileURLToPath(import.meta.resolve(specifier));
    if (!statSync(resolved).isFile()) throw new Error();
  } catch {
    fail('invalid: missing dependency ' + specifier);
  }
}

function renderSkill(template, bridgeRelative) {
  const frontmatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n(?:\r?\n)?/.exec(template);
  if (!frontmatter) fail('invalid: SKILL.md template');
  const body = template.slice(frontmatter[0].length);
  const firstBreak = /\r?\n\r?\n/.exec(body);
  if (!firstBreak) fail('invalid: SKILL.md template');
  const rules = body.slice(firstBreak.index).replace(/^\r?\n\r?\n/, '');
  if (!rules.trim()) fail('invalid: SKILL.md template');

  const eol = template.includes('\r\n') ? '\r\n' : '\n';
  const intro = [
    `仅在当前项目中使用本技能；入口为本目录的本地桥接脚本 \`${bridgeRelative}\`，通过 node 调用：`,
    `\`node ${bridgeRelative} '{"tool":"list_handoffs","arguments":{}}'\``,
    '',
    '每次只传一个 JSON 参数，内容为 `{tool,arguments}` 对象，例如 `{"tool":"resume_handoff","arguments":{"work":"..."}}`。不要改用账本命令，不要自行读写记忆文件，不要猜测项目、来源端或隔离设置，也不要依赖全局注册的 MCP。项目路径、来源端和隔离设置已固定在生成的 bridge.mjs 中，不要修改或绕过它。',
  ].join(eol);
  return frontmatter[0] + intro + eol + eol + rules;
}

function renderBridge(project, client, isolated, helperUrl, expectedFile) {
  return [
    '#!/usr/bin/env node',
    `import { runBridgeCli } from ${JSON.stringify(helperUrl)};`,
    "import { realpathSync } from 'node:fs';",
    "import { relative } from 'node:path';",
    '',
    `const project = ${JSON.stringify(project)};`,
    `const client = ${JSON.stringify(client)};`,
    `const isolated = ${isolated ? 'true' : 'false'};`,
    '',
    `if (relative(${JSON.stringify(expectedFile)}, realpathSync.native(import.meta.filename)) || relative(project, realpathSync.native(process.cwd()))) {`,
    "  console.error(JSON.stringify({error:'unsafe'})); process.exitCode = 1;",
    '} else await runBridgeCli({ project, client, isolated }, process.argv.slice(2));',
    '',
  ].join('\n');
}

function ensureDirectory(projectRoot, directory, createdDirs) {
  const relative = path.relative(projectRoot, directory);
  let current = projectRoot;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    let stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      try {
        mkdirSync(current, { mode: 0o755 });
        createdDirs.push(current);
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }
    stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      fail('unsafe: destination changed during setup');
    }
  }
}

function createOwnFile(file, content, createdFiles) {
  let handle;
  try {
    handle = openSync(file, 'wx', 0o644);
    createdFiles.push(file);
    writeFileSync(handle, content, 'utf8');
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

async function run() {
  try {
    const { project, isolated } = parseArgs(process.argv.slice(2));
    const projectRoot = validateProject(project);
    const here = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(here, '..', '..');

    const targets = [
      { client: 'codex', relative: '.agents/skills/agentbay-project-memory' },
      { client: 'workbuddy', relative: '.workbuddy/skills/agentbay-project-memory' },
    ].map(item => {
      const dir = path.join(projectRoot, ...item.relative.split('/'));
      return {
        ...item,
        dir,
        skillPath: path.join(dir, 'SKILL.md'),
        bridgePath: path.join(dir, 'bridge.mjs'),
      };
    });

    for (const target of targets) inspectDestination(projectRoot, target.dir);

    const templatePath = path.join(here, 'SKILL.md');
    const helperPath = path.join(here, 'bridge.mjs');
    const serverPath = path.join(repoRoot, 'packages', 'mcp', 'dist', 'index.js');
    assertFile(templatePath, 'SKILL.md template');
    assertFile(helperPath, 'bridge helper');
    assertFile(serverPath, 'MCP server build');
    assertResolvedFile('@modelcontextprotocol/sdk/client/index.js');
    assertResolvedFile('@modelcontextprotocol/sdk/client/stdio.js');

    const template = readFileSync(templatePath, 'utf8');
    const helperUrl = pathToFileURL(realpathSync.native(helperPath)).href;
    const contents = targets.map(target => ({
      ...target,
      skill: renderSkill(template, target.relative + '/bridge.mjs'),
      bridge: renderBridge(projectRoot, target.client, isolated, helperUrl, target.bridgePath),
    }));

    let ProjectMemory;
    try {
      ({ ProjectMemory } = await import('@agentbay/core'));
    } catch {
      fail('invalid: @agentbay/core build unavailable');
    }
    if (typeof ProjectMemory !== 'function') {
      fail('invalid: ProjectMemory unavailable');
    }
    new ProjectMemory(project, isolated);

    const createdDirs = [];
    const createdFiles = [];
    try {
      for (const item of contents) {
        ensureDirectory(projectRoot, item.dir, createdDirs);
        createOwnFile(item.skillPath, item.skill, createdFiles);
        createOwnFile(item.bridgePath, item.bridge, createdFiles);
      }
    } catch (error) {
      for (const file of createdFiles.reverse()) {
        try {
          unlinkSync(file);
        } catch {
          // Best-effort rollback of only files created by this setup run.
        }
      }
      for (const dir of createdDirs.reverse()) {
        try {
          rmdirSync(dir);
        } catch {
          // Never remove pre-existing directories or files added by someone else.
        }
      }
      throw error;
    }

    console.log(JSON.stringify({ installed: targets.map(target => target.dir) }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (process.argv[1] && driveCase(path.resolve(process.argv[1])) === driveCase(fileURLToPath(import.meta.url))) {
  await run();
}
