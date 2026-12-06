# 新会话输入框顶托盘与同构工具栏方案

> **适用阶段**：PR #11 合并后单开独立任务分阶段执行。
>
> **目标范围**：重构 PWA「开始新会话」页面的目标选择位置与输入栏形态（复用正式会话 `MessageComposer` 同构工具栏与叠层顶托盘），并在 Control v1 与 Host 侧新增单一冷路径只读配置查询；**不修改 Relay、外层协议、Session v2 协议或 `start_slot` 契约，不保留旧 Host 兼容分支**。
>
> **视觉评审效果稿**：[`docs/prototypes/20261205-new-session-composer-tray/page.html`](../../prototypes/20261205-new-session-composer-tray/page.html)（含桌面/390px 移动及浅色/深色关键场景截图）。

---

## 1. 背景、痛点与已确认核心路线

当前新会话页（[`new-session-workspace.tsx`](../../../pwa/src/components/pwa/new-session-workspace.tsx)）存在三处体验与结构痛点：

1. **视线与动线割裂**：目标胶囊 `电脑 · 项目` 悬浮在屏幕正中，首条消息输入框（`LaunchComposer`）沉在底端，输入前需抬头核对、切目标需回到中部。
2. **单菜单硬塞二级分组**：所有电脑与项目挤在同一个 `Menu` 下拉里，难以兼顾组头、离线态、缩进与翻页节奏。
3. **发首条消息前缺少常用输入能力**：用户希望在发第一条消息前就能选择附件（`+`）、调用项目 Skill / Prompt 模板（`/`）并预设 `模型 · 思考`，同时进入正式会话后输入框无高度跳变。

### 已确认核心架构路线

- **路线**：`Control v1 只读本地配置（单一冷路径） + 点发送再拉起 Worker`。
- **架构红线与明确取舍**：
  - 打开新会话页、切换电脑或项目时**绝不提前启动 Worker、不创建槽位、不落盘空 `.jsonl` 会话文件、不拉起 MCP**；
  - **不改动 Relay、外层协议、Session v2 协议及 `start_slot` 契约**（继续沿用 Relay 25s 底层 WS `ping`/`pong` 保活）；
  - **只保留单一冷路径**：不向已有存活 Worker 发 IPC 探测；冷路径请求期**零写盘、零子进程、零联网、不装包、不执行第三方扩展**，也不污染 Daemon 的 `process.env`、`cwd` 或全局代理；
  - **不做旧 Host 降级兼容**：按 [`docs/DEPLOYMENT.md`](../../DEPLOYMENT.md) 先例由 Host 与 PWA 配套发布、引导已安装 PWA 刷新与配套回滚；
  - **明确语义取舍**：首条消息前手动修改模型/思考后，在握手阶段复用现有 Session v2 `model_set`（保持现有 `persist: true` 默认持久化语义）与 `thinking_set`（仅改当前会话、不改全局默认）；不新增 Session v2 会话作用域或跨端并发出队校验协议；冷路径不拦截同名扩展命令遮蔽（进入正式会话后按 SDK 既定优先级派发）。

```mermaid
flowchart LR
  A["新会话阶段（同构 MessageComposer）"] --> B["顶托盘：电脑 ∨ ｜ 项目 ∨"]
  B -->|"切换目标：Control v1 只读拉取本地模型与静态命令"| A
  A -->|"点发送（文字或附件）：start_slot → 握手 → 核对 model/thinking → 原子迁移附件/发消息"| C["正式会话阶段（同构 MessageComposer）"]
  C -->|"运行中存在排队消息"| D["同一位置升起：排队消息抽屉"]
```

---

## 2. 视觉与交互规格

### 2.1 整体布局与同构输入卡

> **已确认布局口径（方案 A）**：桌面与移动端的新会话输入框（含顶托盘）**均固定在页面底端**；发首条消息进入正式会话后，顶托盘退场让位给排队抽屉，输入框本体保持**同一底边位置与卡片几何尺寸的零跳变**（注：新会话 footer 为 `relative`，正式会话 footer 为 `absolute`，验收时以两者统一底边与卡片尺寸为准，并将正文/附件/提示行的正常收起与换页跳变区分验证）。

