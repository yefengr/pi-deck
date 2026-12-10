# PWA 自动化截图与交互录屏机制方案

> 创建日期：2026-12-05（基线：`main` @ `5edd831` / PWA `0.0.47`）
>
> 归档：静态场景清单、重拍守卫、4 条双端录屏及后续界面一致性修复已由 [PR #11](https://github.com/yefengr/pi-deck/pull/11) 合入。本文保留历史方案；场景数量和当前运行命令以截图索引为准。
>
> 相关真源：[docs/DESIGN.md](../../DESIGN.md) · [docs/assets/pwa-scenes/README.md](../../assets/pwa-scenes/README.md) · [pwa/AGENTS.md](../../../pwa/AGENTS.md)

## 1. 目标与结论

采用**方案 A（混合机制）**：以**高清静态截图（PNG）**继续作为仓库内视觉基线与 PR 审查真源，同时补配**按需本地交互录屏（WebM）**用于验收弹簧动效、转场与连续操作流。两套能力共享同一套纯 TypeScript 合成数据与内存假 Relay 实现，不引入额外第三方依赖，不连接真实设备或生产环境。

核心交付分两阶段推进（本方案聚焦第一阶段，不改动线上业务界面样式）：

1. **阶段一（本方案范围）**：先跑通「两张代表图确定性连拍 + 一条真实 `PwaApp`/`PeerChannel` 双端录屏」的第一道门禁 → 补全单测与静态守卫 → 全量补齐场景并经独立 staging 校验后逐文件更新 → 扩齐 4 条交互动线录屏与本地回放审阅页。
2. **阶段二（后续独立推进）**：基于补全后的完整截图与录屏，逐项排查并修复界面不协调与样式问题。

## 2. 现状分析（基于 `5edd831` 最新代码）

当前仓库内 `docs/assets/pwa-scenes/` 已提交 **85 张**截图并与 `README.md` 一致，但实查代码存在 6 处明显问题：

| 问题 | 代码位置 | 影响 |
| --- | --- | --- |
| 脚本产出与已提交图片不一致 | `pwa/src/test/screenshots/session.scene.tsx`（L74–L91） | 仍在产出未收录的 `mobile-history-list` 与 `desktop-offline-history`（与 `devices` 场景重叠），重拍会立刻冒出 2 张孤儿图 |
| 场景清单与 README 分离 | `pwa/src/test/screenshots/*.scene.tsx`、`docs/assets/pwa-scenes/README.md` | 增删场景易遗漏索引或留存孤儿 PNG，旧 PNG 可能掩盖漏拍 |
| `readers` 场景仍挂载旧导航 | `pwa/src/test/screenshots/readers-fixtures.tsx` | 9 张桌面阅读器截图左侧栏仍是已淘汰的「在线 Pi / 本地历史」 |
| 移动端未启用触屏媒体特性 | `pwa/vitest.scenes.config.ts`、`scenes.tsx` | 移动图按 `pointer: fine` 渲染，看不到 44px 胶囊按钮、17px 触控基准与常显行尾操作图标 |
| 未固定日期与时区 | `scenes.tsx`、`session.scene.tsx` | 同一次脚本在不同时间/时区重拍会改变时间显示（如 `08:27` vs `11:16`、上海 vs UTC），污染 PR diff |
| 现有夹具强绑定 `vi.mock` 且缺分支单测 | `startup/devices/session-fixtures.tsx`、`pwa-startup.node.test.tsx` | 独立 Vite 录屏无法直接复用 `vi.mock` 夹具；3 个拟删启动失败截图对应的分支尚未在单测中显式断言 |

## 3. 总体架构与产出边界

```text
pwa/src/test/screenshots/
├─ shared/                       # 【新增】纯 TS 共享层（无 vitest/vi.mock 依赖）
│  ├─ demo-data.ts               # 合成设备、项目、会话、时间线、文件与工具详情数据
│  ├─ memory-relay.ts            # 内存假 RelayClient（统一承载 control + session 路由，保留真实 PeerChannel）
│  └─ seed-workspace.ts          # 浏览器 IndexedDB / localStorage 场景初始化与控制句柄
├─ scene-manifest.ts             # 【新增】唯一真源：分组顺序、SceneId、布局、标题
├─ scene-manifest.node.test.ts   # 【新增】Node 守卫：校验 清单 ↔ 磁盘PNG ↔ README ↔ scene调用
├─ scenes.tsx                    # 【升级】固定演示时间戳（不冻结 Date.now）、外观/字号/语言、稳定态采集与 staging 写入
├─ onboarding.scene.tsx          # 启动、安装与配对（4 张代表失败页，按 SceneId 调用）
├─ devices.scene.tsx             # 跨电脑工作区与电脑管理（补齐 9 个新场景）
├─ session.scene.tsx             # 会话交互、命令与历史（去重 2 处旧出图，补齐 7 个新场景）
├─ readers.scene.tsx             # 阅读器与文件（升级新版跨电脑侧栏）
├─ settings.scene.tsx            # 设置与帮助（补齐大字号场景）
└─ flows/                        # 【新增】4 条端到端交互录屏脚本与节点断言

pwa/
├─ vite.recordings.config.ts     # 【新增】仅录屏用的 Vite 配置（alias 注入 memory-relay，不污染生产构建）
├─ scripts/
│  ├─ sync-pwa-scenes.mjs        # 【新增】staging 全集校验、逐文件替换 + 生成 README.md；支持 --check / --commit-staging
│  └─ record-pwa-flows.mjs       # 【新增】Playwright 满屏录屏（screencast 首帧零点）+ 内嵌索引的本地回放页

产出目录：
├─ docs/assets/pwa-scenes/       # 进 Git：99 张高清静态 PNG + 自动生成的 README.md
├─ .pi/tmp/pwa-scenes-staging/   # 不进 Git：全量重拍先写入独立空临时目录，全集校验通过再逐文件替换
└─ .pi/tmp/pwa-recordings/       # 不进 Git：全分辨率 WebM + 内嵌节点索引的 index.html 慢放审阅页
```

## 4. 模块一：声明式清单、staging 安全发布与静态守卫

### 4.1 唯一真源 `scene-manifest.ts`
定义强类型数组 `PWA_SCENE_GROUPS`，每项声明 `id`（`SceneId`）、`group`、`row`、`layout`、`label`。`captureScene(id)` 仅接受合法 `SceneId`，编译期防拼写或漏登记。

### 4.2 独立 staging 校验 + 逐文件替换（`sync-pwa-scenes.mjs`）
macOS 下 Node `fs.rename` 不能直接覆盖非空目录（`ENOTEMPTY`），先删再换又会在中断时丢失基线，因此采用「独立临时目录全量校验 → 逐文件安全替换」：
- **全量重拍（`pnpm --filter pwa screenshots:scenes`）**：
  1. 每次运行创建独立空临时目录 `.pi/tmp/pwa-scenes-staging/<run-id>/` 并把全部截图写入其中；
  2. 全部用例结束后，校验**本次实际采集的 `SceneId` 集合与 `scene-manifest.ts` 99 项全集 100% 一致且各恰好采集 1 次**，同时在 staging 内生成新 `README.md`；**采集或校验任一步失败时，绝不触碰 `docs/assets/pwa-scenes/` 正式产物**；
  3. 校验通过后，再将 staging 内的 PNG 与 README 逐文件覆写进 `docs/assets/pwa-scenes/`，最后清理不在清单中的旧图与 `.DS_Store`（不宣称整目录 POSIX 原子性）。
- **局部定向重拍**（如单跑某组 `*.scene.tsx`）：直接覆写目标场景文件到 `docs/assets/pwa-scenes/`，不触碰、不误删其他分组图片。

### 4.3 毫秒级 Node 守卫 `scene-manifest.node.test.ts`
直接接入 `pnpm --filter pwa test:unit` 与根级 `pnpm verify`。只做纯静态检查（不启动浏览器、不重拍图片、不做像素 diff，耗时毫秒级），校验 4 项硬约束：
1. 清单内每个 `SceneId` 对应的 PNG 文件在磁盘上存在且非空；
2. `docs/assets/pwa-scenes/` 下不存在清单外的多余 `.png`；
3. `docs/assets/pwa-scenes/README.md` 与 `sync-pwa-scenes.mjs` 生成结果逐字节一致；
4. 静态扫描 `pwa/src/test/screenshots/*.scene.tsx` 中的 `captureScene(...)` 调用，确认每个已登记 `SceneId` 均有对应采集用例。

## 5. 模块二：确定性渲染、固定时区与双端仿真

### 5.1 桌面 + 真实触屏移动双实例配置
将 `pwa/vitest.scenes.config.ts` 拆为两个并列项目，避免 Playwright `isMobile`/`hasTouch`/`timezoneId` 无法靠 `page.viewport()` 动态切换：

| 项目 | 视口 / 外层窗口 | 缩放与时区 | 指针与触屏 | 动画策略 |
| --- | --- | --- | --- | --- |
| `scenes-desktop` | 内容 `1440 × 900`（外层 `1600 × 1000`，确保 iframe 不缩放） | `deviceScaleFactor: 2`、`timezoneId: "Asia/Shanghai"`、`locale: "zh-CN"` | 细指针（`pointer: fine`、`hover: hover`） | `reducedMotion: "reduce"` + `animations: "disabled"` |
| `scenes-mobile` | 内容 `390 × 844`（外层 `500 × 920`，确保 iframe 不缩放） | `deviceScaleFactor: 2`、`timezoneId: "Asia/Shanghai"`、`locale: "zh-CN"` | `isMobile: true`、`hasTouch: true`（命中 `pointer: coarse`、`hover: none`） | `reducedMotion: "reduce"` + `animations: "disabled"` |

- 辅助函数 `sceneTest(id, fn)` 按当前项目布局自动过滤用例；移动截图实测还原 44px 胶囊按钮、17px 触控基准字号、常显行尾 `…` 图标与触屏顶栏操作菜单。

### 5.2 固定演示数据时间戳，不全局冻结 `Date.now()`
- `pwa/src/lib/pwa/` 中的租约心跳、投递确认超时等逻辑会在真实定时器回调内用 `Date.now()` 判定是否到期，因此**禁止全局冻结 `Date.now()`**。
- 所有合成演示数据的时间戳统一从固定常量基准（`DEMO_BASE_MS = Date.UTC(2026, 11, 4, 0, 30)`，上海时区 `08:30`）推导，取代分散的 `Date.now() - 5 * MINUTE`；若特定场景需要稳定展示「今天／昨天」相对时间，采用从固定起点随真实时间正常前进的偏移时钟。
- 配合 `timezoneId: "Asia/Shanghai"`，保证本机与 CI（含 UTC 环境）渲染出的时间完全一致。
- `captureScene(id, { settleSelector? })` 统一等待字体就绪、目标浮层 `opacity === 1`、`finishCssTransitions()` 与双帧 `requestAnimationFrame`。

### 5.3 `readers` 迁移至新版跨电脑侧栏
更新 `pwa/src/test/screenshots/readers-fixtures.tsx`：复用 `ui-state-shell-fixtures.ts` 的 `gallerySessionGroups` 与新版 `chat: ChatNavigation`，传入双行标题元数据，彻底消除 9 张桌面阅读器图中的旧导航侧栏。

## 6. 模块三：全量场景补全与新顺序（99 张）

README 按真实用户旅程重排为 5 节：**1. 启动、安装与配对 → 2. 跨电脑工作区与电脑管理 → 3. 会话交互、命令与历史 → 4. 阅读器与文件 → 5. 设置与帮助**。

- **去重处理**：`session.scene.tsx`（L74–L91）中未收录的 `mobile-history-list` 与 `desktop-offline-history` 保留行为断言（或并入常规组件测试），**不再出图**；由 `devices/mobile-cross-device-navigation` 与第 3 节的 `desktop-offline-session-reading` 分别承担。
- **启动失败图精简前置条件**：先在 [pwa-startup.node.test.tsx](../../../pwa/src/components/pwa/pwa-startup.node.test.tsx) 中补齐全部 7 种启动失败分支（含拟删的 `web_crypto_unavailable`、`versionchange`、`open_failed`）的标题、说明与动作断言，再将启动失败截图精简为 4 张典型代表（桌面：`startup-secure-context`、`startup-workspace-busy`；移动：`startup-storage`、`startup-timeout`）。

在当前已提交 85 张基础上（85 − 3 精简 + 17 新增 = **99 张**）：

| 分组 | 调整与新增补全场景 | 覆盖目标 |
| --- | --- | --- |
| **1. 启动、安装与配对** (`onboarding`) | 启动加载置顶 → 安装与配对主流程 → 配对成功 → 4 张代表启动失败页与离线/更新提示收拢至节末（移除 3 张同模板重复图） | 消除主线倒置，去除同模板冗余 |
| **2. 跨电脑工作区与电脑管理** (`devices`) | 新增 9 张：<br>1. `mobile-new-session-target`（移动新会话与目标菜单）<br>2. `desktop-no-online-computers`（无在线电脑空态与管理入口）<br>3. `desktop-sidebar-collapsed`（桌面侧栏收起，左上并排展开+新会话）<br>4. `desktop-pending-operations`（侧栏「待确认操作」展开查询态）<br>5. `desktop-session-actions-menu`（会话行 `…` 操作菜单：停止/恢复）<br>6. `desktop-computer-management`（桌面「已配对电脑」Popover）<br>7. `mobile-computer-actions-menu`（电脑行 `…` 操作菜单）<br>8. `desktop-rename-computer`（新版底图重命名电脑 Modal）<br>9. `mobile-remove-pairing-confirm`（新版底图删除配对确认 Modal） | 补齐会话优先重构后的全部核心管理与操作入口 |
| **3. 会话交互、命令与历史** (`session`) | 吸收 `desktop-offline-session-reading` + 新增 7 张：<br>10. `desktop-conversation-dark`（桌面深色完整对话与无阴影侧栏/状态卡）<br>11. `desktop-context-warning`（上下文占用偏高/将满告警态）<br>12. `desktop-floating-latest`（回看历史时底部浮动「最新 / N 条新输出」）<br>13. `mobile-attachment-upload-failed`（附件上传失败红框重试态）<br>14. `desktop-local-status-error`（会话内局部错误浮动卡片 `PwaStatusError`）<br>15. `desktop-stopped-resumable`（已停止可恢复会话 + `LaunchComposer` 恢复入口）<br>16. `desktop-offline-no-cache`（无本地缓存提示 `t.chat.noCache`） | 补齐桌面深色基线、关键反馈浮层与可恢复离线态 |
| **4. 阅读器与文件** (`readers`) | 无新增（9 张桌面图全部迁移新版跨电脑侧栏并重拍） | 消除新旧侧栏割裂 |
| **5. 设置与帮助** (`settings`) | 新增 1 张：<br>17. `mobile-text-size-large`（大字号档位排版示例） | 验证字号档位不破版 |

## 7. 模块四：按需本地交互录屏与慢放审阅页

### 7.1 保留真实 `PeerChannel`，由共享假 Relay 统一承载 `control` 与 `session` 路由
实查 [peer-channel.ts](../../../pwa/src/lib/pi-deck/peer-channel.ts)（91 行纯协议帧编解码适配器，无加密状态），因此**无需 mock `PeerChannel`**：
- **共享层无 `vi.mock` 依赖**：`pwa/src/test/screenshots/shared/` 提供纯 TypeScript 合成数据与 `MemoryRelayClient`，在 `sendRoute(route)` 中同时处理 `purpose === "control"`（Control v1）与 `purpose === "session"`（Session v2，含 `session_hello` 握手、时间线回放、`tool_details_request`、`published_file` 原件读取、状态订阅、模型/思考与队列帧）。
- **双端接入方式**：Vitest 截图通过 `vi.mock("@/lib/pi-deck/relay-client")` 委托给 `MemoryRelayClient`（或保留旧夹具渐进迁移）；录屏侧通过独立 `pwa/vite.recordings.config.ts` 的 `resolve.alias` 将 `@/lib/pi-deck/relay-client` 指向同一个 `MemoryRelayClient`（不改动 `vite.config.ts` 与生产构建），保留真实 `PeerChannel`、`PwaApp`、`PwaAppShell`、`SettingsPage` 与全局 `PwaOperationNotifications`。
- **全分辨率录制与首帧零点对齐**：`record-pwa-flows.mjs` 优先使用 Playwright `page.screencast`（原生输出 WebM 与帧时间戳，可精准对齐视频首帧为时间零点）；同时显式锁定桌面 `1440×900`、移动触屏 `390×844`（`isMobile: true`、`hasTouch: true`，避免默认 `800×800` 缩放），开启 `reducedMotion: "no-preference"` 与 `timezoneId: "Asia/Shanghai"`。

### 7.2 节点双时间点（动作前 / 断言后）与 4 条核心动线
每条动线由具名 `step(label, fn)` 驱动：以视频首帧为时间零点，分别记录**操作开始时间 `startMs`（动效起点前，供回放跳转看全过程）**和**状态断言通过时间 `settledMs`**。

| 动线 ID | 串联流程与必过节点断言 | 重点验收的动效与连贯性 |
| --- | --- | --- |
| `04-readers-settings`（**首条验证动线**） | 打开真实 `PwaApp` 并完成真实 `PeerChannel` 握手 → 按需获取工具详情回包 → 读取并放大图片原件 → 关闭阅读器 → 进入设置页 → 切换深浅外观 → 修改并保存 **Relay 地址**（断言「设置已保存」Toast 出现）→ 返回工作区 | 真实握手与原件链路、Drawer 覆盖转场、图片局部几何过渡、设置页滑入/滑出、深浅交叉淡化、设置页 Toast 表现 |
| `01-onboarding` | 显式注入双端安装引导条件（桌面：受控 `beforeinstallprompt` / `offer="prompt"`；移动：受控 `offer="ios"` 或 iOS UA）→ 启动加载 → 安装引导切第 2 步 → 打开配对弹窗 → 输错提示（断言错误提示可见）→ 配对成功 Toast 进入新会话 | 弹窗进出位移、焦点切换、Toast 与新会话过渡 |
| `02-workspace` | 新会话目标菜单切换 → 桌面侧栏收起/展开（或移动导航抽屉开合）→ 打开电脑管理 → 重命名确认 / 取消删除 → 切换跨电脑会话 | 侧栏与标题区同步过渡、Popover/Menu 原点缩放、会话切换淡出淡入 |
| `03-conversation` | 发送消息 → 过程组展开 → 流式正文到达触发自动收起 → 排队抽屉滑出/折叠/撤回（断言原文回填至输入框）→ 打开 `/` 命令与模型二级视图切换 | 输入区回缩与贴底同步、`collapse-settle` 编排、排队抽屉滑出与重排、菜单二级视图高度过渡 |

### 7.3 `file://` 直接可用的本地回放审阅页
输出至 `.pi/tmp/pwa-recordings/`（已在 `.gitignore` 的 `.pi/` 下忽略，不进 Git）：
- 8 段全分辨率 `.webm`（4 条动线 × 桌面/移动）与便于调试的 `manifest.json`
- 自动生成的 `.pi/tmp/pwa-recordings/index.html`：**将节点索引数据直接内嵌至 HTML `<script>` 中**（避免双击 `file://` 打开时 `fetch('./manifest.json')` 报跨域失败），相对路径直接播放同目录 `.webm`，支持桌面/移动切换、`0.25x / 0.5x / 1x` 慢放与按 `startMs`（动效开始前）一键跳转。
- 命令：`pnpm --filter pwa record:flows`（全量）或 `pnpm --filter pwa record:flows -- 04-readers-settings`（单条）。

## 8. 实施切片与分阶段验证门禁

1. **切片 0（第一道门禁 · 最小闭环先行验收）**：
   - 搭建双项目 `vitest.scenes.config.ts`（含 `timezoneId` + 移动真触屏 + 固定数据时间戳，不冻结 `Date.now()`）与独立 staging 写出逻辑；选桌面浮层（如 `desktop-new-session-target`）与触屏会话（如 `mobile-conversation-dark`）各 1 张图，在真实 Vitest 入口**连拍两次**：校验两次 PNG 字节完全一致、真实像素尺寸为 `2880×1800` / `780×1688`、iframe 无缩放、触屏样式生效。
   - 抽离同时承载 `control` + `session` 路由的共享 `MemoryRelayClient` 与 `vite.recordings.config.ts`，保留真实 `PeerChannel` 与真实 `PwaApp`，跑通 **`04-readers-settings` 双端录屏**：验证真实握手、工具详情回包、图片原件读取、设置页保存 Relay 出 Toast 与返回工作区全部节点断言通过，验证视频原生分辨率、首帧零点 `startMs`/`settledMs` 双时间点与 `file://` 内嵌回放页可用。
   - **第一道门禁全部通过后，再推进切片 1–3。**
2. **切片 1（单测补全 + 清单与守卫）**：
   - 在 `pwa-startup.node.test.tsx` 补齐 7 种启动失败（含拟删 3 项）的分支断言；
   - 移除 `session.scene.tsx` 中 2 处重复出图（保留行为断言）；
   - 落地 `scene-manifest.ts`、`sync-pwa-scenes.mjs`、`scene-manifest.node.test.ts`（接入 `pnpm test:unit` / `pnpm verify`）。
3. **切片 2（全量补全与原子重拍）**：
   - 升级 `readers-fixtures.tsx` 至新版跨电脑侧栏；
   - 补齐 17 个新增场景；
   - 运行 `pnpm --filter pwa screenshots:scenes`，先写入独立 `.pi/tmp/pwa-scenes-staging/<run-id>/` 并校验 99 个 `SceneId` 全量恰好采集一次，再逐文件替换正式产物、清理多余旧图并更新 `README.md`。
4. **切片 3（扩齐其余 3 条双端录屏 + 最终门禁）**：
   - 补齐 `01-onboarding`、`02-workspace`、`03-conversation` 双端录屏并生成完整回放页；
   - 运行 `pnpm --filter @pi-deck/protocol build`、`pnpm --filter pwa screenshots:scenes`、`pnpm --filter pwa record:flows`、`pnpm verify`；
   - 共同审阅全量 99 张截图与 4 条双端录屏后，进入**阶段二（界面与样式优化）**。

## 9. 已确认决策

1. **移动端触屏仿真**：将 `mobile` 截图切换为真实触屏上下文（`isMobile: true` + `hasTouch: true`），使 44px 胶囊按钮、17px 触控字号与常显行尾操作图标如实呈现。
2. **启动失败页精简**：先在 `pwa-startup.node.test.tsx` 补齐对应分支断言，再精简为 4 张典型代表（桌面 `startup-secure-context`、`startup-workspace-busy`；移动 `startup-storage`、`startup-timeout`）并收拢至第 1 节末尾。
3. **补全清单范围**：17 个新增场景全部纳入，移除 `session.scene.tsx` 2 处重复出图，`readers` 9 张桌面图同步升级为新版跨电脑侧栏（合计 99 张）。
4. **守卫与发布安全**：将纯静态的 `scene-manifest.node.test.ts` 接入 `pnpm test:unit` 与 `pnpm verify`；全量重拍先写入独立 staging 校验 99 项全量命中后再逐文件更新正式产物，采集或校验失败不碰原基线。
5. **先行门禁**：先通过「2 张代表图连拍一致性 + `04-readers-settings` 真实 `PwaApp`/`PeerChannel` 双端录屏」的第一道门禁，再扩张全量。
