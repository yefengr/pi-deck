# Pi Air 路线图

本文是 Pi Air **已确认开发事项的唯一项目级状态来源**。候选事项见 [BACKLOG](BACKLOG.md)，详细实施步骤与验收标准见对应的活跃或归档方案，系统基线见 [ARCHITECTURE](ARCHITECTURE.md)。

> 状态枚举：`待开始` · `进行中` · `阻塞` · `已完成` · `已取消`
> 更新日期：2026-12-31 · [Preview `1.0.0-rc.8`](https://github.com/yefengr/pi-deck/releases/tag/air-v1.0.0-rc.8)（PWA #4、Relay #1、Host #6，Pi SDK `1.10.0`）
>
> **产品定位与收敛阶段**：Pi Air 定位为**基于 Pi 的简洁、可控、跨电脑 Agent 主力图形端**（桌面支持独立应用形态，平等接入本机与远程电脑，兼容手机）。保持克制与专注，只做 Agent 交互本身，**不做** Git 管理、文本编辑、文件树浏览、内置终端或全能 IDE。当前已基本达成替代终端的目标，正式进入**收敛与长期维护期**：完成下表收口项后原则上封板，不再追平 Pi TUI 全功能或对标 Codex 持续扩张。
>
> 「已完成」指仓库内的开发交付。发布和部署按 [配套切换说明](DEPLOYMENT.md) 单独核对。

## 已确认、尚未完成的事项

W30 日常试用持续进行，其余事项按表内顺序推进，具体开工与完成日期待定。验收专项与审批演练暂缓，不阻塞当前收口。

| 编号 | 事项 | 优先级 | 状态 | 范围与方案 |
| --- | --- | --- | --- | --- |
| W30 | Pi Air 品牌重构与独立运行环境 | P1 | 进行中 | [Mac 从 RC.2 升级到 RC.5](plans/completed/20261228-air-release-channels.md#八生产发布与真机验收)已验证原配对与会话保留、与 Pi Deck 独立运行。继续[真机与日常试用](plans/active/20261226-pi-air-migration.md#试用交接)，稳定后另行确认正式发布。在 W28、W24 前完成 |
| W46 | 会话交付的音频基础试听 | P2 | 待开始 | [方案](plans/active/20261226-audio-preview.md)：仅对 Agent 交付的 MP3、WAV（PCM）、M4A（AAC）提供原生控件按需试听，独立成卡并可直接下载。Host、协议和 PWA 配套验证 |
| W47 | 文件传输二进制化与大文件提速 | P2 | 待开始 | 针对文件分块与 Control 封包的双层 Base64、24 KiB 分块和逐块等待回包的开销，评估在现有 WebSocket 上用二进制帧传输文件数据、调整分块大小与有限并发。保留授权、路由隔离、流量控制和完整性校验；对比大文件传输字节数、端到端耗时与浏览器 CPU 占用。不作为正式发布的前置条件 |
| W28 | 使用 Stitch 全局优化界面与布局 | P2 | 待开始 | 将桌面端与移动端的脱敏界面截图上传至 Stitch，评审并落实布局比例、视觉层级和控件反馈的改进，保持整体风格轻盈克制 |
| W44 | 整理并统一 PWA 图标尺寸 | P2 | 待开始 | 按行内图标、独立图标按钮、空状态等用途梳理各页面的图标，统一同类图标的尺寸，保留随文字缩放和触控适配的差异 |
| W32 | 工具调用视觉层级优化 | P2 | 待开始 | 沿用 W28 的视觉规则，用同一组调用记录对比桌面与窄屏的字体、图标和连接线，让用户容易看清操作对象，区分运行中、已完成和异常状态 |
| W29 | 全界面鼠标悬停阴影优化 | P2 | 待开始 | 按 W28 确定的视觉规则，逐页检查所有悬停时出现或变化的阴影，去除不必要的阴影，统一同类控件的阴影强度与过渡效果，保留清晰的键盘焦点提示 |
| W24 | macOS 独立桌面应用打包（`.app` / `.dmg`） | P2 | 待开始 | 复用现有 PWA 前端提供独立桌面安装包，配合原生通知与后台常驻体验，不重写 UI；具体技术方案实施前确定 |
| W9 | PWA 全场景滚动条与界面小样式统一 | P2 | 待开始 | [滚动条统一方案](plans/active/20261211-pwa-scrollbar-unification.md)，并涵括「弱化上下文压缩标识」与「统一空状态垂直对齐」 |
| W22 | 代码与架构瘦身 | P2 | 待开始 | 梳理重复实现、复杂依赖和不必要的抽象，提升核心模块的可读性与长期可控维护性 |
| W49 | 子代理扩展补齐 `max` 思考等级说明 | P2 | 待开始 | `@yefengr/pi-subagents` 0.6.1 已实测可向 `pm/deepseek-flash` 传递 `max`，但 `subagent` 工具的 `thinking` 参数描述和扩展 README 只列到 `xhigh`。在扩展中同步补齐 `max`，注明可用等级取决于模型；保持现有参数传递逻辑和全局协作规范不变 |
| W50 | macOS Host 双击安装、升级与应用身份 | P2 | 待开始 | [排期方案](plans/active/20261230-mac-host-installation.md)：双击原生安装器即开始，不开终端、不等空闲、不二次确认。确认无写入风险后隔离异常会话并继续升级；失败时在安全前提下恢复原服务。实测系统授权提示、Host 与子进程权限归属，评估签名与公证 |

### 收口项要点

- **W9 附带样式小统一**：
  - **弱化上下文压缩标识**：将时间线中「上下文已压缩」的文字由强调蓝改为次级灰（`--pwa-secondary`），与工具组摘要和完成时间一致；保留居中布局、两侧细分隔线和点击查看摘要的交互。
  - **统一空状态垂直对齐**：梳理 PWA 安装引导、未配对页面等同类空状态页面的布局规则，统一垂直对齐方式。

## 已取消事项

以下旧路线图事项按新定位取消，不再开发（历史设计参考保留于原文档中）：

| 编号 | 事项 | 状态 | 取消原因 |
| --- | --- | --- | --- |
| B1 | 非阻塞扩展反馈 | 已取消 | 保持界面简洁可控，不再追平 TUI 扩展状态条、Widget 与通知展示（原方案见 [对齐指南](plans/completed/20261203-pi-parity-guide.md#b1-非阻塞扩展反馈notify--setstatus--setwidget--setworkingmessage)） |
| B2 | 阻塞式扩展交互 | 已取消 | 收敛边界，继续通过 `safeUi()` 安全取消并提示，不建设远程弹窗交互（原方案见 [对齐指南](plans/completed/20261203-pi-parity-guide.md#b2-阻塞式扩展交互弹窗select--confirm--input--editor)） |
| C1 | 会话树查看、分支切换与分叉 | 已取消 | 已有消息撤回编辑（W18）与独立新会话，不做重型树状分支管理界面（原方案见 [对齐指南](plans/completed/20261203-pi-parity-guide.md#c1-会话树查看与分支切换treeforkclone)） |
| C2b | 授权项目下终端 Pi 会话的浏览与接管 | 已取消 | Pi Deck 已作为主力图形端替代终端，不再建设终端会话扫描与接管（原方案见 [对齐指南](plans/completed/20261203-pi-parity-guide.md#c2b-终端会话浏览与接管)） |
| W33 | 统一会话实例的启动与停止流程 | 已取消 | 按需恢复和自动回收直接复用 Host 现有启停流程，不单独重构（[原方案归档](plans/completed/20261221-host-session-lifecycle.md)） |

## 已完成基线里程碑

| 编号 | 事项 | 状态 | 说明 |
| --- | --- | --- | --- |
| M1 | Protocol v3、Relay 与 Host/SDK Worker 基础 | 已完成 | 协议契约见 [Protocol v3](reference/protocol-v3.md) |
| M2 | PWA 设备控制台与工作区迁入 | 已完成 | 零 Worker 配对、项目与槽位管理 |
| M3 | 原生会话历史与实时交互等价 | 已完成 | 分页历史、投递证明、流式输出、排队、附件与文件、工具详情、状态栏 |
| M4 | macOS LaunchAgent、Host 打包、自托管部署与 npm 0.1.0 首发 | 已完成 | 运维与发版见 [DEPLOYMENT](DEPLOYMENT.md) |
| M5 | CI 并行化与本机 macOS PR 门禁 | 已完成 | `pnpm verify:macos:pr` / `pnpm verify:macos` |
| M6 | 个人发版提速与合并前门禁 | 已完成 | [方案与验收记录](plans/completed/20261218-release-simplification.md)：E2E 并行、必需汇总检查、最新基线与无绕过门禁、本机按需验证；移除合入后重复 Verify 与 `reuse` |
| M7 | 多版本发布与部署机制重构 | 已完成 | [实施方案与验收记录](plans/completed/20261228-air-release-channels.md#八生产发布与真机验收)：双渠道、组件按需构建、兼容 Relay 选路和 GitHub 双架构离线包分发。已验证 Preview 首次切站、增量发布及 Mac 独立升级；耗时与稳定性由 M8 跟进 |
| M8 | Preview 发布提速与测试稳定性 | 已完成 | [#142](https://github.com/yefengr/pi-deck/pull/142) 已交付发布计时与失败留证、普通业务 Quick、累计验证与同树复用、[精确晋升](DEPLOYMENT.md#正式版精确晋升)及中断冒烟实例回收。macOS arm64 真实 Host E2E 三组对照 390/390 通过，双 worker 中位耗时从 19 分 09 秒降至 10 分 07 秒（缩短 47.2%）。**效果待观察**：[RC.10](https://github.com/yefengr/pi-deck/releases/tag/air-v1.0.0-rc.10) 走 Full 并新封装 Host，首次发布成功，最终提交至回执 64 分 41 秒。后续 3～5 次正常发布分 Quick/Full、Host 复用/新封装记录首轮成功率、重复验证次数和总耗时，重点看普通业务能否达到 [M7 耗时目标](plans/completed/20261228-air-release-channels.md#发布耗时与重跑) |

## 已交付的 Pi 能力与宿主接入

B3 提供通用宿主生命周期。Deck 内置工作树工具按 B4 使用独立会话，来源会话保持原位。

| 编号 | 阶段 | 事项 | 优先级 | 状态 | 详细方案 |
| --- | --- | --- | --- | --- | --- |
| A1 | 阶段 A | 命令发现、`/` 补全与自定义压缩指令 | P0 | 已完成 | [归档方案](plans/completed/20261203-a1-commands-and-compact.md) · [PR #5](https://github.com/yefengr/pi-deck/pull/5) |
| A2 | 阶段 A | 模型可用思考级别约束与自动重试可见性 | P0 | 已完成 | [对齐指南（A2）](plans/completed/20261203-pi-parity-guide.md#a2-模型可用思考级别约束与自动重试可见性) · [PR #7](https://github.com/yefengr/pi-deck/pull/7) |
| A3 | 阶段 A | 会话命名（`/name`）与热重载（`/reload`） | P0 | 已完成 | [对齐指南（A3）](plans/completed/20261203-pi-parity-guide.md#a3-会话命名name与热重载reload) · [首条正文或委派标题自动命名](../host/README.md#会话名称) |
| B3 | 阶段 B | 通用宿主生命周期接入与工作树闭环 | P1 | 已完成 | [归档方案](plans/completed/20261211-host-lifecycle-workspaces.md) |
| B4 | 阶段 B | 工作树与独立会话：统一创建、受管独占、安全清理及移除后只读回查 | P1 | 已完成 | [归档方案](plans/completed/20261213-worktree-independent-sessions.md) · [配套切换](DEPLOYMENT.md#工作区生命周期配套切换) |
| W52 | Host / PWA / 协议 | Agent 运行环境管理与诊断 | P0 | 已完成 | 每次启动 Worker 时按目标目录获取登录环境，提供[本机诊断与旧配置迁移说明](../host/README.md#agent-运行环境与本机诊断)。见[方案与本地验收记录](plans/completed/20261230-worker-development-environment.md#四2026-12-31-本地验收)。 |
| W48 | Host / PWA | Mac 离线包内置搜索工具 | P2 | 已完成 | 2026-12-31 本地交付；内置 `rg`、`fd`，沿用 Pi 查找顺序，保留已有文件。Git、npm、FFmpeg、FFprobe 不随包提供，相关操作按需提示。[方案与验收](plans/completed/20261231-bundled-search-tools.md) |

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
| W12 | PWA / Host / 扩展 | 供应商与账号管理、新会话预选和按会话切组 | P1 | 已完成 | [归档方案](plans/completed/20261214-provider-manager.md) · [配套切换](DEPLOYMENT.md#供应商管理配套切换)；后续[模型分组 V4](plans/completed/20261217-model-groups.md)（[PR #72](https://github.com/yefengr/pi-deck/pull/72)）支持[同组混用订阅模型与 API 模型](reference/protocol-v3.md#供应商管理与会话选择)，每个模型 ID 只绑定一条线路 |
| C2a | PWA / Host / 协议 | 已停止受管会话按需分页回查，无需启动 Worker | P0 | 已完成 | [只读回查与验收记录](plans/completed/20261203-pi-parity-guide.md#c2a-受管会话只读回查) |
| W13 | PWA / Host | 会话体验返修与回归验收 | P1 | 已完成 | [会话返回、历史、首屏、附件与操作体验](plans/completed/20261213-pwa-session-experience.md#本轮验收记录)；iOS 主屏真机与读屏待补验 |
| W14 | PWA / Host / 协议 | 统一新建入口，移除 Deck `/new`，保留扩展迁移与存量历史 | P0 | 已完成 | [会话体验前置批](plans/completed/20261213-pwa-session-experience.md#前置批统一新建入口) |
| W15 | PWA / Host / 协议 | 供应商额度后台刷新与 PWA 实时展示 | P1 | 已完成 | [归档方案与验收记录](plans/completed/20261218-provider-quota.md) · [配套切换](DEPLOYMENT.md#供应商管理配套切换) |
| W16 | PWA | 新建会话首条消息可靠交接与原会话重试 | P1 | 已完成 | [归档方案与验收记录](plans/completed/20261218-pwa-first-message.md) · [部署与上线记录](DEPLOYMENT.md#首条消息交接与原会话重试) |
| W17 | PWA / Host | 切模型后的过程组闪烁修复 | P1 | 已完成 | [关联修复、完整工具身份与验证记录](plans/completed/20261218-model-switch-process-flicker.md) · [PR #78](https://github.com/yefengr/pi-deck/pull/78) 已合入 `main`，保留现有 300ms 展示时长 |
| W18 | PWA / Host / 协议 | 消息撤回编辑 | P2 | 已完成 | [原生导航、整组草稿保护与验收记录](plans/completed/20261219-message-withdraw.md#九本地验收记录)，任意当前分支用户消息可回到发送前，保留原分支；[PR #81](https://github.com/yefengr/pi-deck/pull/81) |
| W19 | Host | Host 重启后的会话恢复 | P0 | 已完成 | [自动恢复与本地验收记录](plans/completed/20261220-host-session-recovery.md#6-本地验收记录)，正常或异常重启后安全重开未主动停止的非空会话，不续跑任务；已通过完整 macOS 验证和本机服务重启实测；[PR #84](https://github.com/yefengr/pi-deck/pull/84) |
| W20 | PWA / Host / 协议 | 会话文件路径直达预览与默认路径输出 | P1 | 已完成 | [方案与本地验收记录](plans/completed/20261219-session-file-references.md#五本地验收记录)，在线会话按需打开助手正文中的 Markdown 文件链接，重开读取最新内容；[配套切换](DEPLOYMENT.md#会话文件链接) |
| W21 | PWA | 移除工具最短 300ms 展示期 | P2 | 已完成 | [工具结果原位接管](DESIGN.md#组件规则)，保留 120ms 新行间隔、正文收尾和排队交接；空闲时间计入行间隔，组头文字不叠加显示 |
| W23 | PWA / Host / 协议 | 消息推送通知（桌面原生 + 手机锁屏） | P1 | 已完成 | RC.6 发布，支持 Host 直推、跨端免打扰与已读，点击通知进入会话最新位置。见[归档方案与验证记录](plans/completed/20261229-session-notifications.md) · [PR #131](https://github.com/yefengr/pi-deck/pull/131) · [使用说明](../host/docs/sessions.md#会话完成通知) |
| W25 | PWA | 会话侧栏与分屏阅读器 | P1 | 已完成 | [方案与本地验收记录](plans/completed/20261221-pwa-reader-sidebar.md#六本地验收记录)，桌面可边读边聊、独立调宽和滚动，状态卡为阅读器让位；支持常驻目录，手机看图直达灯箱 |
| W26 | PWA / Host / 协议 | 会话列表与切换稳定性专项 | P1 | 已完成 | [Host 分页](reference/protocol-v3.md#5-控制内层)与列表按 Pi 原始创建时间组内倒序；正常动效下验证双向切换、快速改选、窄屏抽屉和工具摘要，已就绪的缓存正文与标题同步接管，菜单及状态卡稳定。后续[桌面会话状态卡常驻与折叠](plans/completed/20261221-pwa-session-status-card.md)由 [PR #88](https://github.com/yefengr/pi-deck/pull/88) 交付 |
| W31 | PWA / Host / 协议 | PWA 消息与附件体验专项 | P1 | 已完成 | [消息与附件](plans/completed/20261220-pwa-message-attachments.md)：气泡操作、预览与原件缓存、引用版本核验、逐件上传与下一条草稿；[Host 执行归属与共享队列](plans/completed/20261221-host-execution-ownership.md)：同一会话的授权端可查看、撤回和插队，私有回执仍隔离。见 [PR #89](https://github.com/yefengr/pi-deck/pull/89) · [配套切换](DEPLOYMENT.md#host-执行归属与共享队列) |
| W34 | PWA / Host / 协议 | 会话切换、实时连接与 Worker 生命周期 | P1 | 已完成 | [方案与本地验收记录](plans/completed/20261221-session-lifecycle.md#六本地验收记录)：切换会话保留同步，读文件和工具详情不启动 Worker；执行时按需恢复，连续安全空闲 30 分钟后回收，同树可提前交接。见[配套切换](DEPLOYMENT.md#会话按需恢复与只读资源) |
| W35 | PWA | 置顶操作提速与列表过渡 | P1 | 已完成 | 2026-12-23 本地交付；请求与菜单退场并行，临时换位与 Host 确认分离，补齐旧读取保护和分组／会话行过渡。按[实施与验收](plans/completed/20261223-session-interaction-adjustments.md#w35-置顶与列表过渡)通过类型、lint、单测、浏览器回归、构建及独立审查；已核验桌面／窄屏正常动效与[置顶在途截图](assets/pwa-scenes/README.md#2-跨电脑工作区与电脑管理) |
| W36 | PWA / Host / 协议 | 最近确认状态、统一状态展示与新会话预览 | P1 | 已完成 | 2026-12-23 本地交付；[最近确认状态](plans/completed/20261223-session-interaction-adjustments.md#w36-最后确认信息)保留会话信息和独立确认时间。[首发交接](plans/completed/20261223-session-launch-preview.md)补齐模型线路、额度和目标工作区 Git 预览，直至正式状态接管；卡片与抽屉共享开合，长名称按需查看全文。通过类型、lint、构建、浏览器与真实 Host 回归及独立复审，已核验正常动效、快速反向、减少动态效果与[桌面／触屏仿真截图](assets/pwa-scenes/README.md) |
| W37 | PWA | 继续对话时的界面与发送交接 | P1 | 已完成 | 2026-12-24 本地交付；[恢复发送](plans/completed/20261223-session-interaction-adjustments.md#w37-恢复发送交接)立即显示待发气泡，保留阅读位置与下一条输入。切换会话后原目标继续发送，普通在线附件同样适用。已核对失败与查账、分支变更、前后台唯一投递及桌面／窄屏正常动效，见[分段实测](plans/completed/20261223-session-interaction-adjustments.md#5-验收与交付) |
| W38 | PWA / Host / 协议 | 模型错误提示与蓝点已读修复 | P1 | 已完成 | 2026-12-24 本地交付；安全展示和复制原语言错误详情，清理旧缓存原文。重试期间不提前提醒，按最终结果实际可见确认已读。默认并发工作树测试曾超时，Host 4 并发全量通过，见[方案与验收记录](plans/completed/20261224-model-error-and-read-receipt.md#2026-12-24-本地验收记录) |
| W41 | PWA | 会话状态完整恢复与新会话额度预览 | P1 | 已完成 | 2026-12-24 本地交付；已有会话恢复各自的最近确认信息、扩展和余额，输入框可查看渠道。新会话只读取同配对、项目与分组的额度，按真实结果逐项接管。已验证离线重开、切换、首发、清理与写入失败恢复，完成独立复审和[桌面／窄屏复拍](assets/pwa-scenes/README.md)。见[额度与分组](ARCHITECTURE.md#34-供应商与会话分组)及[使用说明](../pwa/README.md) |
| W39 | PWA / Host / 协议 | 输入区交互与操作体验优化 | P1 | 已完成 | 2026-12-25 本地交付；统一命令搜索、技能详情、行内引用和附件联动；模型与思考连续调整、后台核实及交接发送，核实失败留在原气泡。见[实施与验收](plans/completed/20261223-session-interaction-adjustments.md#w39-输入区交互与操作体验优化)。iOS Safari 与主屏真机输入待补验。 |
| W43 | PWA | 输入区组件与提示布局调整 | P1 | 已完成 | 2026-12-26 本地交付；系统提示和关联操作移到托盘、抽屉与输入卡片上方，显隐不推动聊天内容；草稿和附件仍按原规则避让。见[布局与验收](plans/completed/20261225-composer-hint-layout.md)。iOS Safari 与主屏真机软键盘待补验。 |
| W40 | PWA | 全局会话分页与重连稳定性 | P1 | 已完成 | 2026-12-26 本地交付；桌面和手机按全局顺序每批展示 32 条（含置顶），近底续读，失败统一重试。恢复期间保留分组、高亮与阅读位置，整站失联仅主动下翻追加本地尾部。已验证双端浏览器动效与真实 Host 按需翻页；iPhone 真机锁屏待补验。见[架构](ARCHITECTURE.md)、[侧栏规则](DESIGN.md#布局与导航)和[双端截图](assets/pwa-scenes/README.md)。 |
| W42 | PWA / Host | 每轮交付文件的预览、直接下载与图片展示 | P1 | 已完成 | 2026-12-26 本地交付；成功交付物在轮次结束后归集到回复下方，支持直接下载、按需预览和小图内联。手机正文图片直接进入灯箱。见[方案与验收记录](plans/completed/20261226-file-delivery.md#2026-12-26-本地验收记录)，含基线失败项与真机待验范围。 |
| W27 | PWA / Host / 协议 | MP4 视频播放 | P1 | 已完成 | 2026-12-26 本地交付；会话静态封面，按需完整加载后播放。桌面支持分栏、抽屉和放大，手机直达灯箱。Host 可选用 FFmpeg 提取交付封面。见[方案与验收记录](plans/completed/20261226-mp4-playback.md)。 |
| W45 | PWA | 会话交付的图片、视频与媒体组 | P1 | 已完成 | RC.8 发布，单件等比展示，同轮连续图视频自动成组，支持折叠、组内切换与清单逐件下载。见[归档方案与交付记录](plans/completed/20261226-media-delivery-layout.md) · [PR #134](https://github.com/yefengr/pi-deck/pull/134) |
| W51 | PWA | Pi Air 标识与 PWA 场景应用 | P2 | 已完成 | [PR #132](https://github.com/yefengr/pi-deck/pull/132) 随 RC.7 发布；完整标识以 Air 替代 i 的圆点，仅 favicon 使用简化 Pi。导航保留纯文字，新会话与启动页使用单色标识，安装引导展示应用图标，无在线电脑时使用功能图标，设置页不加标识。见[定稿与验收方案](plans/completed/20261229-pwa-brand-mark.md)。 |

## 状态流转约定

1. 候选事项确认排期后，从 [BACKLOG](BACKLOG.md) 移入本文首表并设状态为 `待开始`。
2. 单个事项收官时：先同步有效事实到长期文档（如 [ARCHITECTURE](ARCHITECTURE.md)、[Protocol v3](reference/protocol-v3.md)、[DEPLOYMENT](DEPLOYMENT.md)），再在整份方案全部结束时归档至 `docs/plans/completed/`，最后将对应条目从首表移到交付记录并更新状态。跨阶段方案保留在 `active/`，同一编号只登记一次。
