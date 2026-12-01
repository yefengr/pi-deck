# Pi Deck 独立部署

Pi Deck 由两张独立镜像和一台用户电脑上的 Host 组成。PWA 和 Relay 可以分别部署、升级和回滚；Host 与 Pi 原生会话、设备身份及配对始终留在电脑上。本文的域名和镜像引用是示例。仓库目前只配置本地验证和审批演练，未连接实际托管环境。

## 先在本机验收

用 `.node-version` 指定的 Node 和根 `package.json` 锁定的 pnpm，从仓库根执行：

```sh
pnpm install --frozen-lockfile
pnpm --filter pwa exec playwright install chromium
pnpm build
docker build -f relay/Dockerfile -t pi-deck-relay:local .
docker build -f pwa/Dockerfile -t pi-deck-pwa:local .
node pwa/scripts/smoke-containers.mjs pi-deck-relay:local pi-deck-pwa:local
```

冒烟脚本把镜像固定到本地 image ID，在 `127.0.0.1` 随机发布端口，检查两个容器的 Docker 健康状态和实际运行 UID。浏览器加载容器提供的 PWA，直接使用它注入的 Relay 地址；本机临时 Host 从零 Worker 开始配对，启动真正的 SDK Worker，用 loopback 模型替身完成一轮对话。脚本拦截非本次 PWA/Relay 的浏览器请求，结束后回收自己的进程和容器，不拉镜像、不发布端口到局域网。Linux runner 上首次装 Chromium 时可加 `--with-deps`。

## 拓扑与环境变量

| 组件 | 对公网入口 | 容器设置 |
| --- | --- | --- |
| Relay | `wss://relay.example.com/`；HTTPS `GET /health` 用于探活 | 镜像默认 `PI_DECK_RELAY_HOST=0.0.0.0`、`PI_DECK_RELAY_PORT=3000`；源码 CLI 默认只监听 loopback。`/health` 反映进程存活，不能替代一次 WSS 握手与设备注册。 |
| PWA | `https://deck.example.com/`，默认跳转 `/app` | `PORT=3000` 为 Nginx 监听端口；通过 `PI_DECK_DEFAULT_RELAY_URL=wss://relay.example.com` 在容器启动时注入公开地址。未设置时回退到本机 Relay，部署时必须显式提供。 |
| macOS Host | 无公网入站；主动连 Relay | `pi-deck --relay wss://relay.example.com run`，或用相同 `--relay` 值安装 LaunchAgent。`PI_DECK_RELAY_URL` 也可作为本机 CLI 默认值。 |

- 在反向代理或托管入口终止 TLS，给 PWA 与 Relay 的域名配置受客户端信任的证书。Relay 代理须支持 WebSocket Upgrade，长连接空闲超时要大于 25 秒心跳周期（建议至少 60 秒）。Host 的 Relay URL 使用根路径，不带账号、查询参数或片段。Host 和 Safari 都要能解析并访问 Relay 域名；PWA 的公开配置不能填 Docker 内部服务名或明文 `ws://` 地址。
- 两张镜像的构建阶段都使用 `node:24.22.3-alpine`；Relay 运行时也使用该版本，PWA 运行时为 `nginxinc/nginx-unprivileged:1.28-alpine`。基础标签可能更新，晋升以已验收的最终镜像摘要为准。
- 两个容器均非 root。容器端口只对入口层开放。PWA 启动时会写入 `index.html` 的公开 metadata，不能挂成只读文件系统；保持 `/app`、`/app/settings` 的入口不缓存，并允许已有的静态资源缓存策略。发布后确认客户端实际生效的 Relay 地址：已有浏览器资料里手动保存的地址可覆盖新默认值。
- Relay 无持久卷；当前会话内容和文件不靠 Relay 落盘。保留 Host 私有数据目录、Pi profile 和原生会话目录；不要为部署把 `auth.json`、设备私钥、本机代理凭据或配对码放进容器、构建上下文或 CI 日志。

