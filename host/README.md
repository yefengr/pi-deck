# @yefengr/pi-deck

Pi Deck 的本机 Host。它以单条认证 WebSocket 连接 Relay，执行 `pi-deck` CLI 的本地控制命令，并让每个受管会话运行在独立的 Pi SDK Worker 中；浏览器设备配对后即可选择已授权的绝对路径项目。macOS 上还能以当前用户的 LaunchAgent 常驻。

## 安装

需要 Node.js 24.20.0 及以上、25 以下：

```sh
npm install -g @yefengr/pi-deck
pi-deck --help
```

升级时重装同一入口即可。Host 不内置模型凭据，也不依赖全局 Pi 可执行文件：运行前请自备 Terminal Pi 的配置，默认从 `~/.pi/agent` 读取。

## 首次配置

```sh
pi-deck init
pi-deck doctor
pi-deck project add /absolute/path/to/project
pi-deck run
```

`init` 在 `~/.pi-deck` 创建设备身份与登记；`doctor` 在不联网的前提下检查设备身份与文件权限、Node、Pi SDK、`git`、`sh` 以及本地 `0600` 的 Pi `auth.json`；`project add` 保存磁盘上的实际路径及目录身份。`run` 在前台运行 Host，另开终端用 `pi-deck status` 查看 Relay 在线状态与 Worker 数量。

如果旧测试版把项目登记成了大小写不一致的路径，用 `pi-deck project list` 查项目 ID，先 `project remove <project-id>`，再重新 `project add <path>`。旧登记不会自动转换，重复添加也不会覆盖。

## 常用命令

```sh
pi-deck pair --ttl 120      # 生成配对码，TTL 1..300 秒
pi-deck owners              # 列出已配对 Owner
pi-deck revoke <shortid>    # 撤销 Owner
pi-deck ps                  # 查看会话槽位
pi-deck stop <slot-id|--all>
pi-deck project list
pi-deck project remove <project-id> [--force]
```

前台调试可用 `--data-dir`／`--agent-dir`（或 `PI_DECK_HOME`／`PI_DECK_AGENT_DIR`）隔离数据目录与 Pi profile；数据目录须是真实绝对路径且父目录已存在。Relay 地址由 `--relay` 或 `PI_DECK_RELAY_URL` 指定，默认 `ws://127.0.0.1:3000`，非本机地址要求 `wss://`。

## 工作区切换

在 Host 使用的 Pi profile 中加载配套的 `@yefengr/pi-worktree`，即可在受管会话中使用工作树命令和工具。授权项目可以是仓库子目录。工具创建后会派生当前对话并在目标续跑一次；手动迁移或恢复已有会话不额外启动模型。`/worktree:return` 按原生父会话返回原件和原目录，不合并对话。来源会话尚未写入磁盘时，已创建的工作树保留；稍后迁入已有目标，不要重复创建。

Host 在切换时核验主工作区或工作树身份。工作树即使在子目录内运行也显示根目录名，停止再恢复仍使用登记的实际目录。清理前先退出使用该工作树的会话并明确确认；Host 不替你停止其他使用者。删除工作树不删除会话文件。独立终端 Pi 不受受管占用检查保护。

## 代理配置

前台和 macOS 常驻各自只读取本机配置，不继承终端代理环境变量。两条连接默认直连，配置互不影响：

- **Host → Relay**：只在需要代理时，在 Deck 数据目录（默认 `~/.pi-deck`）创建当前用户所有、权限为 `0600` 的 `settings.json`。配置后重启 Host 生效。
  ```json
  { "relay": { "httpProxy": "http://127.0.0.1:7890" } }
  ```
- **Worker → 模型**：读取所选 Pi profile（默认 `~/.pi/agent`）的全局 `settings.json` 中已有的 `httpProxy`。不用在 Deck 再填一遍，也不读取项目的代理配置。更改后停止并恢复 Worker 即可。

