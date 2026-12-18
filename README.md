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

AgentBay gives you one loopback-only Web dashboard and a stdio MCP interface. It works fully offline without requiring any model configuration (external AI calls only run when explicitly requested). You can review legacy and newly discovered items together in a unified **Organize** pass, preview `{MMDD}|{type}|{topic}` batch titles, archive categorized project deliverables with SHA-256 verification and latest-version review, export **standalone UTF-8 Markdown transcripts** readable directly from Explorer after closing AgentBay, inspect per-disk storage and duplicate files (requiring an explicit keeper copy), enforce unified privacy exclusions across scan, cache, export, AI preview, and MCP (failing closed if policy config is corrupted), and dry-run OS recycle-bin cleanup with pre-execution rechecks tracked in `~/.agentbay/agentbay.sqlite`.

Generate a Markdown handoff with decisions, next steps, and archive paths. Offline title suggestions use conversation metadata, user messages or document headings, and the preview indicates which tools will receive native titles versus local aliases.

Add local project folders in the project view. Each scan visits up to 5,000 files per folder, skipping hidden files and common dependency and build directories. The initial view shows documents; switch to all types for mixed selections. The archive dialog keeps originals by default. Project-wide archiving always copies without stubs and can optionally produce a downloadable AI assessment. The web task center queues verified copies and offers batch or per-file undo. Optional staging retains originals beside the source for seven days before recycling. The legacy synchronous API keeps originals unless you set `trashSourceAfterVerify: true`. Only newly copied, individually verified, unlocked files qualify. Groups, duplicates, conflicts and failed copies keep their originals.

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
- **Native titles:** Scanning reads tool indexes. Applying a rename can update WorkBuddy’s sessions table, update the Codex threads database and JSONL index, or use Antigravity’s language server (keep modern Antigravity running, older formats support offline annotations). Native stores remain protected from archive and cleanup.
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

### Release scope

[Phase 1](docs/phase-1.md) focuses on finding, organizing, safely cleaning up, and handing off work across Antigravity, Codex, and WorkBuddy (Windows-first). Unverified native conversation deletion remains **disabled by default (HTTP 403)** in production builds until per-client verification is completed, and cleanup never falls back to permanent deletion. Choosing another drive for new archive copies does not move existing archives or redirect live agent folders; relocation is deferred, so keep originals if clients still need old paths.

### License

Apache-2.0. See [LICENSE](LICENSE).

## 中文

### 为什么需要 AgentBay

- **磁盘空间悄悄膨胀：** 缓存、日志和临时文件与会话、计划、附件、生成产物混在一起。
- **手工清理风险高：** 活跃锁、正在使用的 SQLite 状态、凭证和记忆文件与可丢弃文件混放，盲目执行 `rm -rf` 可能损坏会话甚至账号。
- **工具之间相互割裂：** Antigravity、Codex、WorkBuddy 的根目录、目录布局和锁机制各不相同，缺少统一的项目与磁盘占用视图。
- **成果容易误删、操作无迹可查：** 有价值产物容易被清理，手工操作也没有留下归档位置或清理记录。

AgentBay 提供一个仅本机回环可访问的 Web 整理台与 stdio MCP 接口，无需任何模型配置即可离线完成全部基础流程（仅在用户主动确认时才调用外部 AI）。你可以在同一页面集中查看遗留与新增待办、通过「集中整理」批量预览 `{MMDD}|{type}|{topic}` 改名、按类型执行带 SHA-256 校验与最新有效版本核对的项目归档、导出关闭应用后也能直接在资源管理器阅读的**独立 UTF-8 Markdown 对话档案**、按磁盘与工具查看占用及重复文件（必须显式指定保留对象，绝不回收最后一个有效副本）、在扫描/缓存/导出/AI 预览/MCP 中统一执行隐私排除（配置损坏时 fail-closed），并在清理前生成 Dry-Run、执行前逐项重查后仅移入系统回收站，全部操作记入 `~/.agentbay/agentbay.sqlite`。

同时支持一键生成包含结论、待办和归档路径的 Markdown 续聊包；本地模板可从会话元数据、用户消息或文档标题离线提取主题，并在预览中明确标注哪些名称将同步到原工具、哪些仅保存为本机别名。

### 项目产出汇总

在「按项目看」选择具体项目，点击「汇总项目产出」。范围为已扫描、已关联该项目的全部分页，不受列表搜索、类型筛选影响。项目目录里的普通文档、输入附件和归属多个项目的产出留给你确认。代码与工程文件单列。受保护项、正在使用的文件、内部记录和目录组不参与。来源判断依赖工具索引及目录，无法证明文件最早由谁创建。

核对选择，填写项目归档文件夹，点击「确认复制」。目标应在允许的归档范围内且位于扫描源目录外。文件按名称平铺，重名保留版本，重复内容按已有归档规则处理。保留原件，不写跳转说明。这个入口独立于下方的普通归档操作。

### 可选模型建议

在左下角打开「系统设置」，选择服务商或自定义兼容地址，填写 API 密钥，点击「获取模型列表」。服务不提供列表时可直接输入模型 ID。对话命名与归档分析使用同一服务，归档分析模型留空时沿用对话命名模型。「测试连接」用固定示例分别测试不同的模型，可能产生费用。点击「保存配置」后立即生效。

