# PWA 过程组默认折叠与思考预览边距对齐方案

> 创建日期：2026-12-05 · 更新日期：2026-12-05（基线：`main` @ `c3f4484` / PWA `0.0.47`）
> 相关真源：[docs/DESIGN.md](../../DESIGN.md) · [pwa/AGENTS.md](../../../pwa/AGENTS.md) · [AGENTS.md](../../../AGENTS.md)
> 方案演进：初稿曾评估「运行中上限 5 行自动滚底视窗」，最终拍板收敛为更克制的 **方案 A（默认全部折叠）**，保留组头实时活动播报与按需手动展开。

## 1. 目标与已确认决策

优化 PWA 会话时间线中过程组（思考与工具调用）的实时展示体验，解决两个具体问题：

1. **长任务工具刷屏与收起跳动**：运行中的过程组不再默认展开全部明细行，改为全程默认折叠，只由组头单行实时播报当前步骤，避免撑高屏幕以及完成后整块收起的视觉落差。
2. **思考尾部预览边距错位**：消除用户手动展开运行中过程组查看思考内容、思考尾部预览单行横向滚动时，与工具调用行及组头在左右与上下边距上的视觉不一致。

### 已确认设计决策

| 维度 | 决策 | 说明 |
| --- | --- | --- |
| 默认展开策略 | **方案 A：运行中默认全部折叠** | 无论工具调用还是思考，运行中过程组均默认收起（恒定 1 行组头，44px），不再自动展开明细 |
| 运行中实时反馈 | **复用既有组头实时态** | 收起时组头已支持实时显示当前工具（动词 + 对象，并行附加 `+N`，失败亮红标）或当前思考标题，结束后切为分类摘要 |
| 手动展开 | **显示完整列表且不自动合上** | 用户手动点击组头展开（`expansionSource === "manual"`）时完整展示全部明细；后续正文到达、本轮结束或短暂断线均保持用户选择，不强制折叠 |
| 正文显示衔接 | **取消无谓的 280ms 收起等待** | 过程组默认本就处于收起态，紧接过程组的正文不再无条件等待 `--pwa-duration-collapse-settle`（280ms）才出字 |
| 思考边距 | **左缘 `padding-left` 渐隐 + 垂直居中 + 右缘归零** | 手动展开运行中过程组时，未溢出文字左缘与标题/动词对齐；横向滚动时渐隐落在左侧图标列区间，清晰文字起点与工具动词一致 |

---

## 2. 现状分析

