# PWA 过程组 5 行自动滚底视窗与思考预览边距对齐方案

> 创建日期：2026-12-05（基线：`bugfix/261205-pwa-ui-audit-fixes` @ `b28327c` / PWA `0.0.47`）
> 相关真源：[docs/DESIGN.md](../../DESIGN.md) · [pwa/AGENTS.md](../../../pwa/AGENTS.md) · [AGENTS.md](../../../AGENTS.md)

## 1. 目标与已确认决策

优化 PWA 会话时间线中过程组（思考与工具调用）的实时展示体验，解决两个具体问题：

1. **长任务工具刷屏**：过程组运行期间不再无上限铺开所有工具调用行，避免顶飞上方对话正文、减小自动折叠时的视觉落差。
2. **思考尾部预览边距错位**：消除运行中思考内容单行横向滚动时，与工具调用行及组头在左右与上下边距上的视觉不一致。

### 已确认设计决策

| 维度 | 决策 | 说明 |
| --- | --- | --- |
| 高度策略 | **上限 5 行** | 1～5 条自然撑高不留空洞；超过 5 条封顶在 5 行高度（`calc(5 * var(--pwa-button-height))`）并向上滚动 |
| 滚窗交互 | **选项 A：纯自动滚底视窗** | 视窗使用 `overflow: hidden`、仅程序自动滚底，不截获触摸与滚轮，彻底避免移动端与主时间线抢滑屏 |
| 手动展开 | **显示完整列表** | 用户手动点击组头展开（`expansionSource === "manual"`）时解除 5 行上限，完整展示全部明细 |
| 自动折叠 | **保持既有规则** | 后续正文到达（`supersededByText`）或本轮结束（`run_end`）时照常播放 `collapse-settle` 自动收起 |
| 思考边距 | **左缘 `padding-left` 渐隐 + 垂直居中 + 右缘归零** | 未溢出时文字左缘与标题/动词对齐；横向滚动时渐隐落在左侧图标列区间，清晰文字起点与工具动词一致 |

---

## 2. 现状分析

### 2.1 过程组运行态无限撑高
- 在 [process-group.tsx](../../../pwa/src/components/pwa/process-group.tsx) 与 [process-group.css](../../../pwa/src/components/pwa/process-group.css) 中，过程组运行中默认展开（`state.expansionSource === "running"`），`.pwa-process-entries` 无最大高度约束。
- 单轮执行 10～30 次工具调用时，明细区高度可达 `360px～1320px`（桌面行高 `36px`、触控 `44px`），把当前对话顶出视口，且任务完成触发 `collapse-settle` 时画面产生较大收缩落差。

### 2.2 思考内容横向滚动的边距偏差
以标准桌面档（`--pwa-text-body: 16px`、`--pwa-space-xs: 8px`、`--pwa-button-height: 36px`）为例，当前各元素几何对比如下：

| 元素 | `padding` / `margin` | 左缘（图标 / 文本起点） | 右缘 | 垂直对齐 |
| --- | --- | --- | --- | --- |
| 组头 `.pwa-process-head` | `padding: 4px 0` | 图标 `0px` / 文案 `24px` | 箭头前 `W - 19px` | 居中 |
| 工具行 `.pwa-tool-action` | `padding: 4px 0` | 图标 `0px` / 文案 `24px` | `W`（0px） | 居中 |
| 已结束思考行 `.pwa-thinking-process-row-action` | `padding: 4px 6px 4px 0` | 图标 `0px` / 标题 `24px` | **`W - 6px`（多 6px）** | 居中 |
| 运行中思考预览 `.pwa-thinking-tail`（未溢出） | `margin: 0 0 4px 24px` | 无图标 / 文字 `24px` | `W`（0px） | **按钮 `display: block`，文字贴顶** |
| 运行中思考预览 `.pwa-thinking-tail[data-overflow]`（横向滚动） | 同上 + `mask-image: ... 2em` | **空白 `0–24px` + 渐隐 `24–52px`，有效起点右偏至 `~40–52px`** | `W`（0px） | **文字贴顶、下方留白偏大** |

可见三处具体问题：
1. **左缘双重缩进**：`margin-left: 24px` 叠加内部 `2em`（约 `28px`）左缘渐隐，横向滚动时视觉左边距明显大于工具调用行。
2. **垂直不居中**：`.pwa-thinking-tail-action` 使用 `display: block; min-height: var(--pwa-button-height); padding: 0;`，内部 `.pwa-thinking-tail` 贴在按钮顶部且带 `margin-bottom: 4px`，上下间距与工具行不对称。
3. **右缘细微差异**：已结束思考行右侧多出 `6px` 内边距，与工具行（`0`）不一致。

