# Pi Deck PWA

## 范围
- React + Vite、Mantine 9、Dexie、Serwist；产品路由 `/app`、`/app/settings`。依赖使用根 pnpm workspace/catalog，禁止子项目锁文件。
- 迁入自 Pi Reach。完整保留 `src/app/` 视觉 token、Mantine 主题、iOS 弹簧/键盘适配、时间线、流式缓冲、阅读器、附件/文件、工具详情和状态组件。
- 阶段2只接 v3 外层、设备配对/控制、最小会话。完整会话功能须等阶段3授权，不以假历史或假成功填补 Worker 缺失能力。
- 视觉参考为迁入时旧仓 `docs/DESIGN.md`，旧仓只读；本仓主题为实现真源，叠层表独立冻结在 `src/test/fixtures/design-layers.json` 防止迁入回归。

## 实现规则
- 协议来自 `@pi-deck/protocol/outer`、`control`、`session`；`src/lib/pi-deck` 是浏览器适配，不重定义 wire schema。
- 控制在线与在线 Worker 分开。配对成功只保存设备并打开控制台；绝不对控制入口发送 `session_hello`。
- 控制响应严格匹配设备、控制代次、独立页面 channel、请求 ID 与响应类型。启动/恢复不自动重发；结果未知只读查询。
- 本地 IndexedDB `pi-deck` 与 `pi-deck-*` 浏览器存储独立；缓存不是在线或授权证明。离线历史只读，不隐式恢复。
- 复用 Mantine 与现有业务 CSS，不更换视觉/动效体系。颜色、字体、层级、圆角、动效引用 `--pwa-*`；保持44px点击区、系统字体、减少动态效果支持。
- 修改 Modal/Drawer/Menu/Popover，须验证 Portal、最上层 Escape、焦点返回、滚动锁及退出交接；保留既有手势和阅读器生命周期。
- 不删除成熟组件单测。旧完整 PwaApp v2 集成夹具保存于 `src/test/phase3/pwa-app-v2.browser.test.tsx.fixture`，供阶段3按真实 Worker 重新适配；阶段2新集成测试单独运行。

## 验证
根使用 `.node-version` 与锁定 pnpm。协议改动后先 `pnpm --filter @pi-deck/protocol build`。

在 `pwa/`：
- `pnpm typecheck` / `pnpm lint`
- `pnpm test:unit`：全部 Node 单测。
- `pnpm test:component:phase2`：阶段2受影响组件（串行隔离焦点）。
- `pnpm test:component`：保留全量 Browser Mode 入口；本地通常只跑直接受影响文件。
- `pnpm build`：生产构建；`pnpm start`：本机 Vite preview。
- `pnpm test:e2e:phase2`：生产构建就绪后，真实 loopback Relay + 临时 Host + 真实 SDK Worker 的浏览器验证。

根 `pnpm verify` 包含各包类型、lint、单测、PWA受影响浏览器测试与生产构建。测试不连接生产、不读真实 Pi 用户配置。临时服务使用 loopback；Host fixture 创建临时 HOME/agentDir。最终执行 `git diff --check`。

## 交付与发布
- 不自动提交、push、发布或部署。
- 保留 Vite preview 与非 root Nginx 路由契约；默认 Relay 为 loopback，部署可显式配置 `PI_DECK_DEFAULT_RELAY_URL`。安装包与生产部署留阶段4。
- 不提交 `dist/`、`node_modules/`、报告截图和测试临时目录。真实移动端/iOS安装模式不以 Chromium 窄屏冒充验收。
