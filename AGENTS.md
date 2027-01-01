# Pi Air 协作指南

本文件记录仓库根目录的协作规则、常用验证命令、跨包约束及文档治理约定；PWA 局部规则见 [pwa/AGENTS.md](pwa/AGENTS.md)。

## 工作区与工具链

- **运行环境**：Node 版本固定在 [.node-version](.node-version)（`>=24.20.0 <25`），包管理器锁定 `pnpm@11.20.0`（见 [package.json](package.json)）。依赖版本由根 [pnpm-workspace.yaml](pnpm-workspace.yaml) 统一管理，禁止在子包生成独立锁文件。
- **模块划分**：
  - `packages/protocol/`（`@pi-air/protocol`）：`outer`（v5）、`control`（v3）、`session`（v3）编解码与预算校验。
  - `relay/`（`@pi-air/relay`）：认证、发现、透明转发、逐连接 credit 与端点公平调度。
  - `host/`（`@yefengr/pi-air`）：`pi-air` CLI、macOS LaunchAgent、私有控制 socket、ACL 与独立 Pi SDK 1.10.0 Worker 监督。
  - `pwa/`（`pwa`）：React/Mantine/Dexie/Serwist 浏览器端控制台与实时会话界面。
  - `scripts/`：本机 macOS 验证、自托管 SSH 部署与 Host npm/GitHub Release 辅助脚本。

## 常用命令（仓库根目录运行）

