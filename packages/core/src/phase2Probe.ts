// Synthetic handoff only. Never import the production ledger or adapters.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

// Windows may preserve a lowercase drive from the shell. Keep all other case checks.
function driveCase(path: string) {
  return process.platform === 'win32' ? path.replace(/^[a-z](?=:[\\/])/, c => c.toUpperCase()) : path;
}

function regularBytes(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 ||
      driveCase(realpathSync.native(file)) !== file) throw Error('unsafe-file');
  return readFileSync(file);
}

function regular(file: string) {
  return regularBytes(file).toString('utf8');
}

// Synthetic catalog only. Never derive a filesystem path from Markdown or CLI input.
function inspectArtifact(root: string, version: string) {
  const owner = version === 'B' ? 'codex' : version === 'C' ? 'workbuddy' : undefined;
  if (!owner) return {status: 'unverified'};
  try {
    const client = join(root, owner);
    const project = join(client, '甲');
    for (const dir of [client, project]) {
      if (!lstatSync(dir).isDirectory() || driveCase(realpathSync.native(dir)) !== dir) {
        return {status: 'unverified'};
      }
    }
    const bytes = regularBytes(join(project, '盘点表-' + version + '.md'));
    return {status: 'available', sha256: createHash('sha256').update(bytes).digest('hex')};
  } catch (err) {
    return {status: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unverified'};
  }
}

// One editable UTF-8 record per fixture. The exact layout rejects duplicate fields.
function markdown(scope: string, client: string, marker: string, adopted: string, pending: string, hash?: string) {
  return [
    '# 甲项目 · 盘点表', '',
    '- 来源：' + client,
    '- 状态：有效',
    '- 采用版本：' + adopted,
    '- 待办：' + pending,
    '- 测试标记：' + marker,
    '- 成果 SHA-256：' + adopted + ' ' + (hash ?? '未核验'), '',
    '- 隔离范围：' + scope, '',
  ].join('\n');
}

function parseMarkdown(raw: string, scope: string) {
  const lines = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length !== 10 || lines[8] !== '' || lines[9] !== '- 隔离范围：' + scope ||
      lines[0] !== '# 甲项目 · 盘点表' || lines[1] !== '') {
    throw Error('invalid-markdown');
  }
  const client = /^- 来源：(codex|workbuddy)$/.exec(lines[2])?.[1];
  const status = /^- 状态：(有效|已撤销)$/.exec(lines[3])?.[1];
  const adopted = /^- 采用版本：([A-Z])$/.exec(lines[4])?.[1];
  const pending = /^- 待办：([\u4e00-\u9fff]{1,16})$/.exec(lines[5])?.[1];
  const marker = /^- 测试标记：(AB-[a-f0-9]{32})$/.exec(lines[6])?.[1];
  if (!client || !status || !adopted || !pending || !marker) throw Error('invalid-markdown');
  if (status === '已撤销') throw Error('withdrawn');
  const baseline = /^- 成果 SHA-256：([A-Z]) ([a-f0-9]{64}|未核验)$/.exec(lines[7]);
  if (!baseline) throw Error('invalid-markdown');
  const expected = baseline[1] === adopted && baseline[2] !== '未核验' ? baseline[2] : undefined;
  return {record: {client, work: '盘点表', marker, adopted, pending, status}, expected};
}

export function syntheticBase() {
  if (process.platform !== 'win32') return realpathSync.native(tmpdir());
  const base = 'D:/03_Ai_Software/00_AI_Memory/90_隔离测试'.replaceAll('/', '\\');
  if (driveCase(realpathSync.native(base)) !== base) throw Error('unsafe-base');
  return base;
}

export function probe(directory: string, args: string[]) {
  const clientDir = driveCase(directory);
  const root = dirname(clientDir);
  const client = basename(clientDir);
  if (dirname(root) !== syntheticBase() ||
      !/^agentbay-probe-[a-f0-9]{32}$/.test(basename(root)) ||
      !['codex', 'workbuddy'].includes(client) ||
      driveCase(realpathSync.native(clientDir)) !== clientDir ||
      driveCase(realpathSync.native(root)) !== root ||
      lstatSync(root).isSymbolicLink() || lstatSync(clientDir).isSymbolicLink() ||
      regular(join(root, 'fixture.id')) !== basename(root)) throw Error('not-a-fixture');

  const [op, work, marker, adopted, pending] = args;
  if (op === 'list' && args.length === 1) return {tools: ['write', 'read']};
  if (work !== '盘点表') throw Error('unknown-work');
  const file = join(root, 'handoff.md');
  let written: string | undefined;
  if (op === 'write' && args.length === 5 && /^AB-[a-f0-9]{32}$/.test(marker) &&
      /^[A-Z]$/.test(adopted) && /^[\u4e00-\u9fff]{1,16}$/.test(pending)) {
    written = markdown(basename(root), client, marker, adopted, pending, inspectArtifact(root, adopted).sha256);
    writeFileSync(file, written, {flag: 'wx', mode: 0o600});
  } else if (op !== 'read' || args.length !== 2) {
    throw Error('invalid-command');
  }
  const raw = regular(file);
  const {record, expected} = parseMarkdown(raw, basename(root));
  if (written !== undefined && raw !== written) throw Error('invalid-receipt');
  const current = inspectArtifact(root, record.adopted);
  const status = !current.sha256 ? current.status : !expected ? 'unverified' :
    current.sha256 === expected ? 'verified' : 'changed';
  return {op, client, record, sha256: createHash('sha256').update(raw).digest('hex'),
    artifact: {status, expected, sha256: current.sha256}};
}

export function probeError(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  return {error: code === 'EEXIST' ? 'already-written' : code === 'ENOENT' ? 'missing' :
    error instanceof Error && error.message === 'withdrawn' ? 'withdrawn' : 'rejected'};
}

if (process.argv[1] && driveCase(resolve(process.argv[1])) === driveCase(import.meta.filename)) {
  try {
    console.log(JSON.stringify(probe(import.meta.dirname, process.argv.slice(2))));
  } catch (error) {
    console.error(JSON.stringify(probeError(error)));
    process.exitCode = 1;
  }
}
