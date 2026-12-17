# Pi Deck 系统架构

本文描述 Pi Deck 当前的总体架构、模块边界、核心数据流与安全模型。线上帧格式与字节预算见 [Protocol v3](reference/protocol-v3.md)，容器部署与发版见 [独立部署](DEPLOYMENT.md)。

---

## 1. 总体拓扑

Pi Deck 由三个运行组件组成，PWA 与 Relay 可独立部署升级，Host 与 Pi 原生会话始终留在用户电脑上：

```text
Browser / iOS PWA  <-- WSS (v3 outer + v1 control / v2 session) -->  Relay (无状态转发)
                                                                          ^
                                                                          | 单条认证 WSS
                                                                          v
                                              macOS Host Daemon (CLI / LaunchAgent / ACL / 租约)
                                                   |                  |
                                            私有本地 socket      受管子进程 IPC (有界背压)
                                                   |                  |
                                              pi-deck CLI       Pi SDK 1.10.0 Worker (每槽位独立)
                                                                      |
                                                                Pi 原生会话文件 (~/.pi/agent)
```

---

## 2. 模块边界

| 目录 | 包名 | 职责边界 |
| --- | --- | --- |
| `packages/protocol/` | `@pi-deck/protocol` | 浏览器与 Node 共用的协议编解码与 Zod 严格校验：`./outer`（Relay v3 信封）、`./control`（v1 配对与设备控制）、`./session`（v2 会话时间线、排队、附件、文件、工具详情、状态）。 |
| `relay/` | `@pi-deck/relay` | Ed25519 challenge-response 认证、Host 设备快照与在线端点发现、按 `purpose/target` 透明路由 `ct`、逐连接 credit 背压与端点公平调度。不解码、不记录、不持久化会话内容。 |
| `host/` | `@yefengr/pi-deck` | 本地设备身份与状态持久层（`~/.pi-deck`）、授权项目 allowlist、Owner ACL、私有控制 socket、macOS LaunchAgent 管理、Worker 生命周期监督，以及独立的 Pi SDK 1.10.0 Worker 进程。 |
| `pwa/` | `pwa` | React 19 + Vite + Mantine + Dexie + Serwist 前端：设备配对与管理、跨电脑会话导航与显式目标选择、隔离的本地 IndexedDB（`pi-deck`）历史缓存、实时流式时间线、排队管理、附件上传、文件阅读器与工具详情按需拉取。 |

---

## 3. 核心数据流与生命周期

### 3.1 配对与零 Worker 设备控制

1. Host 启动后以设备 Ed25519 身份连接 Relay，上报 `device_snapshot`（含 `control_runtime_id`、`acl_revision`、已授权 Owner 列表与当前在线端点）。此时无需启动任何 Worker。
2. 电脑通过 `pi-deck pair` 生成短时效配对码；PWA 发送 Control v1 `pair_request`，验证通过后 Host 原子写入 Owner 公钥并向 Relay 推送 `acl_update`。
3. PWA 复用在线设备发现，按「设备 + 控制代次」维护控制连接，从 `list_slots` 读取每台在线电脑的会话并按设备游标续页。首屏缺少已发现端点的当前会话身份时，按槽位 ID 定向补齐，不消耗历史续页游标。只有身份核对完才合并同一会话的离线缓存；同槽位的旧会话不受影响。上线、换代、端点变化、前台恢复、操作结算或手动刷新可更新列表；单台读取失败不阻塞其他电脑，不用端点消失推断槽位已停。本端发 `stop_slot` 后只对目标运行代乐观投影已停止画面，暂不授权恢复或发送；匹配槽位、会话与项目且无运行代的 `stopped` 成功回执才结算本次操作。权威状态来自 Host 的控制回执与列表，较早读取或旧代回执不能覆盖已确认的新状态。
4. 侧栏把控制槽位、Relay 端点和 IndexedDB 历史合为在线／离线两组。历史仅在设备、端点（槽位）与 `session_id` 均匹配时归并；仅缓存或未核对的历史只读，不能证明在线或授权。控制连接不发送 `session_hello`；除了当前打开的实时会话，侧栏也可通过短时 Session v2 通道对已确认在线的受管会话发起改名，不切换当前阅读目标。
5. 首次配对进入「新会话」。输入框上沿顶托盘按设备读取 `list_projects`，选定「电脑 + 项目」后通过 Control v1 查询 `inspect_project_launch`、`list_project_models` 与 `list_project_commands`。冷查询仅面向已配对 Owner 及经 `ProjectLaunchBindings` 核验的已授权项目：Host 经现有 Worker 打包入口派生短生命周期子进程，调用 Pi SDK 解析模型（含 `enabledModels` 和扩展注册的 provider）及静态 `skill` / `prompt` 命令，以授权代次绑定缓存，并按完整 Relay 帧真实字节预算动态分页/截断。SDK 侧不创建或写入会话、配置与锁目录，不写 Jiti 磁盘缓存；`PI_OFFLINE=1` 禁止自动装包，并跳过依赖 `npmCommand` 探测的历史全局 npm 包，不执行命令型凭据，不派发 `session_start`。扩展加载（包括已安装包和符号链接目录）与 `start_slot` 共享本机用户信任边界，不沙箱化扩展自身行为。提交第一条消息（文字或冷草稿附件，可选预设模型/思考）才冻结目标与内容，并在现有操作台账登记后发 `start_slot`。已确认可恢复的离线槽位使用原 `slot_id + session_id` 调用 `resume_slot`；只有已知可停止且运行代匹配的槽位才可发 `stop_slot`。

