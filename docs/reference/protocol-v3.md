# Pi Air：Outer 5 / Control 3 / Session 3

外层服务是 Relay；设备控制端和受管会话均由同一个 Host 主连接承载。Relay 是认证与路由的信任方，不提供端到端认证或加密。它解析路由字段并按完整帧计量；文本 `ct`、AIRF 业务头和原始文件块均透明转发，不解码、记录或持久化业务内容。配对和会话仍需要受信任的 Relay；非 loopback 的 Host 连接只使用 WSS。

## 1. 版本、字段与方向

| 域 | 版本 | 消费者 |
| --- | --- | --- |
| Relay 信封 | `hello.protocol_version: 5` | `@pi-air/protocol/outer`；文本信封与 AIRF 二进制文件帧，仅接受本版 |
| 设备配对和控制 | `control_version: 3` | `@pi-air/protocol/control`；根据 `purpose` 选配对或控制解码器；文本 `ct` 是 UTF-8 JSON 的标准 canonical Base64 |
| 会话 | `protocol_version: 3` | `@pi-air/protocol/session`；保留现有持久 marker，分块原件改走 AIRF |

版本以 [WIRE_VERSIONS](../../packages/protocol/src/wire-versions.ts) 为准。5/3/3 配套切换，不接收旧帧、不自动回退。RC.2 使用独立的 Outer 3 服务，后续曾使用 Outer 4 / Control 2 / Session 2；历史产品按其配套版本选路。本文路径和 [V2 夹具](protocol/fixtures/v2/manifest.json) 保留，夹具目录名及 `schema_version` 不是现行线上协议号。

JSON 对象拒绝未知字段，缺必填字段和错方向。Relay 入站拒绝重复键、孤立 UTF-16 代理项；整数必须用非负十进制整数字面量，不能用 `-0`、指数或小数。JSON 整数范围 `0..9007199254740991`；`expires_at`、`started_at` 用毫秒 epoch。以下字段通用于各节：

- `pubkey`、`device_id`、Owner ID 都是 32 字节 Ed25519 公钥的标准 canonical Base64（含 padding）；challenge `nonce` 同为 32 字节，`sig` 为 64 字节。
- `control_runtime_id`、`endpoint_id`、`runtime_instance_id`、`project_id`、`slot_id`、控制域 `session_id` 和 `pair_attempt_id` 用小写 UUID；服务新发 ID 使用 v4。`slot_id` 与 `endpoint_id` 是同一个设备内的同一 UUID。
- 上、下行 `route_id`、`delivery_id`、控制域的 `request_id` / `in_reply_to`、`channel_id` / `target_channel_id` 用 `[A-Za-z0-9_:-]{1,96}`。ID 不是授权凭据。
- 展示文字最多 96 UTF-8 字节、不能为空、不允许 `/`、`\\` 或 C0/DEL/C1 控制字符；不传绝对路径、凭据或正文。`ct` 是非空不透明字符串，由目标域校验格式。

## 2. 认证、注册与发现

| 方向 | 帧（所有行另有 `type`） | 生效条件 |
| --- | --- | --- |
| Host / Owner → Relay | `hello { protocol_version:5, role:'host'\|'owner', pubkey }` | 不因 hello 替换任何注册 |
| Relay → 对端 → Relay | `challenge {nonce}` → `auth {sig}` | 签名原始 nonce；一次性，绑定此次连接 |
| Host → Relay | `device_snapshot {control_runtime_id, control_version, session_version, host_build, acl_revision, authorized_owner_ids, endpoints}` | 完整在线清单；校验全部字段、重复 endpoint/ACL、字节、ACL 版本后原子接管；新连接用新控制代次，存活 Worker 保持运行代次 |
| Relay → Host | `device_snapshot_ack {control_runtime_id, acl_revision, accepted, reason?}` | `accepted:true` 才可宣告就绪；`reason` 只在拒绝时可用：`stale`、`conflict`、`limit`。语法非法不保证有回复 |
| Host → Relay | `endpoint_upsert {control_runtime_id, endpoint}`、`endpoint_remove {control_runtime_id, endpoint_id, runtime_instance_id}` | 只接受权威连接和当前控制代；删除还须匹配 Worker 运行代。若增量使完整发现状态超出预算，Relay 记录限额并断开 Host；Host 以新连接完整快照重新同步，仍超限的快照继续拒绝 |
| Host → Relay → Host | `acl_update {control_runtime_id, acl_revision, authorized_owner_ids}` → `acl_ack {control_runtime_id, acl_revision, applied}` | 完整 ACL；低版本或同版本异集合无效；同版本同集合幂等确认；ACK 不跨连接／控制代次／版本 |
| Relay → Owner | `relay_info {version,relay_build}` | Owner 认证后第一条业务帧；`version` 是 1–64 字符的 Relay 软件版本，不是产品版本；受管连接核对 `relay_build` 与路由目标编号相同后才就绪 |
| Owner → Relay | `subscribe_devices {device_ids}` | 按连接替换订阅；每项收到完整状态 |
| Relay → Owner | `device_state {device_id,online:true,control_runtime_id,control_version,session_version,host_build,endpoints}` 或 `{device_id,online:false}` | 订阅初始、授权、上线或接管。仅向对当前在线设备已获授权的订阅者投影协议与构建号；初始不在线与未授权同形 |
| Relay → Owner | `device_offline {device_id,control_runtime_id}` | 仅发给见过该代的 Owner；撤销和离线同形，不附原因，不要求清本地配对／历史 |
| Relay → Owner | `endpoint_upserted {device_id,control_runtime_id,endpoint}`、`endpoint_removed {device_id,control_runtime_id,endpoint_id,runtime_instance_id}` | 仅向订阅、已授权的 Owner 连接发布；迟到增量不得应用到其他代 |

`control_version`、`session_version` 必须是正安全整数；`host_build`、`relay_build` 为非负安全整数，`0` 表示开发／本地无编号构建，发布构建使用实际正整数编号。Relay 从镜像构建参数注入的 `PI_AIR_RELAY_BUILD` 读取编号。Owner 必须以当前控制代的在线发现为准；任一内层版本不匹配，不收发该设备的业务帧，只保留本地只读访问，并提示更新 Host 或切换 PWA。未获得实时状态时，上次确认的协议只供提示，不能用于在线准入。

`endpoint` 是 `{endpoint_id,runtime_instance_id,metadata}`，`metadata` 为 `{name,started_at?,working?}`。停止槽位不在发现清单；通过 `list_slots` 查询。Relay 不保留离线 endpoint 清单；同一 Relay 进程保留有界设备 ACL 水位，重启由 Host 持久状态恢复。

## 3. 路由、背压与重同步

`route {device_id,purpose,target,route_id,traffic_class,ct,pair_attempt_id?}`：

- `purpose:pairing|control` 用 `target:{kind:'control',control_runtime_id}` 及 `traffic_class:'control'`；只有 `pairing` 必须带 `pair_attempt_id`，计入独立的配对额度。
- `purpose:session` 用 `target:{kind:'session',endpoint_id,runtime_instance_id}`，`traffic_class:'normal'|'bulk'`。
- Owner → Relay 禁止 `source_owner_id`、`target_owner_id`、`delivery_id`；Relay → Host 添加认证的 `source_owner_id` 和 `delivery_id`。
- Host → Relay 必须指定 `target_owner_id`，禁止 `source_owner_id`、`delivery_id`；Relay → Owner 保留 `target_owner_id` 并添加该连接独立的 `delivery_id`。普通控制与会话回复可能到达同 Owner 的多条连接；页面必须核对绑定，而不是以公钥单独结算。
- Relay 回各发送连接 `route_ack {route_id,outcome}`，`outcome` 为 `accepted`、`busy`、`stale`、`closed`、`denied`。`accepted` 仅表示至少对应的某份逐跳转发已接纳，不是执行、持久化或交付证明。
- 收方消费、接入独立有界队列或确定丢弃后发 `route_credit {delivery_id}`。只认同一接收连接已经发出的那一张票；重复、未知、迟到和其他连接的票都无效。连接关闭或接管立即注销关联的入、出副本与票据。

接收队列预算和 credit 分连接。连续慢标签页不妨碍 Host 或同 Owner 的健康标签；文本广播副本不可交付且没有独立通知通道时，Relay 断开失效的标签页。设备逻辑通道拥塞返回 `busy` 或内层的有界失败，不因单 endpoint 主动断 Host。链路本身不读的 TCP 不保证控制消息仍可到达。断线或传输无法确认时，正式会话重新同步，启动／恢复只查结果；文件和附件按各自作用域核对进度后有界续传，不静默略过分片或重发业务变更。

### 固定预算

文本按完整 UTF-8 WebSocket 帧（含 JSON 转义、Base64 膨胀和逐跳投影字段）计量，不截断 JSON。`4 MiB` 会话外层上限可承载 `2 MiB` 内层帧；较大的流必须切片。AIRF 另按实际完整二进制帧计入 bulk，不占 Control 文本帧预算。