两处 `httpProxy` 都接受 `http://` 或 `https://` 代理地址。代理设定不会写入 LaunchAgent plist。常驻 Host 不读取 Worker 的 `NODE_EXTRA_CA_CERTS`；通过私有 CA 签发证书的 Relay 或 HTTPS 代理，不能靠 `--worker-env` 为 Host 增加信任。旧测试安装若曾用 `--worker-env` 传代理，请从 `worker-env.json` 移除代理变量。

## macOS 常驻

当前用户登录 GUI 后即可使用 LaunchAgent，不需要 root，也不使用 macOS 钥匙串。先 `pi-deck init`、配置本机 Pi profile，并停止占用同一数据目录的前台 Host：

```sh
pi-deck service install --relay wss://relay.example.com
pi-deck service start
pi-deck service status
pi-deck service stop         # 仅停止本次登录中的常驻服务
pi-deck service uninstall    # 不再自动启动，保留身份、配对与会话
```

- `install` 只写 plist，不立即启动；常驻进程固定当前 Node 与 CLI 的绝对路径，移动或重装后用新入口重新 `stop → install → start`。
- 启动 Node 前会清空继承环境，不读取 shell 启动文件。`service install --worker-env /absolute/path/to/file.json` 仅从自有 `0600` 文件导入 `PATH` 和 `NODE_EXTRA_CA_CERTS`，写入数据目录下 `0600` 的 `worker-env.json` 供 Worker 使用，不复制进 plist。
- 日志目录为 `0700`、常驻日志为 `0600`，只记录受控事件。

## macOS 重启后修复旧项目登记

旧版用 `dev:ino` 记录身份；APFS 重启后设备号可能变化，原目录和会话文件因此被判为不可用。新版有 APFS 稳定身份的记录不需要因设备号变化重绑。旧记录遇到这种情况可在本机迁移，不要删除再添加项目：

```sh
pi-deck project list                         # 查看项目 ID
pi-deck service stop                         # 前台运行时改用 Ctrl-C 并等进程退出
pi-deck project rebind <project-id>           # 预览，不写登记
pi-deck project rebind <project-id> --apply   # 确认摘要后应用
pi-deck service start                        # 前台运行时改用 pi-deck run
```

操作前也请退出正在写同一原生会话的本机 Pi TUI。自定义数据目录或 Pi profile 时使用与 Host 相同的配置。迁移只更新指定项目和能验证身份的已停止会话，不改变项目、会话 ID 或配对；找不到文件、文件不符或 `unknown` 的槽位原样跳过，摘要列出槽位 ID 和原因。Host 持锁或该项目仍登记有活跃槽位时会拒绝，不能用重绑清理可能的写入者。

有实际更改时，`--apply` 会先在数据目录生成本次重绑的私有备份 `state.rebind-*.json`，并返回相对文件名。

### 回退到不支持 APFS 稳定身份的 Host

首次写入 APFS 稳定身份前（包括普通新建或恢复会话），Host 会自动在数据目录保存权限为 `0600` 的旧格式备份 `state.before-apfs-*.json`。备份失败时不会写入新格式。

回退时先停 Host，保留当前 `state.json` 的副本，再用修改时间最新的 `state.before-apfs-*.json` 恢复 `state.json`（保持 `0600`），然后启动旧版。备份文件名里的 UUID 不表示先后顺序。恢复会撤回备份之后的配对和会话登记变更，但不会删除 Pi 原生会话文件。旧版仍不能识别已漂移的 APFS 设备号；这种情况下应继续使用支持稳定身份的 Host。

## 安全边界

- 已配对的 Owner 默认可管理所有已添加项目。项目 allowlist 限制的是远程能选择的范围，不是 Pi 工具的文件系统沙箱。
- Relay 处于认证信任边界内；同一系统用户运行的其他程序不被 `0700`／`0600` 保护边界隔离。
- 无法证明旧写入者已退出时，槽位保持 `unknown`，不恢复、不认领、不自动杀进程；`project remove` 遇到活跃 Worker 会拒绝，`--force` 才受控停止。第三方扩展和程序不应创建脱离 Worker 生命周期的后台写入者。
- Pi 终端本身不遵守 Deck 的锁，不要同时用终端 Pi 写入同一会话。

## 许可

MIT
