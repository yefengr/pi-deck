# Pi 能力对齐实施指南（阶段 A / B / C）

> 状态来源：[ROADMAP](../../ROADMAP.md)（本方案不独立维护项目级状态）
> 创建日期：2026-12-03（基线：Pi SDK `1.7.0`、Protocol v3 / Control v1 / Session v2）

本文给出 Pi Deck 与终端 Pi 1.7.0 核心能力对齐的详细实施步骤、涉及模块、风险边界与验收标准。候选拓展项见 [BACKLOG](../../BACKLOG.md)，系统架构与安全红线见 [ARCHITECTURE](../../ARCHITECTURE.md) 与 [AGENTS.md](../../../AGENTS.md)。

---

## 1. 通用实施纪律

每个切片开工与收口须遵守：

1. **先契约后实现**：先更新 `packages/protocol/` 与 [Protocol v3](../../reference/protocol-v3.md)，运行 `pnpm --filter @pi-deck/protocol build` 并补齐编解码/预算单测。
2. **前向与后向兼容**：新增能力通过握手能力位或可选字段协商；PWA 面对旧 Host/Worker 优雅降级，不伪造成功或假数据。
3. **三层自动化验收**：Protocol 契约测试 + Host Node 集成测试（临时 HOME/loopback 假模型）+ PWA 组件与真实 Host E2E 测试。
4. **验证与发布顺序**：日常改动跑 `pnpm verify:macos:pr`，改动布局/动效/运行时/依赖跑 `pnpm verify:macos`；涉及协议变更时按 **Relay → PWA → Host（npm）** 顺序发布（见 [DEPLOYMENT](../../DEPLOYMENT.md)）。

---

## 2. 阶段 A · 日常高频体验对齐

### A1. 命令发现、`/` 补全与自定义压缩指令

实施范围、协议、验收和同版切换约束见 [A1 归档方案](../completed/20261203-a1-commands-and-compact.md)。

### A2. 模型可用思考级别约束与自动重试可见性

先交付 A2.1，再单独实施 A2.2。保持新旧端兼容，不沿用 A1 的配套版本切换例外。

#### A2.1 当前模型的思考档位

