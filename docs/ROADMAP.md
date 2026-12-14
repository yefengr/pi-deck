# Pi Deck 路线图

本文是 Pi Deck **已确认开发事项的唯一项目级状态来源**。候选事项见 [BACKLOG](BACKLOG.md)，详细实施步骤与验收标准见对应的活跃或归档方案，系统基线见 [ARCHITECTURE](ARCHITECTURE.md)。

> 状态枚举：`待开始` · `进行中` · `阻塞` · `已完成` · `已取消`
> 更新日期：2026-12-13（仓库基线：Host `0.8.0` / PWA `0.0.69` / Pi SDK `1.10.0`）

## 已完成基线里程碑

| 编号 | 事项 | 状态 | 说明 |
| --- | --- | --- | --- |
| M1 | Protocol v3、Relay 与 Host/SDK Worker 基础 | 已完成 | 协议契约见 [Protocol v3](reference/protocol-v3.md) |
| M2 | PWA 设备控制台与工作区迁入 | 已完成 | 零 Worker 配对、项目与槽位管理 |
| M3 | 原生会话历史与实时交互等价 | 已完成 | 分页历史、投递证明、流式输出、排队、附件与文件、工具详情、状态栏 |
| M4 | macOS LaunchAgent、Host 打包、自托管部署与 npm 0.1.0 首发 | 已完成 | 运维与发版见 [DEPLOYMENT](DEPLOYMENT.md) |
| M5 | CI 并行化与本机 macOS PR 门禁 | 已完成 | `pnpm verify:macos:pr` / `pnpm verify:macos` |

## 后续已确认事项（Pi 能力对齐）

各事项的详细协议设计、模块改动、风险控制与验收标准见表中对应方案。B3 归入阶段 B 的宿主接入工作，复用已完成的 A3 会话运行时与重载基础；B1/B2 的完整扩展 UI 和 C2 的零 Worker 历史读取不是其前置条件。