| 区域 | 改前 | 改后 |
| --- | --- | --- |
| 主区空态（有在线电脑） | `BrandMark` + `开始新会话` + 居中灰色目标胶囊 + 异常文案 | 仅保留 `BrandMark` + `开始新会话`（极简留白）；项目加载/错误/无项目状态由顶托盘承接 |
| 主区空态（无在线电脑） | `BrandMark` + `没有在线的电脑` + 说明 + `管理电脑` | **保持不变**；隐藏底部顶托盘，输入卡保持同构两行但整体只读禁用 |
| 输入框上沿顶托盘 | 无 | 复用排队抽屉的卡片背后 `panel` 托盘，水平排列双触发器：`[💻 电脑 ∨]` 与 `[📁 项目 ∨]` |
| 输入框卡片本体 | 单行 `LaunchComposer`（无 `+`、`/`、模型） | **复用 `MessageComposer` 同款两行结构**：顶部附件预览行（复用现有 `72px` 方块）+ 文本输入区 + 底部操作行（左 `+`、`/`；右 `模型 · 思考 ∨` + 发送按钮） |

### 2.2 顶托盘几何与视觉 Token

直接复用现有 Token，**不新增颜色、阴影或圆角档位**：

- **容器**：沿用 [`queued-messages.css`](../../../pwa/src/app/queued-messages.css) 的卡片后托盘规范：
  - 外包 `.pwa-composer-grow` 高度过渡容器，插槽在 `MessageComposer` 中泛化为 `topTray?: ReactNode`（新会话传 `<TargetSelectionTray />`，正式会话传 `<QueuedMessagesPanel />`，天然互斥）；
  - 内层面板：`background: var(--pwa-panel)`、`border: var(--pwa-hairline) solid var(--pwa-edge)`、`border-radius: var(--pwa-radius-xl)`；
  - 左右内缩 `8px`，下沿 `margin-bottom: calc(-1 * var(--pwa-radius-composer))`、`padding-bottom: var(--pwa-radius-composer)`，压在 `.pwa-composer-card`（`z-index: 1`）背后，不干扰输入框聚焦蓝框。
- **内部双触发器**：
  - 单行水平 `flex`，最小内容高 `var(--pwa-hit-target)`（`44px`），左右内边距 `var(--pwa-space-xs)`（`8px`），间距 `var(--pwa-space-2xs)`（`4px`）；
  - 按钮含 `16px` 图标（`Computer` / `Folder`）+ 单行省略文案 + `14px` 下箭头（`ChevronDown`），悬停 `var(--pwa-hover)`、展开 `var(--pwa-tonal-active)`、圆角 `var(--pwa-radius-md)`；
  - **宽窄分配（重点保 390px 移动屏）**：电脑触发器 `flex: 0 1 auto; max-width: 45%`，项目触发器 `flex: 1 1 0; min-width: 0`（单行省略，桌面提供 `title` 完整名）；即使仅 1 台已配对电脑也保持双触发器结构不跳变。

### 2.3 五浮层互斥、锚点与单一草稿迁移

在 `MessageComposer` 与顶托盘间统一收口**单一打开状态**（电脑、项目、`+` 附件、`/` 斜杠命令、`模型 · 思考` 五层互斥；切换目标时作废过期的菜单退出动画回调；Esc 关闭并回焦实际触发按钮）：

1. **电脑下拉（`Computer`）**：向上展开扁平列表展示全部已配对电脑；在线可选（当前项右侧 `--pwa-accent` 对勾），离线置灰禁用并右侧标「离线」。
   - 切电脑时同步取消进行中的 `launchAttempt`（含未提交的附件批次）；
   - 若目标电脑已有项目：自动选上次记忆项目或首个项目；
   - 若目标电脑项目加载中/出错/无项目：显式锁定 `{ deviceId, projectId: null }`，项目触发器展示对应状态，发送按钮禁用且**绝不跨电脑自动回退**（须严格区分“尚未选择电脑时的初始自动选择”与“用户已显式选定电脑 B 但 B 无项目”）。
