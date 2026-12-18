# AgentBay Architecture / 架构说明

AgentBay is a local Node.js 24+ workspace organizer for Antigravity, Codex, and WorkBuddy. It combines a loopback Web dashboard, a stdio MCP server, and a shared core library.  
AgentBay 是面向 Antigravity、Codex 与 WorkBuddy 的本地 Node.js 24+ 工作区整理器，由仅本机可访问的 Web 整理台、stdio MCP 服务和共享核心库组成。

## 1. 三包 Monorepo / Three-Package Monorepo

The repository is an npm-workspaces monorepo (`packages/*`). Web and MCP depend on `@agentbay/core`; domain and file-system logic live in core, while the other packages provide transports and orchestration.  
仓库使用 npm workspaces（`packages/*`）。Web 与 MCP 依赖 `@agentbay/core`；领域与文件系统逻辑集中在 core，其余包负责传输与编排。

| Package | 中文职责 | English role |
| --- | --- | --- |
| `@agentbay/core` | 提供规则加载与路径分级、三工具适配器（Antigravity、Codex、WorkBuddy）、扫描注册表、归档与清单、SQLite 账本、搜索、Dry-Run 与回收站清理。默认账本为 `~/.agentbay/agentbay.sqlite`。 | Owns rule loading and path classification, the three tool adapters (Antigravity, Codex, WorkBuddy), the scan registry, archiving and manifests, the SQLite ledger, search, Dry-Run, and trash cleanup. The default ledger is `~/.agentbay/agentbay.sqlite`. |
| `@agentbay/web` | Fastify Web 整理台和 JSON API；仅绑定 `127.0.0.1`（默认端口 4318），启动时生成随机令牌，经登录链接换取 `HttpOnly; SameSite=Strict` Cookie，不启用 CORS。维护一次扫描快照，并调用 core 执行扫描、归档、Dry-Run/清理和查询。 | Fastify dashboard and JSON API; binds only `127.0.0.1` (default port 4318), generates a random startup token exchanged for an `HttpOnly; SameSite=Strict` cookie, and enables no CORS. It holds one scan snapshot and calls core for scanning, archiving, Dry-Run/cleanup, and queries. |
| `@agentbay/mcp` | 仅使用 stdio 的 MCP 服务，恰好暴露三个工具；它复用 `AgentBayLedger`，只提供项目归档查询与显式清单索引重建，不暴露扫描、归档或清理能力。 | Stdio-only MCP server exposing exactly three tools; it reuses `AgentBayLedger` for project-scoped archive queries and explicit manifest index rebuilds, and exposes no scan, archive, or cleanup action. |

Shared boundary / 共同边界: archive operations only copy and verify, cleanup only goes through Dry-Run plus the OS recycle bin/trash, and the only SQLite database AgentBay writes is its own ledger.  
归档只复制并校验，清理必须先 Dry-Run 再移入系统回收站/垃圾箱，AgentBay 只写入自己的 SQLite 账本。

## 2. 不透明 `itemId` 扫描注册表 / Opaque `itemId` Scan Registry

**中文**

- **不透明标识：** `scanAllTools` 为每轮扫描创建新的 `ScanRegistry`。适配器把文件或目录组注册为 `ScanItem`，由其生成 `randomUUID()` 作为 `itemId`；`itemId` 不编码路径、哈希或项目，不能由客户端推导。
- **只按 ID 解析：** Web 的归档、Dry-Run 和清理请求只接收 `itemIds`，通过 `snapshot.registry.getById(id)` 解析为受信 `ScanItem`。未知或过期 ID 会被拒绝，接口不接受任意路径作为操作目标。
- **注册内容：** `ScanRegistry` 是内存 `Map`，保存 `ScanItem` 和可选的运行时 `check` 闭包；提供 `register`、`getById`、`listAll`、`clear`、`isLocked`。对目录组，闭包可重新计算目录指纹、大小和文件数并检查锁状态；缺少 `check` 的目录组按锁定处理。
- **快照生命周期：** `itemId` 只在当前扫描快照内有效，不持久化到 SQLite；重新扫描或进程重启后旧 ID 失效。Web 在成功清理后刷新快照，避免继续使用陈旧 ID。
- **执行前复核：** 清理会再次校验允许根目录、拒绝符号链接/junction、核对文件类型与大小（目录组还核对文件数量）并调用注册表的锁/指纹检查。归档则重新校验路径边界、拒绝受保护条目，并重新计算源文件摘要。
- **项目范围：** 每个 `ScanItem` 携带 `projectIds`；无法归属时记为 `unclaimed`。归档请求中的条目必须属于请求的 `projectId` 或为 `unclaimed`，防止跨项目选取。

