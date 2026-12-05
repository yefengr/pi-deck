# 新会话输入框顶托盘目标选择方案

> **适用阶段**：PR #11 合并后单开独立任务执行。  
> **目标范围**：仅重构 PWA「开始新会话」页面的目标选择位置与交互结构，不修改协议字段、Host 契约或已有会话的 `MessageComposer`。

## 1. 背景与问题

当前新会话页（[`new-session-workspace.tsx`](../../../pwa/src/components/pwa/new-session-workspace.tsx)）存在两处体验与结构痛点：

1. **视线与动线割裂**：目标选择胶囊 `电脑 · 项目` 悬浮在屏幕正中，而首条消息输入框（`LaunchComposer`）沉在屏幕底端，两者间隔大半个视口；用户在底部输入前需抬头核对目标，切换目标又得回到中部。
2. **单菜单硬塞二级分组**：所有电脑与各自项目都挤在同一个 `Menu` 下拉里，必须同时处理电脑组头、离线状态、项目缩进、组间分隔线与逐台电脑的「加载更多项目」分页，项目多或仅有一个项目时视觉节奏都很难平衡。

与此同时，PWA 已有成熟的**输入框上沿叠层托盘**模式——排队消息抽屉（[`queued-messages.css`](../../../pwa/src/app/queued-messages.css)）：一块 `var(--pwa-panel)` + `var(--pwa-hairline)` 外框 + `var(--pwa-radius-xl)` 圆角的面板，左右相对输入卡微内缩 `8px`，下沿以 `calc(-1 * var(--pwa-radius-composer))` 压在不透明的 `.pwa-composer-card` 背后，外层由 `.pwa-composer-grow` 提供顺滑高度过渡。

新会话阶段不会有排队消息，正式会话阶段不允许更换电脑/项目，两者**状态天然互斥**，可以直接共享同一套叠层托盘语言。

```mermaid
flowchart LR
  A["新会话阶段（LaunchComposer）"] --> B["输入框上沿：目标选择顶托盘（电脑 ∨ ｜ 项目 ∨）"]
  B -->|"发送首条消息并进入会话"| C["正式会话阶段（MessageComposer）"]
  C -->|"运行中存在排队消息"| D["同一位置升起：排队消息抽屉"]
```

---

## 2. 视觉与交互规格

### 2.1 整体布局变化

> **已确认布局口径（方案 A）**：桌面与移动端的新会话输入框（含顶托盘）**均保持固定在页面底端**，不随空态垂直居中；发送首条消息进入正式会话后输入框原地不动，保持双端一致的肌肉记忆与零位移切换。

| 区域 | 改前 | 改后 |
| --- | --- | --- |
| 主区空态（有在线电脑） | `BrandMark` + `开始新会话` + 灰色目标胶囊 + 异常/空状态文案 | 仅保留 `BrandMark` + `开始新会话`（极简留白）；项目加载中/错误/无项目状态由顶托盘内项目入口或输入框提示承接，避免中区与底区重复播报 |
| 主区空态（无在线电脑） | `BrandMark` + `没有在线的电脑` + 说明 + `管理电脑` 按钮 | **保持不变**；同时隐藏底部的目标顶托盘（输入框仍保持只读禁用），避免展示无意义的空选择条 |
| 输入框上沿顶托盘 | 无 | 复用排队抽屉的「卡片背后 `panel` 托盘」样式，水平排列两个独立下拉触发器：`[💻 电脑 ∨]` 与 `[📁 项目 ∨]` |
| 输入框卡片本身 | 单层 `LaunchComposer`（`rounded-composer`、`surface`、阴影） | **保持不变**，层级高于顶托盘，聚焦蓝框不被托盘干扰 |

### 2.2 顶托盘几何与视觉 Token

直接复用现有 Token，**不新增颜色、阴影或圆角档位**：

- **容器**：沿用 `queued-messages` 的卡片后托盘规范（[`queued-messages.css`](../../../pwa/src/app/queued-messages.css)）：
  - 外包 `.pwa-composer-grow` 高度过渡容器；
  - 内层面板：`background: var(--pwa-panel)`、`border: var(--pwa-hairline) solid var(--pwa-edge)`、`border-radius: var(--pwa-radius-xl)`；
  - 在 `.pwa-composer` 内左右内缩 `8px`，下沿 `margin-bottom: calc(-1 * var(--pwa-radius-composer))`、`padding-bottom: var(--pwa-radius-composer)`，压在 `.pwa-composer-card` 背后。
