# Pi Deck 候选池（Backlog）

本文保存**尚未确认排期**的候选事项，不维护进行中状态。确认开发后移入 [ROADMAP](ROADMAP.md)。候选草案中的优先级和分批建议不代表排期。

## Host 启动与连接

- **修复重启后 Host 无法自动上线的问题**。目前需要手动依次执行 `stop` 和 `start` 才能恢复连接。排查重启后的启动与连接过程，确保 Host 能自动上线。

## PWA 布局

- **增加全宽模式**，允许内容区使用全部可用宽度。
- **统一空状态的垂直对齐方式**。目前部分页面的内容垂直居中，部分偏上。以 PWA 安装引导和未配对页面为例，统一同类页面的布局规则。

## PWA 会话界面

- **弱化上下文压缩标识**：将时间线中「上下文已压缩」的文字由强调蓝改为次级灰（`--pwa-secondary`），与工具组摘要和完成时间一致。保留居中布局、两侧细分隔线和点击文字查看摘要的交互。

## 产品定位与品牌

- **精简 Pi Reach 的产品定位**，明确核心使用场景，梳理需要保留和精简的功能。
- **优化 Pi Reach 前端并修复缺陷**，复用 Pi Deck 现有的界面样式，排查并修复影响核心流程的问题。
- **重构品牌与命名**，先明确涉及的产品范围，再确定品牌名称和命名规则。

## 代码与架构

- **精简并优化代码与架构**，梳理重复实现、复杂依赖和不必要的抽象，优先改善核心模块的可读性与可维护性。

## 进阶工程工具（按需挑选）

- **`@file` 项目文件引用补全**：协议新增有界文件路径搜索请求（仅返回相对项目根路径、忽略 `.git` / `node_modules`、拒绝符号链接逃逸），PWA 输入 `@` 时弹出轻量文件补全列表。
- **Worker 默认给文档路径，不主动发布文件**：避免本机路径被当成 Deck 网页链接。生成或修改文档后默认给可复制的路径，项目内优先用相对路径，以行内代码展示；真实网页地址仍可用链接。仅在用户明确要求在 Deck 内预览、下载或发布文件时调用 `publish_file`。
  - **实施**：Host 装配 Worker 会话时使用 `appendSystemPromptOverride` 追加规则，保留 Pi 原有提示词及用户、项目配置，并同步收紧 `publish_file` 的工具说明。规则覆盖新建和恢复，是模型的默认行为，不增加强制审批，不改终端 Pi、PWA 渲染或历史消息。
  - **验收**：核对本地假模型收到的请求，确认原有提示词保留、规则只出现一次；复跑现有发布与下载测试，确保按需交付仍可用。
- **快捷 `!` / `!!` 用户 Shell 命令**：Worker 接入 `session.executeBash` 与 `abortBash()`，时间线扩展投影 `bashExecution` 记录（带流式输出与字节上限），PWA 输入区提供 `!` / `!!` 提示与独立停止按钮。
- **`/export` 会话导出（HTML / JSONL）**：Worker 调用 `session.exportToHtml()` / `exportToJsonl()` 生成到受管临时导出区，直接复用既有 `file_open` / `file_read` 链路推送到浏览器/iOS 下载保存。
- **运行时设置与已加载资源面板**：暴露 `autoCompaction`、`autoRetry`、`steeringMode` / `followUpMode` 运行时开关；在会话状态抽屉增加只读「已加载资源」页签，展示当前 Worker 的扩展、Skills、MCP 工具和启动诊断摘要（不暴露绝对路径）。
- **排队消息原位编辑与附件插入评估**：评估是否补齐 `queued_message_set` 处理，以及带附件消息的 `steer` 插入支持。
- **GitHub Actions 托管审批演练启用**：在确认托管平台与审批策略后，按 [DEPLOYMENT](DEPLOYMENT.md#github-actions-审批演练) 配置 `pi-deck-staging` / `pi-deck-production` Environments。

## 明确暂不纳入 PWA 的能力备忘

以下能力出于安全边界或终端 TUI 定位，不在 PWA 排期范围内（继续由本机终端 `pi` / `pi-deck` CLI 承担）：

- **通用登录与目录授权**：`/login`、`/logout`、`/trust`、远程新增或修改项目目录授权。[供应商管理](ARCHITECTURE.md#34-供应商与会话分组)的远程凭据例外仅限在授权范围内提交新 API Key 或发起 Codex 设备码授权。
- **终端 TUI 专属能力**：终端主题（`/theme`）、终端键位（`/hotkeys`）、`$EDITOR` 外部编辑器、`/quit`、自定义 TUI Footer/Header/Editor 渲染器。
- **低频外发**：`/share`（Gist/Radius 分享）、`/bug`（提交 Pi 官方问题报告）。