**English**

- **Opaque identity:** Each `scanAllTools` run creates a new `ScanRegistry`. Adapters register a file or directory group as a `ScanItem`, and the registry assigns a `randomUUID()` as `itemId`; the ID encodes no path, hash, or project and cannot be derived by a client.
- **ID-only resolution:** Web archive, Dry-Run, and cleanup requests accept `itemIds` and resolve them through `snapshot.registry.getById(id)` to trusted `ScanItem` objects. Unknown or stale IDs are rejected; no API accepts an arbitrary path as an operation target.
- **Registry contents:** `ScanRegistry` is an in-memory `Map` holding `ScanItem` plus an optional runtime `check` closure, with `register`, `getById`, `listAll`, `clear`, and `isLocked`. For a directory group, the closure can recompute the directory fingerprint, size, and file count and check locks; a directory group without a `check` is treated as locked.
- **Snapshot lifetime:** An `itemId` is valid only for the current scan snapshot and is not persisted in SQLite; rescanning or restarting invalidates old IDs. Web refreshes the snapshot after a successful cleanup so stale IDs are not reused.
- **Execution rechecks:** Cleanup rechecks allowed roots, rejects symlinks/junctions, verifies file type and size (and file count for directory groups), and calls the registry lock/fingerprint check. Archiving rechecks path boundaries, refuses protected items, and recomputes source digests.
- **Project scope:** Every `ScanItem` carries `projectIds`; unmapped items use `unclaimed`. Archive items must belong to the requested `projectId` or be `unclaimed`, preventing cross-project selection.

## 3. 复制 + SHA-256 归档流水线与双清单 / Copy + SHA-256 Archive Pipeline & Dual Manifests

Project material collection retains originals. A separate, optional post-verification step in ordinary archive jobs can stage eligible originals for recycling.<br>
项目资料汇总保留原件。普通归档可另选校验后暂存并回收符合条件的原件，此时旧路径可能失效。

**中文**

1. **请求与边界：** 校验非空 `projectId`、冲突策略（`version` 或 `skip`）和安全归档目录。归档目录必须位于允许的归档根目录下、不能位于源工具根目录内，也不能是受保护的工具数据目录或文件系统根；路径组件不得为符号链接/junction。通过注册表解析并去重 `itemIds`，拒绝受保护条目和项目不匹配的条目。
2. **展开与记账：** 为每个条目写入 `pending` 账本记录；单文件直接处理，目录组递归枚举普通文件。枚举期间校验允许根目录、拒绝链接、要求源类型未变化，并跳过带 AgentBay 标记的 `.archived.md` 重定向存根，避免重复归档。
3. **源摘要与去重：** 流式计算源文件 SHA-256。先按 `(projectId, 源路径)` 查询账本中的最近归档记录，再查清单中同源路径、同摘要的条目；若既有归档路径仍在目标目录且摘要一致，则复用该路径并记为去重跳过。
4. **冲突策略：** 目标名已被不同内容占用时，`version`（Web 默认）生成从 `name.v2.<sha8><ext>` 起始的版本名；`skip` 则记录 `skipped` / `Name conflict` 并跳过。
5. **排他复制与校验：** 使用 `open(target, 'wx', 0o600)` 排他创建目标，流式复制后重新计算目标 SHA-256，要求与源摘要一致。失败时只删除本次操作创建的目标文件；源文件始终保留。
6. **双清单：**
   - **归档侧机读清单：** `<archive>/.agentbay/manifest.json`，结构为 `version: 1`、一个 `projectId`、`updatedAt` 和 `entries[]`。条目包含 `originalPath`、`archivedPath`、`sha256`、`archivedAt`、`toolId`、可选 `sessionId` 和 `projectId`。一个归档目录只允许一个项目，项目不一致会报 `Different archive project`；位于家目录下的路径写为可移植的 `~/` 形式，清单以临时文件加原子重命名写入（权限 `0600`）。
   - **源侧人工可读存根：** 源文件旁生成 `<source>.archived.md`（命名冲突时使用 `.1.archived.md` 等后缀），以 `<!-- AgentBay archive -->` 开头，包含项目 ID、原路径、归档路径、归档时间和 SHA-256。默认在 `writeRedirectStub !== false` 时创建，权限 `0600`；扫描器和归档器识别该标记并跳过存根。
