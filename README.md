# Pi Deck

Pi Deck 阶段 1：一个本机 Host 以单条认证 WebSocket 连接 Relay，每个受管会话运行在独立的 Pi SDK Worker。设备无需启动 Worker 即可配对。线上字段、版本和预算见 [Protocol v3](docs/reference/protocol-v3.md)。

| 目录 | 职责 |
| --- | --- |
| `packages/protocol/` | 浏览器可用的 v3 信封、v1 配对／控制与 v2 会话编解码 |
| `relay/` | 认证、设备发现、透明转发、逐连接 credit 和端点公平调度 |
| `host/` | 前台 CLI、私有本机控制 socket、身份／ACL、Worker 监督及 SDK 1.7.0 装配 |

## 本地验证

使用 `.node-version` 指定的 Node 和 `package.json` 锁定的 pnpm：

```sh
pnpm install --frozen-lockfile
pnpm verify
```

根验证包含类型检查、lint、全部单／集成测试及构建。Host 测试创建临时 HOME、Pi profile 和项目，通过 loopback 启动本地 Relay 与假模型，且清理自有进程；运行测试不需要现有 Pi 凭据。`pnpm --filter @pi-deck/relay start` 默认只监听 `127.0.0.1:3000`。

## 前台 Host

构建后可在仓库根运行 `node host/dist/cli/main.js`；下文把它记作 `pi-deck`。本机有意运行时，默认从 `~/.pi-deck` 读取 Pi Deck 独立身份与登记，从 `~/.pi/agent` 读取终端 Pi 的共享配置和原生会话。如需隔离，明确指定 `--data-dir` 和 `--agent-dir`（或 `PI_DECK_HOME` 和 `PI_DECK_AGENT_DIR`）；数据目录使用真实绝对路径，其父目录必须已存在。连接地址由 `--relay` 或 `PI_DECK_RELAY_URL` 指定，默认 `ws://127.0.0.1:3000`。非本机地址要求 `wss://`。

```sh
pi-deck init
pi-deck doctor
pi-deck project add /absolute/path/to/project
pi-deck run
# 另一个终端
pi-deck status
pi-deck pair --ttl 120
pi-deck owners
pi-deck revoke <shortid>
pi-deck ps
pi-deck stop --all
pi-deck project list
pi-deck project remove <project-id> --force
```

- `doctor` 自检身份、Node、SDK、`git` 与本地凭据文件的配置状态，不联网验证凭据。可在私有数据目录放 `0600` 的 `worker-env.json` 显式配置 `PATH`、代理或 `NODE_EXTRA_CA_CERTS`，无需依赖交互式 shell。阶段 1 不安装系统服务。
- 配对的 Owner 默认可管理所有已添加项目。allowlist 限制远程选择的项目，不是 Pi 工具的文件系统沙箱。Relay 在认证信任边界内；本机同一系统用户运行的程序也不受 `0700`／`0600` 保护边界隔离。
- `project remove` 遇到活跃 Worker 会拒绝；`--force` 先受控停止。若无法证明旧写入者已退出，槽位保持 `unknown`，即使 PID 消失也不恢复、不认领、不自动杀进程。启动结果记录保留在本机，达到 4096 条或 4 MiB 状态上限时拒绝新操作而不自动淘汰去重记录。
- 正常停止等待 SDK `dispose()`、直接子进程退出并检查其进程组。第三方扩展和程序不应创建脱离 Worker 生命周期的后台写入者；主进程无法可靠控制主动脱组的任意同用户进程。异常窗口不靠 PID 判断可恢复，须由操作者核查外部进程与原生文件；当前不提供自动解除 `unknown` 的命令。Pi 终端本身不遵守 Deck 的锁，不要同时用终端 Pi 写入同一会话。

阶段 2 再接 PWA 和扫码；阶段 3 再接正式时间线、附件、文件与工具详情；阶段 4 再做服务安装、线上部署和真机验收。
