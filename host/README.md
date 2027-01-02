# @yefengr/pi-air

Pi Air 是基于 Pi SDK 的跨设备图形应用。你可以在手机或电脑上发消息，Agent 在所选的电脑（Host）上运行。命令和文件操作都发生在那台电脑上。本包提供 `pi-air` 命令和 Host 服务，每个运行中的会话使用独立进程（Worker）。

## Pi Air 操作手册

从下表选读。以下说明对应本包版本，只介绍 Pi Air 的操作和与终端 Pi 的差异。原生 Pi 的扩展、技能、MCP、SDK 和工具规范请查阅 Pi 自带的文档与示例。

| 想做什么 | 从这里开始 |
| --- | --- |
| 下载、安装、升级或切换版本 | [安装与版本选择](#安装) |
| 安装网页应用、首次配对、换设备、找不到电脑或项目 | [配对与工作区](docs/workspace.md) |
| 添加账号、切换模型、设置项目默认、查额度 | [模型与供应商](docs/providers.md) |
| 开新会话、接着聊、排队、停止、撤回编辑、找回历史 | [会话与消息](docs/sessions.md) |
| 开启系统通知，了解模型提醒、执行异常、蓝点与锁屏隐私 | [会话完成通知](docs/sessions.md#会话完成通知)；自托管另见[通知配置](#自托管通知配置) |
| 发附件、收文件、打开正文链接 | [附件与文件](docs/files.md) |
| 比较同轮图片和视频、试听交付音频、下载原件 | [收取回复中的文件](docs/files.md#收取回复中的文件) · [停机与离线](docs/files.md#预览与下载问题) |
| 在独立目录中开新会话、委派任务或清理工作树 | [工作树操作](docs/worktrees.md) |
| 在 Host 终端配置和维护 | [首次配置](#首次配置) · [授权与停止](#常用命令) · [目录](#目录与隔离) · [搜索工具](#会话内搜索) · [扩展](#扩展与个人资源) · [提示词](#会话系统提示词) |
| 排查连接、常驻和恢复问题 | [代理](#代理配置) · [macOS 常驻](#macos-常驻) · [重启恢复](#host-重启后会恢复什么) · [安全边界](#安全边界) |

## 安装

Host 自带锁定版 Pi SDK，不依赖全局 `pi` 可执行文件，不内置模型凭据，也不从终端 Pi 或旧 Pi Deck 导入配置。新装和升级都使用含 `app/` 的 Mac 离线包。

### 选择应用和电脑版本

在 Pi Air 的**设置 → 版本与下载**里查看当前渠道和版本。新浏览器优先使用 Stable，无正式版时选择 Preview。之后会记住你的选择。应用每天使用时检查一次更新，只提示，不会自行切换。可以手动检查、切到另一渠道的最新版，或从当前渠道最近 5 个版本中选择。切换前先关闭其他 Pi Air 页面、处理草稿和附件、结束播放，等传输完成并保存和释放临时副本。应用不会为更新强制中断这些操作。

- 从 RC.2 打开新版入口时，可以先继续使用旧版。确认迁移后保留身份、配对和偏好，重新同步业务缓存。若浏览器禁用了离线服务，需自己确认其他页面已关闭，重新打开时要联网。
- 网页切版不会升级或降级电脑。尚未配对也能在设置中获取 Mac 安装包。多台电脑可以分别择时安装。切换期间看不到电脑时，先检查两端是否连接同一个 Relay、协议是否匹配；上次记录不代表电脑当前状态。能选择旧网页或下载历史包，并不表示已升级的电脑能装回旧 Host。不要通过清除浏览器数据或重建身份来处理版本问题。
- 「连接」中的 Relay 地址留空表示自动跟随渠道；自托管时可以填写自己的固定地址。不同构建号本身不会阻止连接。

### 安装或升级 Mac Host

**格式 2 是单向升级。** 格式 2 的离线包可初装，也可从受支持的格式 1（含可迁移的 RC.2）或兼容的格式 2 安装切换。安装器在停稳后迁移登记，仍保留身份、配对、授权、配置、项目、会话和工作树。迁移后，只认格式 1 的旧 Host 不能读取当前登记，直接运行旧命令也不行。要换到较早构建，只能选同为格式 2、能读当前记录且与网页和 Relay 配套的已核验版本；没有这样的版本就保留现有数据，等待修复。

- 在「设置 → 版本与下载」选渠道和电脑芯片（Apple 芯片选 arm64，Intel 选 x64）。点击文件名直接从 GitHub Releases 下载，无需登录。新版文件名中的版本是该渠道首次发布这份 Host 包的版本。只更新网页时，文件名和 GitHub 标签可能早于当前页面版本；历史包保留原名。请使用所选渠道提供的链接；若设置中显示安装包已下架，不要把其他版本的包当成原包。
- 离线包内含 Node，不需要 nvm、npm 或联网安装依赖。在 Mac 终端运行 `shasum -a 256 ZIP文件路径`，把路径换成下载的文件，核对结果与该附件所在 GitHub Release 正文的 SHA-256 一致。解压到新目录。**升级会重启 Host，可能中断任务、队列和传输，请选好时机再双击 `install.command`。** 新版双击后自动执行，无需输入 `yes`；旧包仍可能要求输入。不要用 sudo，不在受管会话内操作。
- 当前包未经 Apple 公证。仅当确认来源、摘要和文件名称无误时，才考虑在被拦截后一小时内前往**系统设置 → 隐私与安全 → 安全性 → 仍要打开**。安装脚本、Node、`rg` 和 `fd` 可能分别提示。如果旧版安装包反复提示无法打开 `darwin-platform.node`，请停止重试，下载不含该组件的新版 Host 包并解压到新目录。若系统报告恶意软件或损坏，或未出现对应授权入口，请停止操作并反馈，不要关闭系统防护。
- 使用独立数据目录的 Pi Deck 和终端 Pi 可以继续运行，但请另开 Mac 终端或双击安装器，不要从这些会话里启动安装。不要让其他程序共用 `~/.pi-air/`。安装器在停服前检查其他 Pi Air 进程和目录写入冲突，停服后再核对文件占用与会话状态。
- 窗口显示目标渠道、版本和芯片，依次检查环境、准备搜索工具、安装或升级、启动服务、验证结果。从格式 1 升级时，停服前会提示不可降级。看到「本机 Host 已启动，身份与构建核验通过」表示本机安装成功，联网状态看 Relay 提示。按任意键退出脚本，窗口是否关闭取决于终端设置。
- 升级前先等任务、队列、后台工作和传输结束。换包前的停稳检查失败时不会换包。格式迁移在 `~/.pi-air/host/` 保存原登记备份 `state.before-format-2-<操作 ID>.json`，不是完整备份，也不能拿来覆盖当前登记。
- **安装中断先查状态，再用上次中断的同一个包恢复**，旧包中断也先用原包处理。若提示只恢复了旧程序入口，升级没完成，也不代表服务已启动。安装事务进入启动阶段后，即使登记仍是格式 1，也只能向前恢复；已加载的服务只验收，不重复启动。若无法确认正常运行，等任务结束后用当前 CLI 的 `service stop` 正常停服，确认停稳后再重跑同包。锁、登记、备份及事务文件归属不明时请保留现场，不清锁、不删文件、不重复 `init`。详见离线包内 `README.md`。
- 安装器会创建 `~/.local/bin/pi-air` 软链接，指向 `~/.pi-air/bin/pi-air`。升级时保留正确的链接，重跑同一安装包可补齐缺失的链接。遇到同名冲突会提示，不会覆盖。若 `~/.local/bin` 不在 `PATH` 中，可自行配置 `export PATH="$HOME/.local/bin:$PATH"`；安装器不会修改 shell 配置。
- 只想移除快捷命令时，在支持该选项的离线包解压目录执行 `./install.command --unlink`。它只移除经核验的 `~/.local/bin/pi-air` 链接，保留 `~/.pi-air/bin/pi-air`、后台服务和数据。`pi-air service uninstall` 则停止并注销服务，保留两个命令入口。两者都不是卸载整个程序。
- 运行 `pi-air status` 或 `~/.pi-air/bin/pi-air status`。`host_running` 表示本机服务已启动，`host_build` 是当前受管构建号，`state_format` 是本机登记的实际格式（升级后应为 `2`，旧命令可能不显示）。`relay_online` 为连接状态，`relay_supported` 为 `null` 表示尚未获得有效目录，为 `false` 表示当前渠道已无匹配协议，需更新 Host。联网后自动跟随所选渠道兼容的 Relay，不会自行更换程序。

**从 RC.2 升级**：请重新下载离线包，不要运行旧包里的 `install-air.mjs`。不用等待其他电脑停机或网站切换。升级后以 `~/.pi-air/bin/pi-air status` 的 `host_build` 对照 GitHub Release 正文中的 Host 构建号，并核对 `state_format: 2`；不要用原来全局安装的命令或 npm 包版本判断是否升级成功。正式 npm 安装另见[离线格式维护](#正式-npm-安装单向升级到格式-2)。

## 首次配置

**离线包安装器已创建身份并启动常驻服务。** 新装后在 Mac 终端检查环境，把下面的路径换成自己的项目目录，再按[配对与工作区](docs/workspace.md#从配对到第一次回复)连接设备。升级后已有的项目和配对不用重建。

```sh
~/.pi-air/bin/pi-air doctor
~/.pi-air/bin/pi-air project add /absolute/path/to/project
~/.pi-air/bin/pi-air status
```

仅手动部署且尚未初始化时，先执行 `pi-air init`。需要前台运行且没有常驻服务占用同一目录时，再执行 `pi-air run`。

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

## 会话内搜索

Host 可以离线安装，搜索工具是可选项。安装器先查看 `~/.pi-air/agent/bin/`，再检查安装进程的 PATH；缺少时尝试从官方 GitHub Releases 下载 [ripgrep 15.1.0](https://github.com/BurntSushi/ripgrep/releases/tag/15.1.0)（`rg`，搜内容）和 [fd 10.3.0](https://github.com/sharkdp/fd/releases/tag/v10.3.0)（找文件）。核验归档和芯片架构后，在启动服务前放入 `agent/bin/`。许可正文位于 `~/.pi-air/app/host/licenses/search/`：rg 为 MIT 或 Unlicense，fd 为 MIT 或 Apache-2.0。

Pi 的 `grep`、`find` 优先使用这里的程序；Pi 的 Bash 在 PATH 未包含该目录时把它放在最前，已包含则保留原顺序。不会修改终端配置，也不会替普通扩展改写 PATH。安装时可见的 PATH 不一定与 Worker 相同。`pi-air env` 中 `agent/bin/` 下的实体文件显示 `product: false` 是正常的。

已有同名文件和自备链接会保留，仅迁移能按原包清单核实归属的旧版随包链接。冲突、缺少执行权限或下载失败不影响 Host 安装，但首次离线搜索可能不可用。中断事务恢复时只用本地准备好的工具；安装已完成后，请自行核对冲突和权限，联网重跑同一包即可补缺，不必启停服务。Pi 的 `grep` 和 `find` 仍可能在首次使用时自行下载工具。`--unlink` 只移除公开的 `pi-air` 快捷命令。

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

安装第三方扩展时，npm 来源默认需要本机的 `npm`（也可按 Pi 的 `npmCommand` 设置使用其他包管理器），Git 来源需要本机的 Git。若安装提示 `spawn … ENOENT`，请在执行命令的终端检查对应程序是否可用。若 macOS 显示 `xcode-select` 提示找不到开发工具，说明系统已找到 Git 入口，请按系统提示检查命令行开发工具。网络、认证或安装脚本报错则按原提示排查。使用 Air 内置能力不需要先安装 npm。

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

Worker 从受管 `PATH` 中的可信绝对目录查找工具，排除项目目录。macOS 还会检查 `/opt/homebrew/bin` 和 `/usr/local/bin`。Pi Air 不捆绑、不安装这些工具；缺少工具、不支持可寻址的 `fd:` 输入或提取失败时使用占位，播放与下载不依赖 FFmpeg。若未找到可用的 `ffmpeg` 或 `ffprobe`，可在会话过程组中打开 `publish_file` 工具详情查看缺项提示。没有封面也可能是提取失败等其他原因。用户发送附件时由浏览器取帧，不调用 Host 工具。

## 会话名称

新会话的首条可用用户正文确认写入后，Host 会取前 30 个字符以内的内容作为 Pi 原生名称，最多 96 个 UTF-8 字节。委派任务时，`worktree_create` 可另外提供简短的 `sessionName`，优先于任务正文。仅创建的空会话等用户发送消息后再命名。已有名称和恢复的历史会话保持原样，用户可以随时改名。

名称会显示在 Pi 和其他已授权设备的会话列表中。自动命名会清理 Markdown，忽略附件文件名、路径片段和疑似含凭据的输入。过滤无法识别所有隐私信息，敏感会话可在发送前先设置名称。

## 工作树与独立会话

[工作树操作](docs/worktrees.md)使用 Host 内置的 `@yefengr/pi-worktree`，无需在个人 Pi profile 里安装。Git 本身不随包提供。工作树不可用时，先确认项目属于 Git 仓库、工作树路径有效，再用 `pi-air doctor` 检查 Host 能否使用 Git。受管会话中使用 `worktree_list`、`worktree_create` 和 `worktree_remove`；不会重复加载 profile 中同名包的原生入口。独立运行的 Pi 仍可使用原生命令迁移与返回。

创建工作树不会移动当前会话。AI 创建时另启独立会话，默认沿用来源的模型和思考等级，有任务才投递一次初始说明。派生由 Host 按父轮和会话授权，原终端撤权不取消派生；父轮停止可拦下尚未交接的任务，子会话接收后独立运行。手动管理工作树仍核对实际操作者。默认只检出 Git 版本。仅 Agent 从主工作区 HEAD 新建分支并委派任务时，可用 `moveFiles` [随任务移交文件](docs/worktrees.md#随任务移交文件)；确认接收后才清理来源。中断时按[批次核对原件](docs/worktrees.md#中断或提示来源待核对)。手动创建时先选中工作树，发送首条消息才启动实例。若初始化或启动失败，先核对工作树及会话列表，不要重复创建。

同一工作树可关联多个会话，但同时只能运行一个受管实例；停止任务不等于停止实例。新建或恢复会话实际使用同一工作树时，Host 可提前回收安全空闲的旧实例；忙碌或状态不明时拒绝交接。授权项目可以是仓库子目录。Host 在执行、恢复及清理时核验项目、根目录及会话实际目录的身份。独立终端不参与 Host 租约。

合并、提交、移除工作树和删除本地分支分别授权。清理当前工作树时 Host 会在预检通过后停止当前实例，再复查和移除；其他实例占用时同样只允许安全空闲交接。默认保留本地分支；分离 HEAD 的提交必须有其他可靠引用。移除后仍可回看原生会话历史，工作树内文件不随之备份。

## 自托管通知配置

固定 Relay 的自托管方式需要给每台 Host 配置 VAPID 联系地址。用运行 Host 的系统用户，在实际 Host Store 根（默认 `~/.pi-air/host/`，前台若设了 `--data-dir` 则用该目录）创建自有普通文件 `notifications.json`，权限设为 `0600`。文件只接受一个字段：

```json
{ "subject": "https://air.example.com/contact" }
```

将示例替换为运维方的公开 HTTPS 联系地址，不填私人信息、凭据、内网地址或 Relay 的 `wss://` 地址，也不写进任一 `settings.json`。配置后正常重启 Host；没有有效配置的 Host 不能启用系统推送。受管离线包使用安装清单的 HTTPS 站点，不需要另设此文件。配置文件与 Host 自行保管的订阅及密钥分开，不需要在多台电脑间共享密钥。

每台 Host 都要能直连浏览器使用的推送服务：Chrome 使用 `fcm.googleapis.com`，Apple 使用 `web.push.apple.com`。这条 HTTPS 连接不使用 Relay 或模型代理；Relay 在线不代表推送服务可达。系统推送是尽力送达，不能用来确认任务是否完成。

升级本机登记到格式 2 不重置通知配置、订阅或系统权限。换版后仍须使用配套的 Host 和网页；请在「设置 → 通知」核对已启用的电脑。正常完成仍由主会话模型按需申请，未申请时保留未读蓝点，执行异常按原规则提示，见[会话完成通知](docs/sessions.md#会话完成通知)。

## Agent 运行环境与本机诊断

每次新建或恢复会话实例时，Worker 先以该账户的登录 Shell 进行一次交互式登录初始化，再进入项目或工作树目录，取得导出的变量。请只使用可信的启动脚本、项目和扩展：脚本会实际执行，模型、扩展和工具共享导出的代理、凭据等变量。Air 固定自身目录、会话和通信设置，不继承 `NODE_OPTIONS`、`NODE_PATH`。不会把环境清单传给浏览器，但命令和扩展自己打印的内容可能进入会话。

- 这不是已有终端窗口。没有真实终端、提示符、函数或别名快照。Pi 仍按自己的 `shellPath` 和 `shellCommandPrefix` 执行命令。浏览项目和模型预览不运行登录脚本，因此只靠这些变量启用的模型或命令可能在预览中缺席。
- 同一实例中的 `/reload`、目录迁移和回切不重新采集。更改 Shell 配置后，等任务完成，停止并恢复实例。初始化失败或超过 10 秒会明确提示；请检查脚本是否等待输入、需要终端或提前退出。确认已清理才手动重试。结果待核对时只查原请求，`unknown` 时请先到电脑端检查，勿重发原消息。
- 离线包自带的 Node 只运行产品，不会加入工具的 PATH。没有另装 Node 也能使用 Air；需要 `node` 或 `npm` 的命令仍要求自己的运行环境。请勿把产品运行时目录加入 PATH 或设为 npm 的安装前缀。

在运行 Host 的电脑上，先用 `pi-air ps` 或 `pi-air project list` 找到 ID。以下用 `agy` 举例：

```sh
pi-air env --slot <槽位ID> agy
pi-air env --slot <槽位ID> agy --compare
pi-air env --project <项目ID> agy
```

第一条只查运行中实例。后两条会另跑一次登录脚本，分别对照该实例当前目录、检查项目主目录；不唤醒实例、不更新其环境，也不执行被查程序。Host 离线时无法查询。

`worker` 是当前实例，`fresh` 是新采集结果。`cwd` 和候选来源以 `~`、工作目录 `.` 或系统位置标签表示。`bash_path` 和 `extension_path` 是 Pi Shell 和普通扩展按 PATH 查找的候选顺序，`executable` 表示有执行权限，`product` 为真表示实际路径位于 Air 产品目录。新版安装器放入 `agent/bin/` 的 `rg`、`fd` 实体文件显示为假；若 `node`、`npm` 等项目命令显示为真，请检查 PATH 和相关链接。命令前缀、扩展自行指定环境或版本管理器的转发程序都可能改变最终结果。只有新采集才显示 `login_category`：例如 `function` 表示登录 Shell 使用函数，直接调用同名文件不会经过该函数，不能据此判断登录状态。

**旧配置迁移**：不再支持 `service install --worker-env`，不会创建或加载旧 `worker-env.json`，已有文件原样保留。看到迁移提示时请将自定义工具路径改由登录 Shell 导出。依赖私有 CA 的模型连接可能失效：Shell 中的 `NODE_EXTRA_CA_CERTS` 可用于之后启动的 Node 子进程，但此时 Worker 已启动，它的 TLS 信任不会随之改变。请在升级前核验证书信任与模型连接，不要关闭证书校验。

## 代理配置

Host 与 Worker 的代理来源相互独立：

- **Host → Relay**：只在需要代理时，在 Host Store 根（默认 `~/.pi-air/host/`）创建当前用户所有、权限为 `0600` 的 `settings.json`。配置后重启 Host 生效。
  ```json
  { "relay": { "httpProxy": "http://127.0.0.1:7890" } }
  ```
- **Worker → 模型**：保留登录 Shell 导出的代理，Air 用户配置（默认 `~/.pi-air/agent/settings.json`）的 `httpProxy` 仅补齐缺少的 `HTTP_PROXY`、`HTTPS_PROXY`。小写变量和 `NO_PROXY` 由 Pi 原生网络层处理。项目的 `httpProxy` 不配置模型代理。更改后停止并恢复 Worker。

两处 `httpProxy` 都接受 `http://` 或 `https://` 代理地址。代理设定不会写入 LaunchAgent plist。Worker 的变量不影响 Host 到 Relay 的连接、推送或额度查询。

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

- `install` 只写 plist，不立即启动；常驻进程固定当前 Node 与 CLI 的绝对路径，移动或重装后用新入口重新登记。格式兼容且没有未完成迁移时，才按 `stop → install → start` 换版。正常清理窗口调整后也须重新安装 plist，应用配套的服务退出期限；仅换包不会更新已安装的 LaunchAgent。
- 格式 2 的 Host 不会在 `status`、`doctor`、登记服务或启动时自动升级旧登记。新 `service start` 加载服务前、`run` 开放服务前都检查本机格式和迁移是否完成。遇到未迁移或事务异常，受管安装按[离线包恢复](#安装或升级-mac-host)，正式 npm 安装按[离线维护](#正式-npm-安装单向升级到格式-2)，不要用前台启动试探。
- LaunchAgent 启动 Host 前会清空继承环境，不读取 Shell 启动文件。手动前台 `run` 则从当前终端启动；两者均在真正启动 Worker 时单独获取[会话环境](#agent-运行环境与本机诊断)。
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

### 正式 npm 安装：单向升级到格式 2

只适用于使用默认 Air 目录、nvm/npm 全局安装、自有 LaunchAgent 和根路径 WSS Relay 的正式 Host。渠道包用安装器迁移；内部 RC 不用本维护入口。常规非渠道升级器只能换同格式的包，候选未声明格式、证据不符或跨格式都会在停服和换包前拒绝。

1. 在 Mac 独立终端暂停新操作，等任务、队列、后台清理和传输结束，退出使用同一数据的其他 Pi，正常运行 `pi-air service stop`。用 `pi-air service status` 确认未加载、无服务 PID，并确认无其他写入者。离线备份 Air 私有数据、个人配置、原生会话、工作树和 LaunchAgent，保留权限。无法确认停稳或备份完整就停止。
2. 按已核验的正式版切换安排换入目标包，用新 CLI 的 `pi-air service install` 按[固定 Relay 的登记方式](#macos-常驻)保留原 Relay 地址，**先不启动，不重新 `init`**。用上文方法从目标正式 Host 的同一版本构建并核验 `maintain-history.mjs`；工具与已登记的正式包版本、数据格式不符时会拒绝。
3. 在工具所在目录运行 `node maintain-history.mjs format`。这是停稳后的只读预览。若输出已是格式 2 且没有未完成的迁移，不需再写入。否则核对预览后执行它打印的 `format --apply` 命令（使用本机清单码）；确认已停稳和备份后，按提示输入 `FORMAT 2`。工具持锁复核后保存原登记备份，仅把登记格式改成 2，不启停服务。
4. 工具核验原身份并确认迁移已完成后，用新 CLI 的 `pi-air status` 核对 `state_format: 2`，再运行 `pi-air service start`。检查 `pi-air service status` 和 `pi-air status`，确认本机运行及与配套 Relay 的连接。若维护中断，保持停机，保留登记、备份、凭据和暂存件，用同版本工具重新预览并按提示续做。即使 `status` 已显示 2，也须先让工具核验未完成的事务；不能删文件、清锁或覆盖登记来通过检查。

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

这是历史兼容说明，不适用于将格式 2 降回格式 1；已迁移的安装先遵守[格式 2 回退限制](#安装或升级-mac-host)。

首次写入 APFS 稳定身份前（包括普通新建或恢复会话），Host 会自动在数据目录保存权限为 `0600` 的旧格式备份 `state.before-apfs-*.json`。备份失败时不会写入新格式。

回退时先停 Host 并备份当前 `state.json`。以修改时间核对适用的 `state.before-apfs-*.json`（文件名的 UUID 不表示先后），按[重启恢复说明](#host-重启后会恢复什么)所列的版本切换文档核对可还原的登记，保留最新授权与撤权状态，保留 `0600` 权限；不要直接用旧备份覆盖当前状态。旧版仍不能识别已漂移的 APFS 设备号；这种情况下应继续使用支持稳定身份的 Host。

## 安全边界

- 已配对的 Owner 默认可管理所有已添加项目。项目 allowlist 限制的是远程能选择的范围，不是 Pi 工具的文件系统沙箱。
- Relay 处于认证信任边界内；同一系统用户运行的其他程序不被 `0700`／`0600` 保护边界隔离。
- 无法证明旧写入者已退出时，槽位保持 `unknown`，不恢复、不认领、不自动杀进程；`project remove` 遇到活跃 Worker 会拒绝，`--force` 才受控停止。第三方扩展和程序不应创建脱离 Worker 生命周期的后台写入者。
- Pi 终端本身不遵守 Air 的锁，不要同时用终端 Pi 写入同一会话。

## 许可

MIT