| 帧 | 上限 |
| --- | ---: |
| 控制 Owner → Host／Host → Owner | 4 KiB／64 KiB |
| 配对 route 每向 | 4 KiB |
| 会话 route 每向 | 4 MiB |
| 其它信封（含 snapshot 与发现） | 512 KiB |

Host 容量预检同时核算完整快照及在线发现投影，含两个内层协议号和构建号。Relay 注册与增量均以完整在线投影重新校验，不因 Host 上行帧能放下就忽略投影超限。

| 记账范围 | control 字节／帧 | pairing 字节／帧 | normal 与 bulk 各自字节／帧 |
| --- | --- | --- | --- |
| 接收连接 | 512 KiB／64 | 128 KiB／32 | 8 MiB／128 |
| 接收连接内每设备 endpoint | — | — | 4 MiB／32 |
| 每设备 | 1 MiB／128 | 256 KiB／64 | 32 MiB／512 |
| 全局 | 8 MiB／1024 | 2 MiB／512 | 48 MiB／4096 |

窗口计量覆盖入队、已发送未还及进入 WebSocket 的帧；另保护物理 WS 写缓冲，默认每连接 8 MiB／全局 64 MiB、为系统帧及控制保留额度。调度每轮按 `control > normal > bulk > pairing` 检查，配额 `4:2:1:1`，空级别跳过，每次 flush 最多 64 帧。`normal`／`bulk` 内按设备 endpoint 轮转。credit 自发送尝试起默认 15 秒；心跳每 25 秒发送 WebSocket ping，下一次心跳仍无 pong 即断开。hello、auth、完整注册分别默认 5 秒。每设备 ACL 最多 256 项；每连接最多订阅 128 台；Relay 默认最多 256 条连接、32 条待认证／注册连接和 4096 个设备 ACL 水位。

### AIRF 文件数据帧

一个 WebSocket 二进制消息对应一个操作。固定 9 字节前缀：ASCII `AIRF`（4 字节）、Outer 版本 `5`（u8）、路由头长度和业务头长度（各一个大端 u16）。之后依次是 UTF-8 JSON 路由头、UTF-8 JSON 业务头、原始数据。头各非空，上限分别是 2 KiB（含 Relay 注入）和 4 KiB；原始块上限 256 KiB，完整帧最大 **268297 字节**。两端按 [AIRF codec](../../packages/protocol/src/outer/file-codec.ts) 与[四向 schema](../../packages/protocol/src/outer/file-schema.ts) 校验错方向、未知字段、重复键、非法 UTF-8、孤立代理项、非规范整数、超限或截断。Relay 只解释路由头，检查前缀、实际长度和该操作是否允许带原始数据；端点再校验业务头、`length` 和实际块长是否精确一致。`read` / `read_error` 不得有尾部数据。未认证阶段、配对和心跳不接收 AIRF。

路由头共用 `{type:'route',op,device_id,purpose,target,route_id,traffic_class:'bulk'}`，没有 `ct` 或 `pair_attempt_id`。上下行的 `source_owner_id`、`target_owner_id` 和 `delivery_id` 沿用文本路由的方向规则；另只有 Relay → Host 的 `read` 和 Host → Relay 的回复携带 `return_id`（随机 UUID）。Relay 在当前设备连接代为请求的 Owner socket 分配内部回程，Host 原样带回；Relay 核对 Host、设备、控制代、ACL、Owner 与该 socket 后剥掉回程标识，仅投递给原连接。回程无效不广播；客户端不能提供它，它也不授予权限。

| `op` | 方向与目标 | 业务头（`type` 必须等于 `op`） | 原始数据 |
| --- | --- | --- | --- |
| `upload` | Owner → Host，`session` + endpoint/Worker 运行代 | `protocol_version:3,id,channel_id,session_id,upload_scope,upload_id,offset,length` | 恰好 `length` 字节；以定向文本 `attachment_state` / `attachment_error` 结算 |
| `read` | Owner → Host，`control` + 控制代 | `protocol_version:3,id,channel_id,slot_id,session_id,transfer_id,offset,length` | 无；按此位置和长度请求一块 |
| `data` | Host → 原 Owner 连接，同一 `control` 目标 | `protocol_version:3,in_reply_to,target_channel_id,slot_id,session_id,transfer_id,offset,length,sha256` | 恰好为请求长度；`sha256` 为本块内容的 SHA-256（64 个小写十六进制字符） |
| `read_error` | Host → 原 Owner 连接，同一 `control` 目标 | 同 `data` 的关联字段，不带 `length`、`sha256`，只带 `code` | 无 |

`offset` 是零起始字节偏移，`length` 为 1 到 262144 字节，且两者之和不超过 200 MiB。Host 还检查实际文件边界；最后一块由请求端精确裁切，空件不发 `read`。读端核对目标、当前连接代及全部关联字段，逐块复验摘要；单块成功不代表整件完成。`read_error` 与文本 `file_error` 共用固定错误码：`not_available`、`permission_denied`、`not_regular_file`、`too_large`、`file_changed`、`invalid_transfer`、`offset_mismatch`、`busy`、`io_error`。

AIRF 使用现有逐跳 `route_ack` / `route_credit`：上传按真实 endpoint，读和回程使用设备内固定文件桶（不需在线 endpoint）；出队复核连接代、目标和当前 ACL。接收端有界接纳或明确丢弃后按票还一次 credit。单播排队繁忙返回 `busy`，不进入文本广播丢副本时的断页逻辑；长时间不读仍受原 credit 超时保护。Relay、Host 和 PWA 按实际待写字节设置约 4 个满帧的高水位与 2 个满帧的低水位，并受现有保留量约束；bulk 让出控制和普通帧的发送机会，已写入 TCP 的数据不能抢占。

PWA 以本连接代、请求及 `route_id` 结算；逐跳回执从发出起等 5 秒（本地排队不计），接纳后另等单块业务回包，默认 5 秒。有效业务回包可以先于逐跳回执，迟到的逐跳回执不再驱动重试。忙或超时仅对该文件有界退避：读以新 ID 补缺块，上传先核对连续写入位置。发现或连接代失效须重新握手、复核权限；明确拒绝不续。Host 的出站文件回复被拒后不缓存重发，不向另一连接补发；`busy` 只短暂限制该回程。

## 4. 零 Worker 设备配对

1. 本机 CLI 发布 `pairing_offer {control_runtime_id,code,expires_at}`。一次性码为 8 位 `[0-9A-HJKMNP-TV-Z]` 大写字符，默认 120 秒，允许 1–300 秒。Relay 拒绝已过期的 offer；若到期时间超过 Relay 当前时间加 300 秒，钳位到该上限，避免主机时钟偏快导致整张 offer 被拒。解析限速 12 次／300 秒（按连接和 Owner 身份），另有全局窗口 8192 次和至多 4096 个活跃预约，同一 offer 最多 32 个预约。
2. Owner 发 `resolve_pairing_code {request_id,code}`。Relay 核对预约仍绑定当前 Host 连接及控制代后，成功回 `pairing_target {in_reply_to,device_id,control_runtime_id,pair_attempt_id,control_version,session_version}`，不附 `host_build`。不可用只回 `{in_reply_to,found:false}`。预约绑定当前 Owner 连接、当前 Host 连接、控制代和 TTL；不授予控制或会话权限。原连接同码同 resolve `request_id` 重放时返回同一有效预约。
3. Owner 发送前检查预约中的两个内层协议号；任一不匹配则提示并停止，不发送 `pair_request`。匹配时在 `purpose:pairing` 的 `route` 使用预约，并封装 `pair_request {control_version:3,request_id,code}`。Host 以注入的 Owner 身份核对本机记录，先原子写 ACL，再等待对应连接和版本的生效确认。已授权且当前 ACL 已确认时不用重复写；重新配对还须先使原 Owner 的旧通知绑定失效。成功向原预约连接回 `pair_ok {control_version:3,in_reply_to,device_id,hostname?}`；无法安全清除旧绑定时回 `pair_error {control_version:3,in_reply_to,device_id,code:'notification_storage'}`，原授权不变。`hostname` 是按展示文字规则处理过的本机名，不参与认证，清洗后为空则省略；没有 `session_name`，不触发 `session_hello`。
4. TTL 内同原连接、同预约、同码、同内层 `request_id` 可重放并拿到同结果，不重复写 ACL。不同请求不能认领。过期、断开、接管或撤销使旧预约失效；用新码重新配对。响应丢失不逆转已耐久化授权。

## 5. 控制内层

请求共用 `{control_version:3,request_id,channel_id}`；响应共用 `{control_version:3,in_reply_to,target_channel_id}`。响应名是请求名加 `_result`（含 `get_operation_result_result`）。成功使用 `{status:'ok',result}`；失败用 `{status:'error',error:{code}}`。只在设备、控制代、页面通道、请求 ID 和预期响应类型全匹配时结算。

