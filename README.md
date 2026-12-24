# AgentBay

**把分散在 Codex、WorkBuddy 和 Antigravity 里的对话和文件，按项目整理到一起。**

[中文](#中文) · [English](#english) · [贡献指南](CONTRIBUTING.md) · [Apache-2.0](LICENSE)

## 中文

上周，你在 WorkBuddy 里讨论了门店盘点的规则，用 Codex 改了导入程序，又让 Antigravity 写了一份操作说明。今天同事问你，盘点数量为零时到底怎么处理？你记得讨论过，却想不起是哪次对话，也不知道哪一版说明写对了。

用 AgentBay，你可以从「门店盘点」这个项目找起。先翻出当时的问答，再对比两版说明，把确认过的版本存到自己的归档目录。下次换个助手继续改程序，也可以把当时的决定和没做完的事一起带过去。

> [!IMPORTANT]
> **首次扫描前，请先保护自己的记忆文件。** 如果你把助手规则、笔记或长期记忆放在自定义目录，先按下方说明加保护标记。尤其在启用「校验后同盘暂存原件」前，请确认预览中没有其他工具依赖的文件。

### 保护自定义记忆目录

在需要保留的目录内创建空文件 `.agentbay-protect`，然后重新扫描。例如，假设你的笔记已经保存在 `D:\Notes`，请把下面的路径换成自己的目录，在 PowerShell 中执行一次。

```powershell
New-Item -ItemType File -Path 'D:\Notes\.agentbay-protect'
```

该目录和所有下级目录都受保护，包括从更深的子目录开始扫描。移除自建标记并重新扫描可解除自定义保护。请将归档目标设在保护区外。

默认保护路径段 `projects/记忆`、`projects/memory`、`.codex/memories`、`.memory-runtime`、`.agentbay-memory` 和文件名 `AGENTS.md`、`MEMORY.md`、`CLAUDE.md`、`GEMINI.md`。自定义路径需主动标记。保护用于工作区文件扫描、文件归档和回收站清理，旧计划执行时也会复查。它不限制其他程序读取，不会自动恢复已归档文件。请先停止正在进行的操作再调整标记。旧版本需要更新并重启。

### 第一次使用

1. 在 Windows 上安装 [Node.js 24 或更高版本](https://nodejs.org/) 和随附的 npm。下载并解压完整仓库，或用 Git 克隆到本机。
2. 双击仓库根目录的 `Launch-AgentBay.cmd`。首次启动时按提示输入 `y` 并回车，安装项目依赖。构建完成后会自动打开浏览器。使用期间请保留终端窗口。
3. 如果浏览器没有自动打开，复制终端里的本机链接访问。链接含临时登录令牌，请勿分享。
4. 选择允许扫描的工具，排除不想读取的目录，点击「保存范围并扫描」。也可以在「项目管理」点「+ 添加本地项目目录」，直接整理已有文件。

### 对话和文件是怎么归到项目里的？

AgentBay 根据对话记录里的工作目录归集项目，再结合工具记录查找关联文件。几个助手使用同一个工作目录时，你可以在同一个项目里查看它们留下的记录。

项目目录里可能同时有你提供的原始表格和助手生成的报告。仅凭文件位置，无法判断谁创建了它。因此，归档时可以先看「明确产出」，再手动补选需要一起保存的原始资料。

### 从查找资料到继续工作

| 你想做什么 | 在哪里操作 | 操作结果 |
| --- | --- | --- |
| 找到当时的决定 | 在「对话管理」搜索标题，点「阅读问答」或「关联文件」 | 可以回看问答和关联文件。改名后也能用 AgentBay 记录过的原标题搜索 |
| 批量整理对话标题 | 在「对话管理」筛选后点「批量改名」，选择「仅待规范对话」或「全部匹配对话」，再点「生成改名预览」 | 可逐条修改和勾选。确认后查看每条结果，核对原工具是否已更新 |
| 确认哪一版说明可用 | 在项目中点「对比版本」，选两份文件，再点「开始对比」 | 逐行查看新增和删除的内容。支持 512 KiB 以内的 UTF-8 文本和 Markdown 文件（`.txt`、`.md`、`.markdown`） |
| 保存一份项目资料 | 设置项目归档位置，点「归档项目资料」，核对勾选项和目标路径，再确认复制 | 默认保留原件，复制后校验文件内容。同名但内容不同的文件可以分别保留 |
| 看哪些文件归档成功了 | 打开「任务与记录」，查看每一项的结果 | 可以重试失败项，符合条件的归档任务也可以撤销 |
| 换助手继续做 | 在项目中点「组合续聊包」，选择对话和文件版本，补充决定与待办 | 最多选 20 条对话和 100 份文件。检查内容后，复制 Markdown 粘贴到新对话，或下载 JSON 留存 |

续聊包里会列出文件路径。新助手如果无法访问这些路径，你仍需把相关文件提供给它。只想接着一条对话往下聊时，在「对话管理」点「生成续聊包」即可。

### 换助手时，怎么把进度带过去？

**偶尔交接一次**，用「组合续聊包」。你可以先检查内容，再把选中的问答、决定和待办交给下一个助手。

**经常在 Codex 和 WorkBuddy 之间切换**，可以为一个项目启用「项目共享记忆」。例如，在 Codex 里说「请记住月末盘点的初稿已完成，下一步复核库存差异」，再到 WorkBuddy 打开同一个项目，说「接着做月末盘点，先告诉我上次做到哪里」。首次使用时，核对另一端能否读到刚才的决定和下一步。

普通启动默认关闭共享。按[项目共享记忆安装说明](scripts/project-memory/README.md)为选定项目安装两个项目级 Skill，绑定项目启动服务，并在两个客户端分别新建会话。记忆以明文 Markdown 保存，按项目路径区分。移动目录前请先备份，生成的本机脚本不要提交到 Git。

### 归档时怎么选？

只整理一个项目时，用「归档项目资料」。选择「明确产出」会预选来源明确、只属于该项目的新增或更新文档。选「全部项目资料」会扩大候选范围，默认仍只勾选新增或更新的文档。图片、代码等需要手动勾选，也可以用「自定义选择」逐份挑选。

想一次处理多个项目时，去「工作台」点「开始整理」。清单里可以分别选择对话改名、将问答保存为 Markdown、复制项目文件。默认不勾选任何项目，确认后才执行。这一步不会清理文件，也不会调用模型。

### 换硬盘或清理空间

- **归档库换盘时**，在项目里点「重定位归档库」。旧库还在时，可以复制到新空目录并保留旧库。如果已经手动搬好，选择重定位，填写原路径和新路径。点「核对文件」，确认无误后再应用。如果只修改项目的归档位置，已有归档不会随之搬走。
- **想切回旧库时**，如果旧位置的文件仍在且通过核验，可以点「撤销映射」，让 AgentBay 重新指向旧位置。两边的文件都会保留。换盘包括已登记的项目文件、可核验的问答 Markdown 和归档清单。自行放入的其他文件不会复制，原助手的工作目录保持不变。
- **清理空间前**，在「存储管理」查看大文件、重复文件、缓存和日志，先预览再确认。移入回收站的文件仍可能占用空间。「累计实测卷可用空间变化」汇总本次服务运行期间各次操作前后的磁盘可用空间差值。其他程序同时写入文件时，数值也可能为负。测量失败时会显示无法确认。

换盘前请保留旧库，尤其是旧版本生成的封档。如果已经手动搬走旧库，早期没有登记的问答只能核验新位置现有的文件，无法推断搬运时是否有遗漏。复制中断后，请保留已写入的文件，另选空目录重试。

### 数据与隐私

基本功能在本机运行，无需模型账号。使用可选的 AI 分析或拟标题功能前，请核对服务商和将要发送的内容。问答节选、文件名和路径都可能含有敏感信息。

- 对话改名可能写回原工具，也可能只保存本机别名，请查看逐条结果。导出的 Markdown 是明文，压缩留存也不等于加密。保存到共享或同步目录前，请检查访问权限。
- 手动归档时，如果额外勾选「校验后同盘暂存原件」，符合条件的原件会移出原路径，暂存 7 天后进入回收流程。依赖原路径的程序可能无法再打开这些文件。
- 清理失败时不会改为永久删除。当前版本不支持删除原助手中的对话，也不迁移原助手的活动目录。

### 开发与接入

也可以在仓库根目录手动安装、构建和启动。

```bash
npm ci
npm run build
npm run dev:web
```

Web 服务仅监听本机回环地址，默认端口为 4318。在另一个终端运行 `npm run start:mcp` 可启动 stdio MCP 服务，用于列出归档、按项目查找文件，或从明确授权的目录重建本地索引。重建操作会写入索引。按类型归档时，请逐个指定含有 `.agentbay/manifest.json` 的分类目录。文件缺失或内容校验不通过时，本次重建不会写入任何条目。

[一期范围](docs/phase-1.md) · [更新记录](CHANGELOG.md) · [P0 验收记录](docs/p0-validation.md) · [架构](docs/architecture.md) · [扫描规则](rules/) · [贡献指南](CONTRIBUTING.md)

---

## English

**Find conversations and files from Codex, WorkBuddy and Antigravity in one place, organized by project.**

Imagine you discussed inventory rules in WorkBuddy, updated the import script in Codex and drafted instructions in Antigravity. A colleague asks how the importer handles a count of zero. You remember the project, but which conversation settled the question? Which draft reflects that decision?

Open the project in AgentBay to find the discussion, compare drafts and archive the version you trust. You can also prepare a handoff for another assistant.

> [!IMPORTANT]
> **Protect custom memory folders before your first scan.** Mark folders containing assistant rules, notes or persistent memory. Before opting to stage originals, check the preview for files that other tools need at their current paths.

### Protect custom memory folders

Create an empty `.agentbay-protect` file in the folder to retain, then rescan. The whole subtree is protected even when scanning from a nested folder. Keep archive destinations outside the tree. Remove the marker and rescan to lift custom protection.

Built-in path segments are `projects/记忆`, `projects/memory`, `.codex/memories`, `.memory-runtime`, and `.agentbay-memory`. Reserved names are `AGENTS.md`, `MEMORY.md`, `CLAUDE.md`, and `GEMINI.md`. Mark other locations explicitly. Protection covers workspace file scans, file archiving and trash cleanup, including execution of saved plans. It does not control other readers or restore previous archives. Stop active jobs before changing markers. Upgrade and restart older builds.

### Get started on Windows

1. Install [Node.js 24 or later](https://nodejs.org/) with npm. Clone the repository or download and extract the full ZIP.
2. Double-click `Launch-AgentBay.cmd` in the repository root. On first launch, enter `y` to install dependencies. The launcher builds the app and opens your browser. Keep the terminal open while using AgentBay.
3. If the browser does not open, use the local link printed in the terminal. Keep its temporary sign-in token private.
4. Choose which tools to scan, exclude private folders and click **保存范围并扫描**. To include existing files, open **项目管理** and select **+ 添加本地项目目录**.

### How projects work

AgentBay groups conversations by their recorded working directory and uses tool records to identify related files. Assistants that share a working directory can appear together in one project. A folder may contain both your original spreadsheet and a report generated by an assistant, so AgentBay distinguishes documented outputs from files whose origin is unclear.

### Everyday tasks

| Goal | Steps |
| --- | --- |
| Find a decision | Search titles in **对话管理**. Open **阅读问答** to read the exchange or **关联文件** to inspect linked files. Search includes previous titles recorded by AgentBay. |
| Rename conversations in bulk | Filter in **对话管理** and choose **批量改名**. Preview titles for conversations needing standardization or apply a custom template to all matches. Edit and select rows before confirming, then check each result for native write-back. |
| Compare drafts | In a project, choose **对比版本**, select two files and click **开始对比**. The line-by-line comparison supports UTF-8 `.txt`, `.md` and `.markdown` files up to 512 KiB each. |
| Archive files | Set an archive folder and open **归档项目资料**. Review the selection and destination before confirming. AgentBay verifies copies, keeps originals by default and can retain distinct versions under the same original name. |
| Check results | In **任务与记录**, inspect individual results, retry failed items or undo eligible archive jobs. |
| Continue elsewhere | Choose **组合续聊包** and select up to 20 conversations and 100 file versions. Add decisions and next steps, then review and paste the Markdown into a new chat or save the JSON. |

A handoff references local paths. If the next assistant cannot access them, provide the files separately. For a single conversation, use **生成续聊包** in **对话管理**.

### Pick a handoff method

For a one-time handoff, use **组合续聊包** to review exactly what you will paste into the next chat.

For recurring work across Codex and WorkBuddy, enable **项目共享记忆** for a specific project. Ask one assistant to remember a decision and the next step. Open the same project in the other client and ask it to resume. Check that it recalls both details.

Shared memory is off by default. Follow the [setup guide](scripts/project-memory/README.md) to install two project-level skills, start a project-bound service and open a fresh session in each client. Records are plain Markdown keyed by project path. Back them up before moving the project and keep generated machine-specific scripts out of Git.

### Choose an archive workflow

For one project, **明确产出** preselects new or changed documents with a known source in that project alone. **全部项目资料** broadens the selection but still preselects only new or changed documents. Select code and images manually or use **自定义选择** to pick individual files.

For several projects, click **开始整理** on the dashboard. Select the title changes, Markdown transcripts and file copies you want, then review and confirm. Nothing is selected by default. This workflow performs no cleanup and makes no model calls.

### Move archives and manage disk space

- **重定位归档库** can copy registered files and verified Markdown transcripts to an empty folder and rebuild the manifests while keeping the old archive. If you have already moved the files, use the same tool to verify their new location. Review the checks before applying. Changing the default destination alone affects future writes.
- **撤销映射** points AgentBay back to the original folder if the old files still pass verification. Both copies remain on disk. The assistants’ working directories stay in place.
- **存储管理** lets you review large files, duplicates, caches and logs before confirming cleanup. Files in the Recycle Bin may still occupy space. The cumulative figure sums measured changes in free space during the current server session. Other applications can make the total negative. Unavailable measurements are marked as unknown.

Keep the original archive until you have verified the new one. Files you added manually are outside the copy scope. If an older archive is already offline, AgentBay cannot identify missing transcripts that were never registered. After an interrupted copy, retry with an empty folder.

### Privacy and safety

Core features run locally without a model account. Before using optional AI analysis or title suggestions, review the provider and the data to be sent. Excerpts, filenames and paths can contain sensitive information.

- Renaming may update the original tool or create a local alias. Check each result. Markdown exports are plain text, and compression does not encrypt conversations. Check access permissions on shared or synced folders.
- Optional same-drive staging moves eligible originals out of their original paths after verification. They enter the recycling process after seven days. Applications that depend on those paths may lose access.
- Failed cleanup never falls back to permanent deletion. AgentBay does not delete native conversations or migrate active assistant directories.

### Development and integration

To start manually, run these commands from the repository root.

```bash
npm ci
npm run build
npm run dev:web
```

The web server listens on loopback only, on port 4318 by default. Run `npm run start:mcp` in a separate terminal for stdio MCP. Use `list_project_archives` to list entries, `lookup_archived_file` to find files and `rebuild_archive_index` to write a local index from explicitly authorized folders. For categorized archives, list each folder containing `.agentbay/manifest.json`. Missing files or checksum mismatches stop the rebuild before any entries are written.

[Phase 1 scope](docs/phase-1.md) · [Architecture](docs/architecture.md) · [Scan rules](rules/) · [Contributing](CONTRIBUTING.md) · [License](LICENSE)
