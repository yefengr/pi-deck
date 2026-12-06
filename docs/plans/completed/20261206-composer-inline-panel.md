# 输入框内嵌统一面板方案（`/` 命令 · 模型与思考 · `+` 附件）

> **状态**：已完成归档（2026-12-06，对应 [ROADMAP](../../ROADMAP.md) W4）。
> **关联文档**：[20261205-new-session-composer-tray.md](20261205-new-session-composer-tray.md)（收口第 8 节待讨论议题）、[docs/DESIGN.md](../../DESIGN.md)
> **目标范围**：纯 PWA 改造——在 `MessageComposer` 输入框卡片内部顶部（`ComposerHint` 之上）新增统一内嵌面板，收口 `/` 斜杠命令、`模型与思考`、`+` 附件三个工具栏入口；**不修改 Protocol、Relay 或 Host**。

---

## 1. 背景与已冻结核心决策

当前 `MessageComposer` 的三个工具栏入口（`+`、`/`、`模型 · 思考`）均使用 Mantine `Menu` 外部 Portal 浮层，依赖 `composer-menu-position.ts` 动态折算偏移，且与卡片内/背托的 `.pwa-composer-grow` 动效体系割裂。

### 已冻结产品与架构决策

1. **三合一内嵌专属区域**：在 `.pwa-composer-card` 内部最顶部（`ComposerHint` 之上）新增统一插槽 `.pwa-composer-panel-slot`，互斥承载：
   - `+` 附件菜单（选择文件 / 拍照）；
   - `/` 斜杠命令（内置 `/new` `/compact` + 动态 Skill / 模板 / 扩展；新会话保持 `hideBuiltins`）；
   - `模型 · 思考`（根视图 ↔ 切换模型 ↔ 思考级别，保留续页与重试）。
2. **顶托盘保持独立**：卡片外上方的 `topTray`（新会话「电脑 / 项目」顶托盘及两者外部 Portal 下拉、正式会话「排队消息抽屉」）保持原位置与形态，与卡片内面板共用 `ComposerOverlayProvider` 的五入口互斥。
3. **固定最大高度 + 同坐标系余量夹紧 + 极矮兜底**：设计上限 `min(240px, 32dvh)`，叠加当前可视窗口与工作区列同坐标系实测余量夹紧；**当最终生效滚区高度不足一行完整操作（`var(--pwa-hit-target)` / `44px`）时，暂不展开或自动收起面板**，优先保住输入框草稿、托盘与底部工具栏可用。
4. **保留常态留白，全链路扣除临时面板高度**：保留 `--pwa-chat-footer-space` 常态机制，使常态下末尾回复永不被输入框永久挡住；在留白同步、本端发送时钟与自动增高预算全部口径中统一扣除临时面板高度，使面板展开时只向上覆盖消息区、不推挤列表也不压扁草稿。
5. **浮动操作组统一暂藏（方案 A）**：面板展开与退场期间，由同一 scoped presence 状态驱动 `.pwa-message-actions`（「最新」与「重试」整组）统一透明淡出并置 `inert` + `aria-hidden="true"`（保留原尺寸、不用 `display: none`，避免反向触发 Autosize 预算），收起后恢复。
6. **触屏首触白名单**：触屏下展开内嵌面板（或顶托盘电脑/项目 Portal）且其为当前最上层浮层时，**同一 Provider 内的五入口（`+` / `/` / `模型` / `电脑` / `项目`）双向单次直接互切**，`/` 补全态下点击当前 `Textarea` 保持编辑；**其余区域（含消息区、发送/停止按钮、提示行操作、展开态排队按钮）首触仅关闭面板、不穿透误触**；鼠标/触控笔显式关闭但不吞 `click`。

```mermaid
flowchart TB
  subgraph Footer[".pwa-chat-footer（正式会话 absolute / 新会话 relative）"]
    Actions[".pwa-message-actions（最新/重试：面板打开或退场时由 scoped presence 统一淡出 + inert，保留尺寸）"]
    subgraph Composer[".pwa-composer（position: relative; z-index: 1）"]
      Tray["topTray（卡片外背托：新会话 电脑/项目 ｜ 正式会话 排队抽屉）"]
      subgraph Card[".pwa-composer-card（surface 底、32px 圆角、聚焦蓝框，不加 overflow:hidden）"]
        Panel["【新增】.pwa-composer-panel-slot（.pwa-composer-grow → 无装饰裁切层 → 分隔线与滚区）"]
        Hint["ComposerHint（操作/连接/附件提示行）"]
        Tiles["ComposerAttachmentTiles（附件预览方块）"]
        Input["Textarea（文本输入区）"]
        Tools[".pwa-composer-footer（+  /  ｜  模型·思考  发送/停止；隐藏 file input 常驻此处）"]
      end
    end
  end
```

