# Pi Deck 路线图

本文是 Pi Deck **已确认开发事项的唯一项目级状态来源**。候选事项见 [BACKLOG](BACKLOG.md)，详细实施步骤与验收标准见对应的活跃或归档方案，系统基线见 [ARCHITECTURE](ARCHITECTURE.md)。

> 状态枚举：`待开始` · `进行中` · `阻塞` · `已完成` · `已取消`
> 更新日期：2026-12-20（仓库基线：Host `0.15.0` / PWA `0.0.82` / Pi SDK `1.10.0`）
>
> **产品定位与收敛阶段**：Pi Deck 定位为**基于 Pi 的简洁、可控、跨电脑 Agent 主力图形端**（桌面支持独立应用形态，平等接入本机与远程电脑，兼容手机）。保持克制与专注，只做 Agent 交互本身，**不做** Git 管理、文本编辑、文件树浏览、内置终端或全能 IDE。当前已基本达成替代终端的目标，正式进入**收敛与长期维护期**：完成下表收口项后原则上封板，不再追平 Pi TUI 全功能或对标 Codex 持续扩张。
>
> 「已完成」指仓库内的开发交付。发布和部署按 [配套切换说明](DEPLOYMENT.md) 单独核对。

## 已确认、尚未完成的事项

以下为封板收敛期的全部已确认收口项，按表内顺序推进。验收专项与审批演练暂缓，不阻塞当前收口。

| 编号 | 事项 | 优先级 | 状态 | 范围与方案 |
| --- | --- | --- | --- | --- |
| W25 | 桌面端阅读器改为右侧并排侧栏 | P1 | 待开始 | 桌面宽屏将文本/文件及工具、思考详情阅读器改为非模态右侧单栏（边看边聊），窄屏与手机维持抽屉，图片保留灯箱（要点见下） |
| W23 | 消息推送通知（桌面原生 + 手机锁屏） | P1 | 待开始 | Agent 回复完成或异常时向桌面与手机锁屏推送脱敏提醒，点击直达对应会话；具体技术方案实施前确定 |
| W24 | macOS 独立桌面应用打包（`.app` / `.dmg`） | P2 | 待开始 | 复用现有 PWA 前端提供独立桌面安装包，配合原生通知与后台常驻体验，不重写 UI；具体技术方案实施前确定 |
| W21 | 移除工具最短 300ms 展示期 | P2 | 待开始 | 删除为凑足运行时长保留旧视图的等待状态，正式结果原位接管，快速工具直接展示完成结果，简化状态机并更新 DESIGN |
| W9 | PWA 全场景滚动条与界面小样式统一 | P2 | 待开始 | [滚动条统一方案](plans/active/20261211-pwa-scrollbar-unification.md)，并涵括「弱化上下文压缩标识」与「统一空状态垂直对齐」 |
| W22 | 代码与架构瘦身 | P2 | 待开始 | 梳理重复实现、复杂依赖和不必要的抽象，提升核心模块的可读性与长期可控维护性 |

### 收口项要点

- **W25 桌面端阅读器改为右侧并排侧栏**：
  - 桌面宽屏下将文件预览、工具详情与思考详情由模态 Drawer 改为非模态右侧并排侧栏，不遮罩、不阻断左侧聊天与输入；中宽屏打开右侧栏时自动收起左侧会话栏，避免三栏拥挤；窄屏桌面与手机继续沿用 Drawer。
  - 只做单文档只读侧栏（点击新文件原位切换），不做多标签页、编辑或文件树；图片预览继续保留现有放大灯箱。实施时同步更新 [DESIGN](DESIGN.md) 布局、叠层与动效规则。
- **W21 移除工具最短 300ms 展示期**：
  - 独立于 W17 过程组闪烁修复：删除为凑足运行时长而保留旧视图、等待计时到期的机制，正式结果按既有结构与文字顺序原位接管；快速工具允许直接显示完成结果，不补播运行态。保留 120ms 新行间隔、正文平滑输出和组头交叉淡化，不改工具实际执行与确认语义。实施时同步清理相关等待状态、更新 DESIGN 条款并回归完成时间及排队交接。
- **W9 附带样式小统一**：
  - **弱化上下文压缩标识**：将时间线中「上下文已压缩」的文字由强调蓝改为次级灰（`--pwa-secondary`），与工具组摘要和完成时间一致；保留居中布局、两侧细分隔线和点击查看摘要的交互。
  - **统一空状态垂直对齐**：梳理 PWA 安装引导、未配对页面等同类空状态页面的布局规则，统一垂直对齐方式。

## 已取消事项

以下旧路线图事项按新定位取消，不再开发（历史设计参考保留于原文档中）：

