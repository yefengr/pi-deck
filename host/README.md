# @yefengr/pi-air

Pi Air 是基于 Pi SDK 的跨设备图形应用。你可以在手机或电脑上发消息，Agent 在所选的电脑（Host）上运行。命令和文件操作都发生在那台电脑上。本包提供 `pi-air` 命令和 Host 服务，每个运行中的会话使用独立进程（Worker）。

## Pi Air 操作手册

从下表选读。以下说明对应本包版本，只介绍 Pi Air 的操作和与终端 Pi 的差异。原生 Pi 的扩展、技能、MCP、SDK 和工具规范请查阅 Pi 自带的文档与示例。

| 想做什么 | 从这里开始 |
| --- | --- |
| 安装网页应用、首次配对、换设备、找不到电脑或项目 | [配对与工作区](docs/workspace.md) |
| 添加账号、切换模型、设置项目默认、查额度 | [模型与供应商](docs/providers.md) |
| 开新会话、接着聊、排队、停止、撤回编辑、找回历史 | [会话与消息](docs/sessions.md) |
| 开启系统通知、了解蓝点与锁屏预览 | [会话完成通知](docs/sessions.md#会话完成通知)；自托管另见[通知配置](#自托管通知配置) |
| 发附件、收文件、打开正文链接 | [附件与文件](docs/files.md) |
| 比较同轮图片和视频、从文件清单下载原件 | [收取回复中的文件](docs/files.md#收取回复中的文件) · [停机与离线](docs/files.md#预览与下载问题) |
| 在独立目录中开新会话、委派任务或清理工作树 | [工作树操作](docs/worktrees.md) |
| 在 Host 终端配置和维护 | [首次配置](#首次配置) · [授权与停止](#常用命令) · [目录](#目录与隔离) · [扩展](#扩展与个人资源) · [提示词](#会话系统提示词) |
| 排查连接、常驻和恢复问题 | [代理](#代理配置) · [macOS 常驻](#macos-常驻) · [重启恢复](#host-重启后会恢复什么) · [安全边界](#安全边界) |

## 安装

Host 自带锁定版 Pi SDK，不依赖全局 `pi` 可执行文件，不内置模型凭据，也不从终端 Pi 或旧 Pi Deck 导入配置。请按解压目录区分两种安装包，操作不能混用。

### 选择应用和电脑版本（多版本站点启用后适用）

在 Pi Air 的**设置 → 版本与下载**里查看当前渠道和版本。新浏览器优先使用 Stable，无正式版时选择 Preview。之后会记住你的选择。应用每天使用时检查一次更新，只提示，不会自行切换。可以手动检查、切到另一渠道的最新版，或从当前渠道最近 5 个版本中选择。先关闭其他 Pi Air 页面，并处理未发送的附件。

- 从 RC.2 打开新版入口时，可以先继续使用旧版。确认迁移后保留身份、配对和偏好，重新同步业务缓存。若浏览器禁用了离线服务，需自己确认其他页面已关闭，重新打开时要联网。
- 网页切版不会升级电脑。尚未配对也能在设置中获取 Mac 安装包。多台电脑可以分别择时安装。切换期间看不到电脑时，先检查两端是否连接同一个 Relay、协议是否匹配；上次记录不代表电脑当前状态。不要通过清除浏览器数据或重建身份来处理版本问题。
- 「连接」中的 Relay 地址留空表示自动跟随渠道；自托管时可以填写自己的固定地址。不同构建号本身不会阻止连接。

### Mac 离线包（含 `app/`，多版本站点启用后适用）

- 在「设置 → 版本与下载」选渠道和电脑芯片（Apple 芯片选 arm64，Intel 选 x64）。按钮直接从公开源码仓库的 GitHub Releases 下载，无需登录。多个版本可以共用同一 Host，链接显示的 GitHub 标签可能早于所选产品版本。以网站列出的版本和 SHA-256 为准，不要改用另一渠道的包。
- 离线包内含 Node，不需要 nvm、npm 或联网安装依赖。核对可信来源和 ZIP 的 SHA-256 后，解压到新目录，在 Mac 本机双击 `install.command`。详细步骤见离线包内的 `README.md`。不要用 sudo，不在受管会话内操作。
- 当前包未经 Apple 公证。仅当确认来源、摘要和文件名称无误时，才考虑在被拦截后一小时内前往**系统设置 → 隐私与安全 → 安全性 → 仍要打开**。安装脚本和 Node 可能分别提示。如果旧版安装包反复提示无法打开 `darwin-platform.node`，请停止重试，下载不含该组件的新版 Host 包并解压到新目录。若系统报告恶意软件或损坏，或未出现对应授权入口，请停止操作并反馈，不要关闭系统防护。
- 使用独立数据目录的 Pi Deck 和终端 Pi 可以继续运行，但请另开 Mac 终端或双击安装器，不要从这些会话里启动安装。不要让其他程序共用 `~/.pi-air/`。安装器在停服前检查其他 Pi Air 进程和目录写入冲突，停服后再核对文件占用与会话状态。
- 已有 RC.2 或独立版可用同一安装器更换程序、换渠道或安装数据格式兼容的早期构建。服务会正常停启，任务和传输可能中断；请选择合适的时间。保留原有身份、配对、项目和会话，不例行备份用户数据。若停稳检查失败，不替换旧版。中断后按提示用同一包核对恢复，不要重复 `init`。
- 安装器会创建 `~/.local/bin/pi-air` 软链接，指向 `~/.pi-air/bin/pi-air`。升级时保留正确的链接，重跑同一安装包可补齐缺失的链接。遇到同名冲突会提示，不会覆盖。若 `~/.local/bin` 不在 `PATH` 中，可自行配置 `export PATH="$HOME/.local/bin:$PATH"`；安装器不会修改 shell 配置。
- 只想移除快捷命令时，在支持该选项的离线包解压目录执行 `./install.command --unlink`。它只移除经核验的 `~/.local/bin/pi-air` 链接，保留 `~/.pi-air/bin/pi-air`、后台服务和数据。`pi-air service uninstall` 则停止并注销服务，保留两个命令入口。两者都不是卸载整个程序。
- 运行 `pi-air status` 或 `~/.pi-air/bin/pi-air status`。`host_running` 表示本机服务已启动，`host_build` 是当前受管构建号。`relay_online` 为连接状态，`relay_supported` 为 `null` 表示尚未获得有效目录，为 `false` 表示当前渠道已无匹配协议，需更新 Host。联网后自动跟随所选渠道兼容的 Relay，不会自行更换程序。

### RC.2 试用包（含 `install-air.mjs`）

需要 Node.js `>=24.20.0 <25`。

正式 npm 包尚未发布。**RC.2 的同一个 Mac ZIP 可用于新装和升级。** 仅用于 `air.yefengr.cn` 试用站。准备好 Git、默认 `~/.nvm` 下的 Node.js 和 npm，确认能直连 npm。已有安装用原来的 Node 版本。请先用 `shasum -a 256 ZIP文件路径` 核对发布人另行提供的摘要，再解压。双击 `install.command`，或在 **Mac 独立终端** 进入解压目录执行 `node install-air.mjs`。不用 sudo，不在受管会话内更换 Host。

- **新 Mac**：确认配套站点已上线再安装。程序会初始化本机身份并启动常驻服务。按下方说明添加项目、配对和配置模型，跳过 `init` 和前台 `run`。不需要另一台电脑的个人文件。
- **已有 RC**：所有终端暂停操作，等任务、队列、后台工作和传输结束，关闭应用页面后再确认升级。若仍有在线 Worker、未知实例或其他可能写入的进程，先排查，不强停。程序确认旧版停稳后会等待，**等发布人确认所有电脑都停稳、站点已切换并验活**，再继续备份、换包和启动。保留原配置、授权、配对和会话，不重复初装。
- **中断或失败**：停稳后不会自动重启旧版。先检查 `pi-air service status` 和 `pi-air status`，保留备份和错误提示，联系发布人核对版本，不要覆盖数据。详见 ZIP 内的 `README.md`。

## 首次配置

```sh
pi-air init
pi-air doctor
pi-air project add /absolute/path/to/project
pi-air run
```

`init` 在 Store 中创建设备身份与登记，重复执行不会重置身份；可以先安装扩展再 `init`，也可以先 `init` 再配置。无模型配置也可配对；发起会话前请为 Air 配置模型。`doctor` 在不联网的前提下检查设备身份与文件权限、Node、Pi SDK、`git`、`sh` 和 Air 用户配置中 `0600` 的 `auth.json`，凭据布尔值不是登录验证。`project add` 保存磁盘上的实际路径及目录身份。`run` 在前台运行 Host，另开终端用 `pi-air status` 查看 Relay 在线状态与 Worker 数量。

连接建立后，Host 连续两个心跳周期（默认 50 秒）没收到 Relay 的 WebSocket ping，就会主动断开旧连接并自动重连。期间 `pi-air status` 的 `relay_online` 可能暂时仍为 `true`。重连不重启 Worker，也不自动重发未确认的消息。

若 Air 内的项目登记出现大小写不一致的路径，用 `pi-air project list` 查项目 ID，先 `project remove <project-id>`，再重新 `project add <path>`。重复添加不会覆盖已有登记，旧登记不会自动转换。旧 Pi Deck 不适用这些命令。

## 常用命令

```sh
pi-air pair --ttl 120      # 生成配对码，TTL 1..300 秒
pi-air owners              # 列出已配对 Owner
pi-air revoke <shortid>    # 撤销 Owner
pi-air ps                  # 查看会话槽位
pi-air stop <slot-id|--all>
pi-air project list
pi-air project remove <project-id> [--force]
```

**撤权不等于停机。** `pi-air revoke` 阻止该端的新请求和私有结果交付；已获准的单次交接仍可完成，电脑已接收的任务及等待消息不因关页、断线或撤权取消。若还要阻止后续执行，在 Host 上另外执行 `pi-air stop <slot-id>` 停止相关实例。停止不会撤销已经发生的文件或外部操作。仅用输入框停止当前任务会保留等待队列，收尾后按序继续。

Relay 地址由 `run --relay` 或 `PI_AIR_RELAY_URL` 指定，默认 `ws://127.0.0.1:3000`，非本机地址要求 `wss://`。

## 目录与隔离

| 默认目录 | 职责 |
| --- | --- |
| `~/.pi-air/` | 私有产品根（`0700`），也是 `PI_AIR_HOME` 的默认值。 |
| `~/.pi-air/host/` | Host Store：身份、ACL、项目与槽位、`air.sock`、附件、日志和 Host `settings.json`。 |
| `~/.pi-air/agent/` | Air 的 Pi 用户配置：`settings.json`、账号、模型、扩展等资源；原生会话在这里的 `sessions/`，按需创建。 |
| `~/.pi-air/worktrees/` | 工作树目录；自定义配置时取 `agentDir` 父目录下的 `worktrees/`。 |

前台调试可单独设 `PI_AIR_HOME` 为独立的产品根，由它派生 `host/` 和 `agent/`。显式覆盖时必须成对提供 `--data-dir`（精确指定 Store 根）与 `--agent-dir`，前台也可用 `PI_AIR_AGENT_DIR` 代替 `--agent-dir`，两者同时设置时以命令行参数为准。即使已设 `PI_AIR_HOME` 也不能只覆盖一侧。目录须使用规范路径和已存在的合法父目录；三者不得相同或相互包含，不可指向终端 Pi 或旧 Pi Deck 的目录。`PI_CODING_AGENT_DIR` 是 SDK 内部绑定，不是 Air CLI 的输入。

## 扩展与个人资源

```sh
pi-air install <source>
pi-air list
pi-air remove <source>
pi-air update --extensions
pi-air update <source>
pi-air config
```

这些命令在本机复用锁定版 Pi 的包管理和配置选择器，只管理 Air 个人资源；不要求先启动 Host 或初始化 Store，不修改项目 `.pi` 或信任设置。`<source>` 是单个参数，可用本地路径；不支持自更新、不带参数的 `update`、`--all`、`--self`、`--local` 或 `--approve`。`config` 要求输入和输出都连接交互终端；Pi 原生提示可能自称 `pi` 或显示 `~/.pi/agent/settings.json`，实际默认使用 `~/.pi-air/agent/settings.json`。

同一配置目录的安装、更新和重载不要并发。包管理完成不会重载已有 Worker；可在会话安全空闲时使用 `/reload` 或重新打开会话。Air 内置的受管能力不能由个人配置替换；会话仍按原生路径及授权加载项目资源和 `~/.agents/skills`。PWA 不提供包管理入口。

### 会话系统提示词

Pi Air 沿用 Pi 的默认提示词和随工具变化的说明，在已有追加内容之后用英文补充应用环境、实际配置与数据目录、手册入口和文件交付规则。追加内容会随原生会话记录保存；不注入凭据内容，也不会把整本手册发给模型。

要补充指令，优先用 `APPEND_SYSTEM.md`。`SYSTEM.md` 会替换 Pi 默认主体，跳过默认工具说明、规则和文档段，但不禁用工具，也不移除追加内容。两个文件分别优先取项目 `.pi/` 下的版本，其次取 Air 的 Agent 目录，不合并同名文件。修改后在会话空闲时执行 `/reload`。若扩展强制覆盖整个系统提示词，Pi Air 不会再补写。

## 供应商管理

首次配置、切换线路和保存项目默认见[模型与供应商](docs/providers.md)。`/provider` 系列命令仅供独立 Pi TUI 使用。

Host 启动后异步查询一次，此后每 5 分钟刷新任一分组引用的 Codex 聊天、生图账号和已启用额度模板的 API 供应商；没有在线页面或 Worker 时仍运行，未绑定目标不查询。每项完成就更新，打开面板、切组和重连只读取已有结果；手动刷新当前组会合并在途请求。失败清除该项旧额度，不影响聊天。

Codex 和 DeepSeek 使用官方接口；Sub2API 使用已配置、已绑定供应商的 HTTP／HTTPS 地址，支持公网、内网和本机服务，HTTP 沿用供应商管理已有的明文传输提醒。额度查询和 Codex 凭据续期均使用所选 Pi 配置目录的全局 `httpProxy`，不继承终端或项目代理；由代理正常连接原目标，不额外预解析或锁定目标 IP，未配置代理时正常直连。配置无效或代理失败不回退直连；HTTPS 继续校验证书，保留超时、响应体上限和不自动重定向。结果仅保存在 Host 内存。Air 首次配置不迁移旧分组。

## MP4 视频封面（可选）

只有 Agent 用 `publish_file` 交付经核验的 MP4 时，Worker 才尝试调用本机 `ffmpeg` 生成静态首帧，有 `ffprobe` 时再读取时长。两步共用 3 秒，工具只读已打开的本地文件描述符。原件仍是文件引用；封面会随会话记录保存并同步给已授权终端。

Worker 从受管 `PATH` 中的可信绝对目录查找工具，排除项目目录。macOS 还会检查 `/opt/homebrew/bin` 和 `/usr/local/bin`。Pi Air 不捆绑、不安装这些工具；缺少工具、不支持可寻址的 `fd:` 输入或提取失败时使用占位，播放与下载不依赖 FFmpeg。用户发送附件时由浏览器取帧，不调用 Host 工具。

## 会话名称

新会话的首条可用用户正文确认写入后，Host 会取前 30 个字符以内的内容作为 Pi 原生名称，最多 96 个 UTF-8 字节。委派任务时，`worktree_create` 可另外提供简短的 `sessionName`，优先于任务正文。仅创建的空会话等用户发送消息后再命名。已有名称和恢复的历史会话保持原样，用户可以随时改名。

名称会显示在 Pi 和其他已授权设备的会话列表中。自动命名会清理 Markdown，忽略附件文件名、路径片段和疑似含凭据的输入。过滤无法识别所有隐私信息，敏感会话可在发送前先设置名称。

## 工作树与独立会话

[工作树操作](docs/worktrees.md)使用 Host 内置的 `@yefengr/pi-worktree`，无需在个人 Pi profile 里安装。受管会话中使用 `worktree_list`、`worktree_create` 和 `worktree_remove`；不会重复加载 profile 中同名包的原生入口。独立运行的 Pi 仍可使用原生命令迁移与返回。

创建工作树不会移动当前会话。AI 创建时另启独立会话，默认沿用来源的模型和思考等级，有任务才投递一次初始说明。派生由 Host 按父轮和会话授权，原终端撤权不取消派生；父轮停止可拦下尚未交接的任务，子会话接收后独立运行。手动管理工作树仍核对实际操作者。工作树不包含未提交资料。手动创建时先选中工作树，发送首条消息才启动实例。若初始化或启动失败，先核对工作树及会话列表，不要重复创建。

同一工作树可关联多个会话，但同时只能运行一个受管实例；停止任务不等于停止实例。新建或恢复会话实际使用同一工作树时，Host 可提前回收安全空闲的旧实例；忙碌或状态不明时拒绝交接。授权项目可以是仓库子目录。Host 在执行、恢复及清理时核验项目、根目录及会话实际目录的身份。独立终端不参与 Host 租约。

合并、提交、移除工作树和删除本地分支分别授权。清理当前工作树时 Host 会在预检通过后停止当前实例，再复查和移除；其他实例占用时同样只允许安全空闲交接。默认保留本地分支；分离 HEAD 的提交必须有其他可靠引用。移除后仍可回看原生会话历史，工作树内文件不随之备份。

## 自托管通知配置

固定 Relay 的自托管方式需要给每台 Host 配置 VAPID 联系地址。用运行 Host 的系统用户，在实际 Host Store 根（默认 `~/.pi-air/host/`，前台若设了 `--data-dir` 则用该目录）创建自有普通文件 `notifications.json`，权限设为 `0600`。文件只接受一个字段：

```json
{ "subject": "https://air.example.com/contact" }
```

将示例替换为运维方的公开 HTTPS 联系地址，不填私人信息、凭据、内网地址或 Relay 的 `wss://` 地址，也不写进任一 `settings.json`。配置后正常重启 Host；没有有效配置的 Host 不能启用系统推送。受管离线包使用安装清单的 HTTPS 站点，不需要另设此文件。配置文件与 Host 自行保管的订阅及密钥分开，不需要在多台电脑间共享密钥。

每台 Host 都要能直连浏览器使用的推送服务：Chrome 使用 `fcm.googleapis.com`，Apple 使用 `web.push.apple.com`。这条 HTTPS 连接不使用 Relay 或模型代理；Relay 在线不代表推送服务可达。系统推送是尽力送达，不能用来确认任务是否完成。

## 代理配置

前台和 macOS 常驻各自只读取本机配置，不继承终端代理环境变量。两条连接默认直连，配置互不影响：

- **Host → Relay**：只在需要代理时，在 Host Store 根（默认 `~/.pi-air/host/`）创建当前用户所有、权限为 `0600` 的 `settings.json`。配置后重启 Host 生效。
  ```json
  { "relay": { "httpProxy": "http://127.0.0.1:7890" } }
  ```
- **Worker → 模型**：读取 Air 用户配置（默认 `~/.pi-air/agent/`）的 `settings.json` 中的 `httpProxy`，不读终端 Pi 或项目的代理设置。更改后停止并恢复 Worker 即可。

两处 `httpProxy` 都接受 `http://` 或 `https://` 代理地址。代理设定不会写入 LaunchAgent plist。常驻 Host 不读取 Worker 的 `NODE_EXTRA_CA_CERTS`；通过私有 CA 签发证书的 Relay 或 HTTPS 代理，不能靠 `--worker-env` 为 Host 增加信任。旧测试安装若曾用 `--worker-env` 传代理，请从 `worker-env.json` 移除代理变量。

## macOS 常驻

独立离线包由安装器注册受管服务，请直接使用 `pi-air service status`、`stop`、`start`。受管 `service install` 和 `run` 使用 `--managed-manifest` 指向 `~/.pi-air/app/manifest.json` 的绝对路径，与 `--relay` 互斥；不要再用下面的固定地址命令覆盖它。

以下是手动配置固定 Relay 的方式。当前用户登录 GUI 后即可使用 LaunchAgent，不需要 root，也不使用 macOS 钥匙串。正式服务固定使用系统账户 HOME 下的默认 Air 目录和 `com.pi-air.host` label，拒绝不匹配的环境覆盖。先 `pi-air init`，按需配置 Air 个人资源，并停止占用同一 Store 的 Air 前台进程：

```sh
pi-air service install --relay wss://air-relay.example.com
pi-air service start
pi-air service status
pi-air service stop         # 仅停止本次登录中的常驻服务
pi-air service uninstall    # 停止并注销常驻服务，保留命令、身份、配对与会话
```

- `install` 只写 plist，不立即启动；常驻进程固定当前 Node 与 CLI 的绝对路径，移动或重装后用新入口重新 `stop → install → start`。正常清理窗口调整后也须重新安装 plist，应用配套的服务退出期限；仅换包不会更新已安装的 LaunchAgent。
- 启动 Node 前会清空继承环境，不读取 shell 启动文件。`service install --worker-env /absolute/path/to/file.json` 仅从自有 `0600` 文件导入 `PATH` 和 `NODE_EXTRA_CA_CERTS`，写入数据目录下 `0600` 的 `worker-env.json` 供 Worker 使用，不复制进 plist。
- 隔离服务须同时传 `--label com.pi-air.host.test-<name>`、`--data-dir`、`--agent-dir`；两个目录以及派生工作树不得与正式 Air、旧 Pi Deck 或终端 Pi 目录重叠。
- 日志目录为 `0700`、常驻日志为 `0600`，只记录受控事件。

## Host 重启后会恢复什么

正常退出、升级、Host 崩溃或电脑重启后，Host 启动时会逐个重开有对话的受管会话，不需要打开浏览器或等待 Relay 上线。**只恢复已保存的上下文，不继续执行任务**：不会重发消息、重放工具调用或继续排队，已经产生的外部改动也不会回滚。恢复后请先检查进度，再发送新指令。

- `pi-air service stop`、前台退出和只停止当前任务都不阻止下次重开。想让实例保持停止，用 `pi-air stop <slot-id>`；`pi-air stop --all` 还会跳过尚未轮到的恢复项。再次按需启动成功后才重新参与自动恢复。
- 只有在支持自动恢复的 Host 上成功上线过的实例才参与，不检查原启动端是否在线、是否已撤权，也不要求仍有配对端。空会话、项目或文件身份不符、租约未结算或 `unknown` 不会自动重开。手动启动或恢复仍核验当次操作者。不要同时用独立 Pi 写入同一文件。
- Host 正常停机、空闲回收、工作树交接及本机运维停止共用正常退出流程，默认最多等待每个 Worker 60 秒完成 SDK 和扩展清理，提前完成立即返回；Host 停机时并行等待各 Worker。超时后沿用受控终止和最终核验；无法确认清理完成、进程组已退出或原件身份时，实例保留为 `unknown`。每次停止失败只记录一条带具体 `reason` 的 `worker_lifecycle_error`，不要删除登记来强行恢复。故障处置、启动失败清理与旧进程核验仍使用独立的短期限。
- Worker 连续安全空闲 30 分钟后会自动退出。读取历史、资源和心跳不重置计时；执行、排队、重试、上传、子代理和运行中的监听会保活。无法确认原生分支和名称已持久化时不回收。空闲或交接回收的实例在服务重启后保持停止，下一次执行操作时再恢复。
- 用 `pi-air ps` 查看结果。普通启动失败可在修好配置后再次发起操作，或等下次启动重新检查；Relay 重连和浏览器刷新不会触发重试。版本切换和回退请查阅对应源码仓库 `docs/DEPLOYMENT.md` 的「回滚」和「Host 会话自动恢复」。

## 历史数据维护

遇到旧版本遗留的 `unknown`，先确认旧 Worker、Pi TUI、子代理及其他写入者确已退出。`unknown` 不代表任务已结束，**无法确认时不要应用**。维护工具独立于升级和日常启动，不会自动启停服务、安装软件、删除会话或重置配对。项目目录身份失效请看[项目重绑](#macos-重启后修复旧项目登记)。

该维护入口适用于已安装的正式 Host，内部 RC 不用它。使用对应产品和版本的工具，不用 Air 工具处理旧 Pi Deck 数据。开发机在仓库根安装锁定依赖后，运行 `pnpm host:history:build`，将生成的 `host/dist/maintain-history.mjs` 单文件复制到目标 Mac，用 `shasum -a 256 maintain-history.mjs` 对照构建输出。目标机无需源码、pnpm 或部署配置，需使用项目支持的 Node 24（至少 24.20.0）、默认用户目录和 nvm/npm 全局安装的自有 LaunchAgent（根路径 WSS Relay）。请在**独立终端**中操作，不用 sudo。

```sh
# 先预览，记下这台机器的清单码。若 unknown 为 0，至此结束。
node maintain-history.mjs unknown
pi-air ps
# 暂停新操作，等所有任务、队列、清理和传输结束，退出其他 Pi，正常停服。
pi-air service stop
# 将 TOKEN 替换为上面输出的清单码，核实后按提示输入 STOP 和目标数量。
node maintain-history.mjs unknown --apply TOKEN
pi-air status
pi-air ps
# 若正配套升级，先按对应版本的切换说明完成安装；否则核验后启动原服务。
pi-air service start
pi-air status
```

在已安装依赖的项目根目录，也可以用 `pnpm host:history unknown` 和 `pnpm host:history unknown --apply TOKEN`，会先重新构建工具。

- `unknown` 规则只处理本机预览过的整批历史槽位。停机新增 `unknown`、文件变化、无法排除写入者、未结算操作或不支持的登记格式都会中止。先核查差异，不能直接换码重试。原件缺失仅允许无文件身份、无既往 Owner、无工作区的记录；不会补造原件。
- 旧登记仅设备号变化时，额外核对项目和工作目录、目录与文件 inode、会话头 ID 与 cwd，并将当前 APFS 持久身份绑定到本次清单。仅用于确认停止，不重绑项目或原件。已有持久身份的记录必须匹配，不回退到旧规则。预览会按原因列出阻塞项，全部通过才输出可直接执行的完整命令；槽位 ID 不是清单码。
- 持锁后备份 Host 根目录、LaunchAgent 和原生会话到打印的私有目录 `~/.pi-air-before-history-*`。备份含敏感身份与会话，请留在本机。复核后只写 `state: stopped` 和 `stopRequested: true`，禁止这批记录在启动时自动重开；不改变主动恢复时的身份和权限检查。重复执行零目标时不写入。
- 完成后核对 `unknown_slots` 为 0、目标均为 `stopped`，启动后核对 `relay_online`。异常时服务保持原状，先核对实际登记和备份，按对应版本的回退规则处理，不用旧备份整目录覆盖最新授权。

## macOS 重启后修复旧项目登记

旧版用 `dev:ino` 记录身份；APFS 重启后设备号可能变化，原目录和会话文件因此被判为不可用。新版有 APFS 稳定身份的记录不需要因设备号变化重绑。旧记录遇到这种情况可在本机迁移，不要删除再添加项目：

```sh
pi-air project list                         # 查看项目 ID
pi-air service stop                         # 前台运行时改用 Ctrl-C 并等进程退出
pi-air project rebind <project-id>           # 预览，不写登记
pi-air project rebind <project-id> --apply   # 确认摘要后应用
pi-air service start                        # 前台运行时改用 pi-air run
```

操作前也请退出正在写同一原生会话的本机 Pi TUI。自定义数据目录或 Pi profile 时使用与 Host 相同的配置。迁移只更新指定项目和能验证身份的已停止会话，不改变项目、会话 ID 或配对；找不到文件、文件不符或 `unknown` 的槽位原样跳过，摘要列出槽位 ID 和原因。Host 持锁或该项目仍登记有活跃槽位时会拒绝，不能用重绑清理可能的写入者。

有实际更改时，`--apply` 会先在数据目录生成本次重绑的私有备份 `state.rebind-*.json`，并返回相对文件名。

### 回退到不支持 APFS 稳定身份的 Host

首次写入 APFS 稳定身份前（包括普通新建或恢复会话），Host 会自动在数据目录保存权限为 `0600` 的旧格式备份 `state.before-apfs-*.json`。备份失败时不会写入新格式。

回退时先停 Host 并备份当前 `state.json`。以修改时间核对适用的 `state.before-apfs-*.json`（文件名的 UUID 不表示先后），按[重启恢复说明](#host-重启后会恢复什么)所列的版本切换文档核对可还原的登记，保留最新授权与撤权状态，保留 `0600` 权限；不要直接用旧备份覆盖当前状态。旧版仍不能识别已漂移的 APFS 设备号；这种情况下应继续使用支持稳定身份的 Host。

## 安全边界

- 已配对的 Owner 默认可管理所有已添加项目。项目 allowlist 限制的是远程能选择的范围，不是 Pi 工具的文件系统沙箱。
- Relay 处于认证信任边界内；同一系统用户运行的其他程序不被 `0700`／`0600` 保护边界隔离。
- 无法证明旧写入者已退出时，槽位保持 `unknown`，不恢复、不认领、不自动杀进程；`project remove` 遇到活跃 Worker 会拒绝，`--force` 才受控停止。第三方扩展和程序不应创建脱离 Worker 生命周期的后台写入者。
- Pi 终端本身不遵守 Air 的锁，不要同时用终端 Pi 写入同一会话。

## 许可

MIT