---

## 2. 视觉、尺寸与动效规格

### 2.1 DOM 层次、裁切与排版

直接复用 [pwa-theme.css](../../../pwa/src/app/pwa-theme.css) 现有 Token，**不新增颜色、阴影、圆角档位或全局 z-index 层**（顶托盘「电脑 / 项目」Portal 继续沿用 `--pwa-z-device-panel`，其余工作区浮层继续沿用 `--pwa-z-workspace-float`，两者契约均不变、不改 [design-layers.json](../../../pwa/src/test/fixtures/design-layers.json)）：

- **三层 DOM 结构（保证 `0fr` 干净收拢）**：
  1. `.pwa-composer-grow.pwa-composer-panel-slot`：纯网格高度过渡容器（`grid-template-rows: 1fr ↔ 0fr`），自身**不设** `padding` / `margin` / `border`。
  2. `.pwa-composer-inline-panel-clip`（直接子项）：`min-height: 0; overflow: hidden;` 的纯裁切层，同样**不设**固定盒装饰，确保 `0fr` 时真实占用为 `0px`、不向正文漏出。
  3. `.pwa-composer-inline-panel`（裁切层内）：承载实际视觉表面（透明继承卡片 `--pwa-surface`）、顶部/左右内边距（避开 `.pwa-composer-card` 的 `32px` 外圆角，不裁切首行焦点轮廓与滚动条）、底部 `border-bottom: var(--pwa-hairline) solid var(--pwa-separator)` 与 `margin-bottom: var(--pwa-space-xs)`；内部包含滚动宿主 `.pwa-composer-inline-panel-scroll`。
