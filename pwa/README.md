# Pi Deck PWA

迁入 Pi Reach 的成熟 React/Mantine PWA。会话工作区聚合已配对电脑的在线、离线会话。设备级配对与受管槽位操作使用 Protocol v3 外层与 v1 控制域；会话内层沿用 v2。

## 本地运行

在仓库根使用 `.node-version` 指定的 Node 与锁定 pnpm：

```sh
pnpm install --frozen-lockfile
pnpm --filter pwa build
HOSTNAME=127.0.0.1 PORT=4173 pnpm --filter pwa start
```

打开 `http://127.0.0.1:4173/app`。默认 Relay 是 `ws://127.0.0.1:3000`，可在设置页调整。Host 初始化、项目授权和配对码命令见[根 README](../README.md)；电脑执行 `pi-deck pair`，网页输入配对码后直接进入「新会话」，无需预先启动 Worker。再次打开时优先回到上次选择且可打开的会话，包括本地可读的历史。

- 在「新会话」中选定电脑与授权项目，发送第一条消息才启动 Worker；打开空态或切换目标不会启动。附件、命令和模型切换在会话握手后按实际能力开放。
- 侧栏将各台电脑的会话分为「在线会话」与「离线会话」，每行显示电脑与项目。在线受管会话可通过行菜单或 `/name <名称>` 改名。只要电脑在线，已停止会话的名称也能在新浏览器里看到，不必恢复会话。离线会话可阅读本地缓存；确认可恢复时，可点击「恢复会话」或发送消息原地恢复。电脑离线、仅有历史或状态未知时不会自动恢复。
- 在线受管会话空闲且没有排队消息时，可输入 `/reload` 或在 Pi 命令菜单选择「重载会话资源」。重载会刷新扩展、Skills、Prompts 和项目指令，不切换会话、不重启 Worker。
- 「待确认操作」只查询原启动或恢复请求，不重发操作，也不发送保留的草稿。普通消息投递未知时请先查看历史，不要直接重发。
- 从侧栏底部「已配对电脑」重命名电脑、删除配对或配对新电脑。实时会话继续支持历史、会话状态、排队消息编辑与撤回、附件、发布文件和工具详情；新建会话不清除旧历史。

## 验证与路由

- 根 `pnpm verify`；`pwa/` 下 `pnpm test:e2e` 跑完整本地浏览器套件。`pnpm test:e2e:host` 只跑真实本机 Relay／Host／SDK Worker 集成，使用临时 HOME 和 loopback 模型替身。旧 `test:e2e:remote` 入口依赖本仓未包含的迁移测试设施，不属于本地验证。
- 查看[界面截图索引](../docs/assets/pwa-scenes/README.md)：桌面与手机窄屏的主要页面、弹层和运行状态，均使用隔离的演示数据。
- `/app` 与 `/app/settings` 是正式路由，`/` 重定向到 `/app`。Vite 生产输出含 Serwist `sw.js`；应用壳缓存、更新和软键盘逻辑沿用成熟实现。
- `pwa/Dockerfile` 从仓库根构建，使用非 root Nginx；启动时通过 `PI_DECK_DEFAULT_RELAY_URL` 注入公开 Relay 地址。见[部署与容器冒烟](../docs/DEPLOYMENT.md)。
- Host 本地安装包和 macOS 常驻见[根 README](../README.md)。`public/install.sh` 只提示安装途径，不下载产物或安装旧扩展。
