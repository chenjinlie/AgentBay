# AgentBay

**按项目找回散落在不同 AI 助手里的对话和文件，把成果归档到自己的电脑上。**

[中文](#中文) · [English](#english) · [贡献指南](CONTRIBUTING.md) · [Apache-2.0](LICENSE)

## 中文

你在 WorkBuddy 里整理了需求，用 Codex 写了代码，又让 Antigravity 生成报告。几周后只记得项目名，怎么找到当时的文件和决定？

AgentBay 根据工作目录把这些线索放到一起。你可以核对文件来自哪次对话，打开原件，保存报告和问答，再把进展、决定和待办复制给下一位助手。也可以手动加入已有的本地项目目录。

### 第一次使用

优先支持 Windows。安装 Node.js 24 或更高版本及 npm，在仓库根目录运行以下命令。

```bash
npm ci
npm run build
npm run dev:web
```

1. 在本机浏览器打开终端打印的登录链接。链接含临时令牌，请勿分享。
2. 确认要扫描的工具，排除不希望读取的路径。首次使用可以只选一个工具。
3. 在「工作台」点击项目名，或进入「项目管理」添加本地目录。列表默认显示文档，查找图片或代码时切换到全部类型。
4. 点击「归档项目资料」，选择「明确产出」「全部项目资料」或「自定义选择」。前两项默认只勾选新增或更新的文档。核对目标路径和同名文件处理方式，确认后再复制。
5. 在「任务与记录」查看结果。想换个助手继续工作时，进入「对话管理」，找到对应的对话，点击「生成续聊包」。

### 可以做什么

| 目标 | 操作和结果 |
| --- | --- |
| 找回成果 | 按项目、工具或对话找文件，打开原件或已核验的归档副本 |
| 整理项目 | 选择明确的助手产出，或补选原始资料。复制后校验 SHA-256，同名不同内容可保留版本 |
| 保存对话 | 预览并修改标题，把可读问答增量保存为独立的 Markdown 文件 |
| 换助手续聊 | 生成包含进展、决定、待办和资料路径的续聊包，检查后自行复制 |
| 查看空间 | 按磁盘、工具和类别检查已扫描的占用。核对大文件和重复成果，指定要保留的副本 |
| 检查任务 | 查看逐项结果，暂停、重试失败项，或在符合条件时撤销归档 |

### 哪些操作会改动数据

- **扫描和预览**在本机进行。基本功能无需模型账号。使用可选 AI 分析、拟标题前，请核对目标服务和将要发送的内容。
- **文件归档**默认复制并保留原件。手动归档若额外选择暂存，符合条件的原件会移离原路径，暂存七天后进入回收流程。归档去向说明不能代替原文件。
- **对话改名**可能写回原工具，也可能只保存本机别名。请查看逐条结果。问答封档是明文文件，选择共享或同步目录前请检查权限。压缩留存会新增副本，无法恢复完整会话环境。
- **清理**需要预览和确认，失败时不会改为永久删除。移入系统回收站并不代表磁盘空间已经释放。原工具的对话删除当前关闭。

### 开发与接入

Web 服务仅监听本机回环地址，默认端口 4318。可在另一终端运行 `npm run start:mcp` 启动 stdio MCP 服务。它支持列出项目归档、按项目查找文件和从明确授权的目录重建本地索引。重建会写入索引。

详见[一期范围](docs/phase-1.md)、[架构](docs/architecture.md)、[扫描规则](rules/)和[贡献指南](CONTRIBUTING.md)。

---

## English

**Find chats and files by project across Antigravity, Codex and WorkBuddy. Keep your work in a local folder you control.**

If you drafted requirements in one assistant, wrote code in another and generated a report in a third, start with the project name. AgentBay groups related work by working directory. You can also add a local project folder.

### Get started

Windows is the primary target. Install Node.js 24 or later and npm, then run these commands from the repository root.

```bash
npm ci
npm run build
npm run dev:web
```

Open the local sign-in link printed in the terminal. Keep its temporary token private. Choose which tools to scan and exclude private paths. Open a project from the dashboard or add a local folder in project management. Choose assistant outputs, project materials or a custom selection. The first two presets select new or updated documents by default. Preview the destination before confirming a copy, then check the task history. To continue elsewhere, select a conversation and generate a handoff.

### What you can do

- Find original files and verified copies by project, tool or conversation. Switch from documents to all types to include code and media.
- Collect assistant outputs or include source materials. Copies are checked with SHA-256. Keep separate versions when names collide.
- Preview title changes, export readable conversations as standalone Markdown and copy a handoff with decisions, next steps and file paths.
- Review scanned disk usage, large files and duplicates. Choose which copy to keep before recycling others.
- Inspect individual results, pause jobs, retry failures and undo eligible copies.

### Data and privacy

Core workflows run locally without a model account. Optional AI actions can send content to the configured provider. Review the destination and content first.

Archiving keeps originals by default. Optional staging moves eligible originals out of their original paths for seven days before recycling. A location note cannot redirect applications to a new path. Title changes may update the original tool or only a local alias. Markdown exports are plain text. Compressed copies take additional space and cannot restore a complete native session.

Cleanup requires a preview and confirmation. It never falls back to permanent deletion. Moving files to the recycle bin may leave disk usage unchanged. Native conversation deletion is disabled.

### Integration

The web server listens on loopback only, on port 4318 by default. Run `npm run start:mcp` in a separate terminal for stdio MCP. Use `list_project_archives` to list projects or entries, `lookup_archived_file` to find files within a project, and `rebuild_archive_index` to write a local index from explicitly authorized directories.

[Architecture](docs/architecture.md) · [Rules](rules/) · [Contributing](CONTRIBUTING.md) · [License](LICENSE)