7. **完成与通知：** 逐文件记录 `completed`、`skipped` 或 `failed`，单文件失败不会中止其余条目。结果返回计数、清单路径、存根路径和交接通知文本；通知明确说明“源文件已保留”。

**English**

1. **Request and boundaries:** Validate a non-empty `projectId`, conflict policy (`version` or `skip`), and a safe archive target. The target must be under an allowed archive root, outside source tool roots, not protected tool state or a filesystem root, and free of symlink/junction components. Resolve and deduplicate `itemIds` through the registry; reject protected items and project mismatches.
2. **Expansion and accounting:** Write a `pending` ledger row per item. Handle a single file directly or recursively enumerate regular files in a directory group, checking allowed roots, rejecting links, requiring unchanged source type, and skipping AgentBay `.archived.md` redirect stubs to avoid re-archiving.
3. **Source digest and dedupe:** Compute the source SHA-256 as a stream. Look up the latest ledger archive for `(projectId, source path)` and matching manifest entries for the same source path and digest; if the previous archived path is in this target directory and still has the same digest, reuse it and count the item as a deduped skip.
4. **Conflict policy:** When the target name holds different content, `version` (Web default) creates version names starting at `name.v2.<sha8><ext>`; `skip` records `skipped` / `Name conflict`.
5. **Exclusive copy and verification:** Create the target with `open(target, 'wx', 0o600)`, stream the copy, then recompute the target SHA-256 and require equality with the source digest. On failure, unlink only the target created by this operation; the copy step leaves the source unchanged.
6. **Dual manifests:**
   - **Archive-side machine manifest:** `<archive>/.agentbay/manifest.json` contains `version: 1`, one `projectId`, `updatedAt`, and `entries[]` with `originalPath`, `archivedPath`, `sha256`, `archivedAt`, `toolId`, optional `sessionId`, and `projectId`. One archive directory belongs to one project; a mismatch raises `Different archive project`. Paths are made portable relative to `~/` when under the home directory, and the manifest is written via a temporary file plus atomic rename with mode `0600`.
   - **Source-side human stub:** `<source>.archived.md` (or a `.1.archived.md`-style suffix on name collision) sits next to the original, starts with `<!-- AgentBay archive -->`, and records the project ID, portable original/archive paths, archive time, and SHA-256. It is created by default when `writeRedirectStub !== false` with mode `0600`; scanners and the archiver recognize the marker and skip stubs.
7. **Completion and notice:** Record per-file `completed`, `skipped`, or `failed`; one failed file does not abort the rest. The result returns counts, manifest and stub paths, entries, and a handoff notice stating that source files remain in place.

## 4. SQLite 操作账本 / SQLite Operation Ledger