| 场景 | 命令 |
| --- | --- |
| 安装依赖 | `pnpm install --frozen-lockfile` |
| 协议修改后重建导出 | `pnpm --filter @pi-air/protocol build` |
| 根级类型/lint/测试/构建 | `pnpm verify` |
| PWA 重新生成界面截图 | `pnpm --filter pwa screenshots:scenes`（也可按[截图索引](docs/assets/pwa-scenes/README.md#重新生成)只运行受影响场景） |
| PWA 生产预览 + 真实 Host E2E | `pnpm --filter pwa test:e2e`（仅真实 Host：`pnpm --filter pwa test:e2e:host`） |
| 可选的 macOS 定向组合 | `pnpm verify:macos:pr`（需先提交本地改动） |
| 开发期高风险改动或影响不明 | `pnpm verify:macos`；同时为 Preview 取证时可按[渠道发布与回执](docs/DEPLOYMENT.md#渠道发布与回执)用 `verify --full-macos` 一次完成 |
| 原仓提交并合并，不部署 | 同仓 PR，核对最新基线、验证结果及 head 后 squash 合并 |
| 渠道预演与开发期验证 | `pnpm release:plan`、`pnpm release:channel verify`，见[预演说明](docs/DEPLOYMENT.md#多版本发布预演) |
| 已授权 GitHub 分发及站点上线 | 合入后按[渠道发布与回执](docs/DEPLOYMENT.md#渠道发布与回执)执行 `pnpm release:channel publish`，再独立查询 `receipt` |

- 本机按[改动范围](README.md#本地验证)运行直接相关的验证，普通 PR 不强制 macOS 组合；macOS 专属行为须实测，协议、权限、会话一致性、持久化、关键运行时、依赖等风险在开发阶段验证，不以 Fast 代替。获准推送后可与 GitHub Actions 并行，合并前核对最新 PR head、本机结果、当前基线及 `Verify required` 成功。纯 Markdown 文档须确认 `Verify plan` 成功、摘要为 `docs` 且链接检查通过，才豁免业务作业。`pnpm verify:macos:pr` 从 `origin/main` 的共同祖先检查整个分支，显式全量验证不豁免。
- 所有自动化测试仅使用 loopback 服务与临时 `HOME` / `agentDir` / 假模型替身，不读取真实 `~/.pi-air`、终端 Pi 或旧 Pi Deck 配置，不连接生产环境。
- **PWA 截图随改动更新**：每次 PWA 有变更，都用真实界面组件和隔离演示数据重拍并检查受影响的桌面、窄屏场景；新页面或新状态没有截图就补充场景。把实际变化的截图和[索引](docs/assets/pwa-scenes/README.md)随改动放在同一个 PR；如果复拍确认界面没变，在 PR 里注明，不替换无关图片。
- 提交、push、创建 PR、合并、部署及 npm 上传须明确授权；一次授权包含的环节连续完成，不逐步重复询问。仅授权开发不表示允许发布，仅授权 PWA 不顺带更新 Host／Relay。即使仅合并或仅预发，正式 Host 升版合入 `main` 前也须确认 npm 发布授权。渠道产品发版不改四包版本，不需要也不包含 npm 发布授权。A0（#124，`e66f861`）已关闭当前原仓的自动发包、finalize 和补建；只有未来 `yefengr/pi-air` 的 `main` 且 `vars.PI_AIR_HOST_PUBLISH_ENABLED == 'true'` 才可运行这些流程。开启前须获授权人工首发并核对 Trusted Publishing；其它发布门禁保持不变。合并前绑定已核对的 PR head，构建绑定实际合入 SHA；发布前按 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) 核对配套版本、目标、审批和切换窗口。范围扩大、迁移、任务可能中断或必要验证失败时停下说明，不绕过平台审批。
- “提交并合并”不部署也不公开分发。原仓 `yefengr/pi-deck` 不用限定未来仓名的单版本脚本（`pnpm merge`、`pnpm release` 及其 Fast、Standard 变体），不放宽仓库检查。普通业务按[精确路径表](scripts/lib/verify-ordinary.mjs)走 Quick + 本机专项，核对 `Verify plan` 内 `Run quick checks` 和 `Verify required` 同轮成功；高风险、影响不明或削弱测试覆盖走 Full，同轮八项成功。命中普通路径但实际高风险时，对同一 head 重跑全部作业并在 PR 记录升级与本机验收，不靠分支名豁免。
- Verify 只在 PR 和手动操作时运行，合入后不自动重跑。`main` 必须通过来自 GitHub Actions 的 `Verify required`，保持最新基线且无绕过身份；[门禁验收与切换记录](docs/plans/completed/20261218-release-simplification.md#四真实门禁验收记录)已归档。修改这些规则时须核对实际生效配置，不以文档约定代替 GitHub 限制；不影响独立的 Host npm 工作流。

### 多版本渠道

- 普通发布默认 Preview（Fast）；当前原仓只允许 Preview 的 `air-v*` Pre-release。未来同仓改名后，Stable 只从用户指定且试用满意的当前最多 5 个成功 Preview [精确晋升](docs/DEPLOYMENT.md#正式版精确晋升)，不重建或追跑历史全量验证；改号先确认。成功后发布方不撤回，保留用户回退和未成功事务恢复。产品版本、组件构建号、协议版本独立，兼容性看协议，不实现旧帧兼容层。
- GitHub 按单个 PR 检查，本机渠道取证按上次成功 Preview 至候选树累计判定。逐个核对专项、人工升级和最终组合；需人工升级时 `verify --full-macos` 并在 `publish` 断言 `--require-full-macos`。末次 docs 且累计有待发布输入时，另需获准的当前 main 手动完整验证，无变化不空发。
- 站点自 RC.3 起已接管，增量发布不传 `--initialize`，保留 RC.2 Relay 和迁移资源。分别核对生产部署和 GitHub Tag、Release、附件公开授权。只由可信 Mac 控制端在独立终端执行，网站不存 ZIP。GitHub 已公开不等于上线，必须核对独立回执；中断时先对账，不删除历史资产或倒退编号。
- 发布不等待各台 Host 停机。用户自行择时在 Mac 独立终端或双击安装器升级；不要从受管会话中替换自身 Host，也不要用临时脚本绕过在途任务保护。

## 开发原则

- **开发阶段不为旧版本做向后兼容**：按配套版本开发、验收和切换受影响的 Pi Air 组件，不为新旧版本混跑额外建设能力探针、双协议或降级分支。同一套 Pi Air 配套切换仍须保留原生会话、配对与授权数据，不导入旧 Pi Deck 或终端 Pi 数据。
- **优先复用 Pi**：开发前先核对项目锁定版本的 Pi SDK 和 Pi TUI。Pi 已实现的功能直接复用，默认沿用 Pi TUI 的命令与行为语义，不在 Air 重做。Air 只补远程授权、数据传输、同步和界面适配等必要功能。本机扩展 CLI 复用锁定 SDK，只管理 Air 个人资源；默认 `~/.pi-air/` 下 `host/`、`agent/`、`worktrees/` 同级，`PI_AIR_HOME` 指产品根，独立测试显式覆盖 Store 与 agent 时须成对。

## 跨包不变量红线

- **协议契约**：`packages/protocol/` 是线上字段唯一真源，拒绝未知字段；禁止伪造成功或用假数据填补缺口。
- **租约与执行归属**：变更或派生 Pi 原生会话文件必须经 Host 租约授权；`unknown` 槽位禁止自动恢复或杀进程。已配对且未撤销的终端在同一授权会话内平等操作。撤权阻止新准入，已获准的单次交接可完成；Host 已接收的会话工作和等待队列受项目、槽位、运行代、会话租约和显式停止约束，不因来源端断线或撤权取消。Host 重启恢复与设备授权无关。私有交互、未交付传输与定向结果仍绑定发起 Owner 和通道，失效时安全取消或阻断输出。
- **安全与隐私**：对外错误与展示文本禁止泄露宿主机绝对路径、凭据、私钥或未脱敏系统错误；唯一的远程凭据管理例外是已配对、未撤销的 Owner 在已授权项目内通过 `provider_manage` 提交新 API Key 或发起 Pi Codex 设备码授权。授权绑定发起 Owner 与通道，禁止回传已保存的凭据。通用 `/login`、`/logout`、`/trust` 和远程新增项目目录授权仍禁止。

## 文档治理与权威来源

本项目采用默认项目文档治理方案，每类当前事实与事项状态仅保留一个权威来源：

| 路径 | 职责（唯一权威来源） |
| --- | --- |
| [README.md](README.md) | 项目入口、本地运行/验证/安装概览与文档导航 |
| [AGENTS.md](AGENTS.md) / [pwa/AGENTS.md](pwa/AGENTS.md) | 根级与 PWA 局部协作规则、验证门禁与文档规范例外 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 系统架构、模块边界、数据流与安全模型 |
| [docs/DESIGN.md](docs/DESIGN.md) | PWA 视觉 token、组件样式、动效与交互规则（迁自 Pi Reach，实现以 `pwa/src/app/pwa-theme.css` 与 `pwa/src/test/fixtures/design-layers.json` 校验对齐） |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | 容器验收、自托管部署、审批演练、npm 发版与回滚事实 |
| [docs/reference/protocol-v3.md](docs/reference/protocol-v3.md) | Outer v5 / Control v3 / Session v3 线上契约（保留原文档路径）（含 `docs/reference/protocol/fixtures/v2/` 测试夹具） |
| [docs/ROADMAP.md](docs/ROADMAP.md) | 已确认开发事项的唯一项目级状态（`待开始`、`进行中`、`阻塞`、`已完成`、`已取消`） |
| [docs/BACKLOG.md](docs/BACKLOG.md) | 尚未确认排期的候选事项（不维护进行中状态） |
| `docs/plans/active/` | 进行中事项的详细实施方案（命名 `YYYYMMDD-<主题>.md`，不独立维护项目级状态） |
| [host/README.md](host/README.md) 与 [host/docs/](host/docs/) | 随 Host 安装的中文操作手册。用户可感知的 Pi Air 功能或操作变化须同步更新对应章节和入口；只写 Air 特有行为及差异，原生能力查 Pi 自带文档。手册链接须在安装包内可用。 |
| [pwa/README.md](pwa/README.md) | PWA 包级使用与运行说明 |

### 全局参考例外说明

- **不创建空文档与空目录**：`docs/CONTEXT.md`、`docs/plans/completed/`、`docs/adr/`、`docs/prototypes/` 在实际产生内容时再建。
- **设计文档与实现守卫**：[docs/DESIGN.md](docs/DESIGN.md) 迁自 Pi Reach，PWA 叠层与主题守卫以 `pwa/src/app/pwa-theme.css` 与 `pwa/src/test/fixtures/design-layers.json` 校验。
- **测试强依赖路径**：`docs/reference/protocol/fixtures/v2/` 被协议与 PWA 单测直接读取，调整前必须同步迁移测试引用。
- **临时任务记录**：`.task-context.md`（若按需使用）仅用于跨会话恢复复杂任务，不属于长期文档，不提交、不纳入路线图或方案归档体系。
