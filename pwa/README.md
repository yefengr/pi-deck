# Pi Deck PWA

迁入 Pi Reach 的成熟 React/Mantine PWA。设备级配对、项目和受管槽位控制台使用 Protocol v3 外层与 v1 控制域；会话内层沿用 v2。

## 本地运行

在仓库根使用 `.node-version` 指定的 Node 与锁定 pnpm：

```sh
pnpm install --frozen-lockfile
pnpm --filter pwa build
HOSTNAME=127.0.0.1 PORT=4173 pnpm --filter pwa start
```

打开 `http://127.0.0.1:4173/app`。默认 Relay 是 `ws://127.0.0.1:3000`，可在设置页调整。Host 初始化、项目授权和配对码命令见[根 README](../README.md)；电脑执行 `pi-deck pair`，网页输入配对码后进入电脑的项目控制台，无需预先启动 Worker。

控制台可以分页查询授权项目和槽位、显式启动/停止/恢复。启动或恢复的回包丢失后只查询原请求结果；`unknown` 槽位禁止恢复。进入运行中槽位后，可以收发实时消息、查看历史和会话状态、编辑或撤回自己的排队消息，以及上传附件、下载发布文件、按需查看工具详情。投递未知时请先查看历史，不要直接重发。新建会话不会清除旧的只读历史。

## 验证与路由

- 根 `pnpm verify`；`pwa/` 下 `pnpm test:e2e` 跑完整本地浏览器套件。`pnpm test:e2e:host` 只跑真实本机 Relay／Host／SDK Worker 集成，使用临时 HOME 和 loopback 模型替身。旧 `test:e2e:remote` 入口依赖本仓未包含的迁移测试设施，不属于本地验证。
- `/app` 与 `/app/settings` 是正式路由，`/` 重定向到 `/app`。Vite 生产输出含 Serwist `sw.js`；应用壳缓存、更新和软键盘逻辑沿用成熟实现。
- `pwa/Dockerfile` 从仓库根构建，使用非 root Nginx；启动时通过 `PI_DECK_DEFAULT_RELAY_URL` 注入公开 Relay 地址。见[部署与容器冒烟](../docs/DEPLOYMENT.md)。
- Host 本地安装包和 macOS 常驻见[根 README](../README.md)。`public/install.sh` 只提示安装途径，不下载产物或安装旧扩展。