2. **项目下拉（`Folder`）**：向上展开仅当前电脑的扁平项目列表（无组头和二级缩进）；支持 `loading`、`error`、0 项目文案及「加载更多项目」（`closeMenuOnClick={false}`），短屏按视口剩余高度内部滚动。
3. **`+` 附件菜单**：沿用现有 `ComposerAttachmentMenu`，紧贴 `+` 按钮向上弹出（选择文件 / 拍照）；新会话页使用**独立的轻量冷草稿附件状态**（仅存本地 `File`、本地预览 URL 与协议固定大小/数量校验，**不伪造会话 scope 或上传能力**），复用 `ComposerAttachmentTiles`（`72px` 方块）展示与移除。
4. **`/` 斜杠命令菜单**：测量真实顶托盘上沿并锚在**顶托盘上沿外侧左对齐**（移动端铺满卡宽），点击 `/` 或输入 `/` 展开并过滤；**新会话传 `hideBuiltins` 隐藏 `/new` 与 `/compact`**，并区分「加载中 / 加载失败（可重试）/ 空列表 / 截断提示」；选中后填入草稿。
5. **`模型 · 思考` 菜单**：测量真实顶托盘上沿并锚在**顶托盘上沿外侧右对齐**（移动端铺满卡宽，触发按钮隐藏次级思考文案仅留模型名）；支持模型列表「加载更多 / 重试 / 游标失效重读首页」；冷路径未确认思考档位时显式传 `null`（不传 `undefined` 触发全档位回退）；切换模型后按该模型自带的 `available_thinking_levels` 立即校验/裁剪已有思考覆盖。
6. **新会话单一共享草稿与存量旧稿取回**：
   - 新会话页的文字与冷草稿附件统一使用**单一新会话草稿键**（不再按 `[deviceId, "new", projectId]` 分桶），切换电脑或项目时天然保留草稿文字与待发本地附件，仅重置 `launchOverrides`（模型/思考覆盖）并重新拉取目标目录；
   - **存量旧草稿取回规则**：首次进入新会话且共享草稿为空时，扫描本地 `draft-storage` 中旧 `[deviceId, "new", projectId]` 非空条目——若**仅有 1 份**则自动迁入共享草稿键并清除旧键；若存在**多份**则绝不静默合并或任选其一，当用户选中对应 `(deviceId, projectId)` 且当前共享草稿为空时按目标载入并在共享草稿元数据中持久化记录 `sourceLegacyKey`，待发送或清空后同步删除该来源旧键，避免切目标或重载后旧稿重复出现。

---

## 3. 协议与 Host 侧设计（Control v1 单一冷路径）

### 3.1 Protocol v3 / Control v1 扩展与真实字节预算

在 [`packages/protocol/src/control/schema.ts`](../../../packages/protocol/src/control/schema.ts) 保持 `control_version: 1`、**不修改 Session v2 原 schema 与 `start_slot` 契约**。为 Control v1 单独定义收紧字段长度上限的投影 schema（`LaunchWireModel` 附带逐模型 `available_thinking_levels` 与该模型基准思考值；`LaunchWireCommand` 限定安全长度），新增 3 个只读控制请求：

| 请求类型 | 额外入参 | 成功 `result` | 真实帧预算与分页策略 |
| --- | --- | --- | --- |
| `inspect_project_launch` | `project_id` | `{ default_model?: LaunchWireModel, thinking_level?: ThinkingLevel, has_commands: boolean }` | 选定有效 `(deviceId, projectId)` 后立即拉取；默认模型无法安全判定时省略，前端不猜测 |
| `list_project_models` | `project_id`, `cursor?` | `{ items: LaunchWireModel[], next_cursor?: string }` | **按真实编码后的完整 `relayToOwner` 帧字节预算（< 64 KiB，预留信封、`delivery_id` 与 Base64 膨胀）动态装页**；绝不截断模型 `provider`/`id` 身份，单条超限则跳过并记错/报错 |
| `list_project_commands` | `project_id` | `{ commands: LaunchWireCommand[], truncated: boolean }` | 同上按真实完整 `relayToOwner` 帧字节预算动态截断，超出字节或 256 条上限均置 `truncated: true` |

> **代次校验**：PWA 复用既有 `ControlClient` 发起上述请求，缓存与回包必须同时核对 `(deviceId, controlRuntimeId, projectId, selectionSeq)`；设备离线、撤销、重连换代或迟到分页回包一律丢弃。

