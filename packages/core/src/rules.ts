import { readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RiskTier, ToolId } from './types.js';

export interface ToolRuleEntry {
  pattern: string;
  riskTier: RiskTier;
  category: string;
  description: string;
}

export interface ToolRuleFile {
  toolId: Exclude<ToolId, 'workspace'>;
  displayName: string;
  roots: string[];
  lockPatterns: string[];
  rules: ToolRuleEntry[];
}

const priority = { safe: 1, history: 2, confirm: 3, protected: 4 };

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(rule: ToolRuleFile): void {
  if (!rule || !['antigravity', 'codex', 'workbuddy'].includes(rule.toolId) ||
      !nonempty(rule.displayName) || !Array.isArray(rule.roots) || !rule.roots.length ||
      !rule.roots.every(nonempty) || !Array.isArray(rule.lockPatterns) ||
      !rule.lockPatterns.every(nonempty) || !Array.isArray(rule.rules) ||
      !rule.rules.every(entry => entry && nonempty(entry.pattern) &&
        nonempty(entry.category) && nonempty(entry.description) &&
        nonempty(entry.riskTier) && Object.hasOwn(priority, entry.riskTier))) {
    throw new Error('Invalid tool rule file');
  }
}

export async function loadToolRules(rulesDir: string, homeDir = os.homedir()): Promise<ToolRuleFile[]> {
  const files: ToolRuleFile[] = [];
  try {
    for (const name of (await readdir(rulesDir)).sort()) {
      if (!name.endsWith('.json') || name === 'schema.json') continue;
      const rule: ToolRuleFile = JSON.parse(await readFile(path.join(rulesDir, name), 'utf8'));
      validate(rule);
      rule.roots = rule.roots.map(root => root.startsWith('~/') ? path.resolve(homeDir, root.slice(2)) : root);
      files.push(rule);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return files;
}

function segments(value: string): string[] {
  return value.replaceAll('\\', '/').toLowerCase().split('/').filter(part => part && part !== '.');
}

// Track reachable segment offsets. Only ** can cross a directory boundary.
function matches(parts: string[], pattern: string, protectDescendants: boolean): boolean {
  const tokens = segments(pattern);
  if (/[\\/]$/.test(pattern)) tokens.push('**');
  let offsets = [0];
  for (const token of tokens) {
    if (!offsets.length) return false;
    if (token === '**') {
      const first = offsets[0];
      offsets = Array.from({ length: parts.length - first + 1 }, (_, i) => first + i);
    } else {
      const expression = new RegExp('^' + token.replace(/[.+?^$()|[\]{}\\]/g, '\\$&')
        .replace(/\*+/g, '.*') + '$', 's');
      offsets = offsets.filter(i => i < parts.length && expression.test(parts[i])).map(i => i + 1);
    }
  }
  return protectDescendants ? offsets.length > 0 : offsets.includes(parts.length);
}

export function sensitiveCacheName(name: string) {
  return /^(?:\.env(?:\..*)?|(?:credentials|auth|secrets?)\.json|.*\.(?:lock|lck|db|sqlite\d*|pem|key|docx?|xlsx?|pptx?|pdf|md|zip|7z|py|ps1))$/i.test(name);
}

export function classifyRelativePath(relPath: string, rules: ToolRuleEntry[]): ToolRuleEntry {
  const parts = segments(relPath);
  let best: ToolRuleEntry | undefined;
  for (const rule of rules) {
    if (best && priority[best.riskTier] >= priority[rule.riskTier]) continue;
    if (!matches(parts, rule.pattern, rule.riskTier === 'protected')) continue;
    if (rule.riskTier === 'protected') return rule;
    best = rule;
  }
  if (best?.riskTier === 'safe' && sensitiveCacheName(parts.at(-1) ?? '')) {
    return { ...best, riskTier: 'protected', description: '可能是工作成果、锁或敏感数据，禁止清理' };
  }
  return best ?? { pattern: '', riskTier: 'confirm', category: 'unknown', description: '未匹配规则，需确认' };
}
