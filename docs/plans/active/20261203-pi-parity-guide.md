# Pi 能力对齐实施指南（阶段 A / B / C）

> 状态来源：[ROADMAP](../../ROADMAP.md)（本方案不独立维护项目级状态）
> 创建日期：2026-12-03（基线：Pi SDK `1.7.0`、Protocol v3 / Control v1 / Session v2）

本文保留方案创建时的 SDK 基线。后续实施以 [Host 锁定的 Pi SDK](../../../host/package.json) 和现有协议为准。候选拓展项见 [BACKLOG](../../BACKLOG.md)，系统架构与安全红线见 [ARCHITECTURE](../../ARCHITECTURE.md) 与 [AGENTS.md](../../../AGENTS.md)。

---

## 1. 通用实施纪律

每个切片开工与收口须遵守：

1. **先契约后实现**：先更新 `packages/protocol/` 与 [Protocol v3](../../reference/protocol-v3.md)，运行 `pnpm --filter @pi-deck/protocol build` 并补齐编解码/预算单测。
2. **遵循 [开发原则](../../../AGENTS.md#开发原则)**：先核对锁定版本的 Pi SDK 与 Pi TUI，已有能力和默认语义直接复用；新切片按受影响组件的配套版本验收，不新增旧版混跑方案。
3. **三层自动化验收**：Protocol 契约测试 + Host Node 集成测试（临时 HOME/loopback 假模型）+ PWA 组件与真实 Host E2E 测试。
4. **验证与发布**：日常改动跑 `pnpm verify:macos:pr`，改动布局/动效/运行时/依赖跑 `pnpm verify:macos`；涉及协议变更时按 [DEPLOYMENT](../../DEPLOYMENT.md#候选staging-与生产晋升) 核对配套版本及切换顺序。

---

## 2. 阶段 A · 日常高频体验对齐

### A1. 命令发现、`/` 补全与自定义压缩指令

实施范围、协议、验收和同版切换约束见 [A1 归档方案](../completed/20261203-a1-commands-and-compact.md)。

### A2. 模型可用思考级别约束与自动重试可见性

A2.1 先于 A2.2 交付。下文保留 A2 当时采用的新旧端混跑策略，不作为后续切片的要求。

#### A2.1 当前模型的思考档位

- Host 使用 Pi SDK `getAvailableThinkingLevels()`，将列表和同一次读回的实际生效档位一起返回。切换模型后以 SDK 实际值为准，`thinking_set` 保留 SDK 对不支持档位的校正。
- 旧端会拒绝未知字段，所以正式会话保留现有请求；独立只读探针拿到匹配回显后，才请求携带档位的回复。协议细节见 [Session v2](../../reference/protocol-v3.md#6-受管会话内层)。没有回显时维持旧行为；已确认支持但还没取得列表时不展示猜测档位。
- 验收：不推理的模型只显示 `off`；切换模型即更新选项及实际档位；迟到回复不能覆盖新模型，重连重新确认；新旧端任一端未升级时仍能按原流程切换模型与思考档位。

#### A2.2 普通对话的自动重试

- 仅投影普通对话的自动重试：显示第 `N/M` 次和剩余等待时间。仅当前回合发起 Owner 可以取消尚未发出的重试，不清队列；请求已经发出时继续使用现有的「停止」。压缩和分支摘要不纳入本切片。
- 断线重连以 Host 的当前重试状态为准：仍在等待才恢复提示，不沿用旧倒计时。通过独立只读订阅按通道投递快照，取消请求绑定订阅和某一段等待，迟到请求不得取消后续重试。具体字段与兼容规则见 [Session v2](../../reference/protocol-v3.md#6-受管会话内层)。
- 验收：用 loopback 模型触发 429／瞬断，覆盖重试等待、取消后队列继续、重连恢复、非发起者及迟到取消被拒绝。

### A3. 会话命名（`/name`）与热重载（`/reload`）

先交付 A3.1，再交付 A3.2。两段分别冻结协议契约，再做 Host 和 PWA；按配套版本验收，不增加旧版本探针或降级分支。Deck 只适配远程访问和界面，命名与重载由 Pi SDK 实现。

#### A3.1 会话命名

- **入口与默认语义**：只允许为在线受管会话改名。侧栏会话行菜单与 `/name <名称>` 走同一操作。单输 `/name` 显示当前名称，无名则提示用法，不清空名称。这些命令不发给模型，也不写成普通对话消息。
- **写入**：在授权的当前会话内调用 `session.setSessionName()`，从 SDK 读回实际名称，并在 `session_info_changed` 后同步到当前会话和侧栏。不另存一套名称真源；还未写入首条对话消息时，沿用 Pi 延迟落盘，不把内存名提示为已持久保存。协议层沿用名称的展示安全与帧预算限制。
- **读取**：`list_slots` 随受管槽位返回 `session_name`。在线名称来自当前 Worker；已停止会话只从 Host 已授权、校验归属的原生文件只读取得名称，复用 SDK 解析和读取逻辑，不启动 Worker，不用可能写入或迁移原件的打开方式，不返回原件路径或正文。Host 在线时以 Host 返回的名称为准，不以旧浏览器缓存覆盖；Host 不在线时可用已有缓存。未命名会话的侧栏预览与顶栏回退规则见[设计规范](../../DESIGN.md#组件规则)。
- **验收**：菜单和命令均可改名，无参 `/name` 不写文件；名称变更不引起换会话或误判分支切换。用已持久化的会话改名，验证停止 Worker 后，无缓存浏览器打开侧栏仍能看到同名，且 Worker 不被启动；恢复后名称保持。停止、未知或仅缓存的会话不开放改名。

#### A3.2 会话热重载

- **入口与门禁**：`/reload` 作为会话控制请求提交，不发给模型。只允许在已授权的在线受管会话空闲且远程队列为空时执行；在 Host 侧串行处理，重载期间不接受新投递或并发重载。忙碌、压缩或排队时明确拒绝，不清队列。
- **执行与反馈**：直接调用 `session.reload()`，由 Pi 重载扩展、Skills、Prompts 和项目上下文（含 `AGENTS.md`）。成功后刷新 Deck 的命令列表与会话状态；保留会话、历史和草稿，不重启 Worker。不复刻 TUI 专用键位、主题加载或界面逻辑。失败明确反馈，不静默重启或声称自动回滚。
- **验收**：在同一个 Worker 和会话内重载后，新 Skill 或项目指令生效；用真实 Host 测试覆盖忙时/排队拒绝、重载并发投递、失败反馈及草稿和历史保留。

---

## 3. 阶段 B · 远程扩展交互 UI

### B1. 非阻塞扩展反馈（`notify` / `setStatus` / `setWidget` / `setWorkingMessage`）

- **目标**：先打通无阻塞风险的扩展单向展示，避免扩展静默失败或状态丢失。
- **涉及模块**：
  - `packages/protocol/src/session/`：新增受限长度与条数的扩展 UI 展示事件（`notify`、`widget_update`、`working_message`，`setStatus` 可并入现有 `session_status` 扩展区）。
  - `host/src/worker/runtime.ts`、`conversation.ts`：替换 `safeUi()` 中对应 `noop` 回调，统一做 ANSI 剥离、字节裁剪与频率节流。
  - `pwa/src/components/pwa/`：复用现有提示条/状态区和轻量只读 Widget 槽位（限制行数与折叠展开）。
- **实施步骤**：
  1. 制定单条长度、Widget 最大数量/行数与推送节流预算，落入协议 schema。
  2. 在 Worker 实现展示状态快照，保证新连入或重连的 Owner 握手后可恢复当前有效 Widget/Status。
  3. 在 PWA 接入展示并验证暗色/亮色对比度及移动端安全区不遮挡输入区。
- **验收标准**：
  - [ ] 扩展调用 `notify` / `setStatus` / `setWidget` 在 PWA 正常呈现，ANSI 控制码被清理，超长文本被安全截断。
  - [ ] 断线重连后当前有效的 Status/Widget 状态可恢复，且不会在多会话切换时串台。

### B2. 阻塞式扩展交互弹窗（`select` / `confirm` / `input` / `editor`）

- **目标**：支持扩展在运行中向发起请求的 Owner 弹出结构化交互框并回传结果，同时保证任意异常下不会死锁 Worker。
- **涉及模块**：
  - `packages/protocol/src/session/`：新增 `ui_request`（`request_id`、`method: select | confirm | input | editor`、`title`、`message?`、`options?`、`placeholder?`、`prefill?`、`timeout_ms`、`target_channel_id`）与 `ui_response`（`request_id`、`outcome: value | confirmed | cancelled`、`value?`、`confirmed?`）。
  - `host/src/worker/runtime.ts`、`conversation.ts`：在 `safeUi()` 接入挂起请求表；通过 `AsyncLocalStorage` 绑定发起回合的 `owner` 与 `channel_id`；非交互归属回合或无在线高级通道时保持安全取消。
  - `pwa/src/components/pwa/`：新增独立的扩展交互 Dialog 组件（支持单选列表、确认框、单行输入、多行文本编辑、倒计时与取消按钮）。
- **关键风险与保护机制**：
  - **防死锁**：设置服务端强制超时上限（默认 5 分钟，取扩展 `timeout` 与上限的较小值）；Owner 断线超宽限期、Owner 被撤销、用户点击 `cancel` 或 Worker 停止时，立即以 `cancelled` 唤醒挂起 Promise。
  - **多 Owner 隔离**：弹窗只发给当前回合发起 Owner；其他 Owner 仅看到只读「等待交互确认」状态，不能代答。
  - **不支持的 `custom` TUI 组件**：保持 `unsupported_ui` 安全拒绝并提示用户该扩展依赖终端自定义组件。
- **实施步骤**：
  1. 设计状态机与超时/取消规则，完成协议 schema 与边界单测。
  2. 在 Worker 实现 `PendingUiRequest` 管理器，接入 `attempt`、断线、撤销与 `abort` 清理钩子。
  3. 在 PWA 实现交互弹窗并验证多层浮层（Portal、Escape、滚动锁、焦点返回、移动端软键盘）。
  4. 编写完整回归：正常回复、超时自动取消、中途断线、Owner 撤销、连续多弹窗顺序处理、双 Owner 隔离。
- **验收标准**：
  - [ ] 使用包含 `select` / `confirm` / `input` / `editor` 的测试扩展完成端到端交互，结果正确回传 SDK 继续执行。
  - [ ] 强制断网、撤销 Owner 或中止回合时，Worker 在有界时间内解除阻塞并恢复空闲，无悬挂 Promise。

---

## 4. 阶段 C · 会话树与终端原生会话互通

### C1. 会话树查看与分支切换（`/tree`、`/fork`、`/clone`）

- **目标**：允许在 PWA 中浏览会话树结构、切换到历史分支节点（可选摘要），以及从历史消息分叉或克隆会话。
- **涉及模块**：
  - `packages/protocol/src/session/`：新增 `session_tree_request` / `session_tree`（裁剪后的树节点元数据：`id`、`parent_id`、`role/kind`、简短摘要、`timestamp`、`label`、`is_leaf`，受节点数与字节预算限制）；新增 `session_navigate`（`target_id`、`summarize`、`custom_instructions?`）、`session_fork`（`entry_id`）、`session_clone`。
  - `host/src/worker/runtime.ts`、`main.ts`、`conversation.ts`、`timeline/`：
    - `/tree` 导航复用同一原生文件，切换后推进 `leaf_id` 并通过既有 `reset(reason: 'branch_changed')` 引导客户端重同步历史，无需更换租约。
    - `/fork` 和 `/clone` 会创建新原生会话文件，必须复用 `replace_plan` / `replace_grant` 租约流程，并沿用与 `session_new` 同等级别的空闲门禁。
  - `pwa/src/components/pwa/`：新增会话树抽屉/弹窗（列表缩进树 + 仅看用户消息筛选 + 当前叶子高亮），以及切换分支前是否生成摘要的确认交互。
- **实施步骤**：
  1. 先落地**只读树查看 + `/tree` 分支导航**（不换文件），验证 `leaf_id` 变更后的历史重同步、缓存隔离与分支摘要显示。
  2. 再落地 **`/fork` 与 `/clone`**，明确采用「原地替换当前槽位租约（保留旧只读历史）」还是「新建独立槽位」的产品语义，并补齐 Host 崩溃恢复测试。
  3. 同步放开 `runtime.ts` 中允许的扩展命令替换动作（仍受租约保护）。
- **验收标准**：
  - [ ] 多分支原生会话中可准确展示树结构并来回切换分支，切换后历史消息、上下文统计与新发消息均落在新分支上。
  - [ ] `/fork` 与 `/clone` 完成后新旧历史互不污染；未获得 Host 租约时绝不写入未租用文件。

### C2. 零 Worker 只读历史与接管终端既有 Pi 会话（`/resume`）

[B4](../completed/20261213-worktree-independent-sessions.md) 已通过 [`read_session_history`](../../reference/protocol-v3.md#工作树和只读历史) 支持已停止的工作树会话，包括工作树移除后的回查。C2 在此基础上扩展范围，不重复建设工作树回查。

- **目标**：通过 Control v1 分页只读查看普通已停止受管槽位和授权项目下终端 Pi 留下的原生会话，不启动 Pi Worker。新设备配对、本地缓存清空或被 LRU 淘汰后仍可向在线 Host 回读；PWA IndexedDB 只作离线镜像与同步加速。需要继续对话时，再显式恢复原槽位或把终端会话接管为受管槽位。
- **涉及模块**：
  - `packages/protocol/src/control/`：新增 `list_project_sessions`（`project_id`、可选游标；返回 `session_id`、名称/首条预览、更新时间、是否已绑定槽位），评估如何复用现有 `read_session_history`（受管槽位保留 `slot_id + session_id` 核验，终端历史须核验授权项目与会话归属），按游标与字节预算分页返回脱敏时间线。新增 `attach_session` 或扩展 `start_slot` 支持按 `session_id` 接管；不接受任意路径，不返回宿主机绝对路径。
  - `host/src/daemon/control.ts`、`supervisor.ts`、`store.ts` 及只读投影辅助：通过 `SessionManager.list(cwd)` 扫描授权项目，维护服务端 `project_id + session_id → sessionPath` 映射；由授权项目或匹配的槽位查找原生文件，核验 `realpath` 归属与 `dev/ino`。只读解析 `.jsonl` 并投影为与 Session v2 对齐的时间线，不写入、不加写锁，也不获取写租约；接管仍须经 Host 租约防止重复绑定，并在界面提示勿与终端 Pi 同时写入。
  - `pwa/`：复用[会话优先工作区](../completed/20261204-chat-first-workspace.md)的「离线会话」入口查看已停止槽位，有缓存可直接看，缺失时只读回拉并按需缓存。终端历史在同一工作区按授权项目浏览和接管，具体入口留到 C2 实施时确定，不复建设备控制台。
- **实施步骤**：
  1. 先定义列表、历史分页与接管契约，按受影响组件的配套版本验收；分页按完整 Relay 下行帧的实际字节预算校验。
  2. 实现授权扫描、摘要与正文投影脱敏、文件归属及身份核验，并在接管前落实防重复绑定租约。
  3. 接入工作区只读查看与显式恢复/接管。接管结果不明时，沿用同一认证 Owner 与原 `request_id` 的 `get_operation_result` 幂等查询，不自动重发。
  4. 补齐分页、脱敏、跨项目越权、槽位/会话不匹配、重复接管、文件删除或权限异常回归。
- **验收标准**：
  - [ ] 新设备或本地缓存缺失时，打开已停止槽位即可分页读回历史；浏览授权项目的终端历史同样不启动 Worker、不改原生文件。两类会话分别显式恢复或接管后可完整加载原生历史并继续对话。
  - [ ] 历史分页遵守完整 Relay 帧预算、不泄露宿主机绝对路径；Host 拒绝跨项目或槽位不匹配请求，以及已被其他槽位租用的重复接管。
