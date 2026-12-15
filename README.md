# AgentBay

**Local Node 24 Web + MCP AI workspace organizer for Antigravity, Codex, and WorkBuddy.**  
**面向 Antigravity、Codex 与 WorkBuddy 的本地 Node 24 Web + MCP AI 工作区整理器。**

[English](#english) · [中文](#中文) · [Contributing](CONTRIBUTING.md) · [License](LICENSE)

## English

### Why AgentBay

- **Silent disk growth:** caches, logs, and temp files pile up next to sessions, plans, attachments, and generated artifacts.
- **Risky manual cleanup:** live locks, active SQLite state, credentials, and memory files sit beside disposable files. A blind `rm -rf` can break sessions or accounts.
- **Fragmented visibility:** Antigravity, Codex, and WorkBuddy use different roots, layouts, and lock conventions, so there is no single view of projects and disk usage.
- **Lost work and no audit trail:** valuable outputs are easy to delete, and manual cleanup leaves no record of what was archived or where it went.

AgentBay gives you one loopback-only Web dashboard and a stdio MCP interface. It classifies files with JSON rules, groups sessions by project, shows reclaimable space, archives selected artifacts with SHA-256 verification and a manifest, dry-runs cleanup before moving anything to the OS trash, and records operations in `~/.agentbay/agentbay.sqlite`.

Generate a Markdown handoff with decisions, next steps, and archive paths. Preview batch titles locally with `{MMDD}|{type}|{topic}`. Offline suggestions use conversation metadata, user messages or document headings. The preview indicates which tools will receive native titles and which conversations will use local aliases.

Add local project folders in the project view. Each scan visits up to six levels and 5,000 files per folder, skipping hidden files and common dependency and build directories. The initial view shows documents. Switch to all types for mixed selections. The archive dialog defaults to recycling verified originals. The API keeps originals unless you set `trashSourceAfterVerify: true`. Only newly copied, individually verified, unlocked files qualify. Groups, duplicates, conflicts and failed copies keep their originals.

### 3-tool capability matrix

| Capability | Antigravity | Codex | WorkBuddy |
| --- | --- | --- | --- |
| Scan root | `~/.gemini/antigravity` | `~/.codex` | `~/.workbuddy` |
| Projects & sessions | Inferred from metadata/folder layout; searchable titles | Same | Same |
| Active-work locks | `presence/*.lock`; presence/state signals hold items back | `thread-writer-locks/*`, `project-metadata-locks/*` | `workbuddy.db-wal`/`-shm`; recent session/workspace/file-history writes held back |
| `safe` (trash-eligible) | `cache/**`, `log/**`, `crashes/**` | `cache/**`, `tmp/**`, `.tmp/**`, orphan temp-backup fragments | Caches, logs, temp, traces, diagnostics, snapshots, upload temp, usage archive |
| `confirm` (needs explicit opt-in) | None in default rules | `backups_state/**`, `*.bak` | `backup/**`, `automation-backups/**`, `skill-backups/**`, `editor-sdk-backup/**`, `*.bak*` |
| `history` (unarchived items flagged) | `brain/**`, `conversations/**` | `sessions/**`, `archived_sessions/**`, attachments, plans, generated images, visualizations | `sessions/**`, `projects/**`, plans, artifact index, blobs, file history, clipboard images, workspace artifacts |
| `protected` (never archived or cleaned) | Daemon, `bin`, `lib`, `mcp`, `builtin`, plugin data, core state, installation ID | `.sandbox-secrets`, agents, skills, plugins, rules, memories, SQLite/global state | Auth/security/key blob, runtimes, plugins/skills, memory, settings/MCP config, live `workbuddy.db*`, identity/memory docs |

All three adapters support lock detection and workspace/project inference; none renames files inside a tool's native store. The exact patterns live in [`rules/`](rules/).

#### MCP tools (3)

The MCP server is stdio-only and exposes exactly these three tools:

| MCP tool | Inputs | Purpose |
| --- | --- | --- |
| `list_project_archives` | Optional `projectId` | Lists authorized project IDs, or one project's archive manifest entries |
| `lookup_archived_file` | `projectId`, `query` | Finds original or archived paths within one project only |
| `rebuild_archive_index` | Non-empty `manifestDirs[]` | Rebuilds AgentBay's own archive index from explicitly supplied manifest directories |

### Security guarantees

- **127.0.0.1 binding only:** the Web server binds `127.0.0.1` (default `4318`; optional `PORT` changes it), never all interfaces.
- **Random startup token:** each start generates a 256-bit token (`randomBytes(32)`, 64 hex chars), printed in the local login link. The token is exchanged for an `HttpOnly; SameSite=Strict` cookie and checked with a constant-time comparison. There is no default or shared token.
- **No-CORS:** no cross-origin access is enabled and no `Access-Control-Allow-Origin` header is emitted. Host and Origin checks reject requests that are not from the local loopback origin.
- **Trash never falls back to `rm`:** cleanup requires a Dry-Run first and moves paths to the OS recycle bin/trash via `trash`. If trashing fails, the batch stops, the ledger records the failure, and there is no fallback to `rm` or permanent deletion.
- **Native titles:** Scanning reads tool indexes. Applying a rename can update WorkBuddy’s sessions table, append to the Codex title index or use Antigravity’s language server or offline annotations and summary database. Native stores remain protected from archive and cleanup.
- **Boundary checks:** paths are confined to allowed roots, symlinks/junctions are rejected, protected items are refused, locks/size/digests are rechecked at execution time, and archive copies are SHA-256 verified with a manifest under `<archive>/.agentbay/manifest.json`.

### Quickstart

Requires Node.js 24+ and npm.

```bash
npm install
npm run build
npm run dev:web
npm run start:mcp
```

- With the built CLI binaries linked locally, run `npx agentbay` for the Web UI or `npx agentbay-mcp` for stdio MCP.
- `npm run dev:web` serves the Web UI, prints the local URL with the startup token, and keeps running.
- `npm run start:mcp` launches the stdio MCP server; configure it in an MCP client from the repository root. Use separate terminals for the Web UI and MCP server.

### Contribute rules in one minute

1. Open one of `rules/antigravity.json`, `rules/codex.json`, or `rules/workbuddy.json`.
2. Add or adjust a rule object that conforms to `rules/schema.json`:

```json
{ "pattern": "cache/**", "riskTier": "safe", "category": "cache", "description": "Rebuildable runtime caches." }
```

3. Keep roots and patterns portable (`~/...` roots only; paths relative to the tool root). `*` stays within one segment, `**` crosses directories, and unmatched paths default to `confirm`. Precedence is `protected` > `confirm` > `history` > `safe`.
4. Run:

```bash
npm run build && npm run typecheck && npm test
```

Open a pull request with the rationale and any regression test updates. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full guide.

### License

Apache-2.0. See [LICENSE](LICENSE).

## 中文

### 为什么需要 AgentBay

- **磁盘空间悄悄膨胀：** 缓存、日志和临时文件与会话、计划、附件、生成产物混在一起。
- **手工清理风险高：** 活跃锁、正在使用的 SQLite 状态、凭证和记忆文件与可丢弃文件混放，盲目执行 `rm -rf` 可能损坏会话甚至账号。
- **工具之间相互割裂：** Antigravity、Codex、WorkBuddy 的根目录、目录布局和锁机制各不相同，缺少统一的项目与磁盘占用视图。
- **成果容易误删、操作无迹可查：** 有价值产物容易被清理，手工操作也没有留下归档位置或清理记录。

AgentBay 提供一个仅本机可访问的 Web 整理台和 stdio MCP 接口：按 JSON 规则给文件分级、按项目聚合会话、统计可回收空间；对选定产物执行带 SHA-256 校验和清单的归档；清理前先生成 Dry-Run，再只移入系统回收站；所有操作与归档索引都记入 `~/.agentbay/agentbay.sqlite`。

一键生成包含结论、待办和归档路径的 Markdown 续聊包。批量改名使用本地模板 `{MMDD}|{type}|{topic}`，可从会话元数据、用户消息或文档标题离线提取主题。预览会标明哪些名称将同步到原工具，哪些仅保存为本机别名。

在「按项目看」添加本地目录。每个目录最多扫描 6 层、5,000 个文件，跳过隐藏项及常见依赖、构建目录。默认只展示文档，可切换到「全部类型」混选。归档弹窗默认勾选校验后回收原件，API 仅在显式传入 `trashSourceAfterVerify: true` 时启用。只有本次新复制、逐份校验通过且未锁定的单文件才会回收。目录组、去重、冲突跳过和复制失败的原件均保留。

### 三工具能力矩阵

| 能力 | Antigravity | Codex | WorkBuddy |
| --- | --- | --- | --- |
| 扫描根目录 | `~/.gemini/antigravity` | `~/.codex` | `~/.workbuddy` |
| 项目与会话 | 从元数据/目录布局推断，支持标题搜索 | 同上 | 同上 |
| 活跃状态锁 | `presence/*.lock`；presence/state 信号会阻止清理 | `thread-writer-locks/*`、`project-metadata-locks/*` | `workbuddy.db-wal`/`-shm`；最近的 session/workspace/file-history 写入会被保护 |
| `safe`（可移入回收站） | `cache/**`、`log/**`、`crashes/**` | `cache/**`、`tmp/**`、`.tmp/**`、孤立临时备份碎片 | 缓存、日志、临时文件、trace、诊断、快照、上传临时区、usage 归档 |
| `confirm`（须显式确认） | 默认规则中无 | `backups_state/**`、`*.bak` | `backup/**`、`automation-backups/**`、`skill-backups/**`、`editor-sdk-backup/**`、`*.bak*` |
| `history`（未归档会提示） | `brain/**`、`conversations/**` | `sessions/**`、`archived_sessions/**`、附件、计划、生成图片、可视化 | `sessions/**`、`projects/**`、计划、artifact-index、blobs、file-history、剪贴板图片、workspace 产物 |
| `protected`（永不归档/清理） | daemon、`bin`、`lib`、`mcp`、`builtin`、插件数据、核心状态、安装 ID | `.sandbox-secrets`、agents、skills、plugins、rules、memories、SQLite/全局状态 | auth/security/key blob、运行时、plugins/skills、memory、settings/MCP 配置、在用 `workbuddy.db*`、身份/记忆文档 |

三个适配器都支持锁检测和项目/工作区推断，且都不会重命名工具原生目录内的文件。精确规则以 [`rules/`](rules/) 为准。

#### MCP 三工具

MCP 服务仅使用 stdio，恰好暴露以下三个工具：

| MCP 工具 | 输入 | 作用 |
| --- | --- | --- |
| `list_project_archives` | 可选 `projectId` | 列出已授权项目 ID，或某个项目的归档清单条目 |
| `lookup_archived_file` | `projectId`、`query` | 仅在单个项目内查找原始路径或归档路径 |
| `rebuild_archive_index` | 非空 `manifestDirs[]` | 从显式提供的清单目录重建 AgentBay 自己的归档索引 |

### 安全保证

- **仅绑定 `127.0.0.1`：** Web 服务绑定 `127.0.0.1`（默认端口 `4318`，可用 `PORT` 修改），不会监听所有网卡。
- **随机启动令牌：** 每次启动生成 256 位令牌（`randomBytes(32)`，64 位十六进制），仅打印在本地登录链接中。令牌会换成 `HttpOnly; SameSite=Strict` Cookie，并使用常量时间比较；不存在默认或共享令牌。
- **不启用 CORS（no-CORS）：** 不启用跨源访问，不输出 `Access-Control-Allow-Origin`；Host 与 Origin 校验会拒绝非本机回环来源的请求。
- **只进回收站，绝不回退到 `rm`（trash never falls back to `rm`）：** 清理必须先生成 Dry-Run，再通过 `trash` 移入系统回收站。移入失败会中止整批操作并写入失败账本，绝不回退到 `rm` 或永久删除。
- **原生标题同步**　扫描时只读工具索引。确认改名后可更新 WorkBuddy 会话表、追加 Codex 标题索引，或通过 Antigravity 语言服务器、离线注解和摘要库同步标题。工具索引和数据库仍受归档与清理保护。
- **边界校验：** 路径限制在允许根目录内，拒绝符号链接/junction，拒绝受保护项，执行时重新校验锁、大小与摘要；归档副本通过 SHA-256 校验，并在 `<archive>/.agentbay/manifest.json` 维护清单。

### 快速开始

需要 Node.js 24+ 与 npm。

```bash
npm install
npm run build
npm run dev:web
npm run start:mcp
```

- 构建并在本机链接命令后，可用 `npx agentbay` 启动 Web 整理台，或用 `npx agentbay-mcp` 启动 stdio MCP 服务。
- `npm run dev:web` 启动 Web 整理台并打印带启动令牌的本地地址，进程持续运行。
- `npm run start:mcp` 启动 stdio MCP 服务，请在仓库根目录下由 MCP 客户端配置启动；Web 与 MCP 请使用不同终端。

### 一分钟贡献规则

1. 打开 `rules/antigravity.json`、`rules/codex.json` 或 `rules/workbuddy.json`。
2. 按 `rules/schema.json` 新增或调整规则对象：

```json
{ "pattern": "cache/**", "riskTier": "safe", "category": "cache", "description": "可重建的运行时缓存。" }
```

3. 根目录与匹配模式保持可移植（根路径只用 `~/...`，规则路径相对工具根目录）。`*` 只匹配单个路径段，`**` 可跨目录，未匹配路径默认归为 `confirm`。优先级为 `protected` > `confirm` > `history` > `safe`。
4. 运行：

```bash
npm run build && npm run typecheck && npm test
```

提交 PR 时说明分级理由，并在行为变化时补充回归测试。完整说明见 [CONTRIBUTING.md](CONTRIBUTING.md)。

### 许可证

Apache-2.0，详见 [LICENSE](LICENSE)。
