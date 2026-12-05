# PWA 会话优先工作区重构方案

> 项目状态见 [ROADMAP](../../ROADMAP.md)（W1）。
> 创建日期：2026-12-04（基线：`main` / PWA `0.0.46` / Outer v3 · Control v1 · Session v2）
> 交互原型：[`docs/prototypes/20261204-chat-first-workspace/`](../../prototypes/20261204-chat-first-workspace/index.html)（本地预览：`python3 -m http.server 4179 --directory docs/prototypes/20261204-chat-first-workspace`）

## 1. 目标与结论

把 PWA 从「设备控制台 + 在线 Pi 选择」的 Pi Reach 遗留结构，重构为对齐 ChatGPT / Claude 桌面端的**会话优先工作区**：

1. 打开页面直接进入会话界面，不再先落到「项目与实例」控制台。
2. 侧栏以「新会话」和**在线会话 / 离线会话**两组为主，**多台已配对电脑的会话聚合在同一列表**，每行标注 `电脑 · 项目`；仅有未确认操作时显示查询入口。
3. 移除 Pi Reach 时代的中转屏与概念：设备控制台页、`ChoosePiWorkspace`、`NoPiWorkspace`、`ChooseComputerWorkspace`、「在线 Pi」「本地历史」分组、「项目与实例」入口。
4. 新会话采用**方案 A**：选好电脑与项目后，提交第一条消息才向 Host 发 `start_slot`；打开空态、切换目标都不启动 Worker。
5. 离线会话（已停止槽位）原地恢复：点击「恢复会话」或直接发送消息，成功后自动移入在线分组。

**范围**：只改 PWA，沿用 Outer v3、Control v1、Session v2；不改 Host、Relay 或协议，不新增操作快照、Host 活动时间、精确总数或版本探测。采用当前 Host 能力，查账只查询，列表允许短暂滞后。

**切换前提**：目前只有项目所有者使用，可以手动清除本地数据重新开始。不做旧数据迁移、混版本兼容或回滚；也不实现自动清库。开发切片不要求独立发布，切换步骤见 §10。

不变：租约与 Owner 隔离、时间线、流式输出、阅读器、附件、工具详情等现行能力。A3 会话命名（`/name`）不在本方案范围，A3 前隐藏会话重命名。

## 2. 现状问题（来自代码与截图评审）

| 问题 | 位置 | 影响 |
| --- | --- | --- |
| 默认 `consoleActive = true`，且 `allowAutomaticSelection: false` | `pwa-app.tsx`、`use-active-endpoint-selection.ts` | 打开/切换电脑先进控制台，需再点「进入会话」 |
| 同一会话分裂在三处：控制台槽位、侧栏在线 Pi、侧栏本地历史 | `device-console.tsx`、`workspace-view.tsx`、`navigationHistory` 去重逻辑 | 用户无法把「停止后的实例」与「历史标题」对应 |
| 单电脑视角：侧栏只显示当前电脑 | `WorkspaceRunningPiSection` 按 `activeDevice` 过滤 | 多电脑需反复切换 |
| 多个中转屏与专用术语 | `workspace-content.tsx` 的 `ChoosePi/NoPi/ChooseComputer` | 流程冗长 |

## 3. 目标信息架构

```text
Pi Deck PWA
├─ 侧栏（桌面悬浮 / 移动 Drawer）
│  ├─ [+ 新会话]
│  ├─ 待确认操作 N          ← 仅 >0；启动/恢复未确认时出现
│  ├─ 在线会话              ← 在线电脑已发现的端点及已确认的 starting/ready/running/stopping 槽位
│  ├─ 离线会话              ← 已停止/失败/崩溃/未知槽位 + 离线电脑/旧会话的本地历史
│  └─ 底部：已配对电脑（在线数 / 总数，打开管理面板） + 设置
├─ 主区
│  ├─ 会话标题区（会话名 + `电脑 · 项目`；仅非在线态显示状态标签）
│  ├─ 时间线 / 新会话空态
│  └─ Composer
└─ 右侧只读会话状态卡（> 1280px）；≤ 1280px 改由顶栏 ⓘ 按钮弹出
```

### 3.1 会话统一模型（核心数据层）

新增前端视图模型 `UnifiedSession`，基于三类数据归并：