- **内部触发条**：
  - 单行水平 `flex` 排列，最小内容高度 `var(--pwa-hit-target)`（`44px`），左右内边距 `var(--pwa-space-xs)`（`8px`），两颗按钮间距 `var(--pwa-space-2xs)`（`4px`）；
  - 每颗触发按钮：`min-height: var(--pwa-hit-target)`、`min-width: 0`、图标 `16px`（`Computer` / `Folder`）+ 单行省略标签（`text-overflow: ellipsis`）+ `14px` 下箭头（`ChevronDown`），悬停态 `var(--pwa-hover)`、展开态 `var(--pwa-tonal-active)`，圆角 `var(--pwa-radius-md)`（细指针）或遵循按钮守卫；
  - **宽窄分配（重点保 390px 移动屏）**：
    - 电脑名和项目名共享一行宽度：电脑触发器 `flex: 0 1 auto; max-width: 45%`，项目触发器 `flex: 1 1 0; min-width: 0`（电脑名通常较短、项目名较长，优先把剩余宽度给项目名；两者均可单行省略并在桌面提供 `title` 悬停完整名）。
    - **单台已配对电脑优化**：即使只有 1 台电脑，仍显示电脑名让用户明确目标归属；若所有电脑均在线且仅 1 台，点开仍可确认状态（保持交互一致性，避免单台与多台结构跳变）。

### 2.3 双独立下拉菜单行为

菜单均向上展开（`position="top-start"`，`withinPortal` 到 `.pwa-root`，`zIndex="var(--pwa-z-workspace-float)"`，复用 `usePwaMenuTransition` 与 `useOutsideTapGuard`，展开原点对齐底部触发器）：

1. **电脑下拉（`Computer`）**
   - 扁平列表展示全部已配对电脑（按 `devices` 顺序）：
     - 在线电脑可选，当前选中电脑右侧显示 `Check`（`--pwa-accent`）；
     - 离线电脑置灰禁用（`disabled`），右侧标注「离线」（`t.devices.status.offline`）。
   - **切换电脑后的联动规则**：
     - 若目标电脑已有已加载的 `projects`：自动选中该电脑的第一个项目（或上次记忆的该项目，若存在），直接调用 `onSelect({ deviceId, projectId })`；
     - 若目标电脑正在加载项目或暂无项目：统一将新会话目标切换到该电脑上下文（`projectId: null`，见第 3 节状态设计），项目触发器即时展示「正在加载项目…」或「没有可用项目」，在目标电脑拥有可选项目前不产生可发送目标、发送入口保持禁用且**绝不回退到其他电脑**；待项目到达后若当前仍未选定项目再落位到该电脑的首个可用项目；
     - 切电脑时同步取消进行中的 `launchAttempt`（保持现有 `cancelLaunch()` 语义）。

2. **项目下拉（`Folder`）**
   - 仅展示**当前选中电脑**的扁平项目列表，无需组头和二级缩进：
     - 每一项仅展示项目名（`entry.name`），当前选中项右侧显示 `Check`；
     - 支持 4 种附属状态行（与现有口径一致）：
       - `loading`：`t.chat.projectsLoading`（`role="status"`）
       - `error`：错误文案（`role="status"`），禁用列表项
       - `!loading && !error && !more && projects.length === 0`：`t.chat.noProjects`
       - `more`：`t.chat.moreProjects`（`closeMenuOnClick={false}`，点击调用 `onMore(activeDeviceId)` 翻页加载）。
   - 项目菜单最大高度受视口剩余可用空间限制（沿用 `size` middleware 设置 `--pwa-chat-project-available-height`），短屏内部滚动。

---

## 3. 状态与边界矩阵

| 场景 | 主区空态 | 顶托盘显示 | 电脑触发器 | 项目触发器 | 输入框发送 |
| --- | --- | --- | --- | --- | --- |
| 未配对（`devices.length === 0`） | `UnpairedWorkspace` | 不渲染 | — | — | 不渲染 |
| 已配对，无在线电脑 | `没有在线的电脑` + `管理电脑` | 隐藏 | — | — | 禁用 |
| 有在线电脑，项目加载中 | `BrandMark` + `开始新会话` | 显示 | 当前在线电脑名 | 旋转图标 + `正在加载项目…`（可点开看状态或禁点） | 禁用 |
| 有在线电脑，加载失败 | `BrandMark` + `开始新会话` | 显示 | 当前在线电脑名 | 提示错误（或托盘内联状态） | 禁用 |
| 有在线电脑，0 个项目 | `BrandMark` + `开始新会话` | 显示 | 当前在线电脑名 | `没有可用项目`（中性弱化） | 禁用 |
| 正常选定目标 | `BrandMark` + `开始新会话` | 显示 | 当前电脑名 | 当前项目名 | 有草稿可发 |
| 正在启动会话（`busy`） | 保持 | 显示但两个触发器禁用 | 禁用 | 禁用 | 显示发送中禁用 |
| 离线会话恢复（`recoveryComposer`） | 历史消息 | 不渲染（仅 `newSession` 渲染托盘） | — | — | 保持现有恢复条 |