### 3.2 Host 单一冷路径安全与只读边界

在 [`host/src/daemon/control.ts`](../../../host/src/daemon/control.ts) 注册 3 个只读路由，新增隔离只读模块 `host/src/daemon/project-launch-inspect.ts`，严格守住以下 4 条底线：

1. **SDK 1.7.0 纯内存只读装配（零写盘、零副作用）**：
   - **禁止**在冷路径调用 `SettingsManager.create()`、磁盘 `AuthStorage`、磁盘 `FileModelsStore` 或 `createAgentSessionServices()`；**禁止**修改 Daemon 的 `process.env`、`cwd` 或全局代理；**不依赖** SDK `dist/core` 私有深导入；
   - 设置层用 `SettingsManager.fromStorage()` 注入受限内存只读数据；
   - 模型层使用公开 `ModelRuntime` 时，设 `modelsPath: null` 且 `refreshOnCreate: false`，同时注入**内存只读 `credentials`**（仅按 `auth.json` 与 `workerEnvironment` 快照做凭据存在性判断，跳过 `!` 命令型凭据、不刷新 OAuth）与**内存只读 `modelsStore`**（不走磁盘 `FileModelsStore`）；自定义 `models.json` 由 Host 侧受控读取函数（`O_NOFOLLOW` + 大小上限校验）读入内存快照后再在内存态合并/注入，绝不将未校验路径直接交给 SDK 读盘；
   - 静态凭据筛选与可用模型解析显式分离（不直接把关闭刷新后的 `getAvailableSnapshot()` 当成已确认可用列表）；默认模型推导按锁定 SDK 1.7.0 用夹具对照，对依赖命令型凭据、远端目录刷新或扩展注册 Provider 的场景显式返回省略（未确认），逐模型附带 `available_thinking_levels`。
2. **目录授权核对与防逃逸读取（请求期零子进程）**：
   - **APFS 重启 `dev` 漂移与动态绑定维护**：Host Daemon 启动阶段对已登记项目按既有授权规则完成一次挂载核对，建立内存态已确认项目根 `(canonicalPath, dev, ino)` 绑定表，并在运行期响应 `project add` / `project remove` / `project rebind` 时**同步维护该绑定表**；**单次 Control 冷查询请求期绝不调用会执行 `df`/`diskutil`/`plutil` 的 `filesystem-identity.ts` 完整探测**，只用纯 `fstat`/`lstat` 核对当前目录 `(dev, ino)` 与绑定表一致（未确认或 `ino`/路径变更一律拒绝返回 `project_unavailable`）；
   - **锚定已核验目录防 TOCTOU 竞态 + 扫完复核**：所有下级目录与文件读取均须锚定已核验的父目录句柄/身份逐级进入（拒绝任何中间或末级符号链接，打开目录与受限大小普通文件后用 `fstat` 核验与遍历项同 `dev/ino` 且位于授权边界内，不重新按完整字符串路径盲目二次解析）；静态扫描对齐 SDK 静态发现目录（`~/.pi/agent/`、`~/.agents/`、`<project>/.pi/`、`<project>/.agents/`、禁用规则与 `enableSkillCommands`），限定扫描深度、总文件数与并发数，永不返回本机路径、正文或原始诊断；**异步扫描完成后、写入缓存和返回前再次核对项目仍获授权且绑定未变**，失效则丢弃结果；
   - 读取 `auth.json` 沿用 [`environment.ts`](../../../host/src/daemon/environment.ts) 的所有者、`0600`、单硬链接与不跟随末级符号链接约束。
3. **明确能力边界**：冷路径不加载执行第三方扩展，因此仅限扩展运行期动态注册的 `/` 扩展命令与自定义 Provider 在进入正式会话握手后补齐。
4. **缓存与防雪崩**：按 `project_id` 维护短 TTL 内存缓存（如 30s）与并发去重 `inflight` Map，3 个请求共享快照，命中缓存返回前同样执行目录授权核对。

---

## 4. 首条消息发送与交接流水线

扩展 [`pwa-app.tsx`](../../../pwa/src/components/pwa/pwa-app.tsx) 现有的 `launchAttempt` 单次消费机制，明确锁门禁、原子移交、回执校验与取消边界：

