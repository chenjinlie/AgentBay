# Contributing to AgentBay

Contributions are welcome, especially rule additions and corrections for Antigravity, Codex, and WorkBuddy. By contributing, you agree that your changes are licensed under the Apache-2.0 License in [`LICENSE`](LICENSE).

## Prerequisites

- Node.js 24+
- npm

Install dependencies once:

```bash
npm install
```

## Adding or changing tool rules

Tool scanning rules live in:

- `rules/antigravity.json`
- `rules/codex.json`
- `rules/workbuddy.json`

Every file must conform to [`rules/schema.json`](rules/schema.json):

- Top-level required fields: `toolId`, `displayName`, `roots`, `lockPatterns`, `rules`.
- `toolId` must be `antigravity`, `codex`, or `workbuddy`.
- `roots` must contain at least one non-empty path. Use portable `~/...` paths; the scanner expands them against the current user's home directory.
- `rules` entries require non-empty `pattern`, `riskTier`, `category`, and `description` strings.
- `riskTier` must be one of `safe`, `confirm`, `history`, or `protected`.
- Extra properties are rejected at both the file and rule-object levels.

### 1. Add the rule object

Add or update an entry in the `rules` array of the matching tool file. Example:

```json
{
  "pattern": "cache/**",
  "riskTier": "safe",
  "category": "cache",
  "description": "Rebuildable runtime caches."
}
```

Keep `roots` and `lockPatterns` accurate for the tool:

- Use only generic home-relative paths such as `~/...` in `roots`. Do not commit personal usernames, drive letters, or machine-specific absolute paths.
- Use forward slashes in patterns and roots.
- `lockPatterns` is required by the schema and documents the tool's active-writer lock locations. Runtime lock detection is implemented per tool in `packages/core/src/adapters.ts` and covered by tests; code changes there also need tests.

### 2. Choose the right risk tier

| Tier | Meaning | Cleanup behavior |
| --- | --- | --- |
| `safe` | Rebuildable caches, logs, and temporary files | Eligible for Dry-Run and OS trash, unless locked |
| `confirm` | Backups, state snapshots, or uncertain leftovers | Skipped unless the user explicitly opts in to confirmation items |
| `history` | Sessions, transcripts, plans, attachments, generated artifacts | Flagged when no archive record exists; still requires Dry-Run |
| `protected` | Credentials, memory, config, runtime binaries, plugins, live SQLite databases, and other critical state | Never archived or cleaned |

When in doubt, choose the safer tier. Unmatched paths already default to `confirm`/`unknown`. A rule whose `category` contains `backup` is gated as confirmation even when its tier is `safe`.

### 3. Pattern matching semantics

- Patterns match paths relative to the tool root, with `/` separators, case-insensitively.
- `*` and runs of `*` match within one path segment; `**` can cross directory boundaries.
- A trailing `/` is treated as `/**`.
- A `protected` rule also covers descendants of the matched path.
- Precedence is `protected` > `confirm` > `history` > `safe`; an unmatched path falls back to `confirm`.
- The first matching rule at the winning tier applies, so avoid duplicate or overlapping rules with conflicting intent.

If a rule changes runtime classification, lock handling, archive behavior, or cleanup safety, add a focused regression test. Relevant suites include `packages/core/test/m1.test.ts` (classification, locks, Dry-Run, cleanup), `packages/core/test/m2.test.ts` (archive and manifest), and the security, Web, and MCP tests.

### 4. Validate locally

Run the full required chain before opening a pull request:

```bash
npm run build && npm run typecheck && npm test
```

You can also run the workspace commands separately while iterating:

```bash
npm run build
npm run typecheck
npm test
```

`npm test` builds workspace packages and runs the Node test suites; make sure `npm run build` succeeds first if you run a single test file directly.

## Pull request checklist

- The JSON rule files conform to `rules/schema.json` and contain no extra properties.
- Roots use only portable `~/...` paths; no personal data, secrets, or machine-specific paths are included.
- Each rule has a clear `riskTier`, `category`, and `description`.
- `safe` means truly rebuildable; uncertain data is `confirm` or left untouched.
- `protected` covers live SQLite state, credentials, memory, runtime, and configuration as appropriate.
- Cleanup behavior still goes only to OS trash; it must never fall back to `rm` or permanent deletion.
- Regression tests are added or updated when behavior changes.
- `npm run build && npm run typecheck && npm test` passes locally.

## Scope notes

- Do not add a new `toolId` without first updating the schema and the core adapter/classifier support.
- Do not add CORS headers, network binds other than `127.0.0.1`, or code that mutates a supported tool's SQLite database.
- Do not include secrets, tokens, personal usernames, or local drive paths in issues, tests, fixtures, or documentation.

## 提交说明

提交标题和正文使用中文，写明改了什么、影响哪些操作。命令、代码标识符和产品名称保留原文。