| 来源 | 提供 |
| --- | --- |
| Control v1 `list_slots` | `slot_id`、`session_id`、`project_id`、`state`、`runtime_instance_id`；通过 `next_cursor` 分页 |
| Relay `device_snapshot` 在线端点（`useEndpointRegistry`） | 在线与否、`endpoint_id` / `runtime_instance_id`、显示名、`started_at`、`working`；工作目录与模型来自会话握手后的 Session v2 状态，不在该快照中 |
| IndexedDB 本地历史（`useHistorySessionList`） | 标题、更新时间、离线可读正文 |

```ts
type SessionLiveness = "online" | "stopped" | "unknown" | "device_offline" | "history_only" | "unverified";
type UnifiedSession = {
  key: string;            // `${deviceId}\0${slotId ?? endpointId ?? ""}\0${sessionId ?? ""}`
  deviceId: string; endpointId?: string; projectId?: string; slotId?: string; sessionId?: string;
  title: string;          // 本地缓存标题（含首条消息标题） → （A3 落地后）session_name → `项目名 + 短 ID`
  liveness: SessionLiveness;
  canResume: boolean;     // 控制在线，已知槽位身份及可恢复状态
  canStop: boolean;       // 控制在线，已知 ready/running 且有匹配的运行代
  working: boolean;       // 运行中，或 starting/stopping
  completedUnseen: boolean;
  updatedAt?: number;     // 只用本地历史活动时间，不把快照接收时间视为活动时间
  hasLocalHistory: boolean;
};
```

归并规则：

- **身份匹配**：槽位与本地历史只在 `deviceId + endpointId(=slotId) + sessionId` 同时一致时归并。同一槽位被 `/new` 换代后，旧会话的本地历史不再匹配当前槽位。
- `starting / ready / running / stopping` 且电脑在线 → `online`。`starting / stopping` 显示过渡态；进入实时会话还需匹配 Relay 端点并完成 Session 握手。不能因端点缺席判为已停止。
- 控制在线且已知槽位为 `stopped / failed / crashed` → `stopped`，可以恢复，不要求本地历史。`unknown` 禁止恢复、停止；电脑离线仅本地历史可读。
- 已发现的端点可以打开并握手，实际会话以匹配的 `session_ready` 为准。握手前不猜 `session_id`，不合并旧历史、不写会话级偏好；若握手发现已换成另一会话，不把旧历史或草稿带到新会话。控制结果与端点冲突时显示「状态未更新」，不开放槽位操作。
- 没有匹配槽位的本地历史作为只读条目展示（`history_only` 不表示已确认删除）。后续分页查到完全一致的身份时再合并，不能仅凭同槽位猜测。

排序：已知在线组按 `completedUnseen → working → 其余` 排序，同档按本地活动时间降序；离线组按本地活动时间降序。无本地活动时间的条目按 `key` 稳定排序，不声称跨设备全局最近。

标题优先用本地缓存，缺失时用 `项目名 + 短 ID`。本端可从已确认的首条消息生成本地标题，不由启动／恢复结果生成。

## 4. 关键交互规格

### 4.1 启动与默认选择

- 已配对时优先打开上次选择的会话（偏好存 `deviceId + endpointId/slotId + sessionId`）。无可打开偏好时从已知可进入的在线会话按本地活动时间、稳定 key 选择；没有则进入「新会话」。分页或刷新不抢走当前选择。
- 偏好指向可读但不在线的会话时打开只读视图；没有缓存且无法确认就走默认选择，不自动恢复 Worker。
- 沿用当前配对、控制与会话握手流程；按实际错误提示，不按 Host 版本猜测或拦截。未配对沿用 `UnpairedWorkspace`，配对成功直接进入「新会话」。
- `consoleActive` 与「设备控制台」整体删除；`automaticSelectionPaused` 不再因控制台而暂停。

### 4.2 新会话（方案 A）