| 编号 | 阶段 | 事项 | 优先级 | 状态 | 详细方案 |
| --- | --- | --- | --- | --- | --- |
| A1 | 阶段 A | 命令发现、`/` 补全与自定义压缩指令 | P0 | 已完成 | [归档方案](plans/completed/20261203-a1-commands-and-compact.md) · [PR #5](https://github.com/yefengr/pi-deck/pull/5) |
| A2 | 阶段 A | 模型可用思考级别约束与自动重试可见性 | P0 | 已完成 | [对齐指南（A2）](plans/active/20261203-pi-parity-guide.md#a2-模型可用思考级别约束与自动重试可见性) · [PR #7](https://github.com/yefengr/pi-deck/pull/7) |
| A3 | 阶段 A | 会话命名（`/name`）与热重载（`/reload`） | P0 | 已完成 | [20261203-pi-parity-guide.md](plans/active/20261203-pi-parity-guide.md)（A3） |
| B1 | 阶段 B | 非阻塞扩展反馈（`notify` / `setStatus` / `setWidget` / `setWorkingMessage`） | P1 | 待开始 | [20261203-pi-parity-guide.md](plans/active/20261203-pi-parity-guide.md)（B1） |
| B2 | 阶段 B | 阻塞式扩展交互弹窗（`select` / `confirm` / `input` / `editor`） | P1 | 待开始 | [20261203-pi-parity-guide.md](plans/active/20261203-pi-parity-guide.md)（B2） |
| B3 | 阶段 B | 通用宿主生命周期接入与工作树闭环 | P1 | 已完成 | [归档方案](plans/completed/20261211-host-lifecycle-workspaces.md) |
| B4 | 阶段 B | 工作树与独立会话：统一创建、受管独占、安全清理及移除后只读回查 | P1 | 已完成 | [归档方案](plans/completed/20261213-worktree-independent-sessions.md) · [配套切换](DEPLOYMENT.md#工作区生命周期配套切换) |
| C1 | 阶段 C | 会话树查看、分支切换与分叉（`/tree`、`/fork`、`/clone`） | P2 | 待开始 | [20261203-pi-parity-guide.md](plans/active/20261203-pi-parity-guide.md)（C1） |
| C2 | 阶段 C | 零 Worker 只读历史与接管终端既有 Pi 会话（`/resume`） | P2 | 待开始 | [20261203-pi-parity-guide.md](plans/active/20261203-pi-parity-guide.md)（C2） |

## 后续已确认事项（PWA 工作区重构）

| 编号 | 阶段 | 事项 | 优先级 | 状态 | 详细方案 |
| --- | --- | --- | --- | --- | --- |
| W1 | PWA | 会话优先工作区重构（打开即会话、跨电脑聚合） | P1 | 已完成 | [归档方案](plans/completed/20261204-chat-first-workspace.md) · [PR #9](https://github.com/yefengr/pi-deck/pull/9) |
| W2 | PWA | 过程组默认折叠与思考尾部预览边距对齐 | P1 | 已完成 | [归档方案](plans/completed/20261205-process-group-window-and-thinking-tail-alignment.md) · [PR #12](https://github.com/yefengr/pi-deck/pull/12) |
| W3 | PWA / Host | 新会话输入框顶托盘、同构工具栏与只读启动目录 | P1 | 已完成 | [归档方案](plans/completed/20261205-new-session-composer-tray.md) · [PR #13](https://github.com/yefengr/pi-deck/pull/13) |
| W4 | PWA | 输入框内嵌统一面板（`/` 命令、模型与思考、`+` 附件） | P1 | 已完成 | [归档方案](plans/completed/20261206-composer-inline-panel.md) · [PR #15](https://github.com/yefengr/pi-deck/pull/15) |
| W5 | PWA | 本地会话缓存（IndexedDB）容量上限与 LRU 淘汰 | P1 | 待开始 | [20261207-pwa-session-cache-lru.md](plans/active/20261207-pwa-session-cache-lru.md) |
| W6 | PWA | 会话界面视觉优化与侧栏状态圆点对齐 | P1 | 已完成 | [归档方案](plans/completed/20261210-pwa-session-visual-refinement.md) |
| W7 | PWA | 排队抽屉折叠与聊天滚动解耦 | P1 | 已完成 | [归档方案](plans/completed/20261210-pwa-queued-drawer.md) |
| W8 | PWA / Host | 会话清单在线优先排序与在线历史去重 | P1 | 已完成 | [归档方案](plans/completed/20261210-session-list-pagination.md) |
| W9 | PWA | 全场景滚动条统一（主题色短滑块、按需显示与原生滚动保留） | P2 | 待开始 | [20261211-pwa-scrollbar-unification.md](plans/active/20261211-pwa-scrollbar-unification.md) |
| W10 | PWA | 会话视觉节奏与紧凑操作入口（视觉行与点击区分离、排队数字圆形按钮） | P2 | 已完成 | [归档方案](plans/completed/20261211-pwa-conversation-visual-rhythm.md) |
| W11 | PWA | 会话附属行与正文同高（组头前景反馈、行内复制点击区） | P2 | 已完成 | [归档方案](plans/completed/20261211-pwa-timeline-line-height-unification.md) |
| W12 | PWA / Host / 扩展 | 供应商管理与会话分组 | P1 | 进行中 | [联合实施方案](plans/active/20261214-provider-manager.md) |

## 状态流转约定

1. 候选事项确认排期后，从 [BACKLOG](BACKLOG.md) 移入本表并设状态为 `待开始`。
2. 单个事项收官时：先同步有效事实到长期文档（如 [ARCHITECTURE](ARCHITECTURE.md)、[Protocol v3](reference/protocol-v3.md)、[DEPLOYMENT](DEPLOYMENT.md)），再在整份方案全部结束时归档至 `docs/plans/completed/`，最后更新本表状态。