### 3.2 受管 Worker 与原生会话租约

1. 每个受管槽位（`slot_id`）对应一个独立的 Node 子进程 Worker，装配 Pi SDK `1.10.0`（`createAgentSessionRuntime` + `createAgentSessionServices`），共享终端 Pi 的 `~/.pi/agent` 配置与原生会话目录。
2. **原生文件租约**：Worker 规划原生路径后须经 Daemon 授予租约才允许读写。新会话首发通过 `start_slot` 分配独立槽位、原生会话和 Worker；停止和恢复保留原槽位与会话身份。其他扩展的受管工作区迁移仍可在原槽位切换文件，须按 §3.2.2 复核身份并重绑租约。
3. **异常保守原则**：停止 Worker 时等待 SDK `dispose()` 并校验子进程与进程组退出；若无法证明旧写入者已安全退出，槽位保持 `unknown`，不自动恢复、不认领、不强杀任意同用户进程。
4. **名称以原生会话为准**：Worker 在同一租约内调用 Pi 的 `setSessionName()`，把当前名称同步为在线元数据。`list_slots` 读取已停止槽位的合法原生名称不获取写租约、不启动 Worker；浏览器缓存不作为在线名称的真源。空会话的名称沿用 Pi 的延迟落盘语义。

5. **跨端停止当前执行**：仍获授权的客户端可停止同一原生会话的主回复和后台执行，不影响独立会话或 Worker 本身。Worker 在本会话的 Pi 总线上汇总 `pi:background:state {source,active}`，只向客户端同步是否有后台执行。停止时直接发送 `pi:background:stop {}`，由扩展同步撤下相关通知并发起取消，再由 Worker 中断匹配的主轮。各扩展负责自己的队列和实际退出确认，不接收 Owner 身份。线上字段和回执见[会话协议](reference/protocol-v3.md)。

