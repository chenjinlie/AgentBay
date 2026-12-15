# Security Policy

[English](#english) · [中文](#中文)

## English

### Supported versions

AgentBay is developed on the `main` branch. Security fixes are applied to the latest commit only; older snapshots and forks are not separately maintained.

### Threat model

AgentBay runs locally and handles files inside AI tool storage roots (`~/.gemini/antigravity`, `~/.codex`, `~/.workbuddy`). The main risks it defends against are:

1. **Network exposure of the local dashboard.** The Web server binds `127.0.0.1` only (default port `4318`; `PORT` may change the port), never `0.0.0.0` or another interface. It is not reachable from the LAN.
2. **Unauthorized or cross-site requests.** Each launch generates a fresh random 256-bit token (`randomBytes(32)`, 64 hex chars) that is printed only in the local login link. The token is exchanged for an `HttpOnly; SameSite=Strict` cookie and verified with a constant-time comparison. There is no default or shared token. Cross-origin requests are rejected: no CORS headers are emitted, no `Access-Control-Allow-Origin` is set, and strict `Host`/`Origin` checks only accept the local loopback origin.
3. **Filesystem boundary escapes.** Every operation is confined to configured roots. Symbolic links and NTFS junctions are rejected, protected items are refused, and locks, file sizes, and digests are re-checked at execution time. Archive copies are verified with SHA-256 and recorded in a manifest at `<archive>/.agentbay/manifest.json`.
4. **Destructive cleanup.** Cleanup requires a Dry-Run first, then moves paths to the OS recycle bin/trash via `trash`. **Trash never falls back to `rm`:** if trashing fails, the batch stops, the failure is written to the ledger, and nothing is permanently deleted.
5. **Native title updates.** Scanning reads tool databases in read-only mode. Applying a rename can write the WorkBuddy custom title and timestamp, append a Codex title record or update Antigravity through its language server or local annotations and summary database. These stores remain protected from archive and cleanup. Registered project folders are separate from tool roots. Removing a registration leaves files intact.
6. **Web UI injection.** The UI uses zero `innerHTML` assignments and renders data through safe DOM APIs, backed by a strict Content Security Policy (CSP) that blocks inline and third-party script execution.
7. **MCP surface.** The MCP server is stdio-only and exposes exactly three tools (`list_project_archives`, `lookup_archived_file`, `rebuild_archive_index`), with project-scoped lookups and explicit manifest directories.

### Reporting a vulnerability

Please **do not** open a public issue for security problems.

Use GitHub **Private Vulnerability Reporting** for this repository:

1. Open the repository's **Security** tab.
2. Click **Report a vulnerability** (Private Vulnerability Reporting).
3. Include affected version/commit, reproduction steps, impact, and any proof-of-concept details.

If Private Vulnerability Reporting is unavailable, contact the maintainers privately via the repository owner's GitHub profile before disclosing anything publicly.

We aim to acknowledge reports within a few days, investigate, and coordinate a fix and disclosure timeline with the reporter.

## 中文

### 支持的版本

AgentBay 在 `main` 分支上持续开发，安全修复只应用于最新提交；历史快照与 fork 不单独维护。

### 威胁模型

AgentBay 在本地运行，处理 AI 工具存储根目录（`~/.gemini/antigravity`、`~/.codex`、`~/.workbuddy`）内的文件。它主要防御以下风险：

1. **本地看板网络暴露。** Web 服务仅绑定 `127.0.0.1`（默认端口 `4318`，可通过 `PORT` 修改），绝不监听 `0.0.0.0` 或其他网卡，局域网无法访问。
2. **未授权或跨站请求。** 每次启动生成全新的随机 256 位令牌（`randomBytes(32)`，64 位十六进制），只打印在本地登录链接中。令牌会换取 `HttpOnly; SameSite=Strict` Cookie，并使用常量时间比较校验；不存在默认或共享令牌。跨源请求会被拒绝：不输出 CORS 响应头，不设置 `Access-Control-Allow-Origin`，并通过严格的 `Host`/`Origin` 校验只接受本机回环来源。
3. **文件系统边界逃逸。** 所有操作都限制在配置的根目录内；拒绝符号链接与 NTFS junction，拒绝受保护项，并在执行时重新校验锁、文件大小与摘要。归档副本通过 SHA-256 校验，并记录在 `<archive>/.agentbay/manifest.json` 清单中。
4. **破坏性清理。** 清理必须先生成 Dry-Run，再通过 `trash` 移入系统回收站。**绝不回退到 `rm`：** 移入回收站失败时会中止整批操作并把失败写入账本，不会永久删除任何文件。
5. **原生标题同步。** 扫描以只读模式打开工具数据库。应用改名时可更新 WorkBuddy 自定义标题和时间戳、追加 Codex 标题记录，或通过 Antigravity 语言服务器或本地注解及摘要库更新标题。这些存储仍受归档与清理保护。注册的项目目录与工具根目录分开，移除注册会保留原文件。
6. **Web UI 注入。** UI 全程不使用 `innerHTML`（zero `innerHTML`），通过安全的 DOM API 渲染数据，并配合严格的 Content Security Policy（CSP）阻止内联脚本和第三方脚本执行。
7. **MCP 攻击面。** MCP 服务仅使用 stdio，恰好暴露三个工具（`list_project_archives`、`lookup_archived_file`、`rebuild_archive_index`），查询限定在单个项目内，重建索引只接受显式提供的清单目录。

### 报告漏洞

发现安全问题请**不要**公开提交 Issue。

请使用本仓库的 GitHub **Private Vulnerability Reporting（私密漏洞报告）**：

1. 打开仓库的 **Security** 标签页。
2. 点击 **Report a vulnerability**（私密漏洞报告）。
3. 说明受影响的版本/提交、复现步骤、影响范围以及必要的验证细节。

如果 Private Vulnerability Reporting 不可用，请先通过仓库所有者的 GitHub 主页私下联系维护者，再进行任何公开披露。

我们会尽量在数日内确认报告，开展调查，并与报告者协调修复与披露时间。