> **关键不变量检查（显示目标与发送目标单一真源）**：不能只在托盘内部维护独立的 `selectedDeviceId` 而沿用旧的跨电脑自动回退逻辑（否则托盘显示 B「没有可用项目」时，旧 `target`、草稿键与发送入口仍可能指向 A）。托盘展示、草稿键与发送门禁必须由**同一个有效目标状态**驱动（例如显式选定电脑后允许 `{ deviceId, projectId: null }`）：一旦用户显式切换到电脑 B，在 B 具备可选项目前 `canLaunchTarget` 必须为 `false`、不产生可发送目标，且绝不自动回退到另一台有项目的电脑 A。

---

## 4. 代码与文件改动清单

### 4.1 源码改动

1. **[`pwa/src/components/pwa/new-session-workspace.tsx`](../../../pwa/src/components/pwa/new-session-workspace.tsx)**
   - 移除 `ProjectTargetMenu` 及其在 `NewSessionWorkspace` 中的渲染；`NewSessionWorkspace` 仅保留空态标题与「无在线电脑时的管理电脑」分支。
   - 新增 `TargetSelectionTray`（电脑下拉 + 项目下拉），作为 `LaunchComposer` 的可选顶部槽位（仅在 `newSession` 且存在在线电脑时挂载）。
   - 提取可复用的电脑/项目解析纯函数，便于单测验证切换电脑时的默认项目选择与加载态边界。
2. **[`pwa/src/components/pwa/chat-workspace.css`](../../../pwa/src/components/pwa/chat-workspace.css)**（或与 [`queued-messages.css`](../../../pwa/src/app/queued-messages.css) 共享基础托盘类）
   - 定义 `.pwa-chat-target-tray-slot` / `.pwa-chat-target-tray`：复用 `.pwa-composer-grow` 与卡片背后叠层几何（`margin: 0 8px calc(-1 * var(--pwa-radius-composer))`、`padding-bottom: var(--pwa-radius-composer)`）。
   - 清理原 `.pwa-chat-target` 胶囊、`.pwa-chat-projects` 分组缩进与分隔线等废弃规则，避免死代码和圆角守卫残留。
3. **[`pwa/src/components/pwa/pwa-app.tsx`](../../../pwa/src/components/pwa/pwa-app.tsx)**
   - 将 `target`、`devices`、`onSelect`、`onMore` 传给 `LaunchComposer`（`newSession` 分支），并用单一有效目标状态统一驱动托盘、草稿键与发送门禁：显式切换电脑到暂无项目的设备时禁用跨电脑回退，在目标设备具备可选项目前保持不可发送。
4. **[`pwa/src/lib/i18n/messages/zh.ts`](../../../pwa/src/lib/i18n/messages/zh.ts)** / **[`en.ts`](../../../pwa/src/lib/i18n/messages/en.ts)**
   - 补充必要的可访问名称（如「选择电脑」「选择项目」的 `aria-label`），保持中英文与句首大写规范一致（经 `messages.node.test.ts` 校验）。
5. **[`pwa/src/dev/ui-state-main.tsx`](../../../pwa/src/dev/ui-state-main.tsx)**
   - 同步演示台里 `NewSessionWorkspace` 与 `LaunchComposer` 的 props 传递。

### 4.2 设计规范与守卫同步

- **[`docs/DESIGN.md`](../../DESIGN.md)**：
  - 更新「圆角」表中「新会话目标」不再使用 `--pwa-radius-pill` 胶囊的登记说明（同步核对 `pwa-style-guard.node.test.ts`）；
  - 更新「布局与导航 / Composer」章节，补充「新会话目标托盘复用排队抽屉的卡片背后 `panel` 托盘，与排队抽屉互斥」。
- **五大静态守卫**：确保 `pwa-style-guard`、`pwa-theme-contrast`、`pwa-layer-guard`、`pwa-button-guard`、`scene-manifest` 全部绿灯。

---

## 5. 测试、截图与录屏验收清单