1. **发送门禁与冻结**：`canLaunchTarget === true` 且 `!busy` 且（`draft.trim().length > 0` **或** 冷草稿附件数 > 0）。冻结 `text`、冷草稿 `File[]` 快照、`draftVersion` 与用户看到的期望配置 `expectedModel` + 手动覆盖 `launchOverrides?: { model?: LaunchWireModel; thinkingLevel?: ThinkingLevel }`，调用现有 `launcher.start(deviceId, projectId)`（`start_slot`）。
2. **等待期间锁门禁**：从 `start_slot` 开始到整批交接进入投递账本（或失败退出）期间，目标正式会话输入框保持 `launchPending` 禁用态，同时挡住普通发送、新增附件、**以及附件逐件移除/重试**（避免 `remove()` 用剩余附件提前触发二次提交）。
3. **等待会话与附件能力确认**：
   - 等待 `session_ready`、`sendReady` 且 `deviceId / slot_id / session_id / runtime_instance_id` 全匹配；
   - 若冻结批次包含附件，**同时等待正式会话的 `attachment_capabilities` 确认为 `supported`**（`checking` 期间继续等待；若不支持或超时则中止自动发送，报错并**保留新会话冷草稿中的完整文字与原件，绝不拆散或降级发纯文本**）。
4. **前置模型/思考生效与回执核对（单端顺序保证）**：
   - 仅当用户在新会话显式修改过模型或思考级别时执行；先等待当前通道完成 `ping(model_thinking_levels: 1)` 能力探针，再按分支校验实际 `action_ok` / `models_list` 回执（不以 `sendCommandAction()` 的传输布尔值为准；本方案保证单端交接顺序一致，不修改 Session v2 协议拦截跨端并发改模型）：
     - **改了模型**（可选同时改了思考）：发送带 `model_thinking_levels: 1` 的 `model_set`，核对回执 `action_ok.model` 与预期一致；若同时改了思考级别，再发 `thinking_set` 并核对最终回执 `thinking_level === 预期`；
     - **仅改了思考级别（未改模型）**：先在同一通道发 `list_models(model_thinking_levels: 1)`，确认 `models_list.current` 等于用户在新会话看到的 `expectedModel`（若冷快照与实际启动模型不一致或无法确认，则中止自动发送），确认一致后再发 `thinking_set` 并核对 `action_ok.thinking_level === 预期`；
   - 任一步失败、超时、回执缺失或不匹配，均立即中止自动发送、提示错误，并保留完整文字与附件原件。
5. **整批原子移交与账本接管后清源**：
   - 先钉住目标 `scope` 与租约、确认目标正式会话附件草稿为空；
   - 有附件时一次性整批预检并导入全部冻结 `File[]` 到正式会话 `attachmentComposer`（绕过会吞错的 UI 包装，显式检查每项导入结果），同步写入正式会话 `draftKey`，调用 `attachmentComposer.start(text, ...)` 并等待其异步上传完成触发 **`onReady → submitMessage` 返回 `handled`（确认进入投递账本）后，才清空新会话冷草稿**；在 `handled` 之前若任一步失败或取消，撤回本次导入到正式会话的附件与正文，完整保留新会话冷草稿原件供整批重试；
   - 无附件时迁入文字到正式会话 `draftKey` 并调用 `submitPlainMessage(text, sessionDraftKey)`，确认 `handled` 后清空新会话草稿。
6. **取消边界**：提交进入投递账本前触发 `cancelLaunch()` 时，同步取消尚未提交的附件上传批次并保留冷草稿完整原件；一旦已交给投递账本则只查状态、不重复提交。

---

## 5. 状态与边界矩阵

