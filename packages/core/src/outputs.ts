import type { ScanItem } from './types.js';

export interface ProjectOutputClassification {
  kind: 'output' | 'review' | 'source' | 'excluded';
  reason: string;
}

const inputPath = /(?:^|\/)(?:attachments?|attachment[_ -]?files?|clipboard(?:[_ -]?images?)?|\.user_uploaded|uploads?|uploaded|inputs?|input[_ -]?(?:files?|images?|assets?)|inbox|incoming|received|imports?|附件|输入|上传)(?:\/|$)/i;
const draftPath = /(?:^|\/)(?:drafts?|wip|work[_ -]?in[_ -]?progress|scratch(?:pad)?|tmp|temp|staging|sandbox|playground|草稿|草案|临时)(?:\/|$)/i;
const inputName = /^(?:附件|输入|上传)|(?:^|[._\-\s])(?:inputs?|attachments?|uploads?|uploaded|clipboard|inbox|incoming)(?:[._\-\s]|$)/i;
const draftName = /(?:^|[._\-\s])(?:draft|wip|scratch|untitled|tmp|temp)(?:[._\-\s]|$)|草稿|草案|未命名/i;

// A project association or a document extension alone does not establish provenance.
export function classifyProjectOutput(item: ScanItem): ProjectOutputClassification {
  const rel = (item.displayPath || item.path).replaceAll('\\', '/').toLowerCase();
  const name = rel.split('/').at(-1) ?? '';
  if (item.riskTier === 'protected' || item.locked || item.isDirectoryGroup) {
    return { kind: 'excluded', reason: '受保护、正在使用或为整组目录' };
  }
  if (/(^|\/)(\.git|\.agentbay|\.ssh|\.aws|\.system_generated|node_modules|file-history|blobs|artifact-index|changes-index|changes-detail|browser_sandbox|logs?|__pycache__|\.cache)(\/|$)/.test(rel) ||
      /^(\.env(\..*)?|\.npmrc|\.netrc|id_(rsa|ecdsa|ed25519).*|~\$.*|step_\d+(_hud)?\..*)$/.test(name) ||
      /(^|[._-])(credentials?|secrets?|tokens?|passwords?|api[_-]?keys?|auth)([._-]|$)/.test(name) ||
      /\.(pem|pfx|p12|key|kdbx|log|jsonl|sqlite3?|db|wal|shm|bak|tmp|metadata\.json|archived\.md|pbtxt|pb|resolved(\.\d+)?)$/.test(name) ||
      !['artifacts', 'project_docs'].includes(item.category)) {
    return { kind: 'excluded', reason: '工具内部记录、敏感文件或非项目资料' };
  }
  if (item.readOnlyEvidence) return { kind: 'review', reason: '仅有读取记录，未确认是对话产出' };
  if (inputPath.test(rel) || draftPath.test(rel)) {
    return { kind: 'review', reason: '可能是附件、输入素材或工程草稿' };
  }
  if (/^(readme|license|changelog|contributing|agents|claude|gemini|skill|dockerfile|makefile|requirements|cmakelists)(\.|$)/.test(name) ||
      /\.(json5?|jsonc|ya?ml|toml|ini|conf|cfg|xml|sql|pyw?|ipynb|[mc]?[jt]sx?|vue|svelte|css|less|s[ac]ss|sh|bat|cmd|ps1|go|rs|java|kt|c|cc|cpp|h|hpp|cs|csproj|sln|php|rb|swift|dart|lock)$/.test(name) ||
      /(^|\/)(src|tests?|scripts?|vendor|\.github|\.vscode|\.idea)(\/|$)/.test(rel)) {
    return { kind: 'source', reason: '代码、配置或工程配套文件' };
  }
  if (item.toolId === 'workspace') return { kind: 'review', reason: '来自本地目录，无法确认是否为对话产出' };
  if (inputName.test(name) || draftName.test(name)) {
    return { kind: 'review', reason: '文件名可能是附件、输入或草稿' };
  }
  if (!/\.(md|markdown|txt|pdf|docx?|xlsx?|csv|pptx?|od[stp]|rtf|html?|png|jpe?g|gif|webp|svg|mp[34]|wav|mov|webm|zip)$/.test(name)) {
    return { kind: 'review', reason: '文件类型需确认' };
  }
  if (item.toolId === 'workbuddy' && item.isWorkspaceFile && item.sessionId) {
    return { kind: 'output', reason: 'WorkBuddy 对话产物索引已关联此文件' };
  }
  if ((item.toolId === 'codex' && /^(generated_images|visualizations|plans)\//.test(rel)) ||
      (item.toolId === 'workbuddy' && !item.isWorkspaceFile && /^(plans|workspace\/sessions\/[^/]+)\//.test(rel)) ||
      (item.toolId === 'antigravity' && /^brain\/[^/]+\//.test(rel))) {
    return { kind: 'output', reason: '来自工具的会话产出目录' };
  }
  return { kind: 'review', reason: '缺少明确的产出来源' };
}