`AgentBayLedger` uses Node's built-in `node:sqlite` (`DatabaseSync`) at `~/.agentbay/agentbay.sqlite` by default and creates the parent directory as needed. It is AgentBay's own database; native rename and deletion operations can separately change client data after confirmation.<br>
`AgentBayLedger` 使用 Node 内置的 `node:sqlite`（`DatabaseSync`），默认数据库为 `~/.agentbay/agentbay.sqlite`，并按需创建父目录。账本只属于 AgentBay。用户另行确认的原生改名与删除操作可以改变原客户端数据。

| Table | 关键字段与索引 / Key fields and indexes | 用途 / Purpose |
| --- | --- | --- |
| `projects` | `project_id` 主键、`name`、`workspace_path`、`archive_target_dir`、`updated_at` | 项目名称、工作区与归档目录映射；`upsertProject` 以 `ON CONFLICT` 更新。 / Project name, workspace, and archive-target mapping, updated via `upsertProject`. |
| `archive_manifests` | `project_id`、`tool_id`、`session_id`、`original_path`、`archived_path`、`sha256`、`archived_at`；按项目、工具+源路径、项目+源路径+时间建索引 | 从归档清单建立的持久化归档索引，供查询、去重和 MCP 使用。 / Persistent archive index built from manifests for lookup, dedupe, and MCP queries. |
| `operation_ledger` | `id` 主键、`op_type`、`item_id`、`source_path`、`target_path`、`sha256`、`status`、`error`、`created_at` | 逐操作审计轨迹。当前流水线写入 `archive_copy` 与 `trash_clean`；类型还允许 `rename`。 / Per-operation audit trail; current pipelines emit `archive_copy` and `trash_clean`, while the type also allows `rename`. |

- `operation_ledger` 的状态为 `pending`、`completed`、`failed` 或 `skipped`。更新使用 `INSERT ... ON CONFLICT(id) DO UPDATE ... WHERE status = 'pending'`，因此终态记录不可被改写；`getPendingOrFailedLedger` 返回未解决项，`listLedgerEntries(limit)` 返回最近记录。  
  `operation_ledger` uses `pending`, `completed`, `failed`, or `skipped`. Updates use `INSERT ... ON CONFLICT(id) DO UPDATE ... WHERE status = 'pending'`, so terminal rows are immutable; `getPendingOrFailedLedger` returns unresolved rows and `listLedgerEntries(limit)` returns recent rows.
- `archive_manifests` 通过 `INSERT ... WHERE NOT EXISTS` 对 `(project_id, original_path, archived_path, sha256)` 去重。`rebuildArchiveIndexFromManifests` 在 `BEGIN IMMEDIATE` 事务中批量插入，异常时回滚。  
  `archive_manifests` deduplicates `(project_id, original_path, archived_path, sha256)` using `INSERT ... WHERE NOT EXISTS`. `rebuildArchiveIndexFromManifests` inserts in a `BEGIN IMMEDIATE` transaction and rolls back on error.
- 归档同时写归档清单、源侧存根、`archive_manifests` 索引与 `operation_ledger` 记录；清理先生成绑定 `planId` 的 Dry-Run 计划，再移入系统回收站/垃圾箱，失败时记录失败并中止，不回退到 `rm` 或永久删除。  
  Archiving writes the archive manifest, source stub, `archive_manifests` index, and `operation_ledger` row. Cleanup first creates a `planId`-bound Dry-Run plan, then moves items to the OS recycle bin/trash; a failure is recorded and aborts the batch with no `rm` or permanent-delete fallback.

## 5. 按项目严格隔离的 MCP 查询 / Strict Project-Scoped MCP Lookup

The MCP server reads the persisted ledger, not the live Web scan registry. It exposes exactly three tools over stdio.  
MCP 服务读取持久化账本，而不是 Web 的内存扫描注册表，仅通过 stdio 暴露三个工具。