本机配置保存在 `~/.agentbay/ai-settings.json`。地址和模型名可读，密钥用 Windows 当前用户 DPAPI 加密。相同地址下留空保留已有密钥，勾选「清除密钥」并保存即可移除。切换地址时不会把原密钥传给其他服务。请勿将密钥写进地址。保存本机配置前仍支持下列环境变量。非 Windows 系统如需密钥，请用环境变量。

兼容服务的基础地址包含版本路径，获取模型时追加 `/models`，调用模型时追加 `/chat/completions`。

| 变量 | 配置方式 |
| --- | --- |
| `AGENTBAY_AI_BASE_URL` | 服务基础地址，含版本路径。远程仅允许 HTTPS，本机示例为 `http://127.0.0.1:11434/v1` |
| `AGENTBAY_AI_MODEL` | 服务中可用的模型名 |
| `AGENTBAY_AI_API_KEY` | 按服务要求设置，勿写入仓库 |

在批量改名预览勾选对话，点击「AI 阅读回答拟标题」。每条最多抽取最近 3 条可识别的助手回答，共 2000 字符。无可读回答或调用失败时保留原预览。核对后点击「应用改名」。


### 普通归档与扫描目录

在「按项目看」选择项目，点击「归档项目资料」。默认跨页选中新增或更新文档，代码、媒体和其他文件按需选择。「汇总项目产出」默认仅选来源明确的新文档或更新文档。只复制、校验并保留原件，同名不同内容保留版本。可以指定项目内独立子目录或其他数据盘上的普通文件夹，扫描时排除归档目录。工具记录、受保护文件和锁定项不进入全量归档。

两个入口的「AI 分析」独立于勾选，默认覆盖待归档文档，可另选非文档元数据或全部待归档资料。使用系统设置中的归档模型，确认后按每批最多 20 份发送文件名、来源线索、大小、修改时间和部分文本（TXT、MD、Markdown、CSV 最多 750 字）。Office、PDF 等仅使用元数据。来源、时效与用途仅供参考。点击「采用文档建议」才会应用建议归档和暂缓项。清理候选需人工复核，不会自动删除。归档前可下载 Markdown 留存，关闭弹窗不会自动保存分析结果。

### 对话整理与独立封档

通过「对话」或「集中整理」按项目与日期浏览会话，支持导出独立 UTF-8 Markdown 对话档案（按原顺序保留可读提问与回答，新增或追加内容自动增量更新，仅改名时同步关联不重复建档，手改、解析截断或后续新活跃时保护原档不被静默覆盖）。同时保留 SQLite gzip 压缩问答留存，便于检索查看，但不包含附件、工具日志、隐藏推理与执行环境，无法还原原工具会话，也不会释放原工具空间。AI 建议仅在用户主动发起时分析最近公开回答片段，绝不会自动勾选删除。

为保障安全，**生产版默认关闭未验证的原生对话删除入口（后端返回 403 且前端入口禁用）**，在逐客户端版本完成安全准入验证前不会执行原生会话删除，也绝不降级为永久删除。

### 后台归档与撤销

网页提交任务后即可继续浏览，关闭网页不影响运行中的本地服务。左侧「任务中心」可查看文件明细、暂停、继续、取消后续处理和重试。任务按提交顺序处理，同一批次最多四路并发复制，同名文件顺序处理。暂停和取消在当前批次结束后生效。服务重启后未完成的复制任务暂停，完成扫描后可继续，已提交的单文件记录不会再次移动。

默认保留原件。普通归档可选同盘暂存，校验通过后把原件移到原目录下的 `.agentbay-stage/<任务编号>/`。暂存仍占用磁盘，文件系统需要支持硬链接。不支持时保留原件并提示。服务启动及运行期间每小时检查一次，满七天后重新核对副本和暂存文件，再批量送入系统回收站。关闭服务期间不执行到期处理。

任务中心可撤销新任务的整个批次或在明细中撤销单个文件。先恢复暂存原件，再移除本次新建且未修改的副本。遇到重名、文件被修改或无法验证时保留冲突文件。共用副本、原先存在的文件、目录组和搬家纸条不会被自动删除。已过期回收的原件请从系统回收站恢复。旧版归档记录不支持任务撤销。

在「按项目看」添加本地目录。每个目录递归扫描最多 5,000 个文件，跳过隐藏项及常见依赖、构建目录。默认只展示文档，可切换到「全部类型」混选。归档弹窗默认保留原件。旧同步接口仅在显式传入 `trashSourceAfterVerify: true` 时启用。只有本次新复制、逐份校验通过且未锁定的单文件才会回收。目录组、去重、冲突跳过和复制失败的原件均保留。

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
- **原生标题同步**　扫描时只读工具索引。确认改名后可更新 WorkBuddy 会话表、同步 Codex 会话数据库与 JSONL 标题索引。新版 Antigravity 请先打开客户端，AgentBay 在 Windows 上自动连接本机服务并回读摘要确认。旧版格式保留离线注解同步。工具索引和数据库仍受归档与清理保护。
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

### 一期开源范围

[一期需求与验收](docs/phase-1.md)聚焦查找成果、集中整理、独立对话封档、安全清理和跨工具续聊（Windows 优先）。未验证的原生对话删除在生产版继续默认关闭，清理操作绝不回退为永久删除。新归档可以另选磁盘；历史归档换盘与原工具活动目录迁移留待后续迭代，需要原工具按旧路径读写时请保留原件，长期知识管理和深度复盘单独规划。

### 许可证

Apache-2.0，详见 [LICENSE](LICENSE)。