| 编号 | 事项 | 状态 | 取消原因 |
| --- | --- | --- | --- |
| B1 | 非阻塞扩展反馈 | 已取消 | 保持界面简洁可控，不再追平 TUI 扩展状态条、Widget 与通知展示（原方案见 [对齐指南](plans/active/20261203-pi-parity-guide.md#b1-非阻塞扩展反馈notify--setstatus--setwidget--setworkingmessage)） |
| B2 | 阻塞式扩展交互 | 已取消 | 收敛边界，继续通过 `safeUi()` 安全取消并提示，不建设远程弹窗交互（原方案见 [对齐指南](plans/active/20261203-pi-parity-guide.md#b2-阻塞式扩展交互弹窗select--confirm--input--editor)） |
| C1 | 会话树查看、分支切换与分叉 | 已取消 | 已有消息撤回编辑（W18）与独立新会话，不做重型树状分支管理界面（原方案见 [对齐指南](plans/active/20261203-pi-parity-guide.md#c1-会话树查看与分支切换treeforkclone)） |
| C2b | 授权项目下终端 Pi 会话的浏览与接管 | 已取消 | Pi Deck 已作为主力图形端替代终端，不再建设终端会话扫描与接管（原方案见 [对齐指南](plans/active/20261203-pi-parity-guide.md#c2b-终端会话浏览与接管)） |

## 已完成基线里程碑

| 编号 | 事项 | 状态 | 说明 |
| --- | --- | --- | --- |
| M1 | Protocol v3、Relay 与 Host/SDK Worker 基础 | 已完成 | 协议契约见 [Protocol v3](reference/protocol-v3.md) |
| M2 | PWA 设备控制台与工作区迁入 | 已完成 | 零 Worker 配对、项目与槽位管理 |
| M3 | 原生会话历史与实时交互等价 | 已完成 | 分页历史、投递证明、流式输出、排队、附件与文件、工具详情、状态栏 |
| M4 | macOS LaunchAgent、Host 打包、自托管部署与 npm 0.1.0 首发 | 已完成 | 运维与发版见 [DEPLOYMENT](DEPLOYMENT.md) |
| M5 | CI 并行化与本机 macOS PR 门禁 | 已完成 | `pnpm verify:macos:pr` / `pnpm verify:macos` |
| M6 | 个人发版提速与合并前门禁 | 已完成 | [方案与验收记录](plans/completed/20261218-release-simplification.md)：E2E 并行、必需汇总检查、最新基线与无绕过门禁、本机按需验证；移除合入后重复 Verify 与 `reuse` |

## 已交付的 Pi 能力与宿主接入

B3 提供通用宿主生命周期。Deck 内置工作树工具按 B4 使用独立会话，来源会话保持原位。

| 编号 | 阶段 | 事项 | 优先级 | 状态 | 详细方案 |
| --- | --- | --- | --- | --- | --- |
| A1 | 阶段 A | 命令发现、`/` 补全与自定义压缩指令 | P0 | 已完成 | [归档方案](plans/completed/20261203-a1-commands-and-compact.md) · [PR #5](https://github.com/yefengr/pi-deck/pull/5) |
| A2 | 阶段 A | 模型可用思考级别约束与自动重试可见性 | P0 | 已完成 | [对齐指南（A2）](plans/active/20261203-pi-parity-guide.md#a2-模型可用思考级别约束与自动重试可见性) · [PR #7](https://github.com/yefengr/pi-deck/pull/7) |
| A3 | 阶段 A | 会话命名（`/name`）与热重载（`/reload`） | P0 | 已完成 | [对齐指南（A3）](plans/active/20261203-pi-parity-guide.md#a3-会话命名name与热重载reload) · [首条正文或委派标题自动命名](../host/README.md#会话名称) |
| B3 | 阶段 B | 通用宿主生命周期接入与工作树闭环 | P1 | 已完成 | [归档方案](plans/completed/20261211-host-lifecycle-workspaces.md) |
| B4 | 阶段 B | 工作树与独立会话：统一创建、受管独占、安全清理及移除后只读回查 | P1 | 已完成 | [归档方案](plans/completed/20261213-worktree-independent-sessions.md) · [配套切换](DEPLOYMENT.md#工作区生命周期配套切换) |

## 已交付的 PWA 工作区功能

界面验收见[截图索引](assets/pwa-scenes/README.md)与[场景自动化归档方案](plans/completed/20261205-pwa-scene-automation.md)。

| 编号 | 阶段 | 事项 | 优先级 | 状态 | 详细方案 |
| --- | --- | --- | --- | --- | --- |
| W1 | PWA | 会话优先工作区重构（打开即会话、跨电脑聚合） | P1 | 已完成 | [归档方案](plans/completed/20261204-chat-first-workspace.md) · [PR #9](https://github.com/yefengr/pi-deck/pull/9) |
| W2 | PWA | 过程组默认折叠与思考尾部预览边距对齐 | P1 | 已完成 | [归档方案](plans/completed/20261205-process-group-window-and-thinking-tail-alignment.md) · [PR #12](https://github.com/yefengr/pi-deck/pull/12) |
| W3 | PWA / Host | 新会话输入框顶托盘、同构工具栏与只读启动目录 | P1 | 已完成 | [归档方案](plans/completed/20261205-new-session-composer-tray.md) · [PR #13](https://github.com/yefengr/pi-deck/pull/13) |
| W4 | PWA | 输入框内嵌统一面板（`/` 命令、模型与思考、`+` 附件） | P1 | 已完成 | [归档方案](plans/completed/20261206-composer-inline-panel.md) · [PR #15](https://github.com/yefengr/pi-deck/pull/15) |
| W5 | PWA / Host | 本地会话缓存容量上限与 LRU 淘汰 | P1 | 已完成 | [各电脑共享额度，按会话整体回收](plans/completed/20261207-pwa-session-cache-lru.md) |
| W6 | PWA | 会话界面视觉优化与侧栏状态圆点对齐 | P1 | 已完成 | [归档方案](plans/completed/20261210-pwa-session-visual-refinement.md) |
| W7 | PWA | 排队抽屉折叠与聊天滚动解耦 | P1 | 已完成 | [归档方案](plans/completed/20261210-pwa-queued-drawer.md) |
| W8 | PWA / Host | 会话清单在线优先排序与在线历史去重 | P1 | 已完成 | [归档方案](plans/completed/20261210-session-list-pagination.md) |
| W10 | PWA | 会话视觉节奏与紧凑操作入口（视觉行与点击区分离、排队数字圆形按钮） | P2 | 已完成 | [归档方案](plans/completed/20261211-pwa-conversation-visual-rhythm.md) |
| W11 | PWA | 会话附属行与正文同高（组头前景反馈、行内复制点击区） | P2 | 已完成 | [归档方案](plans/completed/20261211-pwa-timeline-line-height-unification.md) |
| W12 | PWA / Host / 扩展 | 供应商与账号管理、新会话预选和按会话切组 | P1 | 已完成 | [归档方案](plans/completed/20261214-provider-manager.md) · [配套切换](DEPLOYMENT.md#供应商管理配套切换) |
| C2a | PWA / Host / 协议 | 已停止受管会话按需分页回查，无需启动 Worker | P0 | 已完成 | [只读回查与验收记录](plans/active/20261203-pi-parity-guide.md#c2a-受管会话只读回查) |
| W13 | PWA / Host | 会话体验返修与回归验收 | P1 | 已完成 | [会话返回、历史、首屏、附件与操作体验](plans/active/20261213-pwa-session-experience.md) |
| W14 | PWA / Host / 协议 | 统一新建入口，移除 Deck `/new`，保留扩展迁移与存量历史 | P0 | 已完成 | [会话体验前置批](plans/active/20261213-pwa-session-experience.md#前置批统一新建入口) |
| W15 | PWA / Host / 协议 | 供应商额度后台刷新与 PWA 实时展示 | P1 | 已完成 | [归档方案与验收记录](plans/completed/20261218-provider-quota.md) · [配套切换](DEPLOYMENT.md#供应商管理配套切换) |
| W16 | PWA | 新建会话首条消息可靠交接与原会话重试 | P1 | 已完成 | [归档方案与验收记录](plans/completed/20261218-pwa-first-message.md) · [部署与上线记录](DEPLOYMENT.md#首条消息交接与原会话重试) |
| W17 | PWA / Host | 切模型后的过程组闪烁修复 | P1 | 已完成 | [关联修复、完整工具身份与验证记录](plans/completed/20261218-model-switch-process-flicker.md) · [PR #78](https://github.com/yefengr/pi-deck/pull/78) 已合入 `main`，保留现有 300ms 展示时长 |
| W18 | PWA / Host / 协议 | 消息撤回编辑 | P2 | 已完成 | [原生导航、整组草稿保护与验收记录](plans/completed/20261219-message-withdraw.md#九本地验收记录)，任意当前分支用户消息可回到发送前，保留原分支；[PR #81](https://github.com/yefengr/pi-deck/pull/81) |
| W19 | Host | Host 重启后的会话恢复 | P0 | 已完成 | [自动恢复与本地验收记录](plans/completed/20261220-host-session-recovery.md#6-本地验收记录)，正常或异常重启后安全重开未主动停止的非空会话，不续跑任务；已通过完整 macOS 验证和本机服务重启实测；[PR #84](https://github.com/yefengr/pi-deck/pull/84) |
| W20 | PWA / Host / 协议 | 会话文件路径直达预览与默认路径输出 | P1 | 已完成 | [方案与本地验收记录](plans/completed/20261219-session-file-references.md#五本地验收记录)，在线会话按需打开助手正文中的 Markdown 文件链接，重开读取最新内容；[配套切换](DEPLOYMENT.md#会话文件链接) |

## 状态流转约定

1. 候选事项确认排期后，从 [BACKLOG](BACKLOG.md) 移入本文首表并设状态为 `待开始`。
2. 单个事项收官时：先同步有效事实到长期文档（如 [ARCHITECTURE](ARCHITECTURE.md)、[Protocol v3](reference/protocol-v3.md)、[DEPLOYMENT](DEPLOYMENT.md)），再在整份方案全部结束时归档至 `docs/plans/completed/`，最后将对应条目从首表移到交付记录并更新状态。跨阶段方案保留在 `active/`，同一编号只登记一次。