- 空态为居中的单一目标胶囊：品牌标记下方一行标题「开始新会话」，再下方是一个 `电脑 · 项目` 胶囊（如 `Demo Mac · pi-deck`）。胶囊左侧为电脑图标，右侧为展开箭头；点击打开按电脑分组的菜单，一次可选任意电脑 + 项目。
- 胶囊不放在输入框上方或输入栏内，而在顶栏与输入栏之间居中。窄屏保持同一构图；长名称在胶囊内截断，菜单内完整显示。
- 视觉规格：品牌标记 36px（触控 32px）；标题 24px／600（触控 22px）；胶囊高 44px、16px／600，`tonal` 底、胶囊圆角，电脑与项目同为主文字，使用 `·` 分隔（与侧栏 `电脑 · 项目` 一致）；箭头 14px `secondary`。不保留在线圆点：所选电脑必然在线，离线只在菜单内以文字标注。
- 新会话模式下顶栏不显示重复的「新会话」标题，居中标题是唯一一级标题；进入会话后恢复会话标题。输入框占位为「发送第一条消息…」，不重复电脑与项目。
- 菜单按电脑分组，组头为电脑图标 + 名称，离线组在右侧标注「离线」并禁用其项目；当前项用强调色对勾。菜单支持键盘：Enter 打开、方向键移动、Esc 关闭并回焦胶囊；按空间自动向上/向下展开，最高 360px 内部滚动。
- 电脑只列在线项可选（离线项禁用并标注）；切换电脑自动选该电脑第一个授权项目；记住上次选择。
- **协议边界**：Worker 启动前不展示附件、`/` 命令和模型切换；握手后按 Session v2 实际声明的能力开放。控制在线、项目已确认可选即可发起 `start_slot`，不做启动前的额外版本探测。
- 提交第一条消息时冻结正文与目标，使用现有台账记录意图后调用 `start_slot`。首条消息只按 §4.2.1 的直接回包路径交接；`draftHandoff` 如复用，只负责搬草稿，不负责投递。
- 没有在线电脑：沿用同一构图（品牌标记 + 「当前没有在线电脑」+ 一行说明 + 「管理已配对电脑」），输入框只读。电脑在线但项目尚未查到或没有授权项目时展示对应状态，不先发启动请求。

#### 4.2.1 首条消息交接

1. **只走直接回包路径**：本次启动／恢复的直接成功回包匹配原意图，才等待对应设备的槽位端点、Worker 运行代、`session_id` 和 Session 发送门槛。全匹配、用户仍在原发送流程时，才调用一次现有 `submitMessage`。刷新列表用于展示，不是正常发送的附加前置请求。
2. **未接管还是草稿**：控制超时、改选目标、离开、刷新、握手失败或身份不符时取消自动投递，保留草稿供用户确认。查账即便成功也只刷新列表，不导航、不发送；结果未知不重发控制操作。
3. **已接管按普通消息处理**：沿用现有发送、草稿存储和回执流程；交接时清除已接管正文的原草稿，不把它恢复为可重发草稿。不为首条消息新增投递台账或跨刷新恢复入口；刷新后允许失去该条临时投递状态，不自动补发。

真实 Host 的直接成功回包为 `ready`；不要求 E2E 先看到 `starting` 行。

### 4.3 离线会话与原地恢复

- 点击离线会话立即展示本地缓存（只读）。
- 确认可恢复时，Composer 提示行显示「实例已停止 · 发送消息自动恢复」和「恢复会话」；两者都调用 `resume_slot`（带原 `slot_id + session_id`）。只点按钮不发送消息；随发送触发的恢复按 §4.2.1 交接。无需重复的顶部横幅。
- 仅直接恢复成功且回包绑定原 `slot_id + session_id` 时，接续等待匹配的端点、运行代及握手；查账结果不触发发送。
- `history_only` 及未核对的历史只读，不显示恢复；电脑在线不等于可恢复。
- `unknown`：保留顶部醒目警示 + 禁用恢复 + 输入区只读（红线：不自动恢复、不杀进程）。
- `device_offline`：输入区只读，提示「电脑当前离线」。
- 无本地缓存的已停止槽位（换设备/换浏览器）：展示「本地暂无历史缓存」空态与「恢复会话」，恢复后由 Host 原生历史分页同步。

### 4.4 幂等与「结果未确认」

复用现有 `OperationLedger` 和 Control v1 的结算规则。启动／恢复超时或回包丢失时，**不自动重发、不为同一待确认意图另建请求**；侧栏只有一个轻量「待确认操作」入口，能跨会话、电脑和同标签刷新找回现有控制意图。

- 查询仅限同设备和同一认证 Owner，`get_operation_result` 的 `target_request_id` 使用原操作 ID；可以走新的控制连接，旧连接迟到回包不混用。
- 查询成功只确认有对应记录并按现有规则结算、刷新 `list_slots`。查询所附槽位不是操作完成快照，不覆盖列表，也不是发送凭据。`not_found`、`unauthorized` 或传输失败不能证明原请求未执行，继续保留待确认状态。