| 请求 | 额外字段 | `result` |
| --- | --- | --- |
| `list_projects` | `cursor?` | `{items:[{project_id,name}],next_cursor?}` |
| `list_slots` | `cursor?` 或 `slot_ids?` | `{items:[Slot],next_cursor?}` |
| `set_session_pin` | `slot_id,session_id,pinned:boolean` | `{slot_id,session_id,pinned_at?}` |
| `inspect_project_launch` | `project_id,provider_selection?,worktree_id?,skip_branch?:true` | `{default_model?:LaunchWireModel,thinking_level?:ThinkingLevel,has_commands:boolean,project_default?,default_unavailable?,provider_selection?,provider_preview?,branch?}` |
| `list_project_models` | `project_id,cursor?,provider_selection?` | `{items:LaunchWireModel[],next_cursor?,provider_selection?}` |
| `list_project_commands` | `project_id,cursor?` | `{commands:LaunchWireCommand[],truncated:boolean,next_cursor?}` |
| `list_worktrees` | `project_id,cursor?` | `{items:WorktreeSummary[],next_cursor?,setup_hook_blob_id?}` |
| `create_worktree` | `project_id,worktree:WorktreeCreate` | `WorktreeSummary` |
| `remove_worktree` | `project_id,worktree_id,head,branch?,confirmed:true,delete_branch?:boolean` | `WorktreeRemoval` |
| `read_session_history` | `slot_id,session_id,anchor_seq?,cursor?,checkpoint?` | `{slot_id,session_id,snapshot_id,leaf_id,head_seq,start_seq,end_seq,events,fragments,earlier_cursor?,later_cursor?,fragment_cursor?,checkpoint_match?}` |
| `verify_session_history` | `slot_id,session_id,checkpoint,snapshot_id?` | `{slot_id,session_id,snapshot_id,head_seq,valid_for_ms}` |
| `start_slot` | `project_id,worktree_id?` | `{operation:'start_slot',slot:Slot}` |
| `get_operation_result` | `target_request_id` | `{operation:'start_slot'\|'resume_slot',slot:Slot}` |
| `stop_slot` | `slot_id,runtime_instance_id` | `Slot` |
| `session_resource` | `slot_id,session_id,frame` | `{slot_id,session_id,frame?}` |
| `resume_slot` | `slot_id,session_id` | `{operation:'resume_slot',slot:Slot}` |

`Slot {slot_id,project_id,session_id,state,runtime_instance_id?,session_name?,created_at?,pinned_at?,workspace?,source_session_id?}`。`workspace {kind,name,available,worktree_id?,removed?,busy?,branch_status?,cleanup_error?}` 仅在工作区已登记时提供。`kind` 由 Host 核验 Git 登记后确定：`main` 的 `name` 是实际工作目录末级名；`worktree` 的 `name` 是工作树根目录末级名，不随子目录或分支变化。两者均使用安全显示名。`available:false` 时禁用恢复，保留本地历史阅读。摘要不授予执行权限；进入时 Host 仍复核目录、仓库和会话原件。状态为 `starting`、`ready`、`running`、`stopping`、`stopped`、`failed`、`crashed` 或 `unknown`。运行代只在 starting／ready／running／stopping 状态有意义。`list_slots` 可返回当前 Pi 原生会话的可显示名称，以及 `created_at`（Unix 时间戳，毫秒，非负安全整数）。创建时间来自身份已核验的 Pi 原生会话头 `timestamp`；新会话首次落盘前取当前新建租约下 Worker 提供的同一会话头。无法核实时省略，不用文件修改时间、最近消息或本次启动时间替代。已停止槽位只读原生元数据，不启动 Worker。只为返回页读取会话名称，无可用名称、原件身份无法确认或读取超预算时省略名称；不返回本机路径或正文。

- `list_projects` 与 `list_slots` 每页最多 32 项。项目仍按小写 UUID 升序，游标是上一页最后一项 UUID。
- `set_session_pin` 设置明确的目标状态，不做翻转。Host 只接受已授权 Owner 对当前 `slot_id,session_id` 的操作，槽位换会话返回 `stale`；`unknown` 不可新增置顶，但可取消已有置顶。所有终端共享。置顶由 Host 分配 `pinned_at`（Unix 毫秒，非负安全整数），重复置顶不改变时间，取消置顶时省略。会话换代保留置顶，同一槽位切换到不同原生会话时清除。不写 Pi 文件、不启动或保活 Worker。
- 置顶变更时，Host 向本控制代次已读列表且仍有授权的每个 Owner 发送一次 Control 事件 `{type:'session_pins_changed',control_version:3,except_channel_id?}`。Relay 分发给该 Owner 的所有连接；仅发起 Owner 的事件带发起页通道，供该页忽略。其他页面核对 Owner、设备和控制代次后重读清单。事件不含会话信息，不结算写入请求。发起端校验定向回包的会话和目标状态后刷新；断线、超时不自动重发，重连重读列表。
- 槽位先排序再分页：已置顶项按 `pinned_at` 倒序，其余按 `created_at` 倒序。不区分运行状态，未知创建时间排在所有已知时间（含 `0`）之后，各组同时间按槽位 UUID 升序。`cursor`／`next_cursor` 是 `[A-Za-z0-9_:-]{1,96}` 的不透明 token，表示上一页最后一项当时的排序键；续页从原排序键之后读取。列表是实时的，跨页期间排序键变化的项可能移动，由客户端按槽位 ID 合并、刷新重取。游标非法或锚点已删除时返回 `invalid_cursor`。
- `slot_ids` 用于核实已发现端点、当前查看目标或取消置顶后移出已加载页的会话身份，接受 1–32 个不重复槽位 UUID，不能与 `cursor` 同时传入。请求沿用同一 Owner 授权，只返回指定且仍登记的槽位，不返回 `next_cursor`。客户端仍须核对设备、槽位与运行代，不能只凭发现端点推断会话 ID。
- 不能从远端传入本机路径、命令或环境参数。

### 供应商管理与会话选择

`provider_manage` 携带已授权的 `project_id` 和 `operation`。`read` 读取快照，按返回的 `next` 作为下一页 `offset`，仅合并同一 `revision` 的目录。`update` 需要 `revision` 和 `mutation`。仅 `add_provider` 与 `set_key` 可提交新的 `apiKey`。`provider_manage_result` 只返回脱敏快照、已保存的项目默认、额度订阅回执、临时授权交互或安全错误。字段、动作与预算以 [Control schema](../../packages/protocol/src/control/providers.ts) 和帧编码器为准。

`authorize` 使用 Pi 设备码。页面发起时生成一次性 `flowId`（UUID），等待设备码期间关闭或卸载也能按此 ID 取消。Host 拒绝重复使用进行中的 ID，返回 `flowId`、`userCode` 和官方 `url`。仅发起 Owner、通道、项目可 `poll` 或 `cancel`。Pi 返回授权结果后，Host 等发起通道下一次 `poll`，再复核项目、Owner 和配置并保存。以返回的快照确认成功。Host 与 Relay 断连、撤销、项目移除、取消或超时都会清理等待。手机离线后若不再轮询，Host 不提交待保存的授权。可信 Relay 可见提交内容，禁止记录载荷。通用登录、退出登录及信任授权不在此接口内。

快照中 `catalog` 给出 `provider`、`modelId` 和显示名 `name`。组内模型 ID 唯一，订阅线路只带 `accountId`，API 线路只带 `providerId`。`add_routes` 接受同一来源和 1–100 个互异的 `modelIds`，全批校验后一次提交；`set_route` 只改已有模型。`bind_image` 用 `accountId` 独立设置 `imageAccountId`，传 `null` 解绑。API 供应商在新增或编辑时可选 `quotaTemplate: deepseek | sub2api`，省略表示关闭。

`save_default` 携带 `revision` 和 `choice:{groupId,provider,modelId,thinkingLevel}`。非受管模型可在未选组时使用 `groupId:null`；受管模型使用 `provider:pm` 和有效组 ID。Host 在项目授权下重新核对线路和档位，成功返回 `projectDefault`；`read` 快照也按项目附带此值。

`quotas` 操作为 `{kind:'quotas',action:'subscribe'|'renew'|'unsubscribe'|'refresh',groupId,subscriptionId}`，不接受 URL、密钥、脚本或请求头；不保留旧 `refresh?:boolean` 格式。一次性回执 `{quotaSubscriptionId}` 仅表示指令已接受，不包含额度，也不等待查询结束。订阅和刷新绑定发起 Owner、控制连接、通道、项目与组；续租和取消只能作用于同一归属。租期 30 分钟，页面每 10 分钟续租；续租不返回快照、不触发查询。打开、切组和重连仅订阅 Host 当前内存结果，手动刷新才立即查询当前组。

额度另用独立 Control 事件 `{type:'provider_quota',control_version:3,target_channel_id,subscription_id,project_id,group_id,sequence,update}`，不能重复结算原请求。`sequence` 是当前订阅严格递增的安全整数；`update` 为：

- `{kind:'reset',ids:UUID[]}`：最多 256 个互异目标 ID，给出当前组展示顺序；首批和成员变化先重置，再逐项发送。
- `{kind:'item',entry:{id,name,value},refreshing:boolean}`：单项当前值及刷新状态。刷新开始可保留已有值，完成后即使数值未变也发送 `refreshing:false`。
- `{kind:'closed'}`：当前订阅已结束，客户端丢弃其后事件。