---

## 3. 模块一：过程组运行中 5 行自动滚底视窗

### 3.1 生效条件与状态边界

视窗模式由 `windowed` 布尔值驱动，**仅在非手动展开态启用**：

```ts
const windowed = state.expansionSource !== "manual";
```

各状态下的行为矩阵：

| `expansionSource` | `expanded` | `windowed` | 表现说明 |
| --- | --- | --- | --- |
| `"running"` | `true` | `true` | 运行中自动展开：上限 5 行，新增成员时向上平滑滚底 |
| `"retained"` | `true` | `true` | 短暂离线/停机保持展开：维持 5 行视窗，不突然撑开 |
| `"protected"` | `true` | `true` | 聚焦明细或打开阅读器暂缓收起：维持当前视窗形态，不突然跳变 |
| `"superseded"` / `"completed"` | `false` | `true` | `Collapse` 自动收起退出冻结期间保持 5 行高度直接收拢，绝不先暴涨回全量再闪缩 |
| `"manual"` | `true` | `false` | 用户主动点击组头展开：取消 5 行限制，完整显示所有明细行 |
| `"manual"` / `"history"` | `false` | — | 已收起，明细卸载 |

> **关键约束**：`data-windowed` 属性必须挂在 `Collapse` 内部的视窗节点上，而不是外层 `.pwa-process-group`。原因：[collapse.tsx](../../../pwa/src/components/pwa/collapse.tsx#L35-L36) 在退出动画期间冻结 `shown` 子树；将视窗状态留在子树内可确保自动收起时冻结画面严格维持 5 行高度与最后一次 `scrollTop`。

### 3.2 DOM 结构与样式设计

在 [process-group.tsx](../../../pwa/src/components/pwa/process-group.tsx) 中，将 `focusRegion`（`.pwa-process-entries`）作为视窗滚动宿主（或直接为其附加 `data-windowed` 与 `data-overflow-top` 属性，避免增加冗余包装层）：

- 常量配置：
  - `PROCESS_WINDOW_MAX_ROWS = 5`（不写魔法散落数值，统一由 CSS 自定义属性 `--pwa-process-window-rows: 5` 表达）。
- CSS 规则（[process-group.css](../../../pwa/src/components/pwa/process-group.css)）：
  - **视窗封顶与非交互滚动**：
    ```css
    .pwa-root .pwa-process-group .pwa-process-entries[data-windowed] {
      max-height: calc(var(--pwa-process-window-rows) * var(--pwa-button-height));
      overflow: hidden;
    }
    ```
    - 桌面细指针：`5 × 36px = 180px`；触控 / 粗指针：`5 × 44px = 220px`。
    - 1～5 条明细：`scrollHeight <= max-height`，实际高度等于内容高度，无多余空白。
    - `overflow: hidden` 彻底屏蔽原生滚动条、滚轮与触摸滑屏截获，所有滑动手势直通外层 `.pwa-message-list`。
  - **顶部溢出渐隐**：
    - 当 `windowed` 且实际存在被滚出顶部的上方内容（`scrollTop > 1` 或 `scrollHeight > clientHeight + 1`）时，挂 `data-overflow-top=""`：
    ```css
    .pwa-root .pwa-process-group .pwa-process-entries[data-windowed][data-overflow-top] {
      mask-image: linear-gradient(to bottom, transparent, black var(--pwa-space-lg));
    }
    ```
    - 渐隐高度取通用间距 token `--pwa-space-lg`（`24px`），不引入未登记字面量，完全通过 `pwa-style-guard`。
    - 相邻明细间的 1px 短竖线（`::before`）会随顶部行自然淡出，无生硬截断感。

### 3.3 自动向上滚动实现策略

封装专用 Hook `useProcessEntriesWindow(ref, windowed, contentKey)`（置于 `pwa/src/components/pwa/`，保持单一职责且单个函数不超 120 行）：

1. **目标位置计算**：
   - `targetTop = Math.max(0, node.scrollHeight - node.clientHeight)`。
   - 同步刷新 `node.toggleAttribute("data-overflow-top", targetTop > 1)`。
2. **首次溢出 / 瞬时场景 vs 增量追加场景**：
   - **瞬时贴底**：首次挂载（例如切回已在运行的长过程组）、`prefers-reduced-motion: reduce`、窗口尺寸/字号变化（`ResizeObserver`）或 `targetTop <= currentTop`（内容缩短）时，直接写入 `node.scrollTop = targetTop`，不播放多余过渡。
   - **增量向上平滑滚动**：在已挂载且 `windowed === true` 期间追加新行导致 `targetTop > node.scrollTop` 时，复用 [timeline-follow-motion.ts](../../../pwa/src/lib/pwa/timeline-follow-motion.ts) 的 `FollowMotionClock`（时钟时长取 `readPwaMotionDuration("--pwa-duration-reorder")` 即 `280ms`，曲线沿用 `--pwa-ease-content` 临界阻尼弹簧），通过 `requestAnimationFrame` 平滑推进 `node.scrollTop` 至最新 `targetTop`。
   - **连续追加不卡顿**：动画进行中若又有新工具到来，继续沿当前 `scrollTop` 向新的 `targetTop` 平滑收敛，不重置抖动；卸载或切换为 `windowed === false` 时立即取消 `rAF` 与时钟，并在 `windowed === false` 时复位 `node.scrollTop = 0`、移除 `data-overflow-top`。
3. **与键盘焦点的协同**：
   - 当焦点位于明细内部（`focusRegion.contains(document.activeElement)`），若用户按 `Tab` / `Shift+Tab` 导航至上方行，监听 `focusin` 不强行拉回底部（或在下一次成员追加前保留用户当前聚焦行的可见性）；由于 `focusRegion` 已触发 `protectedReading`，此时过程组也不会被自动收起。

### 3.4 与既有机制的兼容性核对

| 既有模块 | 交互路径 | 兼容性结论 |
| --- | --- | --- |
| [conversation-timeline.tsx](../../../pwa/src/components/pwa/conversation-timeline.tsx#L254-L273) | 折叠前测量 `:scope > .pwa-process-details` 的 `getBoundingClientRect().height` 通知视口协调器 | 实测值即为 `≤ 5` 行高度，自动兼容，无需额外特判 |
| [collapse.tsx](../../../pwa/src/components/pwa/collapse.tsx) | 退出期冻结 `shown` 子树并播放 `collapse-settle` | `data-windowed` 在 `shown` 内，且 DOM 节点复用保留 `scrollTop`，收起平滑不跳变 |
| [tool-indicator-visibility.tsx](../../../pwa/src/components/pwa/tool-indicator-visibility.tsx#L21-L36) | 遍历祖先 `overflowY !== "visible"` 计算旋转图标裁剪交集 | 自动滚底保证最新运行工具位于底部可见区；即使并行工具较多，组头旋转图标始终在窗口外可见，不会误触 `Working…` |
| [use-timeline-viewport.ts](../../../pwa/src/lib/pwa/use-timeline-viewport.ts) | 运行中过程组声明 `data-viewport-live="true"`，外层时间线跟随最新输出 | 1～5 行期间随高度增长平滑跟随；超过 5 行后过程组外框高度稳定，不再频繁推挤外层滚动条 |

---

## 4. 模块二：思考尾部预览边距与对齐修复

### 4.1 左侧 `padding-left` + 图标列渐隐

修改 [process-group.css](../../../pwa/src/components/pwa/process-group.css#L131-L143) 与 [thinking-tail-preview.tsx](../../../pwa/src/components/pwa/thinking-tail-preview.tsx#L37-L42)：

1. **样式调整**：
   ```css
   .pwa-root .pwa-process-group .pwa-thinking-tail {
     box-sizing: border-box;
     width: 100%;
     height: calc(var(--pwa-text-list) * var(--pwa-leading-ui));
     margin: 0;
     padding-left: calc(var(--pwa-text-body) + var(--pwa-space-xs));
     overflow: hidden;
     display: flex;
     justify-content: flex-end;
     color: var(--pwa-secondary);
     font: var(--pwa-weight-regular) var(--pwa-text-list)/var(--pwa-leading-ui) var(--pwa-font-ui);
   }
   .pwa-root .pwa-process-group .pwa-thinking-tail::after { content: ""; flex: 1 0 0; }
   .pwa-root .pwa-process-group .pwa-thinking-tail[data-overflow] {
     mask-image: linear-gradient(to right, transparent, black calc(var(--pwa-text-body) + var(--pwa-space-xs)));
   }
   .pwa-root .pwa-process-group .pwa-thinking-tail > p { flex: none; margin: 0; white-space: pre; }
   ```
   - **未溢出时**：`::after` 占满剩余空间，将 `<p>` 推在 `padding-left` 边界（即 `var(--pwa-text-body) + var(--pwa-space-xs)`，`24px`），与组头思考标题和工具动词左缘精准对齐；无遮罩。
   - **横向溢出滚动时**：`::after` 宽缩为 `0`，`justify-content: flex-end` 使最新文字贴齐右缘（`W`），旧文字向左溢出进入 `0～24px` 区间（原本空置的图标列 + gap），并由 `mask-image` 在 `0～24px` 内从透明平滑渐隐至 `24px` 处 100% 不透明。
   - **最终视觉结果**：
     - 渐隐消失边界 = `0px`（与工具图标左缘、正文左缘对齐）；
     - 100% 清晰文字左缘 = `24px`（与工具动词、组头思考标题左缘对齐）；
     - 同步适配大字号（`--pwa-text-body` 放大时，`padding-left` 与渐隐宽度同步联动）。

2. **溢出判定公式同步更新**（[thinking-tail-preview.tsx](../../../pwa/src/components/pwa/thinking-tail-preview.tsx#L37-L42)）：
   - 因为容器改为带 `padding-left`，可用内容区宽度为 `contentWidth = node.clientWidth - paddingLeft`（其中 `paddingLeft = Number.parseFloat(getComputedStyle(node).paddingLeft) || 0`）。
   - 判定条件更新为：`line.offsetWidth > contentWidth`（短于等于内容区时不触发 `data-overflow`，超过内容区即触发向左溢出与左缘渐隐）。
   - **兼容性说明**：原 [process-group.browser.test.tsx](../../../pwa/src/components/pwa/process-group.browser.test.tsx#L382) 与 [L471](../../../pwa/src/components/pwa/process-group.browser.test.tsx#L471) 校验的是未溢出时文字左缘与标题左缘对齐；改为测量 `<p>` 左缘（`rect(line).left`）与标题左缘相等，同时补充验证外盒左缘对齐 `root` 左缘、`data-overflow` 时右缘贴齐且遮罩宽度匹配 `paddingLeft`。

### 4.2 垂直居中与非 `headingInHead` 兜底间距

- 修改 `.pwa-thinking-tail-action`（[process-group.css](../../../pwa/src/components/pwa/process-group.css#L72-L84)）：
  - 由 `display: block;` 改为 `display: flex; align-items: center;`，内部 `.pwa-thinking-tail-collapse` 设 `width: 100%; min-width: 0;`，使预览行在 `var(--pwa-button-height)` 内像工具行一样严格垂直居中。
  - 若处于非 `headingInHead`（思考标题与预览同在一个明细行内，预留的静态结构分支），仅通过 `.pwa-thinking-process-row:not([data-heading-in-head]) .pwa-thinking-tail { margin-bottom: var(--pwa-space-2xs); }` 保留紧凑下边距，不影响 `headingInHead` 的垂直居中。

### 4.3 右侧内边距统一

- 将 `.pwa-thinking-process-row-action, .pwa-thinking-process-row-static`（[process-group.css](../../../pwa/src/components/pwa/process-group.css#L103-L120)）的 `padding: 4px 6px 4px 0;` 统一为 `padding: 4px 0;`，与 `.pwa-tool-action`（`padding: 4px 0`）和 `.pwa-thinking-tail`（右缘 `0`）完全一致。

---

## 5. 文件改动清单

| 文件 | 改动类型 | 具体内容 |
| --- | --- | --- |
| `pwa/src/components/pwa/use-process-entries-window.ts` | 新增 | 封装 5 行视窗自动滚底、顶部溢出标记、`ResizeObserver` 监听与 `FollowMotionClock` 平滑推进逻辑 |
| `pwa/src/components/pwa/process-group.tsx` | 修改 | 推导 `windowed = state.expansionSource !== "manual"`，挂载 `data-windowed` 并接入 `useProcessEntriesWindow` |
| `pwa/src/components/pwa/process-group.css` | 修改 | 新增 5 行视窗样式与顶部渐隐；修复 `.pwa-thinking-tail` 左缘 `padding-left` + 渐隐、`.pwa-thinking-tail-action` 垂直居中、`.pwa-thinking-process-row-action` 右内边距 |
| `pwa/src/components/pwa/thinking-tail-preview.tsx` | 修改 | 溢出测量减去 `paddingLeft`（对比 `line.offsetWidth > node.clientWidth - paddingLeft`） |
| `pwa/src/components/pwa/process-group.browser.test.tsx` | 修改 | 补充 5 行视窗、自动滚底、手动展开全量显示、自动收起不跳变、思考预览左右/上下对齐断言，更新受影响旧断言 |
| `pwa/src/components/pwa/message-list.browser.test.tsx` | 核对/按需补充 | 核对多工具运行中自动滚底、正文接续自动折叠及视口跟随测试 |
| `docs/DESIGN.md` | 修改 | 更新「过程组（思考与工具）」章节：补充运行中 5 行上限滚底视窗、手动展开全量显示与思考尾部预览渐隐对齐规则 |
| `docs/assets/pwa-scenes/` | 核对/按需重拍 | 检查已有 99 张场景是否受影响；如界面变化或需补运行态长工具组/思考预览场景，按 `pwa/AGENTS.md` 同步更新并记录 |

---

## 6. 测试与验收门禁

实施完成后按以下顺序执行全套验证：

1. **静态与样式守卫**：
   - `pnpm --filter pwa typecheck`
   - `pnpm --filter pwa lint`
   - `pnpm --filter pwa test:unit`（重点覆盖 `pwa-style-guard.node.test.ts` 与 `scene-manifest.node.test.ts`）
2. **定向浏览器组件测试**（覆盖桌面 `1280` 与窄屏 `320`/`402`、浅色/深色、大字号与 `prefers-reduced-motion: reduce`）：
   - `pnpm --filter pwa exec vitest run --project browser --browser.fileParallelism=false src/components/pwa/process-group.browser.test.tsx src/components/pwa/message-list.browser.test.tsx src/components/pwa/motion-choreography.browser.test.tsx`
   - 核心新增断言清单：
     - 1～5 条运行明细时，`.pwa-process-entries` 高度等于实际条数高度，不挂 `data-overflow-top`；
     - 第 6、7、8 条运行明细进入时，`.pwa-process-entries` 高度严格等于 `5 * buttonHeight()`，自动滚底露出最后 5 条并挂 `data-overflow-top`；
     - 滚轮/触摸事件作用在 5 行视窗上时不改变 `.pwa-process-entries` 的 `scrollTop`（由外层列表承接）；
     - 本轮结束或正文接续自动折叠时，退出冻结期间维持 5 行高度直接收拢（无瞬时撑高），结束后卸载；
     - 结束后（或运行中）手动点击组头展开，解除 `data-windowed` 完整渲染全部 8 条且无 `data-overflow-top`；
     - 思考尾部预览未溢出时 `<p>` 左缘与标题左缘一致、无 `data-overflow`；溢出横向滚动时外盒左缘对齐 `root` 左缘、渐隐区等于 `paddingLeft`、右缘贴齐、按钮内垂直居中；
     - 已结束思考行右侧内边距与工具调用行一致（`0px`）。
3. **截图核对与完整仓库验证**：
   - 按 `AGENTS.md` 核对受影响 PWA 截图场景；
   - 运行根级 `pnpm verify` 与 `git diff --check`。

---

## 7. 风险与边界核对

| 风险点 | 防护措施 |
| --- | --- |
| 自动收起第一帧 5 行突然展开成 20 行再缩起 | `data-windowed` 留在 `Collapse` 冻结子树内，且 `superseded`/`completed` 时仍为 `true` |
| 大字号或触控模式下 5 行高度算错 | 高度完全使用 `calc(var(--pwa-process-window-rows) * var(--pwa-button-height))`，滚底偏移基于实时 `scrollHeight - clientHeight`，不硬编码像素 |
| 思考预览未溢出时误触发渐隐吃掉开头 | `ThinkingTailPreview` 使用 `line.offsetWidth > node.clientWidth - paddingLeft`（加 1px 浮点容差避免子像素误判） |
| 连续快速追加工具导致多次 rAF 重叠 | `useProcessEntriesWindow` 每次更新复用/替换单一活跃时钟并在 cleanup 中 `cancelAnimationFrame` 与 `clock.cancel()` |
| CSS 静态守卫失败 | 所有间距、渐隐宽度、时长与曲线均使用现有 `--pwa-*` token，不引入未经登记的 `px` 字面量或 `translateY` 像素值 |
