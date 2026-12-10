# Pi Deck 候选池（Backlog）

本文保存**尚未确认排期**的候选事项，不维护进行中状态。确认开发后移入 [ROADMAP](ROADMAP.md)。

## 进阶工程工具（按需挑选）

- **`@file` 项目文件引用补全**：协议新增有界文件路径搜索请求（仅返回相对项目根路径、忽略 `.git` / `node_modules`、拒绝符号链接逃逸），PWA 输入 `@` 时弹出轻量文件补全列表。
- **Worker 默认给文档路径，不主动发布文件**：避免本机路径被当成 Deck 网页链接。生成或修改文档后默认给可复制的路径，项目内优先用相对路径，以行内代码展示；真实网页地址仍可用链接。仅在用户明确要求在 Deck 内预览、下载或发布文件时调用 `publish_file`。
  - **实施**：Host 装配 Worker 会话时使用 `appendSystemPromptOverride` 追加规则，保留 Pi 原有提示词及用户、项目配置，并同步收紧 `publish_file` 的工具说明。规则覆盖新建、恢复和 `/new`，是模型的默认行为，不增加强制审批，不改终端 Pi、PWA 渲染或历史消息。
  - **验收**：核对本地假模型收到的请求，确认原有提示词保留、规则只出现一次；复跑现有发布与下载测试，确保按需交付仍可用。
- **快捷 `!` / `!!` 用户 Shell 命令**：Worker 接入 `session.executeBash` 与 `abortBash()`，时间线扩展投影 `bashExecution` 记录（带流式输出与字节上限），PWA 输入区提供 `!` / `!!` 提示与独立停止按钮。
- **`/export` 会话导出（HTML / JSONL）**：Worker 调用 `session.exportToHtml()` / `exportToJsonl()` 生成到受管临时导出区，直接复用既有 `file_open` / `file_read` 链路推送到浏览器/iOS 下载保存。
- **运行时设置与已加载资源面板**：暴露 `autoCompaction`、`autoRetry`、`steeringMode` / `followUpMode` 运行时开关；在会话状态抽屉增加只读「已加载资源」页签，展示当前 Worker 的扩展、Skills、MCP 工具和启动诊断摘要（不暴露绝对路径）。
- **侧栏会话行状态圆点对齐**：在线列表混排「运行中」与「有新回复」时，运行点使用 16 px 容器居中，新回复点直接占 6 px，两种圆点的圆心不在同一列。统一行尾状态占位，保留现有颜色、语义和行操作位置；后续验收桌面侧栏与窄屏抽屉中两种状态混排、长标题和行操作的对齐。
- **排队消息原位编辑与附件插入评估**：评估是否补齐 `queued_message_set` 处理，以及带附件消息的 `steer` 插入支持。
- **GitHub Actions 托管审批演练启用**：在确认托管平台与审批策略后，按 [DEPLOYMENT](DEPLOYMENT.md#github-actions-审批演练) 配置 `pi-deck-staging` / `pi-deck-production` Environments。

## 明确暂不纳入 PWA 的能力备忘

以下能力出于安全边界或终端 TUI 定位，不在 PWA 排期范围内（继续由本机终端 `pi` / `pi-deck` CLI 承担）：

- **凭据与目录授权**：`/login`、`/logout`、`/trust`、远程新增/修改项目目录 allowlist。
- **终端 TUI 专属能力**：终端主题（`/theme`）、终端键位（`/hotkeys`）、`$EDITOR` 外部编辑器、`/quit`、自定义 TUI Footer/Header/Editor 渲染器。
- **低频外发**：`/share`（Gist/Radius 分享）、`/bug`（提交 Pi 官方问题报告）。
