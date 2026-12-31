# W48 · Mac 离线包内置搜索工具

2026-12-31 · 交付记录见[路线图](../../ROADMAP.md#已交付的-pi-能力与宿主接入)。目标是新装 Pi Air 后，即使系统没有 Homebrew、`rg` 或 `fd`，第一次在 Agent 的 Bash 里搜索也能成功。安装和首次搜索不靠联网补工具。只新增这两个程序；外部依赖缺失时借用现有操作结果提示，不做安装助手。

## 为什么在安装时提供

Pi SDK 1.10.0 的原生 TUI 启动时等待 `ensureTool`，Air 的 [Worker](../../../host/src/worker/runtime.ts) 不走这条路径。SDK 的 `grep`、`find` 按需调用它，但 Bash 直接执行用户命令，不会触发准备。沿用 SDK `utils/tools-manager.js` 的 `getToolPath`（先查当前 `agentDir/bin`）和 `utils/shell.js` 的 `getShellEnv`（PATH 中未包含才前置该目录，已包含则保序）。不修改 SDK，不提前调用下载器，也不禁止用户后来删掉工具后 SDK 自己的按需行为。

与 [W52「Agent 运行环境管理与诊断」](20261230-worker-development-environment.md) 分工：只给离线包管理的默认 Air profile 补入口，不改终端 Pi、用户 Shell、PATH、`.npmrc`、Worker 启动、诊断或超时。自定义 `agentDir`、独立 SDK、npm 开发包不写入。用户在项目中运行的 Node、npm、Git 仍来自用户环境；扩展直接 `spawn` 不承诺与 SDK Bash 相同。以 W52 已合入的 `c5bbd37` 为集成基线，保留旧配置迁移提示，不恢复旧 `worker-env.json` 逻辑。`pi-air env` 的 `product` 只说明实际路径归属；随包 `rg`、`fd` 显示为真是预期行为，不为它们改写诊断值。

## 构建和验包

1. 延用 [Host 双架构构建](../../../scripts/lib/channel-build.mjs) 的 `--runtime` 目录，在 `arm64.tar.xz`、`x64.tar.xz` 旁放上游原名的四个 `.tar.gz`。构建控制端预备，构建与安装代码都不请求 latest，不从开发机 PATH、个人 profile 或 Homebrew 复制。仅构建 Host 才要求这些输入，复用已有核心和换渠道不重新取包。保持 `buildMacCore` 的单个 Node 归档路径入参，以 `dirname(runtime)` 为查找起点，按本次架构取两份归档；独立冒烟也按此规则，不依赖 Node 文件名，示例输入使用实际目录（如 `/private/tmp` 而非 macOS 的 `/tmp` 别名）。
2. 按 Node 现有分层，`channel-mac-format.mjs` 集中定义工具版本、包内路径和许可成员；`channel-mac-bundle.mjs` 负责架构映射、上游归档名和 SHA-256，不引入远端依赖。两者已纳入 [Host 输入指纹](../../../scripts/lib/channel-inputs.mjs)。来源为 [ripgrep 15.1.0](https://github.com/BurntSushi/ripgrep/releases/tag/15.1.0) 和 [fd 10.3.0](https://github.com/sharkdp/fd/releases/tag/v10.3.0)；后者沿用锁定 SDK 对 Intel Mac 的选版，两端用相同版本。`arm64` 对应 `aarch64`，`x64` 对应 `x86_64`。已逐份核对官方 Release 资产摘要、解包成员和 Mach-O CPU，实施时把这四个归档的摘要固定在构建代码，文档不另维护一套值。
3. [构建器](../../../scripts/lib/channel-mac-bundle.mjs)自行检查新归档为无路径别名的普通文件；不依赖上层只对 Node 做的检查。复用 [copyArchive](../../../scripts/lib/air-mac.mjs) 的不跟随链接、排他创建私有副本语义，在已打开的描述符上核对源文件身份与类型，先验副本摘要再精确解包，导出并复用 [nativeArch](../../../scripts/lib/channel-mac-deps.mjs) 验证 CPU。不接受链接输入、摘要错误、缺件、非普通成员或错架构。只提取 `<归档名去掉.tar.gz>/` 下的 `rg` 或 `fd` 及各自的许可原文（rg：`COPYING`、`LICENSE-MIT`、`UNLICENSE`；fd：`LICENSE-MIT`、`LICENSE-APACHE`）。在 `app/runtime/search/<工具名>/` 内保存对应程序与许可，不混入 `runtime/bin`。程序 0700、文档 0600；随 [files.json](../../../scripts/lib/channel-mac-format.mjs) 一起校验文件、权限位和摘要，保留确定性打包及隔离属性。分发前核对上游与随附第三方声明，缺失则不放行。
4. 新版核心构建与新版安装源强制要求两套文件及可执行位；不把新必需项用于识别已安装的旧程序或恢复旧入口。保持旧核心原样重封装、`manifest`/数据版本和旧版身份检查。若加安装期模块，加入 `INSTALL_FILES` 和测试夹具，不给远端共用的格式模块引入未分发的静态依赖。[预检](../../../scripts/lib/channel-mac-probe.mjs)仅在验证后用包内绝对路径、隔离 HOME 和最小环境核实版本与可执行性，分别标明 `rg --version`、`fd --version` 失败，不执行已有用户工具。构建和安装预检失败须在停旧服务前退出。更新只接受 Node 的预检替身，安装说明中指出 macOS 可能分别拦截这两个程序，不移除隔离属性或绕过系统审批。

## 让 Pi 找到工具，不替换用户文件

包内二进制跟随 `app` 整体切换。只在 `~/.pi-air/agent/bin/` 创建 `rg → ../../app/runtime/search/rg/rg` 和 `fd → ../../app/runtime/search/fd/fd` 两个相对软链接，不改公开的 `~/.local/bin` 或 `~/.pi-air/bin`。与直接复制到个人目录相比，升级不用判断旧二进制是谁下载的，也不需要更新、备份或删除用户文件。

| 实际情况 | 安装器行为 |
| --- | --- |
| 目录、入口缺失 | 在现有安装锁内逐级核验后按需建目录（0700），只用不覆盖的 `symlink`，创建后重新检查入口及目标。 |
| 已有指向约定目标的本用户链接 | 核验归属、链接文本和真实目标，原样复用。再次升级随 `app` 生效。 |
| 既有普通文件，包括 SDK 以前下载的程序 | 一律保留，不执行、不探测版本、不改权限。仅检查当前用户的执行权限；缺少执行权限时提示核对权限或自行处理后重跑，其他情况下说明保留已有项，不声称已切到随包版本。 |
| 同名目录、其他链接、断链、权限异常或创建时被抢占 | 不跟随、不接管、不删除。只提示受影响工具和检查位置，另一项独立处理。用户自行处理冲突后重跑相同包。 |

复用 [安装目标检查](../../../scripts/lib/channel-mac-target.mjs)的目录、文件及快捷入口校验：从已确认的产品根逐级 `lstat`，同一用户及卷、真实目录、非组或其他人可写；不向目录链接写入。核实包内程序是已验目标的普通可执行文件，链接按原文判断，不把任意 `..` 或中间链接归一化后认领。遇到路径变化或无法确认归属时停止该项写入。原有产品根、身份及安装事务的硬性失败不降级为提示。入口冲突不阻断整个 Host，结果单独说明，不能把有冲突的工具算作已就绪。

### 切换、中断和修复

- [安装入口](../../../scripts/channel-install.mjs)继续负责同包跳过、`--unlink`、确认和结果展示；[切换事务](../../../scripts/lib/channel-mac-switch.mjs)继续负责程序、身份、服务和恢复。预检、取消、未停稳、`swap`、`setup` 可回滚阶段不向个人目录添加链接。原有受管链接在升级失败恢复旧 `app` 后自动指回原程序。
- 正常安装由 `setup` 在注册成功并持久化 `starting` 后、首次 `service start` 前补一次入口，返回各工具的结果。`verify` 只核验服务、透传结果，不重复写入。此时既有事务只向前恢复。
- 同一包中断恢复：`swap`/`setup` 按现有规则恢复旧程序就结束；仅已落位的新装经 `assertRecoveryIdle` 后重走 `setup`。`starting`/`done` 先 `owned`、`verifyApp`、`inspectTarget` 并比对清单。未加载时先 `assertStopped`，通过后补缺再启动；已加载时仅幂等补缺，不再启动。两条分支都把本轮结果交给 `verify`。即使只建了一项或 `done` 未清理，也只报告一次，工具入口与 CLI 快捷入口分别报告。
- 同构建同渠道重复安装时，完整核对已安装程序和安装源后补缺入口，不停服、不换身份、不触碰任务。`--unlink` 仍只处理公开的 `pi-air` 快捷入口。损坏的是 `app` 内真实文件时仍按完整性校验失败处理，不绕开验包修补。此处回滚指现有安装事务恢复；手动换用 W48 之前的旧安装器不会管理新链接，应在随包说明中写清旧版本缺目标的风险，不为旧版引入运行时兼容层。

## 外部依赖只在需要时提示

不捆绑 Git、npm、FFmpeg、FFprobe。保留现有安装结果和 `doctor` 的 Git 检查，不增加启动探测、统一依赖管理、按钮、弹窗、自动安装或新协议。先用缺依赖场景核对现有提示，有明确原因就不再追加。

- **扩展管理**：[本机 CLI](../../../host/src/cli/main.ts) 继续调用 SDK `main`，尊重 `npmCommand`。以隔离 PATH 实测 `install` 的 npm 来源、Git 来源、配置其他包管理器、本地目录四类，沿用 SDK 指出具体命令不可用的错误；不预设 npm 是唯一选择，不把网络、认证、安装脚本失败报成缺 npm。区分命令不存在与 macOS Git 占位程序要求安装开发工具。只验实际安装，不以 SDK 的 `update --extensions` 查询结果推断可用性。
- **Git**：[工作树](../../../host/src/daemon/worktree-git-runner.ts)已有 `worktree_unavailable` 涵盖多种原因。保留错误码和原有核对状态的提醒，补充「请确认项目是 Git 仓库，并检查 Git 和工作树路径」，不直接断言没装 Git。覆盖 [Agent 交接](../../../host/src/daemon/worktree-delegation.ts)、PWA 通用控制错误和[创建、删除错误](../../../pwa/src/components/pwa/worktree-labels.ts)。[工作树选择器](../../../pwa/src/components/pwa/worktree-picker.tsx)当前只记失败与否，[管理目录](../../../pwa/src/lib/pwa/worktree-catalog.ts)只保留空结果；在丢弃错误前识别 `ControlResponseError` 的 `worktree_unavailable`，仅给该项保留分类并在选择器和[工作树管理页](../../../pwa/src/components/pwa/worktree-management.tsx)原位置显示同一排查方向。网络中断、其他错误仍用原提示；保留取消保护、非仓库项目的静默分支预读、身份检查与权限规则。同步中英文，补桌面、窄屏错误态截图，保留未变化的成功态截图。
- **视频**：只在 `publish_file` 交付 MP4 并完成[受控工具发现](../../../host/src/worker/files/poster-tools.ts)时，由[读取器](../../../host/src/worker/files/reader.ts)回传本次检查的可选缺项名，不传路径。区分项目根不可核实、未执行或中止检查与已完成搜索未找到可用命令，不放松可信路径限制。先判 `ffmpeg`，有封面才考虑 `ffprobe`。在[发布工具](../../../host/src/worker/files/publish-tool.ts)通过 [withPublicationPoster](../../../host/src/worker/files/publications.ts) 预算检查后，若明确未找到可用 `ffmpeg` 且最终没有封面，附「未找到可用的 ffmpeg，已省略封面」；若明确未找到可用 `ffprobe` 且最终 `data.poster` 仍在，才附「未找到可用的 ffprobe，已省略时长」。不从缺封面或时长倒推原因，权限拦截、取消、超时、提取失败、预算裁剪不触发缺件提示。只在工具成功文本中追加一条，可在过程组的 [工具详情](../../../pwa/src/components/pwa/tool-reader.tsx) 查看，不改交付卡片或持久化字段，不要求模型转述。播放、下载、历史消息及用户附件不变。

## 实施与验收顺序

1. **核心包**：更新构建器、格式检查、预检和 [构建测试](../../../scripts/test/channel-mac-bundle.test.mjs)。覆盖两种架构、错摘要、错 CPU、缺许可、不可执行、解包后篡改、旧核心原样换渠道；核对工具锁变化只让 Host 重新构建。用同基线同架构对比 ZIP 增量，不以下载归档大小代替。
2. **安装**：扩展[切换测试](../../../scripts/test/channel-mac-switch.test.mjs)和[目标检查](../../../scripts/test/channel-mac-target.test.mjs)。覆盖初装、RC.2 与既有受管程序升级、跨渠道、同包修复、已有 SDK 文件、非目标链接和目录替换；分别在切换前、注册失败、写入 `starting`、首条链接、服务启动、清理前模拟中断和重入。核验旧程序、配对、会话、工作树、用户文件和公开入口均按原规则保留。
3. **真实调用**：以[双架构 Mac 冒烟](../../../scripts/test/channel-mac-smoke.mjs)和[隔离安装](../../../host/test/manual/channel-mac-smoke.mjs)为入口，使用临时 HOME、独立 agentDir、假模型、回环服务和 `PI_OFFLINE=1`，不读真实用户配置。系统无搜索工具时让真实 SDK Bash、`grep`、`find` 在样本上搜到指定结果，拦截联网尝试；有同名命令时覆盖 SDK 默认前置和用户已显式排列 `agent/bin` 两种次序。与 W52 集成复核 `pi-air env`：默认 Bash 候选来自 `agent/bin`，在临时 HOME 下还原 `.pi-air/{app,agent,host}` 布局后验证指向 `app` 的随包入口为 `product: true`（非标准隔离 LaunchAgent 布局只核对实际来源与调用），手册明确区别于误指向产品目录的 Node/npm；扩展默认 PATH 不额外注入入口。将联合验证纳入[登录环境回归测试](../../../host/test/login-environment.test.mjs)：用安装器补齐默认布局下的入口，提供用户同名命令，验证真实 Worker 的 Bash 搜索优先级、扩展候选及用户 Node/npm/Git 来源；另在真包冒烟中检查非标准布局的两个搜索入口。区分原生 Mac 与 Rosetta 验证，不以静态检查替代运行。
4. **提示与交付**：按上节逐项验证提示及反例，检查真实用户可见位置。同轮更新[安装说明](../../../scripts/channel-install.md)、[Host 手册](../../../host/README.md)及[部署输入](../../DEPLOYMENT.md)，按变更面执行脚本测试、Host 测试、PWA 定向验证及 macOS 组合。仅做隔离验证，发布、部署、升级真实 Host 另行授权。

## 2026-12-31 隔离验收记录

- 对照 `d88b8c3`，同一构建编号、同一架构与渠道的完整 ZIP：arm64 Preview 从 78,734,493 增至 81,719,678 字节（+2.85 MiB）；x64 Stable 测试包从 80,084,815 增至 83,278,963 字节（+3.05 MiB）。两者均为临时测试包，不是发行记录。
- Apple 芯片原生及 Rosetta x64 均以包内 Node 和 SDK 验证首次离线 Bash、`grep`、`find`、同名命令顺序，并跑通隔离 LaunchAgent、配对、真实 Worker 工具调用与停服。原生 Intel、浏览器下载后的系统隔离与手动授权待真机验收。
- 在 W52 分支 `35094d9` 的临时副本中组合验证：安装与恢复测试 64 项、arm64 真包冒烟通过；默认目录下 `pi-air env` 的 Bash 首选 `rg`、`fd` 均位于 `~/.pi-air/agent/bin`，`product: true`；扩展和项目 Node、npm、Git 保持用户环境。同步至 `c5bbd37` 后，安装器同时保留 W52 的旧配置提醒和 W48 的入口结果。
- 缺少命令、开发工具占位提示和网络、认证、脚本失败分别验证。视频缺项在原生成功结果和浏览器工具详情中可见；工作树错误态见[截图索引](../../assets/pwa-scenes/README.md)。真实 Host 的文件交付、会话交接和工作树端到端测试通过。
- `c5bbd37` 上的复验：安装与打包相关测试 98 项、Host 定向测试 40 项、工作树浏览器测试 25 项通过。权限用例确认升级和同包重跑只对缺少执行权限的一项给出相应提醒，两份个人文件的内容、权限和文件身份均未变化。默认布局的真实 Worker 诊断只列出命令来源，不执行被查程序。两架构离线包冒烟另外验证了搜索命令的实际调用和同名命令优先级。
