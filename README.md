# Pi Air

Pi Air 是基于 Pi 的**简洁、可控、跨电脑 Agent 主力图形端**。桌面支持独立应用方式使用（当前可安装为独立 PWA，后续补齐 macOS `.app` / `.dmg` 打包），平等连接本机与远程电脑上的 Pi 会话，并兼容手机端；会话跨电脑统一排列，手动置顶的会话排在最前（最近置顶优先），其余按原始创建时间倒序。一个本机 Host 以单条认证 WebSocket 连接 Relay，每个受管会话运行在独立的 Pi SDK Worker；设备无需启动 Worker 即可配对。线上字段、版本和预算见 [Outer v4 / Control v2 / Session v2](docs/reference/protocol-v3.md)。

> **[打开 Pi Air](https://air.yefengr.cn/app)** · 从[设置 → 版本与下载](https://air.yefengr.cn/app/settings)获取 Preview 渠道的 Mac 离线包，无需配对或登录 GitHub。网页和各台电脑可以分别选择更新时间。参见 [Mac 安装说明](host/README.md#安装)。

配套版本支持[会话完成蓝点与可选系统通知](host/docs/sessions.md#会话完成通知)：蓝点跨端同步，多台配对电脑可通过标准 Web Push 各自直发，系统通知默认关闭。

**定位与边界**：像 Pi 一样保持克制与专注，**只做人与 Agent 交互本身**（跨电脑会话、流式推理与工具过程、队列/打断/撤回、模型与供应商、可靠恢复及对话内文件路径直达只读预览）。**不做** Git 管理（diff、提交、分支/PR 面板）、文本编辑、文件树浏览、内置终端或大而全 IDE；编辑代码与版本管理交还给系统原生工具。当前功能主体已完成替代终端的目标，进入收敛与维护期，收口清单与取消项见 [ROADMAP](docs/ROADMAP.md)。

| 目录 | 职责 |
| --- | --- |
| `packages/protocol/` | 浏览器可用的 v5 信封、v3 配对／控制、v3 会话编解码及版本目录校验 |
| `relay/` | 认证、设备发现、透明转发、逐连接 credit 和端点公平调度 |
| `host/` | CLI 与 macOS LaunchAgent、私有本机控制 socket、身份／ACL、Worker 监督及 SDK 1.10.0 装配 |
| `pwa/` | 设备级配对、跨电脑会话导航、新会话目标选择、隔离本地历史与实时会话；[运行说明](pwa/README.md) |

## 本地验证

本机按实际行为做专项验证，GitHub Actions 对单个 PR 独立检查：普通业务默认 Quick，高风险或影响不明走 Full。使用 `.node-version` 指定的 Node 和根目录锁定的 pnpm；获准推送后，本机验证与 PR 检查可并行进行，不把所有普通 PR 都送进 macOS 大套件。

| 改动 | 本机验证 |
| --- | --- |
| 普通 PWA 或独立业务 | 运行相关单测、组件或集成测试；界面改动按 [PWA 规则](pwa/AGENTS.md)验收交互并复拍受影响的桌面、窄屏场景 |
| macOS 专属行为 | 额外核实受影响的实际安装、LaunchAgent、文件身份等平台行为 |
| 协议、权限、会话一致性、持久化、关键运行时、依赖、发布门禁或影响不明 | 在已提交的干净检出上运行 `pnpm verify:macos` 并完成专项；普通完整验证自动保留 [Preview 可复核的本机记录](docs/DEPLOYMENT.md#渠道发布与回执)，也可从可信主干用渠道 Full 一次取证 |

**只合并也无需预先决定是否发布。** `pnpm verify:macos` 每次在隔离检出和临时 HOME 实跑完整套件，冻结安装沿用本机 pnpm 缓存，自动准备 Chromium；不再依赖原工作树的 `dist` 或在其中生成构建结果。首次使用或换机时，先在仓库根目录运行 `corepack install`，确保 Corepack 已缓存项目锁定的 pnpm；隔离环境不会联网下载包管理器。同一仓库的 Git 工作树共用私有记录。日后发布 Preview 时核实同树的 PR head、实际合入提交、累计范围和环境；符合条件可直接复用，验证规则或凭证链变化须在合入后的可信主干完整重验。合并、发布授权和 GitHub 门禁仍然分开。

`pnpm verify:macos:pr` 保留为可选的定向组合，覆盖快捷键、焦点、设置转场、Host 测试、真实 Host E2E 和仓库外安装冒烟；也要求已提交的干净检出。完整模式通过后，无需为同一提交再跑定向模式。

**合并前**在 PR 中记录本机验证对应的提交 SHA、命令、结果和用时；需要本机验证时，确认结果覆盖最新 PR head。[Verify](.github/workflows/verify.yml) 的 Full 必须实际完成 `Verify plan`、`Core`、`Browser` 的 `e2e-preview`、`e2e-host`、`app`、`layout`、`remaining` 五组及 `Verify required` 汇总检查。两个 E2E 作业各自构建、并行执行，组件、生产模式、容器及仓库外安装冒烟继续保留。必需结果缺失、失败、取消或意外跳过都不能合并。确认分支与当前 `main` 基线一致；更新提交或基线后重新验证，不用旧绿灯放行。GitHub 不自动识别本机结果。

**合并与发布分开**：当前仓库 `yefengr/pi-deck` 通过同仓 PR 合入 `main`，仅合并不发布。Preview 发布另按[渠道门禁](docs/DEPLOYMENT.md#渠道发布与回执)核对来源和累计变化的本机验证证据。旧的单版本合并和发布脚本（`pnpm merge`、`pnpm release` 及其 Fast、Standard 变体）限定未来仓名，不能用于当前仓库。正式 Host 包升版合入前仍需 npm 发布授权，原仓的[自动发包与补建](docs/DEPLOYMENT.md#host-npm-发布与-github-release)保持关闭。

**Quick**：同仓所有者本人创建并触发的首轮普通业务 PR，不要求特殊分支。按合并预览与两个父提交核对完整差异，只认[已登记的具体文件](scripts/lib/verify-ordinary.mjs)，如文案、样式、阅读器与媒体排版及直接测试，可带普通文档和基线已有的登记截图复拍。`Verify plan` 检查链接，`Run quick checks` 冻结安装、检查合并差异、类型、lint、构建并核对 PWA Node 测试与守卫报告；该步骤成功且 `Core`、`Browser` 按预期跳过，才可由 `Verify required` 放行。

**按行为升级**：普通路径中一旦涉及授权、发送恢复、敏感展示、缓存写入或削弱测试覆盖等风险，必须对同一 head 重跑**全部**作业并补本机完整验证，在 PR 中记录原因、专项覆盖和结果。不能只重跑失败项。外部代码 PR、未知或混合风险、手动和重跑走 Full；旧 `release/fast-*` 分支没有豁免。部署与镜像改动保留 Linux 容器验证。

**纯 Markdown 文档例外**：仅增删改普通、不可执行的 `.md` 文件（不区分大小写，含各包 README、架构、设计和部署说明）时，PR 首次验证只检查变更范围和仓库内链接。合并前核对最新 PR 的 `Verify plan` 成功且摘要为 `docs`、链接检查通过、`Verify required` 成功，此时允许业务作业跳过并免本机业务测试。改名检查新旧路径；`fixture/`、`fixtures/`、`.github/workflows/`、`.github/scripts/` 下的文件不豁免。混入代码、配置、脚本、截图、符号链接，或无法确认范围时走正常验证。不要用 `[skip ci]` 绕过检查。

- 本机先运行 `git fetch origin main`，再运行 `pnpm verify:macos:pr`。脚本从 `origin/main` 与当前提交的共同祖先检查整个分支。识别为 `docs` 时不安装依赖或浏览器；缺失基线、浅检出或空差异仍走 `pr`。`pnpm verify:macos`、Actions 手动触发和重跑始终执行完整验证。
- 可单独运行 `node scripts/lib/verify-doc-links.mjs`。它检查 **HEAD 中全部文档** 的相对链接、图片和 Markdown 标题锚点，能发现未改动页面指向已删除目标的情况。检查按仓库常用的单行 Markdown 链接和 `#` 标题语法执行，不请求外部网址、不验证站点绝对路由。断链会使验证失败。

**合并门禁与去重。** `main` 必须通过 PR 合入，必需检查 `Verify required` 绑定 GitHub Actions（integration ID `15368`），启用最新基线限制且不设置绕过身份。[真实 PR 验收](docs/plans/completed/20261218-release-simplification.md#四真实门禁验收记录)已确认失败、取消、新提交缺少成功检查以及过期基线都会被阻止。Verify 只由 PR 和手动操作触发，正常合入 `main` 后不再重复验证，也不再反查旧 PR 或复用作业凭据。强制 PR 全量时重跑全部作业；末次合入是 docs 且有累计待发变更时，另按渠道说明核对主干补验。Host npm 等独立流程及[正式发布验收](docs/DEPLOYMENT.md)继续保留。

单独运行本地检查时，使用 `.node-version` 指定的 Node 和 `package.json` 锁定的 pnpm：

```sh
pnpm install --frozen-lockfile
pnpm --filter pwa exec playwright install chromium
pnpm verify
pnpm --filter pwa test:e2e
```

根验证包含所有包的类型检查、lint、Node 单／集成测试、PWA 工作区浏览器组件测试、路由脚本检查及生产构建。macOS arm64 上，Host 的 Node 测试在日常验证和渠道取证时最多并发 6 个测试文件，降低多个 SDK Worker 同时启动时的资源争用；这与[真实 Host 浏览器测试](pwa/README.md)的并发设置相互独立。`test:e2e` 依次运行桌面／窄屏生产预览回归和真实本机 Relay／Host／SDK Worker 集成，覆盖零 Worker 配对、跨端会话共享和私有结果隔离。测试使用临时 HOME、Pi profile、项目及 loopback 模型替身，完成后清理自有进程，不需要现有 Pi 凭据。`pnpm --filter @pi-air/relay start` 默认只监听 `127.0.0.1:3000`。

## PWA 生产预览

构建后在仓库根运行：

```sh
HOSTNAME=127.0.0.1 PORT=4173 pnpm --filter pwa start
```

打开 `http://127.0.0.1:4173/app`。电脑启动 Host 并生成配对码后，在网页首次配对会直接进入「新会话」。选择电脑与授权项目，发送第一条消息才启动 Worker；只打开页面或改选目标不会启动 Worker。侧栏默认汇总各台电脑的会话。点击底部「全部电脑」可按电脑筛选或管理配对，再选「全部电脑」即可取消筛选。离线历史仍可阅读；只有状态确认可恢复的会话才提供恢复，未确认的启动／恢复只查询原请求结果，不自动重发。

## 安装 Host

新版 Mac 渠道包使用独立的 Pi Air Host 后台应用入口（macOS 13.5 起）。文件夹访问由用户在 Mac 上决定，见[权限设置与排查](host/README.md#mac-上的文件访问权限)。手动固定 Relay 和 npm 安装方式不使用这个身份。

**Mac 新装或升级（包括从 RC.2 升级）**：在[版本与下载](https://air.yefengr.cn/app/settings)选择 Apple 芯片（arm64）或 Intel（x64），按对应 GitHub Release 正文核对 SHA-256，解压到新目录，选好时机双击 `install.command` 即可自动安装。安装包自带 Node 和运行依赖，无需克隆仓库、安装 npm 或退出使用独立目录的 Pi Deck。升级会重启 Host，请先安排好在途任务。具体步骤和 macOS 授权提示见[安装说明](host/README.md#安装)。

安装后运行 `pi-air status`（快捷命令不可用时用 `~/.pi-air/bin/pi-air status`），核对 `host_running`、`host_build` 和联网后的 `relay_online`。新用户接着[添加项目并配对](host/docs/workspace.md#从配对到第一次回复)；升级保留身份、授权和会话，无需重新配对。

**开发用 tarball**：使用 Node.js `>=24.20.0 <25`，可从已安装构建依赖的仓库生成本地包，不需要先发布到 npm：

```sh
mkdir -p .pi/tmp
pnpm --filter @yefengr/pi-air pack --out "$PWD/.pi/tmp/pi-air-host.tgz"
```

在仓库外的独立 pnpm 项目中，用 `pnpm add /absolute/path/to/pi-air-host.tgz` 安装后运行 `pnpm exec pi-air`。tarball 含 CLI、Worker 与内联协议，安装时仍需 Pi SDK 1.10.0 和其他运行依赖，不依赖全局 Pi 可执行文件；离线安装需先准备当前平台的 pnpm store。用 `node host/test/manual/packed-host-smoke.mjs --prefetch "$PWD/.pi/tmp/pi-air-host.tgz"` 可复现：单独种子目录预取，干净目录只做离线安装。已预热的 store 可省略 `--prefetch`；登录了 macOS GUI 时可显式加 `--launch-agent`，用一次性 label 实测安装包的常驻流程。

## 运行 Host

下文用 `pi-air` 表示已安装的入口；也可在仓库根执行构建后的 `node host/dist/cli/main.js`。默认使用私有产品根 `~/.pi-air/`，下设同级的 `host/`（设备身份、项目、配对与运行登记）、`agent/`（独立 Pi 用户配置、凭据与原生会话）和 `worktrees/`。首次从空配置开始，不读取或迁移终端 Pi、Pi Deck 的用户数据。

**下列 `init` 和 `run` 用于手动配置、前台运行。离线包安装器已初始化并启动常驻服务，不要再启动一份。** 前台隔离可单独设 `PI_AIR_HOME` 为产品根的绝对路径，由它派生 `host/`、`agent/`；如需显式覆盖，须成对提供 `--data-dir`（Store 根）与 `--agent-dir`（也可用 `PI_AIR_AGENT_DIR` 提供后者），不能只覆盖一侧。使用规范目录和已存在的合法父目录。Relay 地址由 `run --relay` 或 `PI_AIR_RELAY_URL` 指定，默认 `ws://127.0.0.1:3000`；非本机地址要求 `wss://`。

```sh
pi-air init
pi-air doctor
pi-air project add /absolute/path/to/project
pi-air run
# 另一个终端
pi-air status
pi-air pair --ttl 120
pi-air owners
pi-air revoke <shortid>
pi-air ps
pi-air stop --all
pi-air project list
pi-air project remove <project-id> --force
```

- `doctor` 在等价的最小环境下检查设备身份与文件权限、Node、SDK、`git`、`sh` 和 Air 用户配置中 `0600` 的 `auth.json`，不联网验证凭据。
- 扩展和个人资源用 `pi-air install <source>`、`list`、`remove <source>`、`update --extensions`／`update <source>`、`config` 管理；不改项目 `.pi`，不更新 Air 或 Pi 本体。用法见 [Host 扩展与个人资源](host/README.md#扩展与个人资源)。
- 配对的 Owner 默认可管理所有已添加项目。allowlist 限制远程选择的项目，不是 Pi 工具的文件系统沙箱。Relay 在认证信任边界内；本机同一系统用户运行的程序也不受 `0700`／`0600` 保护边界隔离。
- `project remove` 遇到活跃 Worker 会拒绝；`--force` 先受控停止。若无法证明旧写入者已退出，槽位保持 `unknown`，即使 PID 消失也不恢复、不认领、不自动杀进程。启动结果记录保留在本机，达到 4096 条或 4 MiB 状态上限时拒绝新操作而不自动淘汰去重记录。
- 正常停止等待 SDK `dispose()`、直接子进程退出并检查其进程组。第三方扩展和程序不应创建脱离 Worker 生命周期的后台写入者；主进程无法可靠控制主动脱组的任意同用户进程。异常窗口不靠 PID 判断可恢复，须由操作者核查外部进程与原生文件；当前不提供自动解除 `unknown` 的命令。Pi 终端本身不遵守 Air 的锁，不要同时用终端 Pi 写入同一会话。

正式会话使用 Pi 的原生历史，支持分页同步、流式正文和思考、队列、模型／思考切换、附件、发布文件、工具详情和会话状态。换话题请点「新会话」：发送首条消息才启动独立实例，原会话和其他端不受影响。同一工作树上的会话可以交替使用：原实例安全空闲时由 Host 交接，仍有任务或状态不明时不会抢占。实例启动成功后，首条消息遇到连接、配置核验或附件准备失败时保留内容，在原会话重试，不再创建实例。Air 不再提供 `/new`，原生 Pi TUI 不变。普通消息只有确认原生记录后才报告提交；无法确认时显示投递未知，不自动重发。远程扩展弹窗暂不支持，会安全取消并提示。

同一会话的授权终端共享电脑的等待队列。关页、断线或撤销配对不会取消电脑已接收的工作；输入框的停止只结束当前任务，等待项按序继续。需要同时阻止远程访问和执行时，参见 [Host 撤权与停止说明](host/README.md#常用命令)。

切换会话只切换视图。页面在前台时，已连接的会话继续接收回复；首次打开其他会话才连接它。电脑在线时，即使实例已回收，也能查看原生历史、文件和工具详情，不必启动 Worker。已移除工作树的会话只能回看，工作树里的文件不会随历史备份。电脑离线时只能看本机已缓存的片段。

Host 在连续安全空闲 30 分钟后回收 Worker。编辑草稿、选附件不会启动实例；发送或执行操作时按需恢复原会话。浏览器保留当前页面中的草稿和本地附件，操作结果未知时不会自动补发。

历史说明：旧版 `/new` 不会删除已经落盘的原件。若旧 Pi Deck 会话只剩原浏览器中的离线片段，可在原项目用原来的 Pi 配置运行 `pi -r` 查找原件，避免和受管实例同时写入。Air 不导入或关联这些片段。

## macOS 常驻

升级前如需处理历史 `unknown`，参见 [Host 历史数据维护](host/README.md#历史数据维护)。`pnpm host:history:build` 可生成供其他 Mac 单独使用的离线工具。

重启 Host 会[自动重开符合条件的非空会话](host/README.md#host-重启后会恢复什么)，只恢复已保存的上下文，不续跑任务。日常重启用 `pi-air service stop` 再 `pi-air service start`。**不要先执行 `pi-air stop --all`**，那会让实例在重启后保持停止。

离线包由安装器注册受管 LaunchAgent，自动选择兼容的 Relay。**下列固定地址安装示例只用于手动部署**，不要覆盖受管服务。当前用户登录 GUI 后可使用 LaunchAgent，无需 root 或 macOS 钥匙串。正式 label 为 `com.pi-air.host`，使用系统账户 HOME 下的默认 Air 目录，不随 shell 中的 HOME 或目录覆盖切换。先 `pi-air init`，按需配置 Air 个人资源，并停止占用同一个 Store 的 Air 前台进程。示例（换成自己的 WSS Relay；本地默认地址可省略 `--relay`）：

```sh
pi-air service install --relay wss://air-relay.example.com
pi-air service start
pi-air service status
pi-air doctor
# 停止本次登录中的常驻服务；下次登录会重新加载。
pi-air service stop
# 不再自动启动；保留身份、配对和会话。
pi-air service uninstall
```

- `install` 只写 plist，不立即启动。常驻进程固定当前 Node 和 CLI 的绝对路径；移动或重装后，用新入口重新 `stop → install → start`。隔离测试须同时显式指定 `--data-dir`、`--agent-dir` 和 `--label com.pi-air.host.test-<name>`；这两个目录及派生工作树不得与正式 Air、旧 Pi Deck 或终端 Pi 目录重叠。
- LaunchAgent 启动 Host 时仍清空继承环境。每次启动 Worker 才运行账户登录 Shell，进入目标目录取得导出变量。产品 Node 不加入命令 PATH。升级前请核对[环境与本机诊断](host/README.md#agent-运行环境与本机诊断)和[代理配置](host/README.md#代理配置)，尤其是旧 `worker-env.json` 与私有 CA。
- `logs/` 是私有 `0700` 目录，常驻日志为 `0600`，仅记录受控事件。`service status` 看作业状态，`pi-air status` 看 Relay 在线与 Worker 数量。若操作受并发锁保护，等另一条 service 命令完成再重试。只有确认没有运行中的安装／启停命令、且先前命令被强制中断时，才应手动移除 `~/Library/LaunchAgents/.<label>.lock` 这个空目录，不要清理其他 label。

## 发布与部署

维护者先做[版本预演](docs/DEPLOYMENT.md#多版本发布预演)和渠道验证。获准公开分发及生产部署后，在可信 Mac 上按[渠道发布与回执](docs/DEPLOYMENT.md#渠道发布与回执)操作。当前仓库仅发布 Preview；未来同仓改名后，正式版只从已试用的保留 Preview [精确晋升](docs/DEPLOYMENT.md#正式版精确晋升)。双架构离线包托管在 GitHub Releases，网站提供目录和下载直链。以独立回执和站点验活确认上线，不以 GitHub 已公开代替。

## 文档导航

- 协作规范与文档职责：[AGENTS.md](AGENTS.md)（PWA 局部规则见 [pwa/AGENTS.md](pwa/AGENTS.md)）
- 系统架构与安全边界：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- PWA 视觉与交互规范：[docs/DESIGN.md](docs/DESIGN.md)
- 协议规范：[docs/reference/protocol-v3.md](docs/reference/protocol-v3.md)
- 部署、运维与发版：[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- 已确认路线图（唯一状态来源）：[docs/ROADMAP.md](docs/ROADMAP.md)
- 候选池：[docs/BACKLOG.md](docs/BACKLOG.md)
- 包级说明：[host/README.md](host/README.md) · [pwa/README.md](pwa/README.md)