### 5.1 自动化测试
- **组件浏览器测试**（[`session-navigation.browser.test.tsx`](../../../pwa/src/components/pwa/session-navigation.browser.test.tsx)）：
  - 桌面与 390px 触屏下，两个触发器同行不换行、长名称单行省略、各自保持 ≥ 44px 高度且不溢出托盘；
  - 切电脑时正确切换到目标电脑并联动更新项目列表，离线电脑禁用不可点；
  - 跨电脑防误发回归（`pwa-app` 集成测试）：从已有草稿且可发送的电脑 A 切换到加载完成后仍无可用项目的电脑 B，验证托盘显示 B 无可用项目、发送按钮禁用、草稿与发送目标不再指向 A，且不会向 A 发起启动或发送；
  - 项目菜单支持键盘导航、Escape 回焦到触发器、短屏内部滚动和「加载更多项目」不关闭菜单；
  - 无在线电脑时顶托盘不渲染；`busy` 时两个触发器禁用；
  - 托盘与 `.pwa-composer-card` 的层级关系正确（输入框聚焦轮廓不被托盘遮挡）。
- **真实 Host E2E**（`playwright.host.config.ts`）：
  - 检查并更新依赖原 `chat-target` 胶囊的定位器（如「同一 Relay 聚合两台真实 Host 的会话，目标胶囊选择第二台并正确投递」），改为通过电脑/项目两个触发器选择目标并验证消息真实投递。

### 5.2 截图与录屏更新
受影响的截图场景需重拍并逐张目视核查：
- `devices/desktop-new-session-target.png`（展示新会话页 + 展开项目或电脑下拉）
- `devices/mobile-new-session-target.png`（390px 触屏下双触发器布局 + 菜单展开）
- `devices/desktop-no-online-computers.png`（确认无在线电脑时隐藏顶托盘）
- `devices/desktop-pending-operations.png`、`devices/desktop-computer-management.png`（背景新会话页同步更新）
- `onboarding/desktop-pairing-success.png`（首次配对后落入新会话页的新托盘呈现）
- 录屏复验：`pnpm --filter pwa record:flows -- 01-onboarding`、`02-workspace`（核对节点断言并检查回放过渡）。

---

## 6. 建议实施步骤

1. **切新分支**：待 PR #11 合并并同步 `main` 后，新建 `feat/YYMMDD-new-session-composer-tray` 分支，基于本文档实施。
2. **先落组件与样式**：在 `new-session-workspace.tsx` 与 `chat-workspace.css` 实现双下拉顶托盘，接通 `pwa-app.tsx` 与 `ui-state-main.tsx`，同步中英文文案。
3. **补单测与守卫**：更新 `session-navigation.browser.test.tsx`、真实 Host E2E 选择器及 `docs/DESIGN.md`。
4. **截图与录屏复验**：重拍受影响场景截图、人工目视检查双端浅色/深色与 390px 截断，复验 `01-onboarding` / `02-workspace` 录屏。
5. **全量门禁**：运行 `pnpm verify`、`pnpm verify:macos:pr`、`git diff --check`，干净提交并提 PR。

---

## 7. 待后续讨论：Composer 菜单锚点与承载形态

以下两项为本轮评审中延伸出的输入区交互议题，暂不进入本次新会话顶托盘改造，留待后续专门讨论拍板：

1. **「模型与思考」菜单的锚点策略**
   - **现状（统一卡片上沿外侧）**：与 `/` 斜杠命令共用输入框卡片上沿锚点；不遮挡草稿、附件与排队消息，在 390px 手机窄屏下视觉更工整；但在输入多行草稿时，菜单与底部模型按钮之间距离偏远。
   - **备选（按浮层类型拆分，参考 Gemini）**：`/` 文本补全保持锚在输入卡片上沿外侧（绝不挡打字）；「模型与思考」属于控件下拉，紧贴触发按钮弹出（归属感更强、点击路径更短，但会短暂盖住输入区上半截，窄屏需专门处理水平对齐与宽度）。
2. **斜杠/模型菜单是否改为内嵌在输入框卡片顶部（撑高现有提示区）**
   - **想法来源**：复用卡片内部顶部已有的消息提示区空间，展开时直接把该区域增高来承载菜单。
   - **已知需权衡的 3 个点**：
     - 桌面输入框宽 `680px`，短菜单（如思考档位、模型列表）内嵌后会被拉宽或造成卡片突兀变形；
     - 现有 `.pwa-chat-footer` 高度变化会经 `--pwa-chat-footer-space` 同步到消息列表底部留白，菜单开合会导致对话内容和「最新」按钮上下跳动（若要避免需把菜单高度排除出 footer 留白计算）；
     - 输入框蓝框内通常承载当前草稿相关状态（提示、附件），临时弹出菜单放进卡片内会弱化「点外即关浮层」的视觉语义，且需自行处理软键盘弹起后的剩余视口高度裁剪。
