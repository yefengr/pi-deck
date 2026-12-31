# Pi Air 候选池（Backlog）

本文保存**尚未确认排期**的候选事项与明确的**产品边界（不做项）**，不维护进行中状态。已确认的收敛期收口事项见 [ROADMAP](ROADMAP.md#已确认尚未完成的事项)。

> **Pi Air 收敛原则**：Pi Air 是基于 Pi 的简洁、可控、跨电脑 Agent 主力图形端（桌面支持独立应用形态，平等接入本机与远程电脑，兼容手机）。只做人与 Agent 交互本身，不再追平 Pi TUI 全功能，也不对标 Codex 扩张成全能 IDE。新增事项前先用一句话过滤：**它是否属于简洁 Agent 交互的必要能力，还是会把 Pi Air 拉回臃肿工作台？**

## 已确认排期的事项（入口）

- **W30：[Pi Air 品牌重构与独立运行环境](plans/active/20261226-pi-air-migration.md)**。排期与状态见[路线图](ROADMAP.md#已确认尚未完成的事项)。
- **[W52：Agent 运行环境管理与诊断](plans/active/20261230-worker-development-environment.md)**。让 Agent 自动使用用户的终端环境，在本机诊断命令来源与差异。
- **[W47：文件传输二进制化与大文件提速](ROADMAP.md#已确认尚未完成的事项)**。减少双层 Base64 和逐块等待回包的开销。
- **[M8：Preview 发布提速与测试稳定性](ROADMAP.md#已确认尚未完成的事项)**。对照 [M7 发布实测](plans/completed/20261228-air-release-channels.md#发布耗时与重跑)，减少重复验证和间歇性失败造成的重跑。
- **[W50：macOS Host 双击安装、升级与应用身份](plans/active/20261230-mac-host-installation.md)**。简化本机安装与升级，让用户能辨认哪个程序正在请求权限，区别于 W24 的桌面客户端打包。

## 可选低频候选（暂不排期）

以下候选仍属于纯 Agent 使用范畴，但不阻塞当前收敛封板，仅在真实使用中明确感到痛点时再考虑：

- **本机模式（连接本机 Host 不走公网）**：在同时连接本机与远程电脑的场景下，探索连接本机 Host 时走本地直连（如 Host 本地 loopback 接入点，优先结合 [W24 macOS 桌面应用](ROADMAP.md#已确认尚未完成的事项) 评估，避开 HTTPS PWA 的 Mixed Content 限制）。实施前需权衡双通道路由、去重与断线切换带来的复杂度。

## 暂缓事项（非当前 Pi Air 收口范围）

- **GitHub Actions 托管审批演练启用**：在确认托管平台与审批策略后，按 [DEPLOYMENT](DEPLOYMENT.md#github-actions-审批演练) 配置 `pi-air-staging` / `pi-air-production` Environments。
- **Pi Reach 跨项目备忘**：
  - 精简 Pi Reach 的产品定位，明确核心使用场景，梳理需要保留和精简的功能。
  - 优化 Pi Reach 前端并修复缺陷，复用 Pi Air 现有的界面样式，排查并修复影响核心流程的问题。

## 明确不做（产品边界与非目标）

以下能力出于**简洁可控定位**、**安全边界**或**跨电脑一致性**，明确不纳入 Pi Air 排期：

- **非 Agent 工作台能力**：
  - **Git 管理界面**：不做 diff 视图、暂存/提交、分支合并管理或 PR 面板（已有受管工作树仅作为多 Agent 并行隔离环境，不再向 Git 管理扩展）。
  - **文本编辑与文件管理**：不做内置代码/文本编辑器、项目文件树浏览、全盘路径搜索、任意宿主机路径浏览或唤起宿主机本地编辑器（助手正文中的 Markdown 文件链接走 [W20 路径直达只读预览](plans/completed/20261219-session-file-references.md)，保持本机、远程电脑与手机三端一致）。
  - **IDE 式交互堆料**：不做 `@file` 项目文件补全、全宽模式切换、输出速度（TPS）统计、运行时设置与已加载资源面板、排队消息原位编辑与附件插入等低频重功能。
- **已取消的 Pi TUI 对齐项**（详见 [ROADMAP 已取消事项](ROADMAP.md#已取消事项)）：
  - 非阻塞扩展反馈（`B1`）、阻塞式扩展交互弹窗（`B2`）、会话树查看与分支/分叉界面（`C1`）、终端 Pi 会话扫描与接管（`C2b`）。
  - 快捷 `!` / `!!` 用户 Shell 命令、`/export` 会话导出。
- **安全边界与终端专属能力**（继续由本机终端 `pi` / `pi-air` CLI 承担）：
  - **通用登录与目录授权**：`/login`、`/logout`、`/trust`、远程新增或修改项目目录授权。[供应商管理](ARCHITECTURE.md#34-供应商与会话分组)的远程凭据例外仅限在授权范围内提交新 API Key 或发起 Codex 设备码授权。
  - **终端 TUI 专属能力**：终端主题（`/theme`）、终端键位（`/hotkeys`）、`$EDITOR` 外部编辑器、`/quit`、自定义 TUI Footer/Header/Editor 渲染器。
  - **低频外发**：`/share`（Gist/Radius 分享）、`/bug`（提交 Pi 官方问题报告）。
