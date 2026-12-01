# Pi Deck PWA

迁入 Pi Reach 的成熟 React/Mantine PWA。阶段2新增设备级配对、项目/受管槽位控制台，使用 Protocol v3 外层与 v1 控制域；会话内层仍为 v2。

## 本地运行

在仓库根使用 `.node-version` 指定的 Node 与锁定 pnpm：

```sh
pnpm install --frozen-lockfile
pnpm --filter pwa build
HOSTNAME=127.0.0.1 PORT=4173 pnpm --filter pwa start
```

打开 `http://127.0.0.1:4173/app`。默认 Relay 是 `ws://127.0.0.1:3000`，可在设置页调整。Host 初始化、项目授权和配对码命令见[根 README](../README.md)；电脑执行 `pi-deck pair`，网页输入配对码后进入电脑的项目控制台，无需预先启动 Worker。

控制台可以分页查询授权项目和槽位、显式启动/停止/恢复。启动或恢复的回包丢失后只查询原请求结果；`unknown` 槽位禁止恢复。进入运行中槽位后支持普通文本、手动模型选择与 Ping。普通消息当前只报告 `unknown_delivery`，完整时间线、附件、文件、工具详情和状态模块已保留，待阶段3迁入 Worker 后接通。

## 验证与路由

- 根 `pnpm verify`；`pwa/` 下 `pnpm test:e2e:phase2` 用真实本机 Relay/Host/SDK Worker，创建并清理临时 HOME 和配置，模型服务仅使用 loopback 测试替身。
- `/app` 与 `/app/settings` 是正式路由，`/` 重定向到 `/app`。Vite 生产输出含 Serwist `sw.js`；应用壳缓存、更新和软键盘逻辑沿用成熟实现。
- `pwa/Dockerfile` 从仓库根构建，非 root Nginx 配置与运行时 metadata 注入保持原契约。`PI_DECK_DEFAULT_RELAY_URL` 可显式指定自托管地址，本阶段不部署。
- iOS真机、安装打包和 macOS 常驻服务属于阶段4；`public/install.sh` 当前只提示使用源码构建的 Host，不安装旧扩展。