### 4.5 会话操作

- 侧栏行尾悬停显示 `…` 菜单（触屏隐藏，改用顶栏 `…`）：停止实例（在线）、恢复（已停止）；会话重命名在 A3 落地前不提供，菜单不显示该入口，A3 落地后再加回。停止不再常显方块按钮，防止误触。
- 「停止实例」作用于 Worker，不是删除会话。仍使用 `stop_slot` 并要求所见 `runtime_instance_id` 匹配；只对已知 `ready/running` 且运行代匹配的槽位开放。停止结果或后续刷新确认终态后迁移分组，不从端点消失推断 `stopped`。
- 「停止实例」不再放在只读状态卡里，状态卡保持纯只读。

### 4.6 电脑管理

底部「已配对电脑」入口继续使用现有电脑面板的容器：桌面从入口向上打开 Popover，移动端使用底部 Drawer，不新增居中 Modal。内容由「选择当前电脑」改为「管理电脑」：显示在线状态，提供重命名、删除配对、配对新电脑。授权项目在新会话目标菜单分页展示，电脑面板不显示项目总数。复用 `WorkspaceDeviceControl` 中的 `ComputerRow` / `ComputerActionsMenu`、`RenamePairingDialog`、`PairingDialog`、`ConfirmActionDialog`。

- 入口只显示文字计数（如「2/3 台在线」），不放在线状态圆点；在线状态在面板行内以圆点 + 文字呈现，离线行为灰色点 + 「离线」。
- 面板行尾 `…` 菜单提供重命名与删除配对；删除配对沿用确认弹窗。面板底部保留「配对新电脑」。
- 设置页不重复展示已配对电脑，也不提供第二个「配对新电脑」入口；设备管理唯一入口是侧栏底部。设置页只保留应用级偏好（外观、连接与数据等）。

### 4.7 布局细节

- 侧栏「新会话」不提供键盘快捷键，不显示 `⌘N`；沿用 DESIGN「不为新会话、压缩或停止新增快捷键」的现有规则。
- 顶栏会话名旁**不再放常驻「在线」胶囊**；按需标注「已停止」「状态未知」「电脑离线」「状态未更新」或「只读历史」。
- 侧栏收起后左上并排「展开侧栏」+「新会话」两个图标。
- 会话状态入口在 `≤ 1280px` 出现（与右侧状态卡的 `> 1280px` 严格互补，修复现有原型 768–1280px 断档）。
- 窄屏布局、移动 Drawer、`768px` 断点、`44px` 点击区、字号档位、安全区、动效 token 全部沿用现有规范。

## 5. 代码改造设计

### 5.1 PWA 新增与复用

| 文件 | 职责 |
| --- | --- |
| `lib/pwa/unified-sessions.ts` | `UnifiedSession` 身份匹配、`history_only` / `canResume`、归并与排序（纯函数，Node 单测） |
| `lib/pwa/use-unified-sessions.ts` | 聚合已配对电脑的槽位、端点和本地历史，按设备处理现有游标与刷新 |
| `lib/pwa/use-session-launcher.ts` | 从 `use-device-console.ts` 复用控制、结算及台账；只接直接成功后的发送交接 |
| `components/pwa/new-session-workspace.tsx` | 新会话空态：居中标题 + 目标胶囊、按电脑分组的菜单（键盘可操作、窄屏截断、无在线电脑态） |
| `components/pwa/session-navigation.tsx` | 桌面与 Drawer 共用的会话列表、行内与顶栏停止／恢复菜单、待确认操作入口；A3 前不显示会话重命名 |
| `components/pwa/workspace-device-control.tsx` | 复用已配对电脑面板（桌面 Popover / 移动 Drawer），提供重命名、删除配对、配对新电脑 |

### 5.2 重构 / 删除