- **绝不给 `.pwa-composer-card` 加 `overflow: hidden`**：保护附件移除角标热区与聚焦轮廓。
- **宽度与文字换行**：
  - 列表项维持 `min-height: var(--pwa-hit-target)`（细指针视觉反馈底内缩至 `40px`、点击区保持 `44px`，复用现有按压与高对比焦点规则）、圆角 `--pwa-radius-md`；
  - 桌面列宽受 `680px` 阅读列上限约束但并非恒为 `680px`；**保留现有长模型名与 ID 允许换行的规则**（见 [globals.css](../../../pwa/src/app/globals.css#L379-L385)、[DESIGN.md](../../DESIGN.md)），不改为不可区分的单行截断。

### 2.2 同坐标系余量测量与 `44px` 最终门槛

- `.pwa-composer-inline-panel-scroll` 设 `max-height: min(240px, 32dvh, var(--pwa-composer-panel-max-height, 240px))`、`overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; scrollbar-gutter: stable;`。
- 在展开前校验与展开后尺寸变化时，**全部在同一视口坐标系（`getBoundingClientRect` / `visualViewport`）内计算**，仅用于限高面板本身（不改页面外壳、软键盘停靠或草稿 Autosize 预算）：
  1. **可用顶边界**：`topLimit = Math.max(workspaceColumnRect.top, visualViewportTop)`（取 `.pwa-workspace-column` / `.pwa-workspace-body` 上缘，本身已位于顶栏下方，不重复扣除顶栏或顶安全区）；
  2. **可视底边界与锚点校验**：取 `bottomLimit = Math.min(workspaceColumnRect.bottom, visualViewportBottom)`，实测卡片下缘及当前卡片内固定区域（提示行 + 附件 + 草稿 + 工具栏）与可见 `topTray` 高度（含 iOS 软键盘 `transform` 带来的绘制位移，直接由 `getBoundingClientRect` 反映）；先确认固定草稿/工具栏与托盘仍在可视范围内；
  3. **真实滚区余量**：自内嵌面板在卡片内的下锚点向上，扣除当前 `topTray` 实测可见高与面板全部固定盒装饰（顶/底内边距 + 底部分隔线 + `margin-bottom`，只扣一次），得到 `actualAvailable`；
  4. **最终生效上限门槛**：计算最终实际上限 `effectiveMax = Math.min(240, 0.32 * dvhPx, actualAvailable)`；**仅当 `effectiveMax >= hitTarget`（`44px`）时允许展开并写入 `--pwa-composer-panel-max-height`**；不足时按已冻结策略拒绝展开或立即自动收起当前面板（同时取消旧高度动画不占空间），将焦点保留/回落到有效入口或输入框。
- **监听源**：同时监听 `visualViewport` 的 `resize` 与 `scroll`（覆盖仅 `offsetTop` 变化而视口高度不变的场景）、工作区列/`topTray`/卡片固定 chrome 的尺寸变化，以及面板打开期间 `footer` 的 `transform` 过渡（`transitionrun` / `transitionend` / `transitioncancel`）与根节点 `data-soft-keyboard` 属性变更（含 reduce 即时路径，不改停靠或 Autosize 本身）。

### 2.3 展开、收起、切换与减少动态效果

- **展开 / 收起（固定动画）**：外层 `.pwa-composer-panel-slot` 沿用 `.pwa-composer-grow`（`--pwa-duration-collapse-in` / `--pwa-duration-collapse-out` + `--pwa-ease-content`）；内层配合淡入淡出（`--pwa-duration-toast` / `--pwa-ease-content` 与 `--pwa-duration-fade` / `--pwa-ease-exit`）。
- **单层高度所有权（换入口 / 模型二级视图切换）**：
  - 仅在 `.pwa-composer-inline-panel-clip` 这一层管理高度过渡，**不在滚区 `[data-scroll-host]` 自身做高度过渡**（避免与全局滚动指示器 `transition` 冲突）；
  - 同一展开态下切换入口（`+` / `/` / `模型`）或模型二级视图（根 ↔ 模型 ↔ 思考）时，先取消未完成的 WAAPI 动画，从**当前实际绘制高度**以 `--pwa-duration-menu-resize` / `--pwa-ease-content` 平滑过渡到新高度，新内容以 `--pwa-duration-menu-view` 淡入；滚区重置到顶部（从子视图返回根视图亦归顶）。
- **退场快照冻结**：进入退场时冻结最后呈现的入口与模型子视图快照（含已渲染列表），避免点击关闭瞬间闪回模型根视图或因异步回包突然增高。
- **统一退场完成生命周期与减少动态效果**：
  - 不直接把通用 `usePresence` 的默认定时或未必发生的 `transitionend` 当作唯一完成真源；面板自有退场生命周期统一处理三类路径：**常规退场**（按 `--pwa-duration-collapse-out` 定时器完成）、**强关/跳过退场**（同步立即完结）、**`prefers-reduced-motion: reduce`**（取消 CSS 尺寸与 WAAPI 高度动画，不保留退场等待定时，立即收起并同步完成退出交接，与现有简化裁决一致并同步写明至 `docs/DESIGN.md`）。

---

## 3. 滚动隔离、发送时钟与浮动操作组

### 3.1 共享高度拆分与全链路扣除

在 [chat-footer-space.ts](../../../pwa/src/lib/pwa/chat-footer-space.ts) 明确区分三项高度并提供共享纯函数：
- **真实绘制高度**：`footer.getBoundingClientRect().height`；
- **面板当前占高**：`composerInlinePanelHeight(footer)` = `footer.querySelector(".pwa-composer-panel-slot")?.getBoundingClientRect().height ?? 0`（`[data-own-send]` 期间 CSS 隐藏，读数为 `0`）；
- **有效留白高度**：`effectiveFooterHeight(footer)` = `Math.max(0, rawHeight - panelHeight)`。

全链路统一改用同一口径：
1. **双观测源与纯动画帧过滤（[timeline-viewport-observers.ts](../../../pwa/src/lib/pwa/timeline-viewport-observers.ts)）**：
   - `syncChatFooterSpace` 写入 `--pwa-chat-footer-space` 使用 `effectiveFooterHeight(footer)` 并返回 `{ height, changed }`；
   - `TimelineViewportObservers` 除观察当前 `footer` 外，**同时跟踪并观察当前 `footer` 内的 `.pwa-composer-panel-slot`**（在 slot 挂载、卸载或替换时经轻量 `MutationObserver` / 刷新钩子同步更新 `ResizeObserver` 目标并重算留白）；
   - 当一批 `ResizeObserver` 通知**仅来自 `footer` 和/或 `slot`** 且 `effectiveFooterHeight` 未变（纯面板动画帧）时，跳过 `events.resize()`；一旦 `effectiveFooterHeight` 变化（包括 `slot` 与草稿/附件/托盘等量反向变化导致 `footer` 外框刚好不变的情形）或批次含列表/消息行等其他目标，正常同步留白并触发 `events.resize()`。
2. **本端发送时钟与显式关闭桥（[own-send-transition.ts](../../../pwa/src/lib/pwa/own-send-transition.ts)）**：
   - `captureOwnSendLayout` 的 `footerHeight` 捕获**不含面板的有效高度**；
   - `OwnSendTransition` 构造时写 `footer.dataset.ownSend = ""`（CSS 规则 `.pwa-chat-footer[data-own-send] .pwa-composer-panel-slot { display: none; }` 保证当帧高度归零），并**同步向 `footer` 派发自定义事件 `pwa-own-send-start`**；
   - `MessageComposer` 监听所在 `footer` 的 `pwa-own-send-start`（同时兼容手动发送与 `use-timeline.ts` 排队消息自动出队进入发送时钟）：立即执行内嵌面板的**强关路径**——清零逻辑 `opened` 与展示快照（绝不保留退场副本，确保时钟因新输入提前 `finish()` 撤除 `data-own-send` 时旧快照不会重新占位），且**不误关顶托盘 Portal**；
   - 若强关触发瞬间同 `scopeKey` 已处于 `closingMode === "commit"` 且存在 `pendingAction`，走同一个一次性完成通道：重验目标代次与当前门禁（例如因队列出队开始运行导致 `isWorking` 变真时，受忙门禁约束的动作安全拒绝，其余有效配置仍可交接），并立即释放 `modelExitPending` 锁，杜绝因 `display: none` 取消过渡导致永久锁死或无声丢弃；
   - `naturalChrome` 与 `advance()` 的 `target` 均扣除 `composerInlinePanelHeight(footer)`，确保起点、`target`、`syncChatFooterSpace()` 与 `remainingShrink` 全程同口径；
   - **区分有时钟 / 无时钟路径与接管口径**：表单 `canSubmit()` 仅负责放行提交，**移除 `/` 输入框 Enter 快捷键在 `requestSubmit()` 之前提前关面板的旧逻辑**；无论是否有发送时钟（回看、暂停或 reduce 下不建时钟），**仅在应用层真正接管投递时**（普通消息 `submitPlainMessage` 返回 `handled`、附件/首发/`/compact` 实际接管分支发出同 scope 显式通知）才触发成功关闭——绝不把 `canSubmit()` 通过或 `await onSend()` 返回当作成功；应用层拒绝投递（通道不可用、无效 `/compact`、`not-handled`）时保留草稿且不触发成功强关；触屏点外的普通 `dismiss` 不属于发送成功。
3. **自动增高预算（[use-composer-autosize.ts](../../../pwa/src/components/pwa/use-composer-autosize.ts)）**：
   - `ownSendFooterChrome(input)` 与常态回退分支均扣除 `composerInlinePanelHeight(footer)`，防止展开面板误触发 `data-composer-budget` 压扁多行草稿或隐藏上沿渐隐。
4. **渐隐与背景层（[globals.css](../../../pwa/src/app/globals.css#L214-L228)）**：
   - `.pwa-chat-footer::before` 与 `::after` 继续按真实可见的最上方不透明表面绘制，**完整保留既有 `.pwa-queued-messages` 与 `.pwa-minimal-session-controls` 的 `--pwa-radius-xl` 例外分支**（不覆写旧 Worker 控件圆角）；新会话 `footer` 保持 `position: relative`。

### 3.2 「最新」与「重试」浮动操作组（方案 A）

- 在 `MessageComposer` / `ComposerOverlayProvider` 输出与当前 `scopeKey` 绑定的布尔态 `inlinePanelActive`（打开或退场中均为 `true`，强关或退场结束即 `false`），传给 `PwaMessageActions`：
  - `inlinePanelActive === true` 时，对 `.pwa-message-actions` 整组施加透明淡出（`opacity: 0; pointer-events: none;`）与 `inert` + `aria-hidden="true"`；
  - **不使用 `display: none`**，保留布局占位尺寸，不改变 `useComposerAutosize` 读取的 `latestHeight`；
  - 垂直定位继续锚在常态高度，杜绝短面板半截露头、上下跳动、中心/边缘误点击、Tab 聚焦与读屏播报。

---

## 4. 五入口状态机、点外关闭所有权与无障碍规格

### 4.1 统一状态机与退出动作交接

升级 [composer-overlay.tsx](../../../pwa/src/components/pwa/composer-overlay.tsx) 与 `MessageComposer`：
- 状态量：`opened`（五入口逻辑态，带 `scopeKey`）、`presented`（内嵌面板展示/退场快照，含模型子视图）、`closingMode: "idle" | "dismiss" | "commit"`、`pendingAction: { generation: number; scopeKey?: string; run: () => void } | null`；
- `new-session-workspace.tsx` 关闭顶托盘时改用最新 state/ref 比较（消除旧 render `opened` 闭包竞态）。

状态转移表：

| 当前态 | 事件 | 转移结果 |
| --- | --- | --- |
| `idle` | 点击 `+` / `/` / `模型` | 打开对应入口；已开同一入口则进入 `dismiss`；已开另一卡内入口则直接切换内容不卸载 |
| `idle` | 点击 `电脑` / `项目` | 同步关闭内嵌面板（若有）并打开目标顶托盘 Portal；反之亦然 |
| `dismiss`（普通退场中） | 点击五入口之一 | **允许中断退场直接反转重开/切换**，取消旧退场定时 |
| `idle` | 选中 `/new`、`/compact`、模型或思考 | 进入 `commit`、记录 `pendingAction`（新会话模型/思考同步置 `modelExitPending = true`，锁同步 `canSubmit`/`requestSubmit`），收起逻辑 `opened`；**`commit` 期间暂不接受同卡新开** |
| `commit` | 退场完成 / `pwa-own-send-start` 强关 / reduce 即时完成 | 若仍存活且 `generation` + `scopeKey` 匹配，重验门禁后消费一次 `pendingAction`，清空锁与状态回 `idle` |
| 任意态 | `scopeKey` 变化（含 `A→B→A`） / 断线能力失效 / 组件卸载 | 立即作废 `pendingAction`、清 `modelExitPending` 与焦点帧、废弃 `presented` 快照并回 `idle` |
| 任意打开态 | 列表重试、模型分页、切模型/思考子视图 | 保持面板打开，不触发退场；新会话命令目录与模型加载保持独立触发边界 |

### 4.2 点外关闭所有权、触屏白名单与同手势顺序

脱离三个 Mantine `Menu` 后，点外关闭不再由 Mantine 承担，**必须明确关闭所有者与按下序列顺序**：

1. **按下瞬间快照（统一最上层判定）**：
   - 在捕获阶段（`pointerdown`）先读取当前最上层打开浮层 `top`（来自 `.mantine-Menu-dropdown, .mantine-Popover-dropdown, [data-composer-inline-panel="open"]` 中的可见非 `inert` 节点）；
   - 将按下瞬间是否存在浮层的状态记录为同一次手势的阻断依据，使 [use-swipe.ts](../../../pwa/src/components/pwa/use-swipe.ts) 在同一手势中即使面板已被同步关闭，也**不会在这次按下里起手触发列表横滑**。
2. **按 `top` 严格限定白名单（不全局放行、不沿用宽泛 `[aria-expanded="true"]`）**：
   - 五入口按钮各自携带所属 `ComposerOverlayProvider` 实例标识（如 `data-composer-overlay-trigger="<providerId>"`），内嵌面板与电脑/项目 Portal 亦携带同一 `data-composer-overlay-scope="<providerId>"`；
   - **仅当 `top` 属于同一 `providerId` 的内嵌面板或电脑/项目 Portal 时**，命中同 `providerId` 的五入口触发器才进入白名单（单次直接互切，不吞 tap、不提前移走等待点击的托盘按钮，旧 Portal 关闭与回焦只针对原入口）；
   - `/` 补全态点击当前 `Textarea` 的白名单**仅在 `top` 是当前内嵌 `/` 面板且处于键入补全态时生效**；
   - 上层若打开了无关普通 Popover/Menu，绝不因五入口标记发生穿透；展开态的排队消息折叠按钮（虽带 `aria-expanded="true"`）不在白名单内，触屏首触只关面板不折起队列。
3. **关闭所有者与双输入方式分流**：
   - **非白名单触屏命中（`top` 为内嵌面板）**：由统一守卫向该内嵌面板派发显式 `dismiss` 关闭，同时吞掉本次后续合成 `click`（不显示按压反馈、不误触发送/停止或消息区；手指移动成纵向拖动仍正常滚动列表）；
   - **非白名单鼠标 / 触控笔命中（`top` 为内嵌面板）**：由内嵌面板的点外监听显式关闭面板，**不吞 `click`**（点击外部按钮/链接照常执行）；
   - **普通 Portal（非内嵌面板）**：继续由 Mantine 自行关闭，但触点只要命中任意 `[data-composer-overlay-trigger]` 就**严格按 `top` 与 `providerId` 裁决、禁止回落到旧 `[aria-expanded="true"]` 例外**（同时将普通 Portal 的自有触发器放行收紧为实际属于 `top` 的触发器），确保上层无关 Popover 打开时点下层已展开的 Composer 入口只关上层、不穿透切换下层。
4. **全局快捷键与 Escape**：
   - [keyboard-shortcuts.ts](../../../pwa/src/lib/pwa/keyboard-shortcuts.ts) 与 `pwa-workspace-layout.tsx` 识别 `[data-composer-inline-panel="open"]`（不伪造 `role="menu"`）；面板自身 `Escape` 与 `/` 文本发送快捷键检查 `hasKeyboardOverlay` 时排除自身 marker、保留更高层 Modal/Drawer 拦截；先查 `defaultPrevented` 与 IME（含 `keyCode === 229`），一次只关一层，若焦点已落到外部有效控件则不强抢。

### 4.3 键盘焦点、`/` 补全与同步原生文件选择

- **非模态 Disclosure 与局部滚动对齐**：
  - 三枚触发按钮带 `aria-expanded`，并在面板实际挂载时绑定唯一 `aria-controls`；面板为 `role="region"` + `aria-label`；当前模型/思考档位提供可读选中语义（`aria-pressed="true"` / `aria-current="true"`）；全部选项为原生 `<button type="button" data-composer-panel-item>`；
  - 经按钮键盘展开时主动聚焦面板首个有效项（Tab/Shift+Tab 保持自然顺序，不设焦点陷阱）；键入 `/` 展开时焦点留 `Textarea`，仅无修饰、非合成的方向键转入选项（无有效项时不吞光标键）；
  - 面板内 `ArrowDown` / `ArrowUp` 循环移动、`Home` / `End` 跳首末项时，使用 `focus({ preventScroll: true })` 并**仅调整 `.pwa-composer-inline-panel-scroll` 自身的 `scrollTop`**（不调用会连带滚动 `overflow: hidden` 裁切层或 `.pwa-main` 的 `scrollIntoView`）；
  - 模型子视图保留原焦点规则（进子视图聚焦「返回」、回根视图回焦原入口、异步加载/翻页致原聚焦项消失时有回退）。
- **`/` 补全与快捷键门禁**：保留 `InputEvent.insertText`、空稿触发、前缀编辑态、粘贴/IME 忽略、`blur`/`relatedTarget`、`requestSubmit()` 门禁；按钮打开 `+` 或 `模型` 且焦点回输入框时，延续原拒绝发送快捷键规则。
- **`+` 附件同步手势触发**：`FileButton` 与相机隐藏 `<input>` 常驻工具栏侧（绝不随面板卸载或被 `inert`），将稳定 chooser 回调传入内嵌 `ComposerAttachmentPanel`；点击「选择文件」或「拍照」在同步用户手势栈内直接触发并关闭面板，保留 cancel、同文件重选 reset、`File[]` 校验与只读/上传/启动门禁（含 `change` 复检）。

---

## 5. 代码改动清单

| 文件 | 改动说明 |
| --- | --- |
| `pwa/src/components/pwa/composer-inline-panel.tsx`（新增） | 统一内嵌面板外壳（三层无装饰裁切 DOM、自有退场生命周期与快照冻结、单层 WAAPI 切换过渡、同坐标系 `visualViewport` 夹紧与 `44px` 门槛、仅写 `scrollTop` 的键盘导航） |
| `pwa/src/components/pwa/composer-inline-panel.css`（新增） | `.pwa-composer-panel-slot`、`.pwa-composer-inline-panel-clip`、`.pwa-composer-inline-panel`、滚区 `max-height`、底部分隔线、圆角避让与 `[data-own-send]` 当帧隐藏 |
| [composer-command-menu.tsx](../../../pwa/src/components/pwa/composer-command-menu.tsx) | 脱离 Mantine `Menu`，改为原生 `<button type="button">` 与分组标题，保留换行、选中语义与子视图焦点回退 |
| [composer-menu-state.tsx](../../../pwa/src/components/pwa/composer-menu-state.tsx) | 新增内嵌 `ComposerAttachmentPanel`；核对并迁移导出消费者 |
| [composer-overlay.tsx](../../../pwa/src/components/pwa/composer-overlay.tsx) & [new-session-workspace.tsx](../../../pwa/src/components/pwa/new-session-workspace.tsx) | 统一五入口互斥与 `providerId` 归属标记、消除旧 render `opened` 闭包竞态；保留顶托盘 `--pwa-z-device-panel` |
| [message-composer.tsx](../../../pwa/src/components/pwa/message-composer.tsx) | 挂载 `ComposerInlinePanel` 于 `ComposerHint` 上方；落「浏览 / `dismiss` / `commit` / `pwa-own-send-start` 强关」状态机；常驻 `FileButton` 与相机 `input`；移除三个外部 Mantine `Menu` 壳 |
| [composer-menu-position.ts](../../../pwa/src/components/pwa/composer-menu-position.ts) | 移除唯一引用后删除 |
| [chat-footer-space.ts](../../../pwa/src/lib/pwa/chat-footer-space.ts)、[own-send-transition.ts](../../../pwa/src/lib/pwa/own-send-transition.ts)、[timeline-viewport-observers.ts](../../../pwa/src/lib/pwa/timeline-viewport-observers.ts)、[use-composer-autosize.ts](../../../pwa/src/components/pwa/use-composer-autosize.ts) | 全链路扣除面板高度；`OwnSendTransition` 派发 `pwa-own-send-start`；`TimelineViewportObservers` 双观察 `footer` + `slot` 并按有效高度过滤纯面板帧 |
| [pwa-app-actions.tsx](../../../pwa/src/components/pwa/pwa-app-actions.tsx)、[pwa-app.tsx](../../../pwa/src/components/pwa/pwa-app.tsx) | 由 scoped presence 统一驱动 `.pwa-message-actions` 透明淡出 + `inert` + `aria-hidden`（保留尺寸） |
| [use-outside-tap-guard.ts](../../../pwa/src/components/pwa/use-outside-tap-guard.ts)、[use-swipe.ts](../../../pwa/src/components/pwa/use-swipe.ts)、[keyboard-shortcuts.ts](../../../pwa/src/lib/pwa/keyboard-shortcuts.ts)、`pwa-workspace-layout.tsx`、`swipe-guards.ts` | 冻结按下瞬间最上层快照、按 `providerId` 限定五入口白名单、显式派发内嵌关闭并保持同一次横滑阻断 |
| [globals.css](../../../pwa/src/app/globals.css)、[pwa-controls.css](../../../pwa/src/app/pwa-controls.css)、[use-pwa-press-feedback.ts](../../../pwa/src/components/pwa/use-pwa-press-feedback.ts)、[pwa-style-guard.node.test.ts](../../../pwa/src/app/pwa-style-guard.node.test.ts) | 清理废弃浮层规则（保留 `.pwa-menu-motion` 与 `.pwa-minimal-session-controls` 圆角分支）；迁移 `HOVER_OVERRIDES`；原生按钮保留 `40/44` 视觉底、按压反馈与高对比焦点 |
| [docs/DESIGN.md](../../DESIGN.md) | 同步「Composer」「动效」「交互与菜单」「触屏点外与键盘」「留白例外」章节（前序归档 `20261205` 保留历史原文） |

---

## 6. 测试、截图、录屏与真机验收清单

### 6.1 自动化测试与直接消费者迁移
- **组件与单测**：
  - [message-composer.browser.test.tsx](../../../pwa/src/components/pwa/message-composer.browser.test.tsx)（三入口互斥/互切、`dismiss` 中反转重开、`commit` 期间拦新开与一次性交接、`menuScopeKey` 切换及 `A→B→A` 作废、同步文件选择与 cancel、`requestSubmit` 同步门禁、reduce 即时到位；分开测 `visualViewport.offsetTop` 变化、`32dvh < 44px`、实际余量不足，以及 `visualViewport` 与盒尺寸不变但停靠 `transform` 跨过 `44px` 自动收起）；
  - `composer-command-menu.node.test.tsx`、`message-composer.node.test.tsx`、`inline-icon-size.browser.test.tsx`、`pwa-controls.browser.test.tsx`（保留 Portal Menu 动效并新增内嵌行测试）、`pwa-app.browser.test.tsx`；
  - `session-navigation.browser.test.tsx`（启用命令/模型入口验证五入口双向互切与实际首发取新预设）。
- **视口、发送时钟与浮动操作组回归**：
  - `composer-viewport.browser.test.tsx`（迁移旧锚点用例为卡内边界、仅滚面板滚区不滚祖先、草稿可命中；增补**面板与草稿/附件等量反向变化致 footer 外框恒定但有效留白正确更新**的确定性用例，并断言纯面板动画不唤醒协调器）；
  - `composer-autosize.browser.test.tsx`（多行草稿不压扁、`.pwa-message-actions` 方案 A 暂藏不改变 `latestHeight`）；
  - `message-send.browser.test.tsx`（逐帧覆盖：`/` 键盘发送、按钮发送、队列自动出队时面板打开与已进入 `commit`、发送时钟提前结束无旧快照复现、回看/reduce 无时钟路径、**表单放行但应用拒绝且无时钟时不触发成功强关**；对 `.pwa-message-actions` 用 `elementFromPoint` 查中心/边缘命中并核查 Tab/可访问树）；
  - `outside-tap-guard.browser.test.tsx` & `mobile-swipe.browser.test.tsx`（五入口双向单次互切、展开态排队折叠按钮首触只关面板、发送/停止与消息区首触不穿透、**上层无关 Popover 打开时点下层当前展开的 Composer 触发器只关上层不切换下层**、鼠标点外关闭且不吞 click、关闭面板同一次手势不触发横滑、Escape 单层与 IME 229）；
  - `ui-state-conversation.browser.test.tsx`、`scroll-indicator.browser.test.tsx`、`pwa-style-guard.node.test.ts`、`pwa-layer-guard.node.test.ts`。
- **真实 Host / Real E2E**（仅迁 Composer 项，保留电脑/项目/停止的 Mantine `menuitem`）：
  - `pwa/e2e/host/{device-console,model-thinking-levels,session-commands,extension-commands}.spec.ts`、`fixture.ts` 及 `pwa/e2e/real/pi-deck-live.spec.ts`。

### 6.2 截图、录屏与真机验收
- **场景截图重拍与增补**（迁移 `devices.scene.tsx` 与 `session.scene.tsx` 的新面板/子视图就绪选择器；同步更新 [docs/assets/pwa-scenes/README.md](../../assets/pwa-scenes/README.md)；无像素变化的闭合态图不替换）：
  - 重拍：`session/desktop-slash-commands.png`（改为真实键入触发）、`session/mobile-model-picker.png`、`session/mobile-thinking-levels.png`、`session/mobile-model-loading.png`、`session/mobile-model-error.png`、`devices/desktop-new-session-models.png`、`devices/mobile-new-session-commands.png`；
  - 增补代表场景：新会话/正式会话下真正展开 `+` 附件面板（桌/窄）、窄屏正式 `/`、桌面正式模型，以及正式会话「展开面板暂藏最新按钮 / 含排队托盘」场景（原 `devices/mobile-new-session-attachments.png` 保持粘贴后草稿语义）。
- **录屏与真机**：
  - 同步 `pwa/src/test/screenshots/flows/02-workspace.mjs`、`03-conversation.mjs` 定位器并复验回放与协议审计；
  - iOS Safari / 主屏 PWA 与 Android `resizes-content` 真机实测软键盘余量、极矮兜底、触屏点外与原生文件选择/取消；
  - 全量通过 `pnpm verify`、`pnpm verify:macos`、`git diff --check`。
