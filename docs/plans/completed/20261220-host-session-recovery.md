# W19 · Host 重启后的会话自动恢复方案

> 2026-12-20 · 调研基线 `974871b`（Host `0.14.2`、PWA `0.0.81`、Pi SDK `1.10.0`）。本文归档实施方案与本地验收记录，项目状态见 [ROADMAP](../../ROADMAP.md#已交付的-pwa-工作区功能)。

## 1. 一条规则：主动停止才打标

**Host 每次启动，检查所有曾成功上线、没有主动停止标记的受管会话。已有对话且能安全重开的，自动恢复会话，不继续执行任务。** 正常退出、版本升级、Host 崩溃和电脑重启共用这条规则，不依赖浏览器或 Relay 在线。

例如，升级前 A 聊过几轮后空闲，B 正在改文件，C 已手动停止，D 刚建好还没发消息。重启后只重开 A、B。B 等用户发送下一条指令，已经改过的文件不会回滚。若 B 因凭据失效而启动失败，修好凭据后可以手动恢复；没有主动停止标记，下次 Host 启动也会再试一次。

| 操作或事件 | 停止标记 | 下次启动 |
| --- | --- | --- |
| 用户停止单个实例、`pi-deck stop --all`、为清理工作树而停止实例 | 写入 | 跳过对应会话 |
| 用户只停止当前任务 | 不写 | 实例仍在线，有对话就按规则恢复 |
| `service stop`、前台正常退出、升级、崩溃、电脑重启 | 不写，也不清除已有标记 | 统一检查未标记的会话 |
| 用户手动重开已停止的会话 | 成功进入 `ready` 才清除；失败保留 | 成功后重新参与自动恢复 |
| 自动恢复失败，已确认没有遗留写入者 | 不写 | 本次不重试，下次 Host 启动重新检查 |

**未标记只表示进入检查，不等于可以启动。** 空会话、从未成功上线的启动记录、原有 `unknown`、未结算的工作区租约和无法确认安全的目标均不自动重开。不扫描 Pi 会话目录，不推断旧版本的停止意图，不修复历史 `unknown`。保留原生会话、原登记、配对和授权。

## 2. 停止意图与进程状态分开

现有 [Supervisor.shutdown](../../../host/src/daemon/supervisor.ts) 和单实例停止最终都走 `stopRuntime`，干净退出后均为 `stopped`。因此 **`stopped` 只能说明已经停下，不能说明用户要求它保持停止**。沿用现有槽位状态，在 Host 私有 [Slot](../../../host/src/daemon/store-types.ts) 中记录以下信息：

| 信息 | 写入与用途 |
| --- | --- |
| `stopRequested?: true` | 唯一的停止意图标记。未标记时省略，不记录停止时间、原因枚举、重试次数或下次执行时间 |
| `lastOwnerId` | 在首次及后续成功 `ready` 时，保存此次启动实例的授权 Owner。用于区分成功上线与未完成启动，并在恢复时检查原授权。没有此记录的历史不自动启动，不从旧操作台账反推 |
| `workerGroup` | 记录 `bootId`、`pgid` 和 `runtimeId`，用于核验异常退出的 Worker。结算后清除，不替代会话 ID、文件身份和写租约 |

复用现有 `slot_id + project_id + session_id`、实际工作区、原生路径及身份。用 [Store.update](../../../host/src/daemon/store.ts) 随槽位原子写入，由 [store-state](../../../host/src/daemon/store-state.ts) 严格校验；不把私有字段带入 `slotSummary`、协议或日志。不另设恢复状态机、持久化待恢复清单或停机快照。

- **主动停止**：沿用 [Control](../../../host/src/daemon/control.ts) 的运行代校验和 [本机 CLI](../../../host/src/daemon/local.ts) 的目标选择。确认请求有效后，在发送停止 IPC 前将标记与 `stopping` 一起落盘。停止中再遇服务关停，标记仍在。过期运行代的请求不能标记新实例。
- **服务停机**：`shutdown` 复用现有并行停止和清理流程，不打标。按调用意图区分，不用“所有调用 `stop()` 的地方都打标”的方式实现，避免把撤权清理、启动失败或故障处置误记为用户主动停止。
- **再次上线**：启动意图写入时不清标记；手动重开成功才在 `completeStart` 中清除并更新 Owner。撤权时同时使对应的 `lastOwnerId` 失效，覆盖离线 CLI，不借用其他 Owner 自动启动。项目移除后原授权失效，不按同名目录重新关联。

## 3. 一条启动流程，两种退出证据

[CLI `foreground`](../../../host/src/cli/main.ts) 取得 Host 排他锁后，先结算上次遗留的活动状态，再向外发布设备快照。[启动结算](../../../host/src/daemon/supervisor-restart.ts)只核验上一代仍登记为活动的槽位，不重新判定历史 `unknown`。

### 3.1 确认旧实例已退出

**正常停机**沿用 [Worker 停机](../../../host/src/worker/main.ts) 与 [进程监督](../../../host/src/daemon/supervisor-process.ts)：SDK 已释放、子进程已退出且进程组已空，才记 `stopped`。不在停机时扫描对话内容，不为恢复另建后台等待流程。`service stop → install → start` 保留未标记会话；升级前执行 `pi-deck stop --all` 则明确表示这批实例不再自动重开。

Host 正常停机时并行通知 Worker 退出，将默认等待时间从 5 秒延长到 15 秒，给 SDK 的 `session_shutdown` 扩展留出收尾时间。主动停止实例和故障处置仍沿用原有时限。等待超时后按原流程尝试 `SIGTERM`、`SIGKILL`，最终依据清理确认、退出、进程组和文件身份判定结果。无法确认时保留 `unknown`，通过 `worker_lifecycle_error` 记录固定原因，不输出原始异常或路径。

**异常退出**时，Host 锁释放和 IPC 断开都不能单独证明 Worker 已退出。Worker 已监听 `disconnect` 自行停止，但新 Host 可能先启动。对残留 `ready/running` 和已上线实例的 `stopping`，按当前登记的运行代核验：

1. 同一台机器、数据根和进程可见范围内，若两次可信系统启动标识不同，旧系统的进程已经消失。macOS 读取 `kern.bootsessionuuid`，Linux 读取 `/proc/sys/kernel/random/boot_id`，每次 Host 启动读一次。
2. 同一次系统启动内，仅对本次受管 Worker 记录的独立进程组（PGID 大于 1）作信号 `0` 的存在性探测。只有 `ESRCH` 证明该组已消失。默认并行复查最多 5 秒，不向旧 PID 或 PGID 发送终止信号。探测失败不视为进程组已消失。
3. 确认退出且无未决租约后，清除旧运行代及进程证据，异常退出记 `crashed`。即使有停止标记，也要先安全结算旧实例，再跳过自动启动。未完成的 `starting`、证据缺失、组仍存在、权限错误或无法确认退出时保留 `unknown` 保护，不持续轮询、不接管。

沿用 [现有写入边界](../../../host/README.md)：独立 Pi TUI 不参与 Host 租约，进程组探测不能证明脱组的外部程序已停止。不得允许额外写入者绕过租约。单个 Worker 在 Host 存活期间意外退出仍走原有处理，不增加运行中自动拉起功能。

### 3.2 逐个检查并恢复

旧状态结算完成后启动本机服务和 [RelayLink](../../../host/src/daemon/relay.ts)，无需等所有 Worker 就绪。Supervisor 对启动时已有的槽位遍历一次，逐个处理，单项失败继续下一项。**只在 Host 启动时触发**，不由 Relay 重连、页面刷新或定时器触发。

1. **筛选**：仅考虑有成功上线记录、未标记且状态为 `stopped / crashed / failed` 的槽位。保留 `unknown`、活动实例及未结算租约的原有保护。原 Owner 必须仍在 ACL 中，项目不得处于 `unavailableProjects` 移除窗口。
2. **复用手动恢复预检**：[SlotJournal.prepareResume](../../../host/src/daemon/supervisor-journal.ts) 已校验会话 ID、项目和工作区、路径、文件身份、占用与租约。自动恢复只补下节的非空判断与原件证据要求，不复制整套校验。
3. **共用启动流程**：复用 `performStart` 中的容量预检、持久化 `starting`、`fork → init → plan → persistClaim → grant → ready` 和失败清理。自动恢复不是一次远程请求，不伪造 `request_id`、不增加 `operations` 条目、不修改旧请求结果。保留 `slot_id + session_id`，分配新 `runtime_instance_id`，就绪后才发布端点。
4. **处理竞争**：异步读文件后，确认目标、文件版本、标记和授权仍有效，再沿用现有同步预检与启动意图写入。手动恢复和自动恢复先进入 `starting` 的一方生效。`stop --all` 覆盖本次尚未启动的候选和在途实例，不能只遍历 `supervisor.active()`；服务关停则停止遍历，不给余下项打标。沿用现有撤权、运行代检查和取消机制。
5. **失败**：凭据缺失、项目暂不可用、容量不足等单项失败保留真实状态及脱敏原因，不写停止标记。下一次 Host 启动再按同一规则检查，不在本次循环重试。无法确认旧写入者已消失时仍为 `unknown`，不因未标记而绕过保护。Store 持久化失败继续按现有规则拒绝准入。

### 3.3 空会话与原件身份

Pi SDK `1.10.0` 的 `SessionManager._persist` 在首次出现用户或助手消息时才创建文件。**自动恢复在启动 Worker 前只判断一次是否有对话**：从已核验的原生文件只读确认至少一条完整的用户或助手消息。只有路径、文件头、名称、模型设置或草稿都不算；首条用户消息已落盘但助手尚未回复则算。没有对话就跳过，不创建文件，不进入手动恢复允许的空会话新建分支。

- 复用 [原生头读取](../../../host/src/daemon/workspace.ts)、[只读历史解析](../../../host/src/daemon/worktree-history.ts) 和 [持久身份](../../../host/src/daemon/filesystem-identity.ts) 的相关逻辑，不为判断非空构建整份时间线，不用可能改写文件的 SDK `open()` 探测。原件丢失、替换、截断或身份不明不自动打开，也不当作正常空会话。
- `ready` 时文件可能尚不存在。正常停机沿用 `captureSessionIdentity`；异常恢复要覆盖**第一条消息已经写入、模型仍在执行**的时段。`agent_start` 早于首次写入，`turn_done` 在生成期间尚未到达。[Worker](../../../host/src/worker/main.ts) 在 `message_end` 后的微任务中核对 SDK 已追加的消息，发送一次私有 `session_created` 通知；[Host](../../../host/src/daemon/supervisor-journal.ts) 从已授予的路径核验会话头、执行目录及文件身份。不在崩溃后仅凭同名文件补认身份。

## 4. 不恢复执行

- **Host / Worker**：沿用现有停止、队列清理、`abort()` 与 `dispose()`。不重放消息、工具调用、排队项、重试或工作树委派，不自动发送“继续”。[DeliveryJournal](../../../host/src/worker/delivery-journal.ts) 原回执不变，未知结果不补发。后台停止如有实测缺口，复用 [SessionExecution](../../../host/src/worker/session-execution.ts) 的通知，不照搬撤回功能的 30 秒等待。
- **Pi SDK 与扩展**：[Worker runtime](../../../host/src/worker/runtime.ts) 用 `SessionManager.open` 还原原生会话，与 Pi TUI 的恢复语义一致，打开历史本身不调用 `prompt()` 或 `continue()`。保留 `session_start` 和正常扩展通知，不预建通用异步拦截器。若配套扩展实测重放了中断任务，针对具体入口解决。分支沿用 [W18 原生持久化语义](../completed/20261219-message-withdraw.md#持久化沿用-pi-原生语义)，不额外保存内存导航、流式片段或草稿。
- **PWA**：复用 [运行代切换](../../../pwa/src/components/pwa/pwa-app.tsx)、[时间线同步](../../../pwa/src/lib/pwa/timeline-runtime.ts)、[启动台账](../../../pwa/src/lib/pwa/use-session-launcher.ts) 和 [首发交接](../../../pwa/src/lib/pwa/launch-handoff.ts)。同一会话仍被选中时跟随新运行代，已切走不抢回页面。旧请求只查账，不转投新实例。默认不改 PWA、线上协议、Relay 或 Pi SDK。

## 5. 实施与验收

**W19.1** 先实现停止标记、正常停机与共用恢复入口；**W19.2** 补齐异常退出证据、首轮文件身份核验和故障测试。两批不各建一套编排。

| 验收场景 | 必须观察到的结果 |
| --- | --- |
| 同一批会话分别执行停止任务、停止实例、服务重启和 `stop --all` | 停任务不影响恢复；停实例、全部停止和工作树自清理的标记跨重启保留。手动重开失败不清标，成功后下次能自动恢复 |
| 无浏览器、Relay 暂不可达、正常退出或升级式重启 | Host 自主恢复，原槽位、会话及工作树实际目录不变，运行代变化；无旧端点发布 |
| 空白、仅配置或草稿、有对话但空闲、首条用户消息落盘后仍在生成 | 正常和异常重启都覆盖。前两类零 Worker 启动、不建文件；后两类核验通过后各启动一次，不补发消息 |
| 缺凭据失败后修复、同次 Relay 重连、再重启 Host、原操作台账已满 | 本次只尝试一次，重连不重试，下次 Host 启动恢复成功，不新增远程操作记录 |
| 强杀 Host、旧 Worker 延迟退出、同组工具残留、组号复用、探测失败、电脑重启 | 扩展 [崩溃测试](../../../host/test/crash.test.mjs)。确认退出才重开；不确定时零启动、零终止信号。分别验证同组残留和脱组非写入工具 |
| 原件丢失或替换、软硬链别名、APFS 换号、撤权、项目移除、未结算租约、停止与恢复竞争 | 无越权、无双写、无旧登记自动认领。复用 [APFS 重启](../../../host/test/apfs-restart.test.mjs)、[身份](../../../host/test/persistent-session-identity.test.mjs) 和 [租约测试](../../../host/test/workspace-lease.test.mjs) |
| 生成、工具、后台任务、重试等待、排队或回执丢失时重启；两位 Owner 看同一会话或已切走 | 用 [真实 Host E2E](../../../pwa/e2e/host/device-console.spec.ts) 核对新握手、历史和页面选择；以假模型输入数、工具副作用及委派次数证明旧任务没有重放，用户新指令仍可执行 |

## 6. 本地验收记录

2026-12-20，macOS arm64、Node 24.22.3、pnpm 11.20.0。业务变更限 Host 和配套 Worker；浏览器侧仅增加真实 Host 验收用例，未改 PWA 运行逻辑、线上协议、Relay 或 Pi SDK。

### 隔离验证

包含停机修复的代码在干净检出中通过 `pnpm verify:macos`。自动化测试使用临时数据目录、回环 Relay 和假模型。

- Host 测试 371 项全部通过。覆盖[停止意图、并发及满台账](../../../host/test/restart-supervisor.test.mjs)、[只读文件资格](../../../host/test/restart-file.test.mjs)、[进程组证据](../../../host/test/restart-process.test.mjs)、[强杀与首轮落盘](../../../host/test/crash.test.mjs)、[重试等待](../../../host/test/session-retry.test.mjs)和[独立工作树](../../../host/test/managed-worktree-flow.test.mjs)。首轮落盘断言核对实际文件身份；跨重启握手等待 Relay 发现新端点，不以本地 `ready` 代替端点已发布。
- 真实 Host E2E 43 项、生产预览 E2E 78 项通过。[双 Owner 重启测试](../../../pwa/e2e/host/session-restart.spec.ts)核对原会话换代、页面选择和草稿、原生消息及模型请求次数，确认不补发旧消息且能继续发送。
- `node host/test/manual/packed-host-smoke.mjs --launch-agent` 通过，覆盖仓库外离线安装、隔离 LaunchAgent 的 `stop → install → start` 和 KeepAlive 重拉。首次切换及回退见[部署说明](../../DEPLOYMENT.md#host-会话自动恢复)，日常操作见 [Host 使用说明](../../../host/README.md#host-重启后会恢复什么)。
- [慢扩展回归](../../../host/test/slow-shutdown.test.mjs)让真实 SDK 扩展收尾 7 秒，确认退出后记为 `stopped`、重开原会话且模型只收到一次请求。扩展异常退出、未确认清理时，保留 `unknown` 并记录 `disposed_missing`。

### 本机服务重启实测

首次从旧版切换时，离线备份后安装本地构建的 Host，配对、项目授权和原登记不变。旧版未记录启动 Owner 的会话保持停止。随后在新版中新建会话，完成一轮对话，空闲后重启 LaunchAgent 服务。

- 19:15:16 Host 启动，19:15:17 新 Worker 启动，19:15:26 用户才发出下一条消息。该次恢复发生在用户输入之前，未新增手动恢复请求。
- Host 和 Worker 均已换进程，仍使用原槽位和原生会话文件。重启前后登记总数、历史 `unknown` 集合、配对和项目授权均未变化。会话历史中没有自动补发的消息。

本次实测重启的是 Host 服务。系统启动标识变化和 APFS 设备号变化由隔离测试覆盖，未重启实体电脑。