| Tool | Input | 中文行为 | English behavior |
| --- | --- | --- | --- |
| `list_project_archives` | 可选 `projectId` | 未传时只返回去重后的授权项目 ID 和提示，不泄露路径；传入时只返回该项目清单条目。 | With no `projectId`, returns only distinct authorized project IDs plus a prompt and leaks no paths; with one, returns only that project's entries. |
| `lookup_archived_file` | `projectId`、非空 `query` | 仅在指定项目内按原路径或归档路径子串查找。 | Searches original or archived path substrings only inside the specified project. |
| `rebuild_archive_index` | 非空 `manifestDirs[]` | 从调用方显式给出的归档目录读取清单，去重后在事务中重建本地索引。 | Reads manifests only from explicitly supplied archive directories and rebuilds the local index transactionally with deduplication. |

**中文**

- **强制非空项目：** `projectId` 同时由 Zod 的 `\S` 校验和账本 `requireProject` 校验；缺失或空白直接报错。项目 ID 是查询作用域和授权键，不是路径。
- **SQL 级隔离：** `lookupArchivedFile` 固定使用 `WHERE project_id = ? AND (instr(original_path, ?) > 0 OR instr(archived_path, ?) > 0)`，不会回退到其他项目或 `unclaimed`。查询另一个项目的文件返回空数组；`listProjectArchives` 等价于该项目内空前缀查询。
- **最小化发现：** 无 `projectId` 的列表调用通过 `SELECT DISTINCT project_id FROM archive_manifests` 返回项目 ID，不返回文件名、源路径或归档路径。
- **显式索引重建：** `rebuild_archive_index` 要求 `manifestDirs[]` 非空且每项含非空白字符；清单必须是 v1、含单一有效 `projectId`，每条记录的 `projectId` 必须与清单一致，`archivedPath` 必须限制在对应归档目录内，SHA-256 与工具 ID 也必须通过校验。索引写入在单个事务中完成，不做隐式全盘扫描。
- **无源文件变更入口：** MCP 不提供扫描、归档、移动或清理工具，也不接受 `itemId`；它只通过 `project_id` 过滤后的账本读取数据，或在显式清单目录上重建索引。

**English**

- **Required project:** `projectId` is enforced both by Zod's `\S` check and by the ledger's `requireProject`; missing or blank values fail. The project ID is a scope and authorization key, not a path.
- **SQL-level isolation:** `lookupArchivedFile` always uses `WHERE project_id = ? AND (instr(original_path, ?) > 0 OR instr(archived_path, ?) > 0)`, with no fallback to another project or `unclaimed`. Looking up a file owned by another project returns an empty array; `listProjectArchives` is the same query with an empty prefix for that project.
- **Minimal discovery:** Listing without `projectId` uses `SELECT DISTINCT project_id FROM archive_manifests` and returns no filenames, source paths, or archive paths.
- **Explicit index rebuild:** `rebuild_archive_index` requires a non-empty `manifestDirs[]` whose entries contain non-whitespace characters. A manifest must be v1 with one valid `projectId`; every entry's `projectId` must match the manifest, `archivedPath` must remain inside that archive directory, and SHA-256 and tool ID must validate. Inserts run in one transaction with no implicit whole-disk scan.
- **No source-mutation actions:** MCP exposes no scan, archive, move, or cleanup tool and accepts no `itemId`; it reads only project-filtered ledger rows or rebuilds the index from explicit manifest directories.

## 6. 端到端数据流 / End-to-End Flow

```text
Scan:    rules + adapters -> ScanRegistry (opaque itemId) -> Web snapshot
Archive: itemIds + projectId + targetDir -> copy + SHA-256 verify
         -> <archive>/.agentbay/manifest.json + <source>.archived.md
         -> archive_manifests + operation_ledger
Clean:   itemIds -> Dry-Run plan -> OS trash -> operation_ledger (no rm fallback)
MCP:     stdio -> project-scoped ledger queries / explicit manifest rebuild
```

扫描生成临时 `itemId`，归档形成归档侧清单、源侧存根和账本索引，清理走独立的 Dry-Run 与回收站路径，MCP 只按项目读取持久化结果。  
Scanning yields ephemeral `itemId` values; archiving writes the archive-side manifest, source-side stub, and ledger index; cleanup is a separate Dry-Run and trash path; MCP reads persisted results by project only.