**已停止会话的只读回查。** Control 的 [`read_session_history` 与 `verify_session_history`](reference/protocol-v3.md#工作树和只读历史)只接受已登记的槽位与原生会话。主工作区按授权项目核对原生头，工作树按已记录的执行目录核对。每页复核 Owner、授权代次、控制连接与页面通道、项目、停机状态、租约和原件身份与版本。`failed`、`crashed` 也须提供同等证据，拒绝 `unknown` 和身份缺失的原件。文件按只读句柄分块读取，构建前及交付前复核卷身份；只在内存中用 Pi SDK 还原当前分支，不派生 Worker、不修改原件。

**浏览器缓存与回收。** 同一存储分区的所有电脑共用 [100 个有正文的会话、200 MiB 估算额度](../pwa/src/lib/pwa/history-cache-usage.ts)。字节数包括事件及摘要，工具详情另行限额。任一超限时，按最近访问时间从最旧的会话开始核验。仅对有当前 Host 回读证明的会话整段回收。跨页保护登记和 Web Locks 保护当前阅读、草稿与未决投递。无法确认页面已退出、电脑离线或缺少回读证据时允许暂时超限。删除事务复查保护状态、授权与数据版本，连同详情一起清理，并保留槽位入口、阅读位置和 Host 原件。迟到写入须匹配缓存代次。

**历史读取预算。** 进入、定位与向前补页每轮共用 [5 秒、320 条事件、8 次请求](../pwa/src/lib/pwa/history-read-budget.ts)的额度。本地正文与网络读取合计计数。Control 仅可为正在组装的同一事件再取两片。事件或分片确有进展且仍需读取时串行续轮；无进展按失败处理。Session 在同一通道串行核对分支和补齐实时记录，普通前插只提交与当前边界连续的完整后缀。重连保留正在阅读的正文，核实衔接点后接管；实时补齐失败仍阻止发送，普通历史翻页不改变发送门禁。

快照按授权范围隔离，同一范围并发构建去重。单个源文件最多 64 MiB、10 万条原生记录；每个控制上下文最多同时构建 2 份，缓存最多 16 份、合计估算 128 MiB，固定 60 秒过期。PWA 从最新段向前续读，旧游标失效后按相邻序号和检查点重新定位。重新进入按真实排版判断原位置到最新的总距离，两屏内恢复，否则定位最新。完整事件核对分支后才写入本地，非连续区间不拼接。只核验请求须证明原件可分页、非空且匹配本地检查点，短期回执不含正文，也不授予恢复权限。

### 3.2.1 受管工作树与独立会话

- **包边界**：Host 依赖同一 npm 包的 `/core`（Git）和 `/managed`（工具）入口。SDK 加载或重载时排除 profile 中该包的原生入口。受管工具通过 `pi:worktree:request` 同步认领，由 Daemon 核对当前 turn 的 Owner、运行代、来源会话和授权项目；未获授权不能自行执行 Git 操作。
- **创建**：PWA 创建只登记工作树，发送时携带 `worktree_id` 启动。AI 创建在独立槽位和 Worker 中新建原生会话，沿用实际模型和思考等级，保存来源会话 ID。有初始任务才投递一次。来源会话没有迁移、返回或自动续跑。按 Owner 和请求 ID 查询原操作，未确认结果不自动重放。
- **独占与清理**：工作树身份组合管理标记创建时间与根目录身份，不使用路径或分支单独关联。占用覆盖子目录、启动意图、运行实例、迁入预留和 `unknown`。只允许清理空闲目标或由当前实例申请自身清理；后者由 Daemon 阻止新进入，等 Worker 和进程组退出，再复核目录、占用和 Git 状态。共享核心默认保留本地分支。合并属于独立授权的 Git 操作。
- **历史**：移除结果写回所有关联槽位，不删除原生 JSONL。临时不可达不是移除证据。工作树移除后仍可按 §3.2 回查历史，不依赖已删除的执行目录，也不能恢复。

### 3.2.2 其他扩展的通用工作区生命周期

这些宿主钩子不用于 Deck 内置的工作树工具。

- **宿主契约**：Worker 在加载扩展前为每个 SDK 运行时绑定 `pi.events`。迁移请求 `pi:workspace:migrate {targetCwd,created,withSession,claim}` 与移除请求 `pi:workspace:remove {targetCwd,remove,claim}` 均须同步 `claim(promise)`；迁移返回 `{cancelled,sessionPath?}`，移除透传扩展的实际结果。已有会话走原生 `ctx.switchSession()`。这些入口仅在 Worker 进程内使用，Owner 与运行代来自当前许可，扩展不能指定。
- **写入与重绑**：Daemon 分开核对项目授权目录、Git 工作区根与会话实际 cwd。只允许同仓主工作区或仍登记、位于 Pi 工作树范围且有管理标记的 linked worktree。核验时记录类型，工作树按根目录名展示，执行和恢复仍按实际 cwd；删除后仍可从已登记槽位识别原工作树。派生前预留会话 ID、执行目录和原生存储目录；`SessionManager.forkFrom()` 返回后复核文件身份、会话头和父会话。已有会话先核验原件再预留。SDK 清理旧上下文后，Host 激活登记，Worker 切换进程目录并重建工具、设置、扩展与订阅。槽位和运行代不变，停止后按最后登记的实际 cwd 复核恢复。
- **交接**：切换不清空队列；排队、延迟回放、压缩或重载冲突时拒绝。成功以目标资源重绑为界，浏览器收到换代通知后重新握手。扩展只能在新上下文续跑，沿用原发起 Owner 的执行许可，可停止、插队和发布文件。浏览器不触发续跑，不投影扩展私有消息。确认目标后，空闲文字和附件草稿整体交接；有冲突时各留原处。
- **占用**：预留与实际执行目录共用槽位持久状态。移除保护与启动、恢复及迁入互斥，覆盖根目录及子目录中的活跃、`unknown` 和待迁入槽位。正常停止的槽位不持有写租约。Git 检查、非强制移除和分支处理仍由扩展执行；清理不删除原生历史或浏览器缓存。独立终端 Pi 不参与 Host 租约。

### 3.3 实时会话与精确投递证明

1. **历史与实时分离**：握手（`session_hello` → `session_ready`）携带 `session_id`、`leaf_id`、`head_seq` 与能力位；历史由 `TimelineHistoryPager` 按密排 `event_seq` 分页同步并支持超大分片，实时输出经有界队列推送，背压过载时下发 `reset` 引导重同步。
2. **首条消息交接**：只在本次启动／恢复收到与原意图匹配的直接成功回包，而且设备、槽位端点、运行代、`session_id` 和 Session 发送门槛均匹配时，才沿用现有发送路径交接一次；若用户在新会话手动预设了模型或思考档位，先核对真实 `action_ok` / `models_list.current` 回执，含冷草稿附件时须等附件能力确认并整批原子移交，直到进入投递账本（`handled`）才清空新会话草稿源。尚未接管时，超时、离开、配置回执失败或身份不符等情况保留完整草稿与原件，等待用户确认；接管后按普通投递处理，不恢复为可重发草稿。
3. **控制结果与投递回执分离**：启动／恢复结果未知时不自动重发，只由同一设备和认证 Owner 使用原请求 ID 查询 `get_operation_result`。查询只结算并刷新列表，所附槽位不是操作完成快照，也不是投递凭据。收到 `user_message` 后，Host 先写入私有 `DeliveryJournal`；仅在观察到公开 SDK 事件对应的原生用户记录落地后才返回 `committed`。无法证明时保守报告 `unknown_delivery`，日志满额或损坏时拒绝新投递而不淘汰既有幂等记录。
4. **空闲直投与真实排队**：Worker 空闲且等待队列为空时，普通 `user_message` 直接预约 `inFlight`，只向发起 Owner 广播一次 `editable: false` 的在途快照，不先显示为可编辑队列项。真实忙队列仍按 FIFO 从 `editable: true` 进入 `false`、再从快照清除；快照不是投递确认。
5. **扩展兜底与多 Owner 隔离**：各 Owner 的排队消息、撤回编辑和私有回执彼此隔离；当前无界面 Worker 通过 `safeUi()` 安全取消未接入远程交互的扩展弹窗并通知发起方（详见 [路线图](ROADMAP.md) 阶段 B）。
6. **原地热重载**：Host 用现有 Owner 授权和独占执行门禁，在同一 Worker、会话与租约内调用 Pi SDK 重载资源。重载期间不接纳新消息，查询与状态订阅保留；成功后由当前会话刷新命令列表与状态，不重同步历史。

---

### 3.4 供应商与会话分组

Host 锁定 `@yefengr/pi-provider-manager`。Worker 始终注册受管入口，发现与重载时按包名排除全局和项目重复安装。独立 Pi 使用同包的 TUI 入口。配置根内的 `provider-manager.json` V3、`auth.json` 的 `pm-<UUID>` 槽及原生分支里的 `provider-manager.selection` 分别保存共享定义、凭据和会话选择。选择不会写入其他会话。Codex 订阅仅通过 `pm/` 和组内账号使用，包括生图。

冷查询离线读取目录并按项目范围解析。Control 可在零 Worker 时配置供应商。Worker 核对预选和当前分支，Session 操作校验会话与叶节点，切组后通过状态订阅同步实际绑定。线路失效时需重新应用分组。

### 3.5 PWA 本地状态

#### PWA 反馈状态所有权

PWA 按请求和会话关联操作回执，区分已受理、已完成和结果未知。输入区显示新建、重载或待确认提示；压缩进度由时间线展示，失败、取消或结果未知的本地提示不写入原生历史。提示消失不代表操作成功。关联规则见 [operation-feedback.ts](../pwa/src/lib/pwa/operation-feedback.ts)。

#### 本地视口诊断

用户在设置中开启[单次采样](../pwa/src/lib/pwa/timeline-viewport-diagnostic-capture.ts)后，PWA 等待下一次发送，最多等待 60 秒。发送后采集 1.5 秒或 256 条记录，先到即止。报告按白名单记录应用与显示环境、视口几何、滚动状态和时序，不含聊天正文。报告只保存在页面内存中，用户可主动复制或下载 JSON，不自动上传。

## 4. 安全与信任边界

已配对且未撤销的 Owner 可在已授权项目中管理该电脑同一 Pi 配置根共享的供应商。此例外限于专用 Control 操作，通用登录、退出登录和新增项目授权仍须在本机处理。Relay 在信任链内，HTTPS/WSS 没有提供端到端加密。新密钥经过 Relay，禁止在日志、聊天和浏览器存储中保留。设备码仅返回发起通道，等待期间释放配置锁，Pi 完成授权后复核配置再保存。

- **Relay 信任边界**：Relay 位于认证与路由信任边界内，不提供端到端加密；非 loopback 的 Host 与生产 PWA 均强制使用 WSS/HTTPS。
- **Host 隔离边界**：数据目录 `0700`、私有配置/日志 `0600`；LaunchAgent 启动前清空继承环境，仅从私有 `0600` 的 `worker-env.json` 导入白名单变量（`PATH`、`NODE_EXTRA_CA_CERTS`），Relay 代理与 Pi 模型代理独立读取本机配置（见 [host/README.md](../host/README.md#代理配置)）。同一系统用户的其他本地进程不受文件权限隔离。
- **项目 allowlist 边界**：项目列表限制远程可选择的目录范围，并非 Pi 工具的文件系统沙箱；终端 Pi 不遵守 Deck 的槽位锁，不可与 Deck 同时写入同一原生会话。
- **信息脱敏**：控制层、错误码与文件发布元数据不暴露宿主机绝对路径、凭据、私钥或未脱敏的系统错误。