在已授权的托管环境中，平台应等价地以镜像摘要和环境变量部署两个服务。以本机回环反代为例（命令自身只开放本机端口，域名/TLS 还须由入口层配置）：

```sh
docker run -d --name pi-deck-relay --restart unless-stopped \
  -p 127.0.0.1:13000:3000 "$RELAY_IMAGE_DIGEST_REF"
docker run -d --name pi-deck-pwa --restart unless-stopped \
  -e PI_DECK_DEFAULT_RELAY_URL=wss://relay.example.com \
  -p 127.0.0.1:13001:3000 "$PWA_IMAGE_DIGEST_REF"
```

## 候选、staging 与生产晋升

1. **冻结候选。** 同一版本运行 `pnpm verify`、全量本地浏览器套件、仓库外 Host 安装和双容器冒烟。保存 Git SHA、两张镜像的 OCI 摘要及 Host tarball 的 SHA-256、验证结果和上一可回滚版本。Docker 本地 image ID 不是仓库 OCI 摘要；后者在获授权上传到选定 registry 后记录。
2. **先到 staging。** 使用独立的 HTTPS PWA 域名、WSS Relay 域名和测试 Host 数据/Pi profile。先确认 Relay `/health` 与 WSS，再部署 PWA，确认注入的是 staging Relay；最后用候选 tarball 启动 Host，验证零 Worker 配对和一轮会话。把 macOS 与 iOS 真机结果附到候选记录，再申请生产审批。
3. **生产审批后晋升同一候选。** 不重新构建。检查新 Relay 与当前生产 Host、PWA 的协议兼容性后，按 Relay → PWA → Host 顺序推进。若不能滚动兼容，先准备并行端点和迁移窗口，不直接替换现网。上线后检查实际生效的 HTTPS/WSS、重连与基础会话。npm 发布或 GitHub Release 是独立操作，需要另行授权。

### GitHub Actions 审批演练

[`deployment-approval.yml`](../.github/workflows/deployment-approval.yml) 仅支持手动触发，校验两张镜像的摘要引用与 Host tarball 的 SHA-256。默认只执行候选校验。平台和审批策略确认后，先建 `pi-deck-staging`、`pi-deck-production` 两个 GitHub Environments，配置 Required reviewers、禁止发起人自审、限制发布分支并禁止绕过门禁（按仓库套餐可用能力设置），再启用 `PI_DECK_APPROVAL_REHEARSAL=true`。生产演练必须在 staging 演练通过后才能请求审批。

演练不会登录 registry、访问托管平台或部署。接入真实流程时，才替换演练步骤、加入 staging 实际验证并冻结候选摘要；平台凭据应限定到各自 Environment，优先短期 OIDC 身份，不使用该仓库通用的长效管理员密钥。

## 回滚

- **PWA：** 首先切回上一已验收的镜像摘要和正确的 Relay URL 配置。检查现有客户端的 service worker 更新以及设置页的地址；不要要求用户清空 IndexedDB 作为常规回滚手段。
- **Relay：** 切回上一兼容镜像摘要；保持公开域名和 TLS 不变。切换会中断 WebSocket，已发出的配对码可能需要重新生成。确认 Host 重新注册并恢复设备控制，既有配对仍有效且不会重复发消息或重拉 Worker。
- **Host：** 先 `pi-deck service stop`，再使用上一可信 tarball 和受支持的 Node 重新执行 `service install`、`start`、`doctor`。沿用原数据目录与 Pi profile，不重新 `init`，不删原生会话。若将来涉及持久化格式迁移，先按该版本的备份/兼容说明操作。

实际接入前仍需确认：staging／production 托管平台与部署方式、四个公开域名及 DNS/TLS 管理方、镜像 registry/目标平台、审批人与晋升规则，以及 OIDC 或所需密钥的**名称和权限**（不在文档或对话粘贴密钥值）。
