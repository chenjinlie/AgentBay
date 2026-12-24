# 项目共享记忆

使用 Node.js 24，在 AgentBay 仓库根目录运行 `npm run build`。以下命令仅供主动启用时使用。安装会在选定项目新增两个项目级 Skill，日常客户端的全局配置不变。请先确认该项目允许两端共享，不要将含本机绝对路径的生成脚本提交到版本库。

```powershell
$project = 'D:\你的项目'
node scripts/project-memory/setup.mjs $project
node packages/web/dist/cli.js --project-memory $project
```

打开终端打印的本地登录链接，选择「项目共享记忆」。仅启动普通 Web 服务时共享记忆默认关闭。每个实例绑定一个目录，启动脚本需从该项目根目录执行。仓库必须保留在原位置。若已有同名 Skill，安装会停止并保留原文件。

在 Codex 和 WorkBuddy 分别打开该项目的新会话，确认客户端已发现项目级 Skill。可以依次尝试以下请求。

1. 请记住「月末盘点」，初稿已整理，下一步复核库存差异，成果文件是项目内的 盘点表.xlsx。
2. 接着做「月末盘点」，先告诉我进度和文件有没有变化。
3. 更新「月末盘点」，差异已复核，下一步发给财务，保持原成果校验值。

记录由 Markdown 保存，Windows 正式目录为 `D:\03_Ai_Software\00_AI_Memory\01_共享记忆`。按项目真实路径区分同名工作。移动目录不会自动迁移记忆。编辑时保留原版本号，冲突后刷新核对。只有明确提供成果相对路径才重算基准。网页撤回不会删除成果。

仅需要 MCP 时，可直接以 `node packages/mcp/dist/index.js --project-memory PROJECT codex` 或末尾换为 `workbuddy` 启动。不要同时接入同名工具。项目级 Skill 通过本地 Node 脚本启动该服务，无需常驻进程。客户端授权、Skill 发现和自然语言调用需在对应客户端中验证。
