# Pi Deck 协作指南

本文件记录仓库根目录的协作规则、常用验证命令、跨包约束及文档治理约定；PWA 局部规则见 [pwa/AGENTS.md](pwa/AGENTS.md)。

## 工作区与工具链

- **运行环境**：Node 版本固定在 [.node-version](.node-version)（`>=24.20.0 <25`），包管理器锁定 `pnpm@11.20.0`（见 [package.json](package.json)）。依赖版本由根 [pnpm-workspace.yaml](pnpm-workspace.yaml) 统一管理，禁止在子包生成独立锁文件。
- **模块划分**：
  - `packages/protocol/`（`@pi-deck/protocol`）：`outer`（v3）、`control`（v1）、`session`（v2）编解码与预算校验。
  - `relay/`（`@pi-deck/relay`）：认证、发现、透明转发、逐连接 credit 与端点公平调度。
  - `host/`（`@yefengr/pi-deck`）：`pi-deck` CLI、macOS LaunchAgent、私有控制 socket、ACL 与独立 Pi SDK 1.10.0 Worker 监督。
  - `pwa/`（`pwa`）：React/Mantine/Dexie/Serwist 浏览器端控制台与实时会话界面。
  - `scripts/`：本机 macOS 验证、自托管 SSH 部署与 Host npm/GitHub Release 辅助脚本。

## 常用命令（仓库根目录运行）

| 场景 | 命令 |
| --- | --- |
| 安装依赖 | `pnpm install --frozen-lockfile` |
| 协议修改后重建导出 | `pnpm --filter @pi-deck/protocol build` |
| 根级类型/lint/测试/构建 | `pnpm verify` |
| PWA 重新生成界面截图 | `pnpm --filter pwa screenshots:scenes`（也可按[截图索引](docs/assets/pwa-scenes/README.md#重新生成)只运行受影响场景） |
| PWA 生产预览 + 真实 Host E2E | `pnpm --filter pwa test:e2e`（仅真实 Host：`pnpm --filter pwa test:e2e:host`） |
| 日常 PR 的 macOS 定向验证 | `pnpm verify:macos:pr`（需先提交本地改动） |
| 发布前或改动布局/动效/运行时/依赖 | `pnpm verify:macos`（完整 macOS 套件 + 仓库外 Host 安装冒烟） |

- 按 [PR 验证流程](README.md#本地验证)选择 macOS 验证；获准推送后可与 GitHub Actions 并行，合并前必须核对最新 PR head 的本机结果和完整 Verify 均通过。纯 Markdown 文档按该流程豁免业务测试，须核对 `Verify plan` 的范围和链接检查成功且摘要为 `docs`。本机 `pnpm verify:macos:pr` 以 `origin/main` 为基线自动分流，显式全量验证不豁免。
- 所有自动化测试仅使用 loopback 服务与临时 `HOME` / `agentDir` / 假模型替身，不读取真实 `~/.pi/agent` 或 `~/.pi-deck`，不连接生产环境。
- **PWA 截图随改动更新**：每次 PWA 有变更，都用真实界面组件和隔离演示数据重拍并检查受影响的桌面、窄屏场景；新页面或新状态没有截图就补充场景。把实际变化的截图和[索引](docs/assets/pwa-scenes/README.md)随改动放在同一个 PR；如果复拍确认界面没变，在 PR 里注明，不替换无关图片。
- 不自动执行 `git push`、生产部署或 npm 公开上传；发版前须按 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) 核对配套版本、发布顺序和切换窗口。

## 开发原则

- **开发阶段不为旧版本做向后兼容**：按配套版本开发、验收和切换受影响的 Pi Deck 组件，不为新旧版本混跑额外建设能力探针、双协议或降级分支。配套切换仍须保留 Pi 原生会话、配对与授权数据。
- **优先复用 Pi**：开发前先核对项目锁定版本的 Pi SDK 和 Pi TUI。Pi 已实现的功能直接复用，默认沿用 Pi TUI 的命令与行为语义，不在 Deck 重做。Deck 只补远程授权、数据传输、同步和界面适配等必要功能。

## 跨包不变量红线

- **协议契约**：`packages/protocol/` 是线上字段唯一真源，拒绝未知字段；禁止伪造成功或用假数据填补缺口。
- **租约与多 Owner 隔离**：变更或派生 Pi 原生会话文件必须经 Host 租约授权；`unknown` 槽位禁止自动恢复或杀进程；阻塞式操作与队列必须绑定发起 Owner，断线/撤销/超时须安全取消。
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
| [docs/reference/protocol-v3.md](docs/reference/protocol-v3.md) | Protocol v3 / Control v1 / Session v2 线上契约（含 `docs/reference/protocol/fixtures/v2/` 测试夹具） |
| [docs/ROADMAP.md](docs/ROADMAP.md) | 已确认开发事项的唯一项目级状态（`待开始`、`进行中`、`阻塞`、`已完成`、`已取消`） |
| [docs/BACKLOG.md](docs/BACKLOG.md) | 尚未确认排期的候选事项（不维护进行中状态） |
| `docs/plans/active/` | 进行中事项的详细实施方案（命名 `YYYYMMDD-<主题>.md`，不独立维护项目级状态） |
| [host/README.md](host/README.md) / [pwa/README.md](pwa/README.md) | 与消费包共址的包级使用与运行说明 |

### 全局参考例外说明

- **不创建空文档与空目录**：`docs/CONTEXT.md`、`docs/plans/completed/`、`docs/adr/`、`docs/prototypes/` 在实际产生内容时再建。
- **设计文档与实现守卫**：[docs/DESIGN.md](docs/DESIGN.md) 迁自 Pi Reach，PWA 叠层与主题守卫以 `pwa/src/app/pwa-theme.css` 与 `pwa/src/test/fixtures/design-layers.json` 校验。
- **测试强依赖路径**：`docs/reference/protocol/fixtures/v2/` 被协议与 PWA 单测直接读取，调整前必须同步迁移测试引用。
- **临时任务记录**：`.task-context.md`（若按需使用）仅用于跨会话恢复复杂任务，不属于长期文档，不提交、不纳入路线图或方案归档体系。