| 文件 | 处理 |
| --- | --- |
| `pwa-app.tsx`（约 1635 行） | 删除 `consoleActive`、`DeviceConsole` 分支、`WorkspacePlaceholderKind`、`ChooseComputer/ChoosePi/NoPi` 渲染分支；`navigation` 改用统一会话并接入「待确认操作」入口；借机把超大文件中与导航/选择有关的逻辑拆出独立 hook（遵循单文件职责与长度约束） |
| `workspace-view.tsx` | `WorkspaceRunningPiSection`、`WorkspaceHistorySection`、`WorkspaceConsoleEntry` 由 `session-navigation.tsx` 取代；`displayDevice`/`cwdName` 等工具函数保留导出 |
| `workspace-content.tsx` | 正式入口不再进入选择电脑、选择 Pi 或无 Pi 中转屏；保留未配对、连接反馈、历史和时间线组件。既有独立布局、排序回归夹具可使用旧组件。 |
| `device-console.tsx` / `.css` / 相关测试 | 删除；`SlotRow` 中的按钮可用性判定（`canEnter/canStop/canResume`）迁入 `unified-sessions.ts` |
| `use-device-console.ts` | 业务逻辑迁入 `use-session-launcher.ts`，保留对应的错误码白名单与结算规则 |
| 本地存储 | 沿用现有库。不新增会话数据库、迁移、兼容读回或自动清理。 |
| 时间线与附件 | 保留现有投递、历史与渲染能力及测试，包括现行 Host 返回的内联图片、附件元信息和队列投影。W1 不做时间线兼容代码专项清理。 |
| `pwa-app.tsx` 会话分支 | 不为新工作区设计旧 Worker 专用流程；保留当前 Session v2 握手、发送门槛、可选能力判定及连接失败处理。 |
| `use-active-endpoint-selection.ts` | 改用新的会话级偏好键（`deviceId + endpointId/slotId + sessionId`）；删除旧 `active_device` / `active_endpoint:<deviceId>` 的读取、写入与迁移 |
| `workspace-device-control.tsx` | 底部「电脑选择」下拉改为打开管理面板，不再承担「当前电脑」语义；`ComputerRow` 等被复用 |
| i18n（`lib/i18n/messages/en.ts`、`zh.ts`） | 删除 `console.*`、`navigation.onlinePi/localHistory/...` 无用项；新增会话分组、新会话、待确认操作与首条消息状态文案；`messages.node.test.ts` 保持中英结构一致 |

### 5.3 多电脑聚合的连接策略

当前 `use-device-console` 只对 `activeDevice` 建立控制连接。聚合侧栏需要同时读取所有在线电脑的 `list_slots`：

- 复用 Relay 的 `onlineDevices`，按「设备 + 控制代次」管理 `ControlClient`。聚合只发读取请求；启动、恢复和停止由操作入口复用相同设备的控制路由。离线、换代或卸载时关闭旧客户端，拒绝迟到响应，但不清除持久化台账。
- 各设备先读第一页；组尾「加载更多会话」按该设备的 `next_cursor` 续页，无游标即读完。暂不显示在线／离线分组数，不为计数扫全量；项目选择器独立分页。游标失效时从首页重读，旧页不作为新一轮权威结果。
- 上线、换代、端点变化、本端操作结算、回到前台时刷新，侧栏提供一个手动刷新入口。没有发现事件的同槽 `/new` 等变化可在下次刷新或实际打开时确认；首版不做常驻轮询、分级补查、定时过期或专用调度器。
- 端点消失且槽位还未确认终态时显示「状态未更新」，不开放恢复。读取失败不影响其他电脑；已读缓存仍可展示。若 Host 拒绝旧目标，保留失败提示并刷新，不自动重试原操作。后台刷新不切换所选会话。
- Session v2 通道仍只为当前打开的会话建立。控制响应严格匹配设备、控制代次、页面 channel、请求 ID 和响应类型；不对控制入口发送 `session_hello`。

## 6. 文档与规范同步

按仓库治理规则，更新各自的**唯一权威来源**：

