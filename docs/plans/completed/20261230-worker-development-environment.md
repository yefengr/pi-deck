# W52 · Agent 运行环境管理与诊断

[路线图](../../ROADMAP.md#已交付的-pi-能力与宿主接入) · [现行常驻服务](../../../host/README.md#macos-常驻) · [现行代理配置](../../../host/README.md#代理配置)

**目标是像用户进入项目目录后执行 `pi`，不是模拟一个交互式终端。** Air 只补上常驻服务没有继承的用户环境，提供本机诊断。沿用现有 Host 启动方式及独立 Relay 代理，不将手动前台运行等同于 LaunchAgent。本文是实施依据，实际行为以配套版本及随包手册为准。

## 一、已确认的取舍

- Air 自带的 Node 运行 Host 和 Worker，不加入用户命令的 PATH，不做兜底。没有用户 Node 也能使用 Air；依赖外部 Node 的命令可以正常报缺失。npm 全局安装不得默认写入产品目录。
- 每次真正启动 Worker，按同一账户新开默认登录 Shell、进入目标项目或工作树的方式，获取一次**导出的环境变量**。不跟随其他终端窗口的临时操作。不预热、不缓存、不后台刷新；固定 10 秒，失败明确报错，不降级。
- **Worker 内沿用原生 Pi。** 模型、扩展、工具共享进程环境，包括用户导出的代理、工具凭据和自定义变量，只保护 Air 必需的启动和目录绑定。模型也可能用到终端代理和凭据，这是相对现版 Air 的有意改变。Host 到 Relay 的连接仍独立。
- 不复制函数、别名、提示符或 Shell 状态，不替换 Pi 的 Bash 工具。普通消息、`/reload` 和同一 Worker 内的目录切换均不重取环境；重新启动 Worker 才获取最新值。
- 不编辑或手动导入 PATH，不提供变量过滤、分项目配置、版本管理器适配或刷新命令。废弃 `--worker-env` 和 `worker-env.json`，旧文件保留并提示迁移，不改用户 Shell 配置或 `.npmrc`。

例如，终端将 `agent-browser` 所在目录加入 PATH 后，Pi 工具和普通扩展都可以使用它。若 `agy` 是一个仅在调用时设置代理的 zsh 函数，直接执行同名程序仍不会经过函数，和原生 Pi 一样。诊断要能解释这个区别，而不是把连接失败判断成未登录。

## 二、实现路径

### 1. 一次采集，交给 Pi

[CLI](../../../host/src/cli/main.ts) 在 Host 启动时只构造[产品基础环境](../../../host/src/daemon/environment.ts)，每个新进程再获取自己的用户环境。[安装器](../../../scripts/lib/channel-mac-switch.mjs) 不再把内置 Node 放在命令 PATH 首位。

1. **启动**：[监督器](../../../host/src/daemon/supervisor.ts) 沿用授权、工作树交接、启动意图和 [fork](../../../host/src/daemon/supervisor-process.ts)。新建、恢复、空闲回收后唤醒、重启恢复及独立工作树都走同一入口。Worker 用受管 Node 和受控基础环境启动；不把前台窗口、Host 代理或启动参数带进采集过程。
2. **获取**：[Worker 收到 `init`](../../../host/src/worker/main.ts) 后、[规划会话和装配 SDK](../../../host/src/worker/runtime.ts) 前，复核授权目录身份。从账户资料取登录 Shell 的绝对路径，从账户 HOME 启动，传入用户身份、系统 PATH、必要的临时目录及区域设置。前台自定义 Store 不改变账户 HOME；隔离测试实例继续用临时 HOME。用交互式登录语义初始化一次，再通过位置参数进行 `cd`，核实实际目录。[采集器](../../../host/src/worker/login-environment.ts)在启动脚本运行后才打开私有 FIFO（macOS Bash 交互登录会关闭继承的额外描述符），用内核管道取得 NUL 分隔的导出变量，不解析启动横幅或 stderr，不拼接用户输入。用本次采集的完整结束标记和 Shell 成功退出判断完成，不只等管道 EOF；限制体积，核对目录身份。流程不分配终端，不主动运行提示符钩子或批准项目脚本。
3. **应用**：在本次 Worker 内、SDK 和第三方扩展读取配置之前一次性应用结果。不把完整环境交给 Host、落盘或回传。保留 `sdkEnvironment` 的现有例外：固定 Air profile、会话与 SDK 装配，继续剔除 `NODE_OPTIONS`、`NODE_PATH`（子命令同样不继承），保护实例 HOME、数据及附件根、Node IPC 和内部控制变量；不按 `KEY`、`TOKEN` 等名称过滤业务变量。用户显式指向产品目录的冲突只提示。将经 [额度线程](../../../host/src/worker/provider-quota-auth.ts) 提前加载 SDK 的导入延到对应分支，核对打包后加载顺序。
4. **执行**：继续用锁定的 Pi SDK 1.10.0。保留 `shellPath`、`shellCommandPrefix`、默认 `/bin/bash -c`、`getShellEnv()` 对 `agent/bin` 的处理、扩展注册顺序和原生工具取消逻辑。`pi.exec()`、扩展自带的 `spawn()` 和 MCP 依各自的参数继承或覆盖变量，不强求与 Shell 完全等价。W52 不主动安装工具，W48 另行验收。

只要求获得登录 Shell **实际导出**的结果，不保证需要真实 TTY、提示符、别名或非导出函数的行为。先以 macOS 的 zsh、Bash 验证采集命令；其他登录 Shell 按实际能力验证，不能成功采集时明确报错，不暗中切换解释器。用户初始化脚本可执行代码、访问网络；已授权命令和扩展可读取继承的凭据，不把这个机制当作沙箱。

### 2. 模型、预览与切目录

- **模型和代理**：[SDK 初始化](../../../host/src/worker/sdk-http.ts)不再覆盖进程代理，沿用 Pi CLI 的 `main.js` 和 `core/http-dispatcher.js`：在同一 Worker 中保留已设置的 `HTTP_PROXY`、`HTTPS_PROXY`，全局 `httpProxy` 仅补缺，遵循原生分发器对小写变量和 `NO_PROXY` 的处理。无全局代理也调用 `configureHttpDispatcher`，不替各工具统一大小写优先级。SDK 嵌入入口不运行 CLI，参照 [launchSdkStorage](../../../host/src/worker/launch-inspect-storage.ts) 从锁定 SDK 入口解析模块并验证离线包。仍只读 Air 自己的 profile，保留受管供应商选择、线路身份校验及全局代理校验，不把 Shell Key 写进 Air 账号库。Host 自身的 Relay、推送、额度查询继续走现有独立配置，不把 Worker 环境反向传给 Host。
- **冷查询**：[预览](../../../host/src/worker/launch-inspect.ts)只读模型与命令目录，不是会话启动。前台和常驻预览子进程都用产品基础环境，保持离线，不因浏览、切换项目或翻页运行登录脚本；不增加预览超时。只靠终端环境变量才可用的模型或动态扩展可能不在预览里。实际启动重新校验，不伪造可用性、不静默改换用户指定的线路。现有目录缓存不保存运行环境。
- **目录切换**：保留 [工作区迁移](../../../host/src/worker/workspace-lifecycle.ts)、`ctx.switchSession` 和 `/restore`。原进程只变更 cwd，按现有方式重建会话服务；依赖 cwd 的 shim 可能自行选版本，依赖 `cd` 钩子写入的变量不会自动更新。不增加切换步骤或延长现有切换超时。新建独立 Worker 则按自己的目标目录初始化。
- **产品工具**：受管 Git、已批准的 [setup](../../../host/src/daemon/worktree-git.ts)、[分支预读](../../../host/src/daemon/project-launch-branch.ts)、[工作区校验](../../../host/src/daemon/workspace.ts)、[工作树移除核验](../../../host/src/daemon/worktree-git-identity.ts) 与 `doctor` 保留最小环境，PATH 为系统目录后接 `/opt/homebrew/bin:/usr/local/bin`，不含内置 Node。保留 setup 审批、[封面工具](../../../host/src/worker/files/poster-tools.ts) 的受控路径检查和 LaunchAgent 自身的系统 PATH。自定义旧路径不再影响这些入口。

### 3. 超时与失败

采集固定 **10 秒**。在 [生命周期时限](../../../host/src/lifecycle-timeouts.ts) 给 Host 增加一个环境就绪信号的等待阶段：10 秒采集加 5 秒启动、清理和 IPC 余量，再为现有故障退出流程预留 10 秒（含 5 秒等待、信号升级和组空核验，不延长各步骤）。原规划、就绪各 20 秒不变。最外层仅加一次这 25 秒：[PWA 启动和恢复](../../../pwa/src/lib/control/control-client.ts) 205 → 230 秒，工作树派生回执 225 → 250 秒；用跨包测试锁定。正常完成立即继续。

**复用 Worker 进程组**。采集 Shell 不另开组。成功后关闭管道，复核本代和目录再进入 `plan → grant → ready`。超时或停止时中止采集并等待 Shell 退出，`Worker.stop()` 不可在 `boot` 尚未开始时提前报 `disposed`。Host 按现有 `terminateWorker` 核验退出和组空；不保证清理脚本自行脱组的外部进程。沿用[启动中断恢复规则](../../../host/src/daemon/supervisor-restart.ts)，不凭旧 PID 杀进程。

**明确报错**：仅为确定的初始化超时或失败增加 `shell_init_timeout` / `shell_init_failed`，贯穿 [Worker IPC](../../../host/src/daemon/supervisor-ipc.ts)、[Control](../../../packages/protocol/src/control/schema.ts)、[操作记录](../../../host/src/daemon/store-state.ts)、委派和界面文案，不传脚本输出。`launch` 等待 `abortStart` 或并发停止的最终结果。重用[已有槽位状态](../../../host/src/daemon/supervisor-journal.ts)，不增加“启动未确认”错误码。直接回包、重复请求和[查账](../../../pwa/src/lib/pwa/use-session-launcher.ts)一致处理：

| 实际结果 | 处理 |
| --- | --- |
| 启动或停止仍在进行，或只是丢了回包 | 保留请求，只查原请求，不视为成功。查账不触发自动发送或跳转。 |
| 清理已确认，启动失败或被停止 | 同步结算本次启动记录，避免干净停止后仍残留 `intent`。确定的 Shell 失败在[原气泡](../../../pwa/src/components/pwa/pwa-app.tsx)说明原因，保留内容、附件、预设，可手动重试。 |
| 槽位已为 `unknown` | 保留 Host 现场和现有未知槽位保护。客户端结束该请求的跟踪，提示需人工核对，原消息禁重试，不永久占用同项目的启动键。 |

新错误码需要配套切换。旧 Host 无法读取含新枚举的 Store；升级前备份，有新写入后不覆盖回旧数据。

### 4. 本机诊断与升级

**诊断**由[本机请求](../../../host/src/daemon/environment-diagnosis.ts)和[进程内命令查找](../../../host/src/worker/environment-report.ts)完成。复用 [本机 CLI](../../../host/src/cli/main.ts) 和[私有 socket](../../../host/src/daemon/local-socket.ts)，保持 `doctor` 检查 Host 的职责。不需要 `agt`，不新增远端环境页面。入口：

| 命令 | 答复 |
| --- | --- |
| `pi-air env --slot <id> <命令名>` | 查询真实 Worker 的当前 cwd、Shell 选择及用户命令的查找结果，对比 SDK Shell PATH 和扩展默认 PATH。返回脱敏来源、权限和候选顺序，不声称知道扩展自定义的调用。 |
| 上述命令加 `--compare` | 明示会运行一次登录脚本，在当前授权目录独立获取新环境对比命令来源，结果即弃，不刷新或唤醒 Worker。 |
| `pi-air env --project <id> <命令名>` | 只诊断项目主目录的新环境；要查具体会话或工作树，用 `ps` 选择槽位。 |

只收长度受限的单个命令名，拒绝路径、选项、空白和 Shell 元字符。按槽位、会话、运行代和目录复核；分清运行中实测、按 PATH 查找和不可观测。Host 离线、无可用 Worker、目录变化或 shim 背后版本未知都如实说明。查询不执行被查程序、不运行任意 `--version`、不触发下载或登录。普通查询不推断别名或函数；`--compare` 和 `--project` 在同一次采集中仅探测命令类别（文件、函数、别名等）。本机以 `~` 或工作区相对位置区分同名程序，不输出环境值、绝对路径、函数体或凭据。不进入任务队列，Host 关停时中止采集；仅诊断命令的 socket 两端预留 30 秒（当前查询 3 秒、独立采集与退出 25 秒、回包 2 秒）。

**迁移**移除 [CLI](../../../host/src/cli/main.ts)、[服务注册](../../../host/src/daemon/macos-service.ts)、[渠道安装器](../../../scripts/lib/channel-mac-switch.mjs)和[原 Mac 入口](../../../scripts/lib/air-mac.mjs)的旧参数和读写。新装不生成，原件不删除、不再参与运行。[发布备份](../../../scripts/lib/release-host.mjs)允许旧文件缺失，存在仍核对并备份，身份文件仍必需。保留配对、授权、会话和个人资源。

- 升级提示只检查安全可读的旧文件。仅唯一键 PATH 精确匹配系统路径、原渠道默认模板或可核实的 RC.2 nvm 默认模板时免提示；自定义、含证书或不确定时提示核对，不打印内容。由[渠道安装入口](../../../scripts/channel-install.mjs)在核验成功后、原升级脚本在启动成功后提示；直接注册或前台运行只在交互终端成功后提示。LaunchAgent、安装中间步骤和被管道捕获的子命令不提示、不写标记。实际提示后才在 Store 留私有空标记去重，与原件一起纳入[交付保护](../../../host/src/worker/files/reference.ts)，不污染 JSON 输出。
- **私有 CA**：旧 `NODE_EXTRA_CA_CERTS` 在 Worker fork 前注入；现在 Shell 的值可供后续 Node 子进程使用，但不会改变已启动 Worker 的 TLS 信任。升级提示必须说明依赖私有 CA 的模型连接有失效风险，不能承诺改 Shell 配置即可恢复，不能关闭证书校验。

## 三、实施与验收

先在临时 HOME、Store、agentDir、可控登录 Shell、假模型和回环代理下验证真实 SDK，再接启动、诊断、迁移和配套错误提示。普通自定义实例与隔离 LaunchAgent 测试分开。测试夹具固定 Shell、保留 `PI_OFFLINE=1`，不读取实际账户启动文件、凭据或联网服务。

| 验证场景 | 通过标准 |
| --- | --- |
| 同目录启动原生 Pi 与 Air | 比对导出的 PATH、自定义变量、代理、凭据来源、`agent/bin` 同名冲突、`shellPath`、命令前缀和扩展直调。用 `agy` 类函数和同名测试程序证明不恢复函数。真实测试扩展操作本地浏览器页面。 |
| 启动与切换 | 新建、恢复、派生各采集一次；预览、普通命令、`/reload`、[原 Worker 迁移与回切](../../../host/test/workspace-switch.test.mjs)不采集。切目录后 cwd 改变，旧变量保持；重新启动才采集新值。并发项目不串用。 |
| 超时与失败 | 慢启动不挤占 SDK 预算。覆盖提前退出、截断、超限、等待输入、撤权、并发停止、采集中强杀 Worker、后台子进程持管道、查账和重启。不误报成功、重复发送或自动解除未知状态。 |
| 网络与隐私 | 用假 Key、[代理用例](../../../host/test/proxy.test.mjs)分别核对 Worker 继承、全局补缺、用户绕行规则、项目不能设置模型代理、Relay 与额度独立。主动诊断、日志、操作记录和协议帧不泄露值；不承诺过滤用户命令主动打印的内容。 |
| 两种 Mac 架构、前台和常驻、新装与升级 | 无用户 Node、仅 npm、来自不同目录的 Node/npm、显式前缀分别用离线测试包核对实际解释器和写入位置。回归 Homebrew Git、setup、封面工具、旧文件缺失/保留、提示去重、私有 CA 与回退。 |

## 四、2026-12-31 本地验收

- `pnpm verify` 和 `pnpm verify:macos` 完整模式均通过。Host 625 项、生产预览 78 项、真实 Host E2E 65 项通过；包含登录失败未投递、手动重试只投递一次及扩展经登录 PATH 操作本地浏览器。已检查正常动效及[桌面、窄屏场景](../../assets/pwa-scenes/README.md)。
- 通过临时 HOME 的 Bash、zsh、原生 Pi 对照与离线 npm 用例，验证目录钩子、同组助手清理、启动预算和代理隔离。独立代码审查提出的 `cd` 包装函数兼容和同组助手残留问题已修复并通过复核。
- 隔离 LaunchAgent、仓库外安装和双架构离线包均通过。x64 使用 Apple Silicon 上的 Rosetta 验证，非 Intel 真机。未替换日常使用的 Host。升级时仍需核对[旧配置和私有 CA](../../../host/README.md#agent-运行环境与本机诊断)。
