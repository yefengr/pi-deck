# Pi Deck 候选池（Backlog）

本文保存**尚未确认排期**的候选事项，不维护进行中状态。确认开发后移入 [ROADMAP](ROADMAP.md)。

## 进阶工程工具（按需挑选）

- **`@file` 项目文件引用补全**：协议新增有界文件路径搜索请求（仅返回相对项目根路径、忽略 `.git` / `node_modules`、拒绝符号链接逃逸），PWA 输入 `@` 时弹出轻量文件补全列表。
- **快捷 `!` / `!!` 用户 Shell 命令**：Worker 接入 `session.executeBash` 与 `abortBash()`，时间线扩展投影 `bashExecution` 记录（带流式输出与字节上限），PWA 输入区提供 `!` / `!!` 提示与独立停止按钮。
- **`/export` 会话导出（HTML / JSONL）**：Worker 调用 `session.exportToHtml()` / `exportToJsonl()` 生成到受管临时导出区，直接复用既有 `file_open` / `file_read` 链路推送到浏览器/iOS 下载保存。
- **运行时设置与已加载资源面板**：暴露 `autoCompaction`、`autoRetry`、`steeringMode` / `followUpMode` 运行时开关；在会话状态抽屉增加只读「已加载资源」页签，展示当前 Worker 的扩展、Skills、MCP 工具和启动诊断摘要（不暴露绝对路径）。
- **排队消息原位编辑与附件插入评估**：评估是否补齐 `queued_message_set` 处理，以及带附件消息的 `steer` 插入支持。
- **GitHub Actions 托管审批演练启用**：在确认托管平台与审批策略后，按 [DEPLOYMENT](DEPLOYMENT.md#github-actions-审批演练) 配置 `pi-deck-staging` / `pi-deck-production` Environments。

## 明确暂不纳入 PWA 的能力备忘

以下能力出于安全边界或终端 TUI 定位，不在 PWA 排期范围内（继续由本机终端 `pi` / `pi-deck` CLI 承担）：

- **凭据与目录授权**：`/login`、`/logout`、`/trust`、远程新增/修改项目目录 allowlist。
- **终端 TUI 专属能力**：终端主题（`/theme`）、终端键位（`/hotkeys`）、`$EDITOR` 外部编辑器、`/quit`、自定义 TUI Footer/Header/Editor 渲染器。
- **低频外发**：`/share`（Gist/Radius 分享）、`/bug`（提交 Pi 官方问题报告）。