- Host 使用 Pi SDK `getAvailableThinkingLevels()`，将列表和同一次读回的实际生效档位一起返回。切换模型后以 SDK 实际值为准，`thinking_set` 保留 SDK 对不支持档位的校正。
- 旧端会拒绝未知字段，所以正式会话保留现有请求；独立只读探针拿到匹配回显后，才请求携带档位的回复。协议细节见 [Session v2](../../reference/protocol-v3.md#6-受管会话内层)。没有回显时维持旧行为；已确认支持但还没取得列表时不展示猜测档位。
- 验收：不推理的模型只显示 `off`；切换模型即更新选项及实际档位；迟到回复不能覆盖新模型，重连重新确认；新旧端任一端未升级时仍能按原流程切换模型与思考档位。

#### A2.2 普通对话的自动重试

- 仅投影普通对话的自动重试：显示第 `N/M` 次和剩余等待时间。仅当前回合发起 Owner 可以取消尚未发出的重试，不清队列；请求已经发出时继续使用现有的「停止」。压缩和分支摘要不纳入本切片。
- 断线重连以 Host 的当前重试状态为准：仍在等待才恢复提示，不沿用旧倒计时。通过独立只读订阅按通道投递快照，取消请求绑定订阅和某一段等待，迟到请求不得取消后续重试。具体字段与兼容规则见 [Session v2](../../reference/protocol-v3.md#6-受管会话内层)。
- 验收：用 loopback 模型触发 429／瞬断，覆盖重试等待、取消后队列继续、重连恢复、非发起者及迟到取消被拒绝。

### A3. 会话命名（`/name`）与热重载（`/reload`）

- **目标**：支持修改会话显示名并在设备控制台/侧边栏展示；支持空闲时重载扩展、Skills、Prompts 与 `AGENTS.md`。
- **涉及模块**：
  - `packages/protocol/src/control/` & `session/`：`SlotSummary` 增加可选 `session_name?: string`；Session 域增加 `session_name_set` 与 `session_reload` 操作（沿用 `action_ok` / `action_error` 模式，并在状态或独立事件中同步名称变更）。
  - `host/src/worker/conversation.ts`、`host/src/worker/main.ts`、`host/src/daemon/store*.ts`：调用 `session.setSessionName(name)` 并监听 `session_info_changed` 同步到 Host 状态（受 `displayNameSchema` 清洗约束）；空闲且无排队消息时调用 `session.reload()` 并广播资源刷新通知。
  - `pwa/src/components/pwa/device-console.tsx`、`composer-command-menu.tsx`、侧边栏组件：优先展示会话名（无名称时回退 `项目名 + 短 ID`）；提供重命名与 `/reload` 入口。
- **实施步骤**：
  1. 定义名称长度/字符集校验规则（复用展示文字限制，禁控制字符与路径分隔符）并更新协议。
  2. 在 Worker 与 Daemon 之间同步 `session_name`（仅元数据，不泄露正文）；实现空闲门禁下的 `session.reload()`（忙时拒绝并返回明确提示）。
  3. 在 PWA 接入重命名交互、名称展示回退逻辑，以及 `/reload` 后自动重新拉取命令列表与状态。
  4. 补充 Host 集成测试（含热重载后新 Skill 生效、修改名称重启后持久保留）与 PWA 组件测试。
- **验收标准**：
  - [ ] 修改会话名后，当前会话页与设备控制台列表同步更新，Worker 停止并恢复后名称仍保留。
  - [ ] `/reload` 在运行中安全拒绝；空闲执行成功后无需重启 Worker 即可识别新增的 Skill / `AGENTS.md`。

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

- **目标**：通过 Control v1 分页只读查看已停止受管槽位和授权项目下终端 Pi 留下的原生会话，不启动 Pi Worker。新设备配对、本地缓存清空或被 LRU 淘汰后仍可向在线 Host 回读；PWA IndexedDB 只作离线镜像与同步加速。需要继续对话时，再显式恢复原槽位或把终端会话接管为受管槽位。
- **涉及模块**：
  - `packages/protocol/src/control/`：新增 `list_project_sessions`（`project_id`、可选游标；返回 `session_id`、名称/首条预览、更新时间、是否已绑定槽位），以及只读历史接口（如 `read_session_history`，按 `project_id + session_id` 或 `slot_id + session_id`、游标与字节预算分页返回脱敏时间线）。新增 `attach_session` 或扩展 `start_slot` 支持按 `session_id` 接管；不接受任意路径，不返回宿主机绝对路径。
  - `host/src/daemon/control.ts`、`supervisor.ts`、`store.ts` 及只读投影辅助：通过 `SessionManager.list(cwd)` 扫描授权项目，维护服务端 `project_id + session_id → sessionPath` 映射；由授权项目或匹配的槽位查找原生文件，核验 `realpath` 归属与 `dev/ino`。只读解析 `.jsonl` 并投影为与 Session v2 对齐的时间线，不写入、不加写锁，也不获取写租约；接管仍须经 Host 租约防止重复绑定，并在界面提示勿与终端 Pi 同时写入。
  - `pwa/`：复用[会话优先工作区](20261204-chat-first-workspace.md)的「离线会话」入口查看已停止槽位，有缓存可直接看，缺失时只读回拉并按需缓存。终端历史在同一工作区按授权项目浏览和接管，具体入口留到 C2 实施时确定，不复建设备控制台。
- **实施步骤**：
  1. 先定义列表、历史分页与接管契约，协商新能力；分页按完整 Relay 下行帧的实际字节预算校验，旧 Host 保留本地回看与显式恢复。
  2. 实现授权扫描、摘要与正文投影脱敏、文件归属及身份核验，并在接管前落实防重复绑定租约。
  3. 接入工作区只读查看与显式恢复/接管。接管结果不明时，沿用同一认证 Owner 与原 `request_id` 的 `get_operation_result` 幂等查询，不自动重发。
  4. 补齐分页、脱敏、跨项目越权、槽位/会话不匹配、重复接管、文件删除或权限异常回归。
- **验收标准**：
  - [ ] 新设备或本地缓存缺失时，打开已停止槽位即可分页读回历史；浏览授权项目的终端历史同样不启动 Worker、不改原生文件。两类会话分别显式恢复或接管后可完整加载原生历史并继续对话。
  - [ ] 历史分页遵守完整 Relay 帧预算、不泄露宿主机绝对路径；Host 拒绝跨项目或槽位不匹配请求，以及已被其他槽位租用的重复接管。