| 场景 | 主区空态 | 顶托盘 | `+` 附件 | `/` 命令 | `模型 · 思考 ∨` | 发送 |
| --- | --- | --- | --- | --- | --- | --- |
| 未配对（`devices = 0`） | `UnpairedWorkspace` | 不渲染 | — | — | — | 不渲染 |
| 已配对，无在线电脑 | `没有在线的电脑` + `管理电脑` | 隐藏 | 禁用 | 禁用 | 禁用（`—`） | 禁用 |
| 有在线电脑，项目加载中 | `BrandMark` + `开始新会话` | 显示（项目加载中） | 禁用 | 禁用 | 加载占位（禁用） | 禁用 |
| 有在线电脑，加载失败 / 0 项目 | `BrandMark` + `开始新会话` | 显示（错误 / 无可用项目） | 禁用 | 禁用 | 禁用（`—`） | 禁用 |
| 正常选定目标，元数据加载中 | `BrandMark` + `开始新会话` | 显示 | **可选** | 点开加载中 | `读取模型…` | 有内容可发（走默认） |
| 正常选定目标，已就绪 | `BrandMark` + `开始新会话` | 显示 | 可选 | 可展开（含失败/空/截断态） | 显示默认/已选（未确认则占位） | 有文字或附件可发 |
| 正在启动 / 上传（`busy`） | 保持 | 显示但双触发器禁用 | 禁用 | 禁用 | 禁用 | 显示进行中禁用 |
| 离线会话恢复（`recoveryComposer`） | 历史消息 | 不渲染（不混用） | — | — | — | 保持现有恢复条 |

---

## 6. 代码改动清单与分期 PR 规划

### PR 1（纯 PWA：顶托盘 + 同构输入卡 + 冷草稿附件原子移交 + 守卫与 E2E 同步）
- [`pwa/src/components/pwa/new-session-workspace.tsx`](../../../pwa/src/components/pwa/new-session-workspace.tsx)：移除旧 `ProjectTargetMenu`，新增 `TargetSelectionTray` 与纯目标解析函数；
- [`pwa/src/components/pwa/message-composer.tsx`](../../../pwa/src/components/pwa/message-composer.tsx) / [`composer-command-menu.tsx`](../../../pwa/src/components/pwa/composer-command-menu.tsx) / `composer-menu-position.ts`：`queuedMessages` 泛化为 `topTray`、统一 5 浮层互斥与退出回调失效机制、测量真实顶托盘上沿锚点、`hideBuiltins` 与加载/失败/截断/模型续页 UI；
- [`pwa/src/components/pwa/chat-workspace.css`](../../../pwa/src/components/pwa/chat-workspace.css) & [`pwa-style-guard.node.test.ts`](../../../pwa/src/app/pwa-style-guard.node.test.ts)：新增 `.pwa-chat-target-tray-slot` / `.pwa-chat-target-tray`，清理废弃 `.pwa-chat-target` 规则并**同步更新样式守卫**；
- [`pwa/src/components/pwa/pwa-app.tsx`](../../../pwa/src/components/pwa/pwa-app.tsx)：区分初始自动选设备与显式锁定无项目设备、切到单一新会话草稿键并实现存量旧稿取回规则、新增冷草稿附件与锁门禁整批原子移交；
- 同步中英文文案、演示台 [`ui-state-main.tsx`](../../../pwa/src/dev/ui-state-main.tsx)、[`docs/DESIGN.md`](../../DESIGN.md)、组件单测、**真实 Host E2E [`device-console.spec.ts`](../../../pwa/e2e/host/device-console.spec.ts)（迁移双 Host 投递、移动端项目分页与 Escape 回焦断言）及 [`fixture.ts`](../../../pwa/e2e/host/fixture.ts)（保留/同步共用 `chat-first-input` / `chat-first-send` 定位，确保 PR 1 通过整套 `verify-macos.sh`）**与受影响截图。

### PR 2（Protocol + Host：Control v1 只读冷路径 + 真实字节预算）
- [`packages/protocol/src/control/schema.ts`](../../../packages/protocol/src/control/schema.ts) & `codec.ts`：新增 Control 投影 schema 与 3 个只读请求（不改 Session v2 原 schema），补齐多字节/转义/完整 `relayToOwner` 64 KiB 边界单测；
- [`host/src/daemon/control.ts`](../../../host/src/daemon/control.ts) + `host/src/daemon/project-launch-inspect.ts`：实现纯内存只读冷路径（`SettingsManager.fromStorage` + 内存只读 `credentials` 与 `modelsStore` + `refreshOnCreate: false` + 启动阶段目录绑定/请求期零子进程核对 + 逐级防逃逸扫描与扫完复核 + `auth.json` 私有约束 + 真实编码字节动态分页/截断 + TTL 缓存去重）及锁定 SDK 1.7.0 对照夹具单测；
- [`docs/reference/protocol-v3.md`](../../reference/protocol-v3.md)：同步 §5 控制内层请求表。

