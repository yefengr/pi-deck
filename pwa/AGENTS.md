# Pi Deck PWA

## 范围
- React + Vite、Mantine 9、Dexie、Serwist；产品路由 `/app`、`/app/settings`。依赖使用根 pnpm workspace/catalog，禁止子项目锁文件。
- 迁入自 Pi Reach。完整保留 `src/app/` 视觉 token、Mantine 主题、iOS 弹簧/键盘适配、时间线、流式缓冲、阅读器、附件/文件、工具详情和状态组件。
- 正式会话由实际 Worker 握手声明能力；保留旧 Worker 的最小界面，不以假历史或假成功填补能力缺口。
- 视觉与交互规范见根 `docs/DESIGN.md`（迁自 Pi Reach）；本仓主题为实现真源，叠层表独立冻结在 `src/test/fixtures/design-layers.json` 防止迁入回归。

## 实现规则
- 协议来自 `@pi-deck/protocol/outer`、`control`、`session`；`src/lib/pi-deck` 是浏览器适配，不重定义 wire schema。
- 控制在线与在线 Worker 分开。首次配对保存设备并打开「新会话」；打开空态、切换目标不启动 Worker，提交首条消息才可发起启动。绝不对控制入口发送 `session_hello`。
- 控制响应严格匹配设备、控制代次、独立页面 channel、请求 ID 与响应类型。启动／恢复不自动重发；结果未知在后台只读查询原请求，侧栏不显示待确认入口。查账成功只刷新列表，不导航或投递。自动交接消息只接受匹配原意图的直接成功回包及目标会话的发送门槛。
- 新会话首发立即进入对话、展示乐观气泡与临时在线行，后台实时通道正常握手与同步；正式投递接管后沿用同一气泡。明确未投递且启动台账已结算时保留气泡原地重试，启动结果未知仅按原请求核对。只有手动预设才等待配置确认，不把在线模型查询变成未预设首发的门槛；附件仍需确认上传能力。
- 本地 IndexedDB `pi-deck` 与 `pi-deck-*` 浏览器存储独立；缓存不是在线或授权证明。仅本地历史、未核对历史和离线电脑的历史只读；恢复只开放给已确认可恢复的槽位，`unknown` 禁止恢复或停止。
- 复用 Mantine 与现有业务 CSS，不更换视觉/动效体系。颜色、字体、层级、圆角、动效引用 `--pwa-*`；保持44px点击区、系统字体、减少动态效果支持。
- 修改 Modal/Drawer/Menu/Popover，须验证 Portal、最上层 Escape、焦点返回、滚动锁及退出交接；保留既有手势和阅读器生命周期。
- 不删除成熟组件单测。旧完整 PwaApp v2 集成夹具保存于 `src/test/phase3/pwa-app-v2.browser.test.tsx.fixture`，作为迁移对照；真实 Worker 集成场景单独运行。

## 验证
**动效验收**：在开启正常动效的浏览器中，逐项验证受影响组件的进入、退出、状态切换及关联组件之间的交接过程。检查中间帧与最终状态，确保内容不提前消失、遮罩连续、布局不跳变、无关区域保持稳定。静态截图和最终状态断言不能替代过程验收。
根使用 `.node-version` 与锁定 pnpm。协议改动后先 `pnpm --filter @pi-deck/protocol build`。

在 `pwa/`：
- `pnpm typecheck` / `pnpm lint`
- `pnpm test:unit`：全部 Node 单测。
- `pnpm test:component:workspace`：会话工作区及电脑管理组件（串行隔离焦点）。
- `pnpm test:component`：保留全量 Browser Mode 入口；本地通常只跑直接受影响文件。
- `pnpm record:flows` 录制正常动效下的主要操作流程，在仓库根目录的 `.pi/tmp/pwa-recordings/index.html` 回放。
- `pnpm build`：生产构建；`pnpm start`：本机 Vite preview。
- `pnpm test:e2e`：完整本地浏览器套件（生产预览桌面／窄屏回归和真实 loopback Relay + 临时 Host + SDK Worker）。只运行后者时使用 `pnpm test:e2e:host`，需要先有根生产构建。

根 `pnpm verify` 包含各包类型、lint、单测、PWA受影响浏览器测试与生产构建。测试不连接生产、不读真实 Pi 用户配置。临时服务使用 loopback；Host fixture 创建临时 HOME/agentDir。最终执行 `git diff --check`。

## 交付与发布
- 不自动提交、push、发布或部署。
- 保留 Vite preview 与非 root Nginx 路由契约；默认 Relay 为 loopback，部署显式配置 `PI_DECK_DEFAULT_RELAY_URL`。本地镜像与部署准备见根 `docs/DEPLOYMENT.md`。
- 不提交 `dist/`、`node_modules/`、报告截图和测试临时目录。真实移动端/iOS安装模式不以 Chromium 窄屏冒充验收。