[额度类型](../../packages/protocol/src/control/provider-quota.ts) 区分 `pending`、`codex`、`deepseek`、`sub2api` 和 `failed`。Codex 带可选安全套餐名 `plan` 及 1–2 个常规窗口 `{windowSeconds,remainingPercent,resetAt?}`，按实际正整数秒显示周期，不使用固定周期枚举；`resetAt` 为 Unix 毫秒。`failed` 必须带固定 `reason`：`connection_failed`、`timeout`、`reauthorize`、`invalid_key`、`forbidden`、`rate_limited`、`unavailable`、`invalid_data` 或 `query_failed`，不得带旧数值、原始错误或认证材料。

事件由独立 `encodeControlEvent` / `decodeControlEvent` 严格编解码，与一次性响应分开分派。Host 仅发送已授权项目、组的投影，沿用外层按 Owner 路由与内层通道匹配，不向页面发送全部缓存。首批与增量统一逐项传送，均经 `controlEventFitsRelayFrame` 校验含 Relay `delivery_id` 的完整下行帧预算；不增加快照分页、补片或历史补播。

`inspect_project_launch`、`list_project_models` 和 `start_slot` 可带 `provider_selection`（`groupId` 与 `revision`）。预览和模型页返回实际 `provider_selection`。预览中的 `project_default` 表示保存的组合；`default_unavailable:true` 时保留该组合，不下发替代模型或档位。首发手选传 `model_choice`，使用已预览的项目默认传 `expected_default`，两者互斥且分组与 `provider_selection` 一致；无预览时仍由 Host 解析项目默认。版本或目标变化须重新选择，不能改走其他计费渠道。

Session v3 的 `provider_select` 同时绑定 channel、session 和 leaf。`action_ok`、`models_list` 与 `session_status.status` 中的 `provider_binding` 描述实际分组、渠道、生图账号和失效状态。切组不更改共享默认组。

### 通知绑定、页面活跃与完成记录

这些操作仍通过认证的控制链路发送，Owner 取自 Relay 的认证路由。字段以[通知 schema](../../packages/protocol/src/control/notifications.ts)为准。

| 请求 | 额外字段 | `result` |
| --- | --- | --- |
| `notification_binding` | `operation`：`{kind:'get'}`；`{kind:'put',pairing_id,key_id,expected_version,mutation_id,binding_id,subscription}`；或 `{kind:'delete',pairing_id,expected_version,mutation_id}` | `{pairing_id,version,key_id,public_key,binding_id?,configured}` |
| `page_activity` | `sequence,active,idle_ms,pairing_id?` | `{revision,pairing_id}` |
| `completion_list` | `cursor?` 或 `slot_ids?`，互斥 | `{revision,items:CompletionRecord[],next_cursor?}` |
| `completion_read` | `slot_id,session_id,result_id,revision` | `{revision,items:CompletionRecord[]}`，仅返回目标当前零或一条 |

- 订阅为 `{endpoint,p256dh,auth}`。`endpoint` 限 2048 字符、绝对 HTTPS URL，不含用户信息或片段；Host 再核对受支持的服务和路径。`p256dh` 与返回的 VAPID `public_key` 为 65 字节，`auth` 为 16 字节，均使用无填充的 canonical base64url。绑定只读写当前 Owner，不回送订阅秘密或 VAPID 私钥。`binding_id` 缺省表示无订阅；未配置时仍可查询或删除，不能新增订阅。修改核对配对代与 `expected_version`，替换还核对 `key_id`。最后一次变更以相同 `mutation_id` 和参数重试时幂等；按过期版本写入返回 `stale`，须重新查询。
- `page_activity` 不带 `pairing_id` 时仅可用 `active:false` 探测，不创建活跃租约。后续上报带回本控制代内的活动 `pairing_id`（与持久订阅的同名字段不是同一代），按 Owner、页面 `channel_id` 和递增 `sequence` 归属。`sequence` 为正安全整数，`idle_ms` 为 `0..300000`。Host 按 5 分钟操作剩余时间和 45 秒短租约的较小值计时。撤权、重配或控制换代使旧活动失效。
- `CompletionRecord` 共用 `{project_id,slot_id,session_id,revision,completed_at,unread,result_id}`。`kind:'run'` 加 `{group_id,status:'complete'|'interrupted'|'error',empty}`；`kind:'fault'` 加 `{reason:'startup'|'blocked'}`。`completed_at` 为 Unix 毫秒，记录修订为正安全整数，页修订和绑定版本为非负安全整数。配对、密钥版本、变更、绑定、项目、槽位和原生会话标识均为 UUID；`result_id`、`group_id` 沿用 Session 的 ID 规则。记录不含正文预览。
- 列表最多 32 项，按槽位 UUID 升序；`next_cursor` 是上一页最后一项的 `slot_id`。`slot_ids` 接受 1–32 个不重复槽位 UUID。标记已读须精确匹配槽位、会话、结果和修订；重复或过期提交只返回当前记录，不清掉较新的结果。
- 在线事件 `{type:'completions_changed',control_version:3,revision}` 只提示重新查询，不排除发起页、不携带会话信息、不结算原请求。丢失事件时可用 `page_activity_result` 的完成修订或重连查询补核。

系统通知另用 Host 直发的标准 Web Push，不经 Relay 转发。加密前的独立 JSON 载荷为 `{v:1,device_id,project_id,slot_id,session_id,pairing_id,binding_id,result_id,title,body}`，不是 Control 帧。此处 `pairing_id` 是持久订阅绑定代；`title`、`body` 分别限 1–240 和 1–1400 UTF-16 码元，整个 JSON 最多 3072 UTF-8 字节。发送端与专用 Service Worker 均校验，订阅失效或身份无法核验时不展示详情或交接目标。

### 会话只读资源