| 文档 | 变更 |
| --- | --- |
| [README.md](../../../README.md) / [pwa/README.md](../../../pwa/README.md) | 会话优先工作区、首次配对与首条消息启动。 |
| [docs/DESIGN.md](../../DESIGN.md) | 「布局与导航」「侧栏」「卡片」「主区空状态」「桌面键盘」章节：删除控制台入口与「在线 Pi/本地历史」分组；新增「会话分组」「新会话空态（居中标题 + 目标胶囊）」「行内操作菜单」「电脑管理面板（桌面 Popover / 移动 Drawer）」；侧栏电脑入口改为两行计数且无在线点；新增「待确认操作」入口、`history_only` 只读态与首条消息交接状态规则；新会话隐藏顶栏标题；替换旧「向 Pi 发送消息开始 + 目录·模型·思考级别」空态；设置页不重复电脑管理；桌面键盘保持不新增新会话快捷键 |
| [docs/ARCHITECTURE.md](../../ARCHITECTURE.md) | 更新 PWA 按设备读取和首条消息启动流程；协议与部署文档不因 W1 增加发版例外。 |
| [pwa/AGENTS.md](../../../pwa/AGENTS.md) | 更新配对落点；保留控制与会话分离、缓存不作授权、台账与投递不自动重发的约束。 |
| [docs/assets/pwa-scenes/](../../assets/pwa-scenes/README.md) | 重新生成场景截图（`pnpm --filter pwa screenshots:scenes`）；README 场景表删除「设备、项目和 Pi 控制台」并改写导航相关条目 |
| [docs/ROADMAP.md](../../ROADMAP.md) | W1 的项目级状态来源，按实际推进更新。 |

## 7. 测试计划

| 层 | 内容 |
| --- | --- |
| 单测 | 设备／槽位／会话身份归并、只读历史、本地排序和分页；原控制台的台账幂等、弱网只查询、`unknown` 禁止停止／恢复；查账不触发消息，直接成功只交接一次，错目标不投递。 |
| 组件测试（Browser Mode） | 在线／离线组，第 33 条按游标加载，端点消失不开放恢复，手动刷新能更新，单设备失败不拖垮列表；待确认控制操作跨会话与同标签刷新可找回；新会话、电脑管理及状态入口的键盘、触屏、窄屏和焦点。 |
| 守卫与直接消费者 | 保留有效的台账、双标签、配对、抽屉、时间线和附件用例；入口或组件变更时同一切片更新开发场景、截图夹具和真实 Host 公共夹具。叠层变更登记到 `design-layers.json`，更新相关样式守卫。 |
| 真实 Host E2E | `pnpm --filter pwa test:e2e:host`：临时 HOME / loopback，使用现有 Host、Relay 与协议；干净 PWA 配对且零 Worker；首条消息启动后，握手前不发、就绪后只发一次；启动回包丢失时只查账，草稿待用户确认；刷新不把已接管消息变回草稿；停止与恢复、两台临时 Host 聚合。另一标签同槽 `/new` 后，打开或刷新不把旧历史串到新会话。 |
| 收口 | 根级 `pnpm verify`、受影响组件与真实 Host E2E；按项目门禁执行 `pnpm verify:macos`、`git diff --check`，真机 iOS 安装模式单独验收。 |

## 8. 实施切片

切片只用于开发和验收，不要求独立发布；没有协议或 Host 前置切片。

| 切片 | 内容 | 验收 |
| --- | --- | --- |
| S1 | 复用 Control v1、现有台账；接入会话归并、游标分页和按事件／手动刷新 | 跨电脑聚合；第 33 条可加载；旧历史不误恢复；单设备失败可降级 |
| S2 | 接入新会话和离线原地恢复、直接回包后的一次性交接、轻量查账入口 | 就绪后只发一次；查账不发；切目标、断线与刷新不误投 |
| S3 | 切换默认入口，接入电脑管理并去掉旧控制台；同切片迁移入口测试及夹具，同步文档和场景截图 | 打开即会话；现行时间线能力与受影响验证全部通过 |

## 9. 实施关注点

- **可接受的延迟**：列表不保证跨标签实时；当前会话与控制操作仍以现有握手和 Host 校验为准。只需要打开目标或普通刷新即可拿到现有接口提供的状态。
- **首版取舍**：不承诺跨电脑精确最近、跨刷新恢复首条消息的临时投递状态，也不为升级设计兼容路径；确有需求时另立事项，不作为 W1 前置。

## 10. 切换与可选手动重置

1. 在临时环境用现有 Host、Relay 验收新版 PWA，再切换 PWA；已安装的 PWA 也加载新版。不需要重新部署 Host 或 Relay。
2. 如希望从头开始，使用者可手动清空 PWA 站点数据再配对；**W1 不要求重置 Host**，不触碰 Pi 原生会话目录和配置。PWA 数据清除也不会撤销 Host 上的旧授权。

不实现自动清理、迁移或回滚。日常刷新或重连不触发重置。
