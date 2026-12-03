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
                                              pi-deck CLI       Pi SDK 1.7.0 Worker (每槽位独立)
                                                                      |
                                                                Pi 原生会话文件 (~/.pi/agent)
```

---

## 2. 模块边界

| 目录 | 包名 | 职责边界 |
| --- | --- | --- |
| `packages/protocol/` | `@pi-deck/protocol` | 浏览器与 Node 共用的协议编解码与 Zod 严格校验：`./outer`（Relay v3 信封）、`./control`（v1 配对与设备控制）、`./session`（v2 会话时间线、排队、附件、文件、工具详情、状态）。 |
| `relay/` | `@pi-deck/relay` | Ed25519 challenge-response 认证、Host 设备快照与在线端点发现、按 `purpose/target` 透明路由 `ct`、逐连接 credit 背压与端点公平调度。不解码、不记录、不持久化会话内容。 |
| `host/` | `@yefengr/pi-deck` | 本地设备身份与状态持久层（`~/.pi-deck`）、授权项目 allowlist、Owner ACL、私有控制 socket、macOS LaunchAgent 管理、Worker 生命周期监督，以及独立的 Pi SDK 1.7.0 Worker 进程。 |
| `pwa/` | `pwa` | React 19 + Vite + Mantine + Dexie + Serwist 前端：设备配对、项目与槽位控制台、隔离的本地 IndexedDB（`pi-deck`）只读历史缓存、实时流式时间线、排队管理、附件上传、文件阅读器与工具详情按需拉取。 |

---

## 3. 核心数据流与生命周期

### 3.1 配对与零 Worker 设备控制

1. Host 启动后以设备 Ed25519 身份连接 Relay，上报 `device_snapshot`（含 `control_runtime_id`、`acl_revision`、已授权 Owner 列表与当前在线端点）。此时无需启动任何 Worker。
2. 电脑通过 `pi-deck pair` 生成短时效配对码；PWA 发送 Control v1 `pair_request`，验证通过后 Host 原子写入 Owner 公钥并向 Relay 推送 `acl_update`。
3. 已配对 Owner 在控制台执行 `list_projects`、`list_slots`、`start_slot`、`resume_slot`、`stop_slot` 与 `get_operation_result`；启动/恢复回包丢失时只查原请求结果，不自动重发。

### 3.2 受管 Worker 与原生会话租约

1. 每个受管槽位（`slot_id`）对应一个独立的 Node 子进程 Worker，装配 Pi SDK `1.7.0`（`createAgentSessionRuntime` + `createAgentSessionServices`），共享终端 Pi 的 `~/.pi/agent` 配置与原生会话目录。
2. **原生文件租约**：Worker 规划原生路径后须经 Daemon 授予租约才允许读写；执行 `session_new` 更换原生会话时须走 `replace_plan` / `replace_grant` 租约切换。
3. **异常保守原则**：停止 Worker 时等待 SDK `dispose()` 并校验子进程与进程组退出；若无法证明旧写入者已安全退出，槽位保持 `unknown`，不自动恢复、不认领、不强杀任意同用户进程。

### 3.3 实时会话与精确投递证明

1. **历史与实时分离**：握手（`session_hello` → `session_ready`）携带 `session_id`、`leaf_id`、`head_seq` 与能力位；历史由 `TimelineHistoryPager` 按密排 `event_seq` 分页同步并支持超大分片，实时输出经有界队列推送，背压过载时下发 `reset` 引导重同步。
2. **投递回执**：收到 `user_message` 前先写入私有 `DeliveryJournal`；仅在观察到公开 SDK 事件对应的原生用户记录落地后才返回 `committed`。无法证明时保守报告 `unknown_delivery`，日志满额或损坏时拒绝新投递而不淘汰既有幂等记录。
3. **扩展兜底与多 Owner 隔离**：各 Owner 的排队消息、撤回编辑和私有回执彼此隔离；当前无界面 Worker 通过 `safeUi()` 安全取消未接入远程交互的扩展弹窗并通知发起方（详见 [路线图](ROADMAP.md) 阶段 B）。

---

## 4. 安全与信任边界

- **Relay 信任边界**：Relay 位于认证与路由信任边界内，不提供端到端加密；非 loopback 的 Host 与生产 PWA 均强制使用 WSS/HTTPS。
- **Host 隔离边界**：数据目录 `0700`、私有配置/日志 `0600`；LaunchAgent 启动前清空继承环境，仅从私有 `0600` 的 `worker-env.json` 导入白名单变量（`PATH`、`NODE_EXTRA_CA_CERTS`），Relay 代理与 Pi 模型代理独立读取本机配置（见 [host/README.md](../host/README.md#代理配置)）。同一系统用户的其他本地进程不受文件权限隔离。
- **项目 allowlist 边界**：项目列表限制远程可选择的目录范围，并非 Pi 工具的文件系统沙箱；终端 Pi 不遵守 Deck 的槽位锁，不可与 Deck 同时写入同一原生会话。
- **信息脱敏**：控制层、错误码与文件发布元数据不暴露宿主机绝对路径、凭据、私钥或未脱敏的系统错误。