- Control v3 的 `session_resource` 在请求信封中携带槽位、原生会话和 [Session v3 子帧](../../packages/protocol/src/control/session-resource.ts)。内外通道和会话须相同，`request_id` 与子帧 `id` 独立。`session_resource_result` 先按设备、控制代、Owner、通道、请求和响应类型匹配，再核对结果中的槽位、会话、子帧目标通道和 `in_reply_to`。文件与工具详情均由 Daemon 核权，活动实例只提供当前叶及按需工具预览；读取已停止会话不启动 Worker。
- 文件打开、摘要、关闭和仅用于工具详情续租的 `ping` 返回对应子帧。`tool_details_open` / `tool_details_close` 成功结果仅确认请求；初始、增量及最终内容和详情错误统一通过 `session_resource_event {control_version:3,target_channel_id,slot_id,session_id,frame}` 发送，子帧限 `tool_details_chunk` / `tool_details_error`，允许先于确认到达。按原订阅、分支、组和 `tool_ref` 关联，预览不入最终缓存。**24 KiB** 原始块上限只用于工具详情，仍核算完整编码后的 Control 与 Relay 帧；文件字节走 [AIRF](#airf-文件数据帧)。
- 文件的文字子帧请求共用 `{protocol_version:3,id,channel_id,session_id}`，不带 `leaf_id`。打开三选一：`file_open {publication_id}`、`file_attachment_open {attachment_id}`、`file_reference_open {reference:{event_id,block_index,offset}}`；三种均可带 `resume_anchor`。`reference` 只定位当前分支正式 `assistant` 事件的 `text` 块，`block_index` 是 `blocks` 的零起始索引，`offset` 是 Markdown 链接起点的零起始 UTF-16 码元偏移，不是文件字节或 DOM 坐标。Host 从正文解析目标，不接收路径或工作目录，不搜索同名文件或回退到其他来源。
- `file_opened` 定向回显同一来源（恰一种）、`transfer_id,file_name,mime_type,byte_length,preview,file_version,resume_anchor`。每种来源的 `file_version` 均为 64 个小写十六进制字符，由已打开文件的磁盘身份、模式、大小和纳秒级修改及状态变化时间生成，不传路径或原始属性，也不是内容摘要。打开只核来源、身份和有界类型识别，不为算整件摘要通读文件。`file_digest {transfer_id}` 返回 `file_digest_result {transfer_id,file_version,byte_length,sha256}`；`file_close {transfer_id}` 返回 `file_closed {transfer_id}`。所有这些响应都额外含 `protocol_version:3,in_reply_to,target_channel_id,session_id`；错误为 `file_error`，打开报错不带 `transfer_id`，摘要／关闭报错须带匹配值。打开结果匹配来源，续开还要回显同一锚；摘要结果必须与打开时的版本和长度相符。
- 单件传输最多 **200 MiB**（含）。未命中缓存的全件读取（含完整图文预览）先取整件摘要；从 Host 读取已发附件字节（含小件、预览、播放）也必须先取。Host 流式计算并复核版本与权限，附件摘要须等于正式记录，否则不出块；后续范围读取在 Host 强制检查该条件。摘要请求单独限时 90 秒。完整传输按位置校验每块、按序消费，再核对总长与整件 SHA-256（附件还须与正式描述相同），空件也验证。发布和正文的按需媒体不预扫整件，也不把区间当成完整缓存。旧文本 `file_read` / `file_chunk` 不再接收。
- `resume_anchor` 是 Daemon 进程内登记的不透明 UUID，不是授权凭据，绑定设备、Owner 的文件授权代、逻辑读取通道、项目、槽位、原生会话、分支与来源、版本和长度。句柄每次仅一个 I/O 执行、至多四个在办（含排队），进程最多八个；空闲 30 秒可释放句柄。锚最多 128 条，空闲回收或断线后保留至多 30 分钟，只留元数据及可复用的已核验摘要，满额拒绝新占用、不挤出有效锚。带锚以新请求打开时重新核权、核对同版本同长度，并使旧 `transfer_id` 失效。显式关闭、撤权、换支、锚到期或 Host 重启不能继续旧读；普通追加及仅 Worker 停止／更换不使独立读取失效。其他 Owner 的 ACL 变更不更换当前 Owner 的文件授权代；同公钥撤权重配也不能续旧锚。

### 工作树和只读历史

- Session v3 的 `representation:summary` 工具终态事件仅在 `tool:worktree_create` 且 `status:complete` 时可附 `worktree_session_id`（不同于来源的原生会话 UUID）。从工具结构化回执取得；客户端用同设备同项目的 `source_session_id` 反向核对后才展示消息链接。该字段不授予执行权限。
- `worktree_id` 是 Host 核验的工作树身份（64 位小写十六进制），不是路径。`WorktreeSummary {worktree_id,name,branch?,head,status,session_count,locked}` 中，`name` 为 1–40 个小写 ASCII 字母或数字，可用单个连字符分段；`branch` 为安全的相对 Git 分支名，最多 240 个 UTF-16 码元，分离 HEAD 时省略。`head` 与 `setup_hook_blob_id` 是 40 或 64 位十六进制 Git 对象 ID。`status` 为 `busy`、`dirty`、`idle` 或 `unavailable`；`session_count` 是关联会话数（非负安全整数），`locked` 为 Git 锁定标记。列表每页最多 32 项。
- `WorktreeCreate` 共用 `{name,mode,setup_hook_blob_id?}`。`new-branch` 必传 `branch` 和 `base_ref`（起始分支或 `HEAD`）；`existing-branch` 只加 `branch`；`detached` 只加 `base_ref`（7–64 位十六进制提交 ID）。列表返回 `setup_hook_blob_id` 时，须审查 `.pi/worktree/setup.sh` 并明确批准对应内容，创建时原样提交 ID，Host 再核实，不能用布尔值代替。创建工作树不启动 Worker。
- `start_slot` 省略目标时在主工作区启动；指定时只启动该项目下核验过的工作树，不能回退到主工作区。`workspace.busy:true` 只反映当前占用。新建、恢复和已确认且通过预检的移除由 Host 裁决：安全空闲时先交接并复核，不安全或并发争用返回 `slot_active`，占用未知返回 `slot_unknown`。同一目标已启动也可能返回 `slot_active`，客户端可精查但不能据此补发。启动和恢复的 Control 等待预算为 230 秒，含一次环境初始化及清理余量。`source_session_id` 仅在目标有可信来源时提供，指向同一设备、同一项目下另一原生会话的 UUID，不授予操作权限。
- `remove_worktree` 必须回传用户确认时的身份、HEAD 和关联分支；Host 复检后安全移除。只有 `delete_branch:true` 才另行授权安全删除本地分支。`WorktreeRemoval {worktree_id,branch_status}` 中，`preserved`、`deleted`、`not-applicable`、`failed` 分别表示保留、已删除、无关联分支、已移除工作树但删除分支失败。确认移除后，关联槽位的 `workspace.removed:true` 必须伴随 `available:false`，可带 `branch_status`；仅不可用不代表已移除。`cleanup_error:true` 表示自身实例停止后清理失败。
- `read_session_history` 和 `verify_session_history` 只读已停止的受管会话，不启动 Worker。每次核实 Owner、控制连接和页面通道、授权代次、项目、`slot_id + session_id`、停机事实、租约及原件身份。主工作区核对授权项目与原生头，工作树按登记信息核对，目录已移除也可读。拒绝活跃、未知或证据不足的槽位。`failed`、`crashed` 和旧记录不得降低身份要求。未曾落盘的可信空会话与原件丢失不同。
- `read_session_history` 默认取最新一段；`anchor_seq` 是正整数，取以 `min(anchor_seq, head_seq)` 结尾的一段，与 `cursor` 互斥。`head_seq` 是当前分支末序号，`leaf_id` 为原生叶节点 ID 或 `null`。页内按闭区间 `[start_seq,end_seq]` 连续正序，最多 32 条，事件身份和叶节点须与页一致。仅空历史三序号均为 0。`earlier_cursor` 当且仅当 `start_seq > 1` 返回，指向前段末条；`later_cursor` 当且仅当 `end_seq < head_seq` 返回，指向后段首条。续页与本页相邻，不重叠。
- `events` 与 `fragments` 不混用。大事件独占一个序号，每页一片，按 `event_id,index,data_base64,final` 从 0 连续组装；每片 32 KiB，末片可更短。只有非末片带 `fragment_cursor`，使用该游标续片，完整后才可翻页。总计不超过 Session 重组上限，重组后核验事件身份、序号、会话与叶节点，不展示或保存半条。
- `checkpoint` 为 `{event_seq,event_id}`。读取时仅提供了检查点才返回 `checkpoint_match`，按权威分支对应序号核对事件 ID，越界为假。仅叶节点变动不等于换支。核验请求则必须提供检查点；原件可解析、历史能按预算分页且非空检查点匹配才成功，否则报错（错配为 `stale`）。回执不含正文、分片、工具详情或文件信息。可带原 `snapshot_id` 再核验同一快照，不能借此绕过身份检查。
- `snapshot_id` 为短时不透明标识。快照、游标及核验结果只在原授权、控制连接与通道、项目、槽位、会话和原件版本下有效。运行、租约变化、撤权、断线、过期或回收后丢弃；旧游标报 `invalid_cursor`，按最新段或锚点重新定位。核验剩余有效期 `valid_for_ms` 最多 60 秒，客户端从发出请求起保守计时。核验不是未来读取或恢复的授权。
- 工作树和历史页的游标沿用 `[A-Za-z0-9_:-]{1,96}` 不透明 token。每页均须用 `controlResponseFitsRelayFrame` 核对完整 Control 下行帧；历史片段还要计入片内 Base64 和外层 `ct` 的两次膨胀，不能直接照搬 Session 分页大小。

- 启动、恢复、重复请求及查账以同一操作记录和槽位为准。`starting` / `stopping` 不结算，丢失回包只查询原请求。`unknown` 结束客户端跟踪，原消息不得重试，Host 保留未知槽位。已确认清理后才结算启动失败：登录 Shell 超过 10 秒为 `shell_init_timeout`，其他采集失败为 `shell_init_failed`，不传启动脚本输出。查账不自动投递或导航。
- `get_operation_result` 只查询启动和恢复。工作树创建、移除按同一 Owner、原 `request_id` 与操作参数核对，换通道不影响去重。已有记录时返回原结果或错误；操作尚未结算或参数不同则拒绝冲突请求。客户端丢失回执后只刷新列表核实，不自动重发写请求，也不根据目录是否存在推断分支处理结果。

### 启动查询

三个启动查询及其 `_result` 成功／失败变体均拒绝未知字段，沿用共用请求、响应头和错误码。

- `inspect_project_launch` 默认读取已授权项目主工作区的 Git 分支；提供 `worktree_id` 时只查对应受管工作树，不接收本机路径。`branch` 非空且最多 256 个 UTF-16 码元，分离 HEAD 使用 `detached`。目标不可信、非仓库、读取失败或超时均省略，不回退主工作区。同一工作区只更新配置可传 `skip_branch:true`，此时不查询、不返回分支。
- `provider_preview?:{groupName,imageAccount?}` 仅描述同一配置版本的分组及独立生图账号。默认模型与分页模型各自可带 `channel?:{kind:"api_key"|"codex",name}`，只描述该模型在该组的配置渠道。缺失即未知；展示名不代表 Session `provider_binding`，不提供凭据、服务地址、额度或调用授权。
- `LaunchWireModel` 为 `{id,name,provider,reasoning,context_window,vision,available_thinking_levels,thinking_level,channel?}`。`id`、`name` 最多 256 个 UTF-16 码元，`provider` 最多 128 个；`id`、`provider` 非空。三者拒绝 C0／DEL／C1 控制字符和本机绝对路径，保留正常的 `provider/model` 身份。`reasoning`、`context_window`、`vision` 与 Session `WireModel` 相同，分别为布尔值、有限非负整数、布尔值。
- `ThinkingLevel` 沿用 Session 的 `off|minimal|low|medium|high|xhigh|max`。`available_thinking_levels` 非空且无重复；模型的 `thinking_level` 是基准档位，必须属于该数组。检查结果的 `default_model` 和 `thinking_level` 均可省略，不以假模型填补未配置值。
- 模型列表的 `cursor`／`next_cursor` 是 `[A-Za-z0-9_:-]{1,96}` token。schema 允许最多 4096 项，不采用固定 32 项页；实际页长还须满足完整 Relay 下行帧预算。
- `LaunchWireCommand` 为 `{name,source,description?}`；`name` 沿用 Session `commandName` 安全规则并进一步拒绝本机路径（非空、最多 128 个 UTF-16 码元，拒绝 `/`、`\`、空白和 C0／DEL／C1），`source` 仅限 `skill|prompt`。`commands` 最多 `MAX_LAUNCH_COMMANDS=256` 项，`truncated` 必填。
- 共享 helper `controlResponseFitsRelayFrame(response:ControlResponse):boolean` 先使用 Control codec，再以 `encodeOuter('relayToOwner')` 编码真实完整信封，计入 UTF-8、JSON 转义和 Base64 膨胀。预留最大合法路由字段：两个 44 字符 identity、36 字符控制运行代 UUID、96 字符 `route_id` 与 `delivery_id`。只有完整 UTF-8 帧严格小于 `LIMITS.controlDownBytes`（64 KiB）才返回 `true`；schema 或大小校验失败返回 `false`。

三个启动查询共享按项目、授权代次隔离的 30 秒内存快照与并发去重。冷查询使用 SDK 内存会话，运行扩展注册工厂（含可替换、可禁用的内置 MCP）以解析实际调用名，不提前启动正式 Worker、创建原生会话文件、触发 `session_start` 或执行命令。请求期只读取已授权目录，复核本次启动确认的目录身份，扫描结束及缓存返回前再次核验；失效返回 `project_unavailable`。模型页按完整帧真实字节动态装页，不截短 `provider`／`id`；单条不可投影项跳过并计入本机内存诊断。目录变化使模型游标失效时返回 `invalid_cursor`，客户端从首页重取。命令只列静态 Skill／Prompt，但保留已注册扩展的同名遮蔽。命令可跨供应商分组复用同项目的有效快照，按相同完整信封预算分页，`next_cursor` 绑定项目、授权代次、目录身份、完整有序命令（含描述）、截断标记及下一索引，不与模型游标混用。最多 256 条，`truncated:true` 表示源目录截断，不代表还有下一页。客户端按序收齐才展示，续页 `invalid_cursor` 时丢弃本轮并从首页重取一次。依赖命令型凭据、远端个性化目录或扩展 Provider 的默认值保持未确认。

### 控制错误与操作结果

错误码：`not_found`、`request_conflict`、`unauthorized`、`invalid_cursor`、`stale`、`slot_unknown`、`slot_active`、`project_unavailable`、`worktree_dirty`、`worktree_locked`、`worktree_unsafe`、`worktree_setup_required`、`worktree_setup_failed`、`worktree_unavailable`、`worktree_conflict`、`capacity`、`runtime_error`、`missing_credentials`、`shell_init_timeout`、`shell_init_failed`、`notification_storage`、`notification_unconfigured`、`shutting_down`。未知方向、版本、内层域或无法关联到请求的畸形帧直接拒绝，不合成业务响应。

启动与恢复均先 fsync 持久意图再 spawn。以认证 Owner + `request_id` 去重，比对操作类型和规范化参数；不比较临时 `channel_id`。查结果只读且按同一认证 Owner 隔离。`not_found` 或 `unknown` 都不是未执行的证明；不自动重发启动、恢复或消息。停止要求所见 Worker 代；无法确认旧写入者退出的 `unknown` 槽位禁止恢复。Owner 撤销为本机操作，在线或离线先持久化授权变更；在线时同步 Relay，阻止该端新准入和旧通道输出。未交接的直接远程启动或工作树操作按原操作者收口；Host 重启恢复和当前轮的受管派生走内部入口，不使用来源 Owner 作为恢复或执行凭据。设备码、额度订阅、历史快照和文件传输仍按各自协议绑定发起方。

## 6. 受管会话内层

会话使用 [Session 编解码](../../packages/protocol/src/session/)。生产 PWA 在 `session_hello` 请求 `tool_details:1`；只有当前目标的匹配 `session_ready` 回显该能力，才开启正式历史、实时输出及相关会话操作。旧 Worker 不回显，界面保持最小会话。

- Host 用 `pi-air:timeline-v2` 标记原生对话。系统事件的白名单只包含 Pi 原生 `compaction`、`branch_summary`，以及 Air 自有 `pi-air:attachments-v1`、`pi-air:attachment-message-v1` 和已确认的 `pi-air:published-file-v1`。其他扩展的私有 `custom` 不投影、不占 `head_seq`，也不实时推送。旧前缀不再识别；Host 与 PWA 需同步升级才能识别新前缀的附件与发布文件。
- `session_ready` 中的 `head_seq` 是当前原生分支的最后一个正式序号；`session_sync` 按排他 `before` 向前分页（默认 80、最多 160），分片长事件后以 `final_chunk:true` 结束。分支或快照冲突返回目标通道 `reset`，不带 `in_reply_to`；PWA 清理该通道的同步状态并重新握手，不能拿流式临时内容替代正式记录。
- `session_status_subscribe` 的 `session_status.status` 可带 `model` 和 `thinking_level`。任一实际值改变都会更新，缺失不推断默认值；状态不推进时间线。可见页面每 10 秒续租，租期 30 秒。
- MP4 的静态封面复用附件 JPEG `preview`（最长边 320 px、解码后至多 32 KiB），增加可选 `duration_ms`（正安全整数）。上传时通过 `attachment_begin.preview`、正式附件描述及历史同步；不改写原件声明 MIME。仅 `mime_type:"video/mp4"` 的 `pi-air:published-file-v1` 元数据和发布描述可携带同结构的可选 `poster`。封面不是原件读取凭证，不进入 `file_opened`、工具结果或撤回回执。
- [文件打开](#会话只读资源)的 `preview` 支持严格对象 `{kind:'none'}`、`{kind:'text'}`、`{kind:'image',width,height}`、`{kind:'video'}` 和 `{kind:'audio'}`。`video` 只匹配经识别的 `video/mp4`，三种来源均可；`audio` 只匹配 `publication_id` 来源中经识别的 MP3 (`audio/mpeg`)、PCM WAV (`audio/wav`) 或 AAC M4A (`audio/mp4`)。附件和正文中的音频只下载。资格由 Host 有界识别容器与轨道／帧结构，不信文件后缀、历史 MIME 或封面，不承诺浏览器支持具体编码。普通文件大于 50 MiB 时不预览；恰好 50 MiB 仍按格式、像素和截断规则处理，图片自动加载上限仍为 10 MiB。合格音视频可显式按需读取，不受普通预览上限限制。
- 业务回执与外层接纳独立。上传、Relay 转发和 Host IPC 等待均不算接收。撤权前已获 Host 单笔许可的同步入口可完成当次交接；正式会话由 Worker 校验、保护附件、登记 Owner／请求／内容指纹并接入直发预约、等待队列或插入流程，才回 `received`。后续执行按 Host 的项目、槽位、运行代和会话租约核权，不依赖来源端在线或仍配对。`committed` 需有当前分支的原生用户记录证据；`handled` 仅表示已注册扩展命令本身已处理且没有对应的原生用户记录，不搭载 `message_id`／`group_id`，也不代表它启动的任务完成。两种终态均可用原请求 ID 查询；无法证明时返回 `unknown_delivery`，查询回执不重新执行原请求。每个原生会话保留最多 2048 个请求、4 MiB 私有投递日志，不删除幂等记录腾位。满额或日志不可用时拒绝新投递，用户可新建会话继续。
- 历史分片和文件仍受 §3 约束。Host 按端点和流量等级限制入站 IPC（4 MiB／32 项）；应答分片单帧内层不超过 1 MiB，需等该帧的发送结果后继续。实时正式事件超过 256 KiB 直发阈值时，以有序游标逐一产生最多 50 KiB 原始数据的分片；游标计入 128 项队列，保留原始 JSON 单事件最多 4 MiB、合计 8 MiB 的独立预算，不增加普通输出的 1 MiB 队列字节上限。正式推送和共享队列按仍有效的会话订阅分发。私有回执按认证 Owner、当前运行代和会话／通道绑定；同一公钥重新配对不会恢复已失效通道，页面不能把其他通道的回包当作自己的业务结果。
- `workspace_switch {session_id,leaf_id,operation_id,workspace_name,created,status,...}` 是受管工作区换代通知。`session_id` 始终为来源，`created` 表示此前已创建工作树。目标获准后 `workspace_name` 与槽位 `workspace.name` 使用同一安全显示名；此前的通知不作为身份依据。不返回本机路径或原始异常。`started` 暂停投递；`failed` 必带 `code`（`busy`、`unavailable`、`occupied`、`denied`、`source_unsaved`、`cancelled`、`fork_failed`、`fork_retained`、`switch_failed`）。`fork_retained` 表示派生文件已保留。开始和失败只推送给来源 Owner（仍有权接收时）。
- `completed` 必带不同于来源的 `target_session_id`，先于旧会话 `bye(session_replaced)` 发给订阅者。客户端以同设备、端点和运行代重新握手的目标身份为准。仍有权接收的来源 Owner 可另收相同 `operation_id` 的 `completed` 帧，附 `continuation:started|failed`，仅反馈续跑，不重复换代。首次续跑使用该操作 ID 作为轮次 ID，与普通回复一样同步给当前会话的各授权端。断线后不补发切换结果，也不重放命令。
- 高级 `session_ready` 和 Owner 广播 `execution_state {session_id,leaf_id,group_id?,background_active}` 提供完整执行快照。`group_id` 仅在有主轮时提供，从 `agent_start` 起可用，包括扩展通知唤起的主轮。`background_active` 为布尔值，涵盖扩展排队和中断后尚未退出的执行，不改变主回复的 `working` 或用户消息排队规则。执行状态不作为历史记录或请求授权。
- `cancel` 沿用正式会话请求信封，仍校验 Owner 权限、通道、会话和分支，不要求与发起端相同。有 `group_id` 时必须匹配当前主轮，同时停止该会话的后台执行；无 `group_id` 时仅停止后台，主回复正在启动或执行、重载中或没有后台时拒绝。旧主轮请求不会转为后台停止。定向 `cancelled` 只确认受理：仅后台时立即解除按钮禁用，主轮停止等 `run_end` 或新快照确认该轮结束。断线、超时不自动重发，重连按握手恢复。停止只作用于匹配的当前执行，不清空或回填等待队列；收尾后按原顺序继续。已交给 Pi 的插队输入不带入下一轮；停止本身不是撤回或终态的证据。
- 新建会话仅走 Control 的 `start_slot`，Session 不提供同槽新建请求或对应动作回执。扩展工作区迁移仍使用上述 `workspace_switch` 与 `bye(session_replaced)`；远程第三方扩展 UI 安全取消，提示暂不支持交互。
- `session_name_set` 使用正式会话请求信封 `{protocol_version:3,type,id,channel_id,session_id,leaf_id}`，并带 `session_name`。名称经修剪后须非空，沿用展示名称限制（最多 96 UTF-8 字节，无路径分隔符和控制字符）。Host 校验当前 Owner／通道／会话作用域后，由 Pi SDK 设置原生会话名称；`action_ok(action: session_name_set)` 定向回传 `session_id` 与实际 `session_name`，表示当前会话已采用该名字，不保证空会话已落盘。失败回定向 `action_error`。`session_ready` 与 Owner 广播 `session_name_changed {session_id,leaf_id,session_name?}` 给出当前名称；省略表示无可显示名称。改名不是对话消息，不产生新的时间线事件或切换历史分支。
- `session_reload` 使用同一正式会话请求信封，无附加参数。仅当 Worker 空闲且没有排队或在途消息时受理；`action_ok(action: session_reload, session_id, phase: accepted)` 只确认受理，只有 `completed` 表示 Pi SDK 完成重载。请求期间拒绝并发重载和新投递：并发／忙碌的重载回 `action_error(error: session_reload_busy)`；SDK 重载未完成回 `action_error(error: session_reload_failed)`，不传异常正文。新投递回现有 `rejected/unavailable`，标记可重试但不入队，也不自动重发。成功广播 `session_reloaded {session_id,leaf_id}`，接收端刷新同一会话的命令目录，Host 刷新原状态订阅。发起通道在执行中失效时，不再向原请求回执；若 SDK 已实际重载成功，其他仍有效的订阅者照常收到刷新事件。会话与运行代不变，不生成时间线事件。
- `session_message_withdraw` 沿用正式会话请求信封，另带当前分支的用户 `message_id`。Host 将展示 ID 映射为 Pi 原生用户节点，调用 `navigateTree(..., {summarize:false})` 回到该消息发送前，原记录与旧分支保留。任意已授权会话 Owner 都可操作，不另加消息作者限制。存在未开始的排队、预留或插队项时，在停止当前执行前返回 `session_withdraw_queue_not_empty`；仅有当前执行时先停止，确认结束后导航。操作中拒绝冲突投递，不自动清空或重投队列。忙碌、失效目标及其他失败分别使用定向 `action_error` 的 `session_withdraw_busy`、`session_withdraw_invalid_target`、`session_withdraw_failed`，不传原始异常。
- `action_ok(action:session_message_withdraw)` 必带 `session_id,message_id`，`phase:accepted` 仅确认受理，`cancelled` 表示 Pi 钩子取消；`completed` 必带 `draft {attachments_unavailable,attachments?}`。回执不重复传输正文或预览；发起页面在点击时保存已加载的正式安全投影，以附件元数据原文优先，否则取用户事件的文本块，成功关联后用于回填，不直接使用 SDK `editorText`。可复用附件为 `{upload_scope,items}`，条目沿用附件 descriptor 并排除 `preview`，沿用唯一 ID、数量和总字节预算，仅限发起 Owner 的当前会话上传租约。不可复用时 `attachments_unavailable:true`，导航仍成功。Host 先向发起通道发送完成结果，再对各订阅通道发送 `reset(branch_changed)`；接收端在旧请求仍匹配且文字与附件草稿整体为空时回填，然后重新握手同步，发送继续受既有同步门槛限制。已有草稿整组保留，其他端不回填；结果未知不重发导航或回填。旧投递的 `committed` 不变，编辑后手动发送使用新投递 ID。
- 导航调用前复核发起 Owner、通道和分支，停止造成的同分支叶节点推进不算冲突。进入 SDK 导航后沿用 Pi 钩子的协作取消语义，不保证强制打断本机扩展；已经发生的导航始终按实际分支同步，不自动回滚文件或命令。无摘要导航沿用 Pi 内存叶节点语义，尚无后续原生记录追加就重启 Worker 时，不保证保留这次位置。
- `list_commands` 仅在正式会话中使用，沿用 `{protocol_version:3,type,id,channel_id,session_id,leaf_id}` 请求信封。`commands_list` 定向回复 `{protocol_version:3,type,target_channel_id,in_reply_to,commands,truncated}`，不含 `session_id` 或 `leaf_id`。条目为 `{name,source,description?}`，`source` 可为 `skill`、`prompt` 或 `extension`。`name` 为 1–128 个 UTF-16 码元，不含 `/`、JavaScript 空白和 C0／DEL／C1 控制字符。先按 SDK 实际派发优先级处理扩展、Skill、模板的同名遮蔽（隐藏项仍可遮蔽），再去除 Air 内置项与不可见项；先 Skill、再模板、最后扩展，组内按 UTF-16 码元排序。最多 256 条，`truncated` 仅表示数量截断。
- 两类命令目录的 `description` 只取胜出条目的公开原文，非空白、最多 1024 个 UTF-16 码元；可含 LF、Tab，不允许其余 C0、DEL、C1、孤立代理码元或双向控制符。Host 对可能包含本机路径、凭据或来自模板正文回退的说明整段省略，保留命令。仅定向返回，不传来源路径、模板或技能正文；PWA 按纯文本展示，不持久化描述。
- `session_compact` 可附 `instructions`，为 1–4096 个 UTF-16 码元、修剪后非空的字符串，仅允许 Tab 与 LF 两种 C0 控制字符，禁止 DEL／C1。Host 修剪后交给 SDK，省略时仍执行无参压缩。`action_ok` 的 `accepted` 只表示接纳，`completed` 才表示完成；继续沿用 `cancelled`、`action_error` 和独立广播的 `compaction_activity`。
- 高级会话通道的 `list_models` 回 `models_list {models,truncated,current?,provider_binding?,thinking_level,available_thinking_levels?}`。`models` 条目在 `WireModel` 基础上必带 SDK 给出的 `available_thinking_levels`，不从 `reasoning` 推断；同帧 `current` 保留普通 `WireModel` 结构。目录最多 1024 条，并计入当前模型、绑定及定向信封实际编码后的 Session 字节预算，按原顺序返回能容纳的完整条目。必填 `truncated:boolean` 表示是否有数量或字节截断；当前模型不要求在返回的候选中。
- 高级通道直接在 `models_list` 与 `action_ok(action:model_set)` 中返回当前模型的 `available_thinking_levels`，并携带实际 `thinking_level`。档位集合按 SDK 顺序、最多 7 个互异已知档位；空列表表示无可选档位，当前模型缺失时也可返回空列表。线上 schema 允许省略当前模型的档位集合，最小通道的 `model_set` 不返回它；普通 `ping`／`pong` 仍只用于保活，不协商档位能力。
- `thinking_set` 沿用会话请求信封，除 `level` 外必带目标 `provider`、`model_id`，身份约束同 `model_set`。Host 通过原会话作用域检查后，在同一同步步骤核对实际当前模型再调档；模型缺失或身份不符返回定向 `protocol_error(invalid_message)`，不会写到另一模型。成功回执仍仅返回 SDK 实际生效的 `thinking_level`。
- 正式时间线 `provider_error` 保留事件与轮次身份，只有四个可选详情字段：`description`（Host 按已知格式提取的原语言单行安全文本，最多 512 个 UTF-16 码元）、`provider`、`model`（本次失败的公开标识）、`retry_count`（本次助手输出开始时已执行的 Pi 自动重试次数，正整数）。首次请求和无法核实的字段省略。实时、历史和只读历史使用同一投影，不接收旧 `message`，不传原始响应、助手正文、堆栈、密钥或物理线路标签。详情与复制只消费这些字段，按纯文本处理。Host 与 PWA 配套更新。
- 每次正式失败可保留一条 `provider_error`，但 Pi 的 `willRetry` 为真时设备发现保持运行，不发布该轮 `run_end`。重试成功、耗尽或取消后按实际终态结束；取消等待后无后续 `agent_end` 时由 `agent_settled` 收尾。重试倒计时结束本身不表示本轮结束。
- 普通对话的自动重试等待通过 `retry_subscribe` 按正式会话通道选择订阅；旧 Host 可忽略该只读请求，不影响会话流程。Host 向已订阅的通道定向发送当前快照 `retry_state {session_id, subscription_id, revision, status}`，`subscription_id` 为订阅请求 ID，`revision` 在同一受管会话内递增；`status` 为 `idle` 或 `waiting`，后者附 `retry_id, attempt, max_attempts, remaining_ms, can_cancel`。每段等待使用独立的 `retry_id`，`1 ≤ attempt ≤ max_attempts`，`remaining_ms` 为生成快照时的正毫秒数，最多 `2147483647`。快照不是历史，也不包含模型供应商的错误、Owner 标识或叶节点。重连重新订阅，只使用匹配新订阅的最新快照。
- `retry_cancel` 沿用正式会话的请求作用域，另带 `subscription_id, retry_id`。Host 同时核对当前通道及其 Owner 的订阅、同一段等待且 SDK 仍处于等待，才调用 SDK 取消等待；操作者不必是发起回合的 Owner。取消不停止已发出的模型请求、不清空队列。定向 `retry_cancel_result {session_id, subscription_id, in_reply_to, retry_id, result}` 的 `accepted` 仅表示取消已交给 SDK，不代表回合终态；`not_waiting` 表示目标已不在可取消的等待中，`forbidden` 表示订阅或权限不符。后续等待及结束以较新的快照为准；压缩和分支摘要不走此链路。
- Skill 的 SDK 展开包络只在 Host 的用户消息开始、正式事件和历史回读投影中替换为命令名（仅在闭合边界和参数明确时保留原参数）或中性提示；不发送展开正文或 SDK 注入的路径，裸技能附文件时仅在交给 SDK 的副本中于技能名和文件说明换行之间补 ASCII 空格，原始请求、附件元数据和投递身份不变。
- 仅 `origin:pwa` 的正式用户事件可带 `skill_ref:true`，表示 Host 已将原始技能调用与同一次无歧义的 SDK 展开核对一致，可将首个调用按技能展示，不代表执行成功。依据随用户 marker 保存，实时和历史走相同投影；无证据的旧记录不补标。`user_message_started`、用户请求和附件元数据不带该字段。

### 附件上传

- `attachment_capabilities_request` 走正式会话通道（带 `leaf_id`）；`attachment_capabilities` 定向返回 `upload_scope` 及能力：`max_file_bytes` 为单件 **200 MiB**，`max_message_bytes` 为每条消息合计 **400 MiB**，`max_attachments` 为每条 **20 件**，`chunk_bytes` 为 **256 KiB**，`max_in_flight` 为 **4**。三个消息容量上限同时生效，适用于新消息绑定及回填，不改变模型上下文或图像输入预算。浏览器全页共享上传窗口，不因附件多而扩大并发。
- `attachment_begin {upload_id,file_name,mime_type,byte_length,sha256,preview?}`、`attachment_status_request` / `attachment_finish` / `attachment_cancel {upload_id}` 和 `attachment_discard {attachment_id}` 仍为文本，共用 `protocol_version:3,id,channel_id,session_id,upload_scope`，不带 `leaf_id`。原件块用 AIRF `upload`，不再接受文本 `attachment_chunk`。Host 按原 Worker 准入、租约和队列串行转交和写入同一份文件；落后于连续位置的重复块须比对既有字节，不能跳写缺口。
- `attachment_state`、`attachment_error`、`attachment_discarded` 绑定发起 Owner、运行代、会话、`upload_scope`、定向 `target_channel_id` 和 `in_reply_to`。状态还含 `upload_id,received_bytes,status`（`receiving` / `cancelled` / `complete`），其中 `received_bytes` 是连续写入量，不是本块字节数。客户端验证属于已发请求、位置不超过已发上界且落在块边界或 EOF；验证成功的重复块回执可能高于其块末尾，迟到回执不倒退。全部确认后才可 `finish`；总长及整件 SHA-256 核验通过才返回 `complete` 和正式 `attachment` 描述。超过普通预览阈值的上传，只有已确认是 MP4 才保留随上传提交的封面。`attachment_error` 带固定 `code` 和 `retryable`，至多带 `upload_id`、`attachment_id` 之一；`attachment_discarded` 带 `attachment_id` 与 `status:'cancelled'|'retained'`。
- 忙、块回执超时或窗口内确有未确认前块的 `offset_mismatch`，按该文件冻结窗口并查询 `attachment_status_request`，同 scope／`upload_id` 以新请求号从确认位置补发；同一停滞位置最多重试三次。真正错位、不一致、授权失效或已确认的上传状态丢失不自动新建或重发原消息。准入／队列拒绝及 Worker 空结果不能当作写入；关联可用且回程仍有效时，临时忙回 `attachment_error(busy)`，作用域失效回 `invalid_scope`。能力查询尚无 scope，失败走定向 `protocol_error`。
- 对外 `upload_scope` 按当前内部会话租约及 Owner 独立签发。普通断线可按原授权、会话与运行代重握手，Host 未完成件仍按上次写入新字节后 30 分钟回收；客户端只在同页短断线窗口内续，不以新 scope 查询旧上传或直接复用旧附件 ID。撤权使该 Owner 的上传及回填授权失效，不影响其他 Owner 或 Host 已接收的消息持有。合法撤回只向当前操作 Owner 和通道授予短时、指定附件的回填权，不转交原上传者的 scope。

### 共享等待队列

- `queued_message_state {session_id,leaf_id,snapshot_id,chunk_index,final,items}` 按 Owner 路由给当前会话订阅者。各端看到相同的真实等待顺序，不含本地上传、直发预约或已开始投递的条目。离队不是投递、撤回或插入成功的凭据。刷新和重连从仍存活的 Worker 同步；Host／Worker 重启不重建等待队列。
- `items` 条目为 `{id,sender_ref,client_request_id?,text,attachment_count,created_at,editable,insertable,more?}`。`id` 由 Worker 分配，不复用客户端请求 ID；只有原 Owner 的投影含 `client_request_id`。`editable` 表示仍可撤回，`insertable` 表示条目类型可插入，不承诺当前轮可接纳；扩展命令和附件消息不可插入。快照不带图片、上传租约或原件详情。
- `snapshot_id` 是正的安全整数，用十进制字符串编码；同一运行代和会话按数值递增，`chunk_index` 从 0 连续计数。超长单条可跨连续帧，各片保留同一 `id` 和相同元数据，`more:true` 表示正文未完，末片省略 `more`。Host 按实际编码预算分片并等待发送结果；客户端忽略旧片，不用它打断新组装，只在 `final` 且所有项完整时替换快照。缺片或超时则重新同步，最新快照未确认前不操作。队列总预算为 24 条、正文 512 KiB，Host 接纳时计入直发预约。
- `queued_message_clear` 与 `queued_message_steer` 都沿用正式会话请求信封，必带队列项 `target_id`；后者还必带当前所见 `group_id`。直发 `user_message` 仅在 `streaming_behavior:steer` 时携带 `group_id`，且此时必带。Host 复核操作者及作用域、条目仍在等待、目标轮次和 Pi 是否可安全接入；插入使用 Pi 原生 `steer`，不降级为移动到队首。撤回、插入和正常出队不会重复取走同一项；交付不明不自动放回或重发。
- 定向 `queued_message_result {target_channel_id,in_reply_to,session_id,leaf_id,target_id,status}` 只结算本次操作，`leaf_id` 回显请求的叶节点。`cancelled` 表示撤回成功，可附 `attachments:{upload_scope,items}`（轻量 descriptor，不含 `preview`）；`accepted` 表示插入已交给 Pi 并能关联原生输入，不代表已落盘；`not_applied` 表示未应用，`unknown_delivery` 表示无法确认。仅操作通道可用撤回成功结果和本页冻结的正文回填。附件引用仅限操作 Owner、通道、会话及有效上传租约，不授予其他文件访问权。
- 原投递仍以原 Owner 和请求 ID 结算；主动 `user_message_status` 仍定向原通道，`cancelled` 不含回填意图。不通过其他端回执、快照或超时补造操作结果。操作结果 30 秒未到时，PWA 重新订阅并按完整快照恢复，不重发操作；忽略未确认提示不隐藏仍在等待的消息。若撤回时取消日志无法确认，Host 移除这一项并报告 `unknown_delivery`，不再投递该项、不阻塞其余等待项。编辑后手动发送使用新的投递 ID。