### 2.1 过程组运行态默认展开的连锁影响
- 在 [process-group-state.ts](../../../pwa/src/components/pwa/process-group-state.ts#L34-L43) 中，`expansionState` 当前对 `running` 返回 `{ expanded: true, expansionSource: "running" }`。
- 单轮执行 10～30 次工具调用时，明细区高度可达 `360px～1320px`（桌面行高 `36px`、触控 `44px`），把上方对话顶出视口，完成后播放 `collapse-settle` 产生明显高度落差。
- 为了配合“展开 → 自动收起”的编排，[stream-display-buffer.ts](../../../pwa/src/lib/pwa/stream-display-buffer.ts#L331-L339) 与 [L465-L481](../../../pwa/src/lib/pwa/stream-display-buffer.ts#L465-L481) 在紧接过程组的正文到达时，会刻意挂起 `awaitingSettle: true` 等待 `280ms`；改为默认折叠后，若不清理该无条件等待，正文会在并无收起动画的情况下白白延迟 `280ms`。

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

## 3. 模块一：过程组默认全部折叠

### 3.1 展开状态规则收敛（[process-group-state.ts](../../../pwa/src/components/pwa/process-group-state.ts#L34-L43)）

调整 `expansionState` 的默认规则，去掉「运行中自动展开」：

```ts
/**
 * 展开优先级：手动 > 阅读保护 > 后续正文让位 > 本轮结束 > 运行默认收起 > 保持 > 历史收起。
 * 默认始终收起，由组头实时呈现当前活动与分类摘要；只有用户手动展开（或阅读保护期间）才展开明细。
 */
function expansionState(group: ProcessGroup, context: ProcessContext, running: boolean, settled: boolean): Pick<ProcessGroupState, "expanded" | "expansionSource"> {
  const manual = processExpansion(group.entries, context.choices);
  if (manual !== undefined) return { expanded: manual.expanded, expansionSource: "manual" };
  if (context.protectedReading) return { expanded: true, expansionSource: "protected" };
  if (context.supersededByText && settled) return { expanded: false, expansionSource: "superseded" };
  if (context.completion !== undefined) return { expanded: false, expansionSource: "completed" };
  if (running) return { expanded: false, expansionSource: "running" };
  if (context.previousExpanded !== undefined) return { expanded: context.previousExpanded, expansionSource: "retained" };
  return { expanded: false, expansionSource: "history" };
}
```

各状态下的行为矩阵：

| 场景 | `expanded` | `expansionSource` | 呈现表现 |
| --- | --- | --- | --- |
| 运行中首次出现（工具或思考） | `false` | `"running"` | 默认折叠；组头实时显示当前工具（+`+N`）或当前思考标题，左槽为运行色旋转图标 / 灯泡 |
| 运行中用户手动点击组头展开 | `true` | `"manual"` | 展开完整明细列表，并按既有规则申请阅读锁（暂停自动跟随） |
| 手动展开后，后续正文到达 / 本轮结束 / 短暂断线 | `true` | `"manual"` | 尊重用户手动选择，不自动合上 |
| 默认折叠态下，后续正文到达或本轮结束 | `false` | `"superseded"` / `"completed"` | 保持折叠，无高度收起动画；组头由当前活动平滑淡入切为分类摘要（纯思考组保留最后标题） |
| 极少数非手动展开（如 `protectedReading`）解除后 | `false` | `"superseded"` / `"completed"` | 仍兼容既有 `isSettleCollapse` 平滑收起与 `useSettlingTurns` 编排 |
| 首次加载的历史记录 | `false` | `"history"` / `"completed"` | 直接折叠，不播放动画 |

### 3.2 正文出字延迟（`awaitingSettle`）清理

核对 [stream-display-buffer.ts](../../../pwa/src/lib/pwa/stream-display-buffer.ts#L331-L339) 与 [L465-L481](../../../pwa/src/lib/pwa/stream-display-buffer.ts#L465-L481)：
- 此前 `StreamDisplayBuffer` 无法感知 UI 层的展开态，只能假设“过程组在运行中总是展开的”，因此每当正文紧接过程组出现时都强制扣留 `280ms`（`awaitingSettle: true`）等组收起。
- 改为默认折叠后，常态下**根本没有展开的过程组需要收起**；用户手动展开的组按规则也不会自动收起。因此应移除 `StreamDisplayBuffer` 中针对过程组的无条件 `280ms` `settle` 扣留，使正文在工具/思考完成后立即按流式节奏放出，不再白等 `280ms`。
- [use-turn-activity.ts](../../../pwa/src/components/pwa/use-turn-activity.ts#L71-L89) 的 `useSettlingTurns` 仅在真实发生 `expanded: true -> isSettleCollapse` 转变时才延迟紧随行的淡入，天然无副作用，可保留兜底。

### 3.3 既有联动机制核对

| 既有模块 | 交互路径 | 联动结论 |
| --- | --- | --- |
| [process-group.tsx](../../../pwa/src/components/pwa/process-group.tsx#L123-L170) | 收起态组头渲染 `ToolCallCopy` + `+N` / `ThinkingProcessHeading` / 失败角标 / 分类摘要 | 既有实现已完备，且无需再出现「组头与明细同时转两个圈」的重复感 |
| [tool-indicator-visibility.tsx](../../../pwa/src/components/pwa/tool-indicator-visibility.tsx) | 组头在收起态为当前运行工具注册 `indicatorRef` | 运行工具图标始终在组头可见，不会误触发底部 `Working…`；思考灯泡本就为静态图标，停滞仍由 `Working…` 兜底 |
| [use-process-presentation.ts](../../../pwa/src/components/pwa/use-process-presentation.ts#L77) | `readingInline` 仅在手动展开时申请阅读位置锁 | 默认折叠完全不影响自动跟随，手动展开仍正常保持阅读位置 |
| [conversation-timeline.tsx](../../../pwa/src/components/pwa/conversation-timeline.tsx#L244-L274) | 仅在 `expanded` 由 `true` 变 `false` 且 `removed > 0` 时通知视口收起 | 默认收起时不再产生无谓的折叠通知与视口回拉 |

---

## 4. 模块二：思考尾部预览边距与对齐修复

> 说明：即使默认全部折叠，用户手动点击组头展开运行中的思考过程组时，仍会渲染单行横向滚动的 `.pwa-thinking-tail`；同时已结束思考行 `.pwa-thinking-process-row-action` 也在展开后可见，因此以下对齐修复一并实施。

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
   - **未溢出时**：`::after` 占满剩余空间，将 `<p>` 推在 `padding-left` 边界（即 `var(--pwa-text-body) + var(--pwa-space-xs)`，桌面 `24px`），与组头思考标题和工具动词左缘精准对齐；无遮罩。
   - **横向溢出滚动时**：`::after` 宽缩为 `0`，`justify-content: flex-end` 使最新文字贴齐右缘（`W`），旧文字向左溢出进入 `0～24px` 区间（原本空置的图标列 + gap），由 `mask-image` 在 `0～24px` 内从透明平滑渐隐至 `24px` 处 100% 不透明。
   - **最终视觉结果**：
     - 渐隐消失边界 = `0px`（与工具图标左缘、正文左缘对齐）；
     - 100% 清晰文字左缘 = `24px`（与工具动词、组头思考标题左缘对齐）；
     - 随 `--pwa-text-body` 字号档位自动等比缩放。

2. **溢出判定公式同步更新**（[thinking-tail-preview.tsx](../../../pwa/src/components/pwa/thinking-tail-preview.tsx#L37-L42)）：
   - `paddingLeft = Number.parseFloat(getComputedStyle(node).paddingLeft) || 0`
   - 判定条件：`line.offsetWidth > node.clientWidth - paddingLeft + 1`（`1px` 容差防子像素误判）。

### 4.2 垂直居中与非 `headingInHead` 兜底间距

- 修改 `.pwa-thinking-tail-action`（[process-group.css](../../../pwa/src/components/pwa/process-group.css#L72-L84)）：
  - 由 `display: block;` 改为 `display: flex; align-items: center;`，内部 `.pwa-thinking-tail-collapse` 设 `width: 100%; min-width: 0;`，使预览行在 `var(--pwa-button-height)` 内与工具调用行一致垂直居中。
  - 非 `headingInHead` 分支通过 `.pwa-thinking-process-row:not([data-heading-in-head]) .pwa-thinking-tail { margin-bottom: var(--pwa-space-2xs); }` 保留紧凑下边距。

### 4.3 右侧内边距统一

- 将 `.pwa-thinking-process-row-action, .pwa-thinking-process-row-static`（[process-group.css](../../../pwa/src/components/pwa/process-group.css#L103-L120)）的 `padding: 4px 6px 4px 0;` 统一为 `padding: 4px 0;`，与 `.pwa-tool-action` 和 `.pwa-thinking-tail` 的右缘 `0` 一致。

---

## 5. 文件改动清单

| 文件 | 改动类型 | 具体内容 |
| --- | --- | --- |
| `pwa/src/components/pwa/process-group-state.ts` | 修改 | `expansionState` 在 `running` 时默认返回 `{ expanded: false, expansionSource: "running" }` |
| `pwa/src/lib/pwa/stream-display-buffer.ts` | 修改 | 移除紧接过程组正文的无条件 `280ms` `awaitingSettle` 扣留，保持正文及时放出 |
| `pwa/src/components/pwa/process-group.css` | 修改 | 修复 `.pwa-thinking-tail` 左缘 `padding-left` + 图标列渐隐、`.pwa-thinking-tail-action` 垂直居中、`.pwa-thinking-process-row-action` 右内边距归零 |
| `pwa/src/components/pwa/thinking-tail-preview.tsx` | 修改 | 溢出判定减去 `paddingLeft`（含 1px 容差） |
| `pwa/src/components/pwa/process-group-state.node.test.ts` | 修改 | 更新运行中默认收起、手动展开优先级及 `retained`/`protected` 语义测试 |
| `pwa/src/components/pwa/process-group.browser.test.tsx` | 修改 | 更新默认折叠态断言；测明细行与思考预览的用例先显式展开；新增思考预览未溢出/溢出左右与上下边距对齐断言 |
| `pwa/src/components/pwa/motion-choreography.browser.test.tsx` / `pwa/src/lib/pwa/stream-structure-gate.node.test.ts` | 修改 | 对齐默认折叠与去除无条件 `awaitingSettle` 后的编排断言 |
| `pwa/src/components/pwa/message-list.browser.test.tsx` / `pwa/src/lib/pwa/use-timeline.browser.test.tsx` / `pwa/src/dev/ui-state-conversation.browser.test.tsx` | 核对并更新 | 检查假设运行态过程组默认展开的测试与夹具，按需改为显式展开或断言收起态组头 |
| `docs/DESIGN.md` | 修改 | 更新「过程组（思考与工具）」与「动效」编排说明：运行中默认收起、正文不再等待过程组自动收起、思考尾部预览左缘渐隐与对齐规则 |
| `docs/assets/pwa-scenes/` | 核对/按需重拍 | 检查 99 张场景图是否有受影响画面；如界面有变，按 `pwa/AGENTS.md` 重拍受影响场景并更新索引 |

---

## 6. 测试与验收门禁

实施完成后按以下顺序执行全套验证：

1. **类型、Lint 与 Node 单测**：
   - `pnpm --filter pwa typecheck`
   - `pnpm --filter pwa lint`
   - `pnpm --filter pwa test:unit`（包含 `process-group-state.node.test.ts`、`stream-structure-gate.node.test.ts`、`pwa-style-guard.node.test.ts`、`scene-manifest.node.test.ts`）
2. **定向浏览器组件测试**（桌面 `1280` 与窄屏 `320`/`402`、浅色/深色、大字号与 `prefers-reduced-motion: reduce`）：
   - `pnpm --filter pwa exec vitest run --project browser --browser.fileParallelism=false src/components/pwa/process-group.browser.test.tsx src/components/pwa/message-list.browser.test.tsx src/components/pwa/motion-choreography.browser.test.tsx src/lib/pwa/use-timeline.browser.test.tsx`
   - 核心验收断言：
     - 运行中过程组首次挂载即 `aria-expanded="false"`，不挂载 `.pwa-process-details`，组头实时展示当前工具（含并行 `+N`、失败角标）或当前思考标题；
     - 运行中或结束后手动点击组头展开，完整渲染所有明细行，且后续正文到达/本轮结束不自动收起；
     - 紧接过程组的正文不再空等 280ms，立即进入流式放出；
     - 手动展开运行中思考组后，`.pwa-thinking-tail` 未溢出时 `<p>` 左缘对齐组头标题左缘且无 `data-overflow`；横向溢出时外盒左缘对齐 `root` 左缘、渐隐区宽度等于 `paddingLeft`、右缘贴齐、在按钮内垂直居中；
     - 已结束思考行右侧内边距与工具调用行一致（`0px`）。
3. **截图核对与完整仓库验证**：
   - 核对并按需重拍受影响的 PWA 场景截图；
   - 运行根级 `pnpm verify` 与 `git diff --check`。

---

## 7. 风险与边界核对

| 风险点 | 防护措施 |
| --- | --- |
| 运行中默认折叠后，工具状态图标不可见导致误触发底部 `Working…` | 组头收起态已为当前运行工具注册 `useToolIndicatorRef(runningKeys)`，单测显式验证运行工具期间不触发 `Working…` |
| 移除 `awaitingSettle` 后，流式正文与刚结束的工具行挤在同一帧 | `StreamStructureGate` 的 120ms 行间隔仍然保留，保证前一条过程成员与后续正文有自然节拍，不再额外叠 280ms 空等 |
| 大量既有 browser 测试默认假设运行中过程组已展开 | 实施时先跑全量受影响测试清单，逐条区分「应断言默认收起态」与「测展开明细需先点击组头」，不盲目删测试 |
| 思考预览未溢出时因浮点宽度误触发左缘渐隐 | 溢出判定加 `1px` 容差（`line.offsetWidth > node.clientWidth - paddingLeft + 1`），并覆盖 320/402/1280 与大字号用例 |
| CSS 静态守卫失败 | 所有间距、渐隐宽度与对齐规则均使用现有 `--pwa-*` token，不引入未经登记的 `px` 字面量 |