### PR 3（PWA 接通只读目录 + 交接回执核对 + 配套发布与全量验收）
- 新增 `useProjectLaunchCatalog`（复用 `ControlClient`，核对 `controlRuntimeId` 与选择代次），接通 3 个 Control v1 只读接口与模型续页/重试/游标失效重读；
- [`pwa/src/components/pwa/pwa-app.tsx`](../../../pwa/src/components/pwa/pwa-app.tsx)：接通新会话模型/思考覆盖、切模型按 `available_thinking_levels` 校验思考档位、握手后 `model_set` / `list_models.current` + `thinking_set` 实际回执核对与失败中止保护；
- 扩展 [`device-console.spec.ts`](../../../pwa/e2e/host/device-console.spec.ts) 叠加模型、思考与附件联合端到端验收；重拍全量受影响场景截图与录屏；按 [`docs/DEPLOYMENT.md`](../../DEPLOYMENT.md) 明确 Host/PWA 配套发布、已安装 PWA 刷新与配套回滚步骤。

---

## 7. 测试、截图与门禁验收清单

- **Host 与协议单测**：隔离夹具证明冷路径请求期「零写盘、零子进程、零联网、不污染 Daemon 环境」；APFS `dev` 漂移与未确认目录拒绝、逐级符号链接逃逸拒绝、扫描结束复核失效拒绝；`auth.json` 权限校验；锁定 SDK 1.7.0 默认模型与逐模型思考档位对照；多字节+转义完整 `relayToOwner` 64 KiB 字节分页/截断测试；TTL 缓存与并发去重。
- **PWA 组件与集成测试**（[`session-navigation.browser.test.tsx`](../../../pwa/src/components/pwa/session-navigation.browser.test.tsx) 等）：
  - 桌面与 390px 触屏、软键盘、减少动态效果下双触发器同行不换行、长名称省略、≥ 44px 命中区、聚焦轮廓不被托盘遮挡、同一底边与输入卡尺寸零跳变；
  - 5 浮层互斥、切目标作废过期退出回调、`/` 隐藏内置命令且区分加载/失败/空/截断、模型续页与游标失效重读、Escape 回焦、加载更多项目不关菜单；
  - 跨电脑防误发回归（A→B→A、B 无项目时禁用所有发送入口绝不回退 A、设备重连换代与迟到分页丢弃）；
  - 存量旧草稿单份自动迁移与多份不静默合并；切项目重置模型但保留单一共享草稿文字与冷草稿附件；
  - 首条消息整批附件原子移交（锁门禁、导入失败/能力不支持/超时整批保留不降级纯文本、成功才清源）、自定义模型/仅改思考的 `list_models.current` + `action_ok` 回执核对与失败保留、取消启动清理未提交附件批次。
- **真实 Host E2E**（`playwright.host.config.ts`）：PR 1 先迁通双菜单选择与投递；PR 3 叠加预设模型/思考 + 带附件发首条消息真实投递。
- **静态守卫与截图/录屏**：五大守卫全绿；重拍并目视核查 `devices/desktop-new-session-target.png`、`devices/mobile-new-session-target.png`、`devices/desktop-no-online-computers.png`、`devices/desktop-pending-operations.png`、`devices/desktop-computer-management.png`、`onboarding/desktop-pairing-success.png`；复验 `01-onboarding`、`02-workspace` 录屏；全量通过 `pnpm verify`、`pnpm verify:macos:pr`、`git diff --check`。

---

## 8. 待后续讨论：正式会话 Composer 菜单锚点与承载形态

以下议题暂不进入本次改造，留待后续专门讨论拍板：

1. **「模型与思考」菜单锚点策略**：现状与 `/` 共用输入框/托盘上沿外侧锚点（不遮挡草稿与附件，窄屏工整）；备选为按浮层类型拆分，让模型控件贴触发按钮弹出。
2. **斜杠/模型菜单是否内嵌在输入卡片顶部**：需权衡桌面 `680px` 宽卡片变形、`--pwa-chat-footer-space` 引起消息列表跳动及软键盘视口裁剪问题。
