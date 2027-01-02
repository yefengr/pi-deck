# Pi Air 独立部署

[Pi Air 试用站](https://air.yefengr.cn/app) 自 RC.3 起使用[渠道发布与回执](#渠道发布与回执)。发布人先上线网站，各台 Mac 再由用户择时[安装离线包](../host/README.md#安装)，不必同时停机。产品版本、PWA／Relay／Host 构建号和协议版本分别管理；查当前版本用[线上目录](https://air.yefengr.cn/releases/catalog.json)，首次切换和真机升级见 [M7 验收记录](plans/completed/20261228-air-release-channels.md#八生产发布与真机验收)。

`pi-air-channels` 站点接管回环端口 13201，通过同源 `/relay/<构建号>/` 连接兼容 Relay。原 `pi-air` 项目的 RC.2 PWA 已停用并保留，旧 Relay 继续监听 13200，供尚未迁移的终端使用。保留旧入口和迁移资源，不对原项目执行 `down`。Host 与 Pi 原生会话、设备身份及配对始终留在电脑上。下文的[内部 RC 试用](#内部-rc-试用)、[单版本自托管](#本机-ssh-自托管部署)和 [Host npm 发布](#host-npm-发布与-github-release)均不是渠道更新步骤。

## 多版本发布预演

`pnpm release:plan` 只在本机构建共享解析器、读取给定的 JSON（Preview 另读本地 `origin/main` 的提交树），输出候选，不读取部署凭据、不推送、不分配正式编号。它不使用未提交的代码，也不代替来源、审批或线上产物核验。

```sh
# 已有站点：使用核对过的私有状态和分发水位。以下三个构建标识仅供演示，不是发布证明。
mkdir -p .pi/tmp/m7-demo
printf '%s\n' '{"pwa":"vite-demo","relay":"linux-demo","host":"mac-demo"}' > .pi/tmp/m7-demo/inputs.json
pnpm release:plan --state "$STATE_JSON" --floor "$FLOOR_JSON" --parameters .pi/tmp/m7-demo/inputs.json
```

将 `STATE_JSON` 指向含 `catalog`、按组件记录的编号上界 `highWater` 和规范目录摘要 `digest` 的私有状态文件。`FLOOR_JSON` 指向最近已结算分发记录的 `floor` 对象文件，含 `generation`、`highWater` 和 `versionWater`。遗漏水位可能低估已用编号。`--bootstrap-rc2` 只用于从旧站起算，不适用于已接管站点。正式发布自动读取远端水位。`--parameters` 是三组件各自的构建上下文标识，覆盖工具链、架构、运行时及注入配置，不能含密钥。默认 Preview，可用 `--bump minor|major` 或 `--force pwa|relay|host` 明确升版或重建。正式版预演用 `pnpm release:plan --state "$STATE_JSON" --floor "$FLOOR_JSON" --channel stable --promote "$PREVIEW_VERSION"`，只按窗口内的产品版本取原三构建及条件号，不带构建参数、初始化或升版开关。预演不判断是否已晋升，不代表有发布资格。输出 `keep` 是保持本渠道构建，`reuse` 是复用保留的其他构建，`build` 是需要新构建，`wrapHost` 表示还需制作该渠道的外层包。`changed: false` 时不创建产品版本。

## 渠道发布与回执

**现有站点默认增量发布 Preview，不传 `--initialize`。** 先核对当前渠道目录、独立回执、分发水位及未结预约，不能按上次验收记录预填编号。合并、发布、打 Tag、公开分发、升级本机 Host 的授权相互独立。本入口不提交、合并、上传 npm 或修改本机 Host。`publish` 会实际在公开源码仓库发布 `air-v<产品版本>` 标签和 Release，并启动站点部署，必须同时具备两项明确授权。

- **先看已有记录。** 只合并时照常跑 `pnpm verify:macos`，不必提供发布基线或访问 GitHub。立即发布或择日发布都一样：若已有同树、同环境的有效完整记录，获准后可直接 `publish`，不要例行再跑一遍 `verify`。发布会先按远端上次成功 Preview 重算范围，并独立核实当前仓库、实际 PR、合入树及 CI。只有已核实的末次 PR head 或对应 squash SHA 可以作为验证来源。不同树、同树的第三个 SHA、另一份 clone 或仅有终端日志都不能替代。
- `pnpm release:channel verify --sha <已审 PR head 或实际合入 SHA> --base <上次成功 Preview SHA>`：从已同步 `origin/main` 且与 GitHub 主干一致的干净 Mac 控制检出运行。首次基线是 RC.2 合入 SHA `d81c75a6c8862fe669f1743c696a8cdbc56ac005`。先备好锁定的 Node、Corepack、pnpm、Playwright Chromium、OpenSSL 3、媒体夹具所需的 FFmpeg 和 `gh` 只读查询权限。渠道候选另行检出，使用隔离 HOME，不带部署配置和登录资料；浏览器只探测预装版本。未加 `--reuse` 是实际重验。
- **检查或补验**：给 `verify` 加 `--reuse`。合入后要同时接受原 head 时用 `pnpm release:channel verify --sha "$MAIN_SHA" --base "$PREVIOUS_PREVIEW_SHA" --reuse --pr "$PR"`，要求完整档再加 `--full-macos`。`--pr` 只用于核对当前 main 对应的已合 PR，省略时只接受指定 SHA。普通 Full 与基线无关；已绑定基线的渠道记录换基线必须重新核对覆盖。全覆盖时验证套件执行 0 步；部分覆盖时只沿用同树、同命令及运行参数的已通过测试，重新准备独立检出和必要构建，补差异项。按输出的复用/执行清单核对实际次数，入口编译协议、来源查询、复核原件及发布构建仍需时间。无有效记录时停下，不自动选更低档。
- **必须重验**：最终 PR 改到本机规则、取证或验收代码、工作区清单或包命令，先做开发验证，合入后用新可信主干对实际合入 SHA 执行 `verify --full-macos`（不加 `--reuse`）。只在既有 Ubuntu browser 安装位置增删已识别的 FFmpeg 安装块或改其简单包清单，本机规则视为不变，仍需在最终树完成原覆盖和 GitHub 检查；混入 `pnpm-workspace.yaml` 等改动不享受此例外。影响不明、环境失效或证据不完整时也在可信主干完整重验。
- **本机看累计，GitHub 看单个 PR。** 按[本地验证](../README.md#本地验证)逐个核对所含 PR 的最新 head、风险、专项结果、用时和人工升级。确认最终组合未改变原场景才可复用独立专项；缺失、相互影响或再次修改的部分在最终树补测，不能拼接不同树的证明。累计差异也命中 Quick 时，`scoped` 跑冻结安装、构建和 PWA Node 测试（核实样式、主题、叠层及截图清单等守卫），不替代浏览器交互和复拍；其他范围按累计影响选择套件。前序 Full、末次 Quick 时，保留前序风险的覆盖，不另要求主干重跑 CI。
- **一次完整取证**：需完整 macOS 时给 `verify` 加 `--full-macos`，完整通过后可兼作开发验收，专项仍需单独核实。遇到路径看不出的风险或前序人工升级，必须核实完整档并在 `publish` 加 `--require-full-macos` 断言；核实不了就停。普通发布直接读取该树的实际档位。`verify` 只为 Preview 取证，不接受 `--stable`。
- **证据与失败现场**：在 `git rev-parse --path-format=absolute --git-common-dir` 指向的目录下查看私有 `pi-air-preview-proof/`，旧版证明不导入。每棵树只有一条当前记录，`scoped` 与 `full-macos` 共用互斥锁。按来源、树、锁文件、系统、Node、pnpm、所需工具、规则和报告原件判断是否仍有效，不按天数推定。开始重验即撤销旧成功，Full 失败也不能降档。各 attempt 保留实际命令、日志、报告和失败截图、trace，零重试；`origins` 指向补验沿用的原件。不要公开原始日志。删除工作树不会清掉原件；人工清理前确认无在途任务和引用，整树证据清除后须重新取证。残锁、归属变化或写入不明时，先核实全部进程退出、隔离旧记录和锁再完整重验，不夺锁、不沿用旧证明。
- 发布操作在独立 Mac 终端的干净、已验证 `main` 检出执行。原仓 `yefengr/pi-deck` 仅可 Preview。每个新产品建一条 Pre-release；后续同仓改名为 `yefengr/pi-air` 后才可显式 `--stable` 创建正式 Release。两者均绑定选定合入 SHA，不抢占仓库 Latest，不启用 `host-v*` 或 npm 自动化。改名时更新 `pwa/src/release/repository.ts`，核实旧名可重定向到同仓实际附件，确认 `PI_AIR_HOST_PUBLISH_ENABLED` 仍关闭；保留历史 Preview 晋升，旧 PWA 和壳可能仍显示原仓名。Preview 接受同轮完整 Verify，或复算 PR 范围后核实同仓维护者首轮 Quick 的 `Run quick checks`、链接及汇总均成功；只看两个成功作业或旧分支名均无效。切换前核实未结预约、最新基线、无绕过和 GitHub Actions 的必需检查；门禁自身改动须经 Full。
- Preview 的 `--sha` 必须等于 `--main`。未来正式版只做[精确晋升](#正式版精确晋升)，不通过补跑历史 CI 取得资格。

授权上线前须准备：

1. 本人持有的 `0600 deploy.air.channels.env` 仅三行：`DEPLOY_USER=deploy`、`DEPLOY_SSH=<已固定主机密钥的 SSH 别名>`、`PWA_URL=https://air.yefengr.cn`。核实远端 Linux、Node 24、Docker 与 Compose，专属目录 `/home/deploy/pi-air-channels` 归 deploy、权限 0700。公网 TLS 反代将网站完整路径（含 WebSocket Upgrade）送到回环 13201，不缓存目录，不改写版本路径；保留旧 Relay 的 13200 及原域名。
2. `--legacy` 继续使用首次接管前封存的 RC.2 `/app` HTML（22,964 字节，SHA-256 `5119c57d8b4bb6832bdd3eaad2cd2954667d06d4a709d6a89dd3cf525bc4621c`），不能从当前站点重新抓取或使用测试页面。核实旧项目可恢复、临时站点端口 13202 可用。构建 Host 时按[离线包输入](#多版本-mac-离线包隔离验收)准备同一目录下的两份 Node 归档。按目标渠道基线重新计算输入，`--force` 只在明确要求时使用。
3. 确认本机 `gh` 在 `github.com` 对目标公开仓库有写权限、Tag 策略允许、没有冲突草稿。首次需在授权范围内实测 `uploads.github.com` 大文件上传、草稿附件的 `sha256:` digest、GitHub CDN 跳转和匿名下载（含 Range），注意代理与超时；不满足时停止。只有控制端使用 GitHub 凭据，远端和历史构建进程不需要。
4. 下列只展示命令契约，**真实发布前必须取得授权**。`--base` 在 publish 中指原 PR 的合并基线（squash 唯一父提交），与 verify 所需的上次发布基线不同。CI 轮次及 SHA 不能从示例推断。

```sh
pnpm release:channel publish --authorize --authorize-github --repo "$REPO" --main "$MAIN_SHA" \
  --sha "$SOURCE_SHA" --pr "$PR" --head "$PR_HEAD" --base "$PR_BASE" \
  --run "$VERIFY_RUN" --attempt "$ATTEMPT" --legacy "$LEGACY_HTML" --runtime "$NODE_ARCHIVES"
pnpm release:channel receipt --generation "$GENERATION"
```

`unchanged` 不分配版本。普通文档不单独触发构建，但随包的 `host/README.md`、`host/docs/` 和安装说明属于 Host 输入，合入后计入下次发布的累计差异。纯文档 PR 的 `docs` 检查可用于合并，不能单独作为发布门禁。末次确为首轮 docs 且累计有待发输入时，核实该 PR 的差异、链接与汇总成功，再复用或**获准后**手动运行当前 `main` 的完整 Verify，留空 `source_sha`。`--run/--attempt` 仍绑定 PR；另加 `--main-run <运行 ID> --main-attempt <轮次>` 绑定合并后最新主干同轮八项成功，不能用于补救失败代码 PR。若 PR 已通过 Full，直接使用 PR 轮次。

**计时只用于分析。** 同一控制目录下 `verify`、`publish`、续办及独立 `receipt` 在 `.pi/tmp/channel-timing/` 保留本地记录。`node scripts/lib/channel-timing.mjs report [--sha <发布 SHA>]` 按 Quick/Full 和 Host 复用/封装分组；总墙钟从最终 PR head 提交到首次独立查到匹配 job、代次、版本、SHA 和 GitHub 身份的成功回执。普通 3 分钟、复杂尽量 5 分钟是目标而非超时。并行段不累加，保留失败、续办、两架构上传、匿名下载、对账与未知空档，不能只看最后一个 `github` 或 `timings`。缺少起止依据时不报达标。计时写入失败仅警告。`stable` 单列从本目录首次带目标号和双授权的晋升命令至匹配独立回执的墙钟，按首次封装或复用分组；不含命令前的讨论，缺原续办记录不报总墙钟。

获知各轮 CI 或人工等待起止时，按实际 UTC 时间补录：`node scripts/lib/channel-timing.mjs add --sha <发布 SHA> --kind ci --start <开始 UTC> --end <结束 UTC> --run <运行 ID> --attempt <轮次> --status success`（失败用 `failed`，取消用 `cancelled`）；人工等待改用 `--kind human` 并省略最后三个 CI 字段。时间示例 `2027-01-01T00:00:00Z`。未知空档不推定为人工等待，补录不能用作验证证明。

站点只接收 PWA、Relay、站点镜像及下载元数据，不保存或代理 ZIP。控制端在同一渠道复用已有 Host 时，先校验原 Release、Tag、附件大小、摘要及匿名访问，再在新版正文中直接引用；仅新封装上传 `pi-air-host-<承载版本>-darwin-<arm64|x64>.zip` 两份，Tag 为 `air-v<承载版本>`。以 `(host, channel)` 对应的 `ReleaseDownload.version` 为准。Preview `1.0.0-rc.3` 至 `1.0.0-rc.9` 的历史附件保留 `pi-air-host-<构建号>-preview-darwin-<架构>.zip`。首次上线新命名前须核对是否新增旧名发布或未结预约，发现差异先停止核实。跨渠道从已验包移除渠道清单、新版另移除外层 `host-release.json`，逐字节核对核心后再封装；无法核实时停止，确需重建只能另发 Preview 并重新试用。目录淘汰不删除 GitHub 资产。

**中断时先查回执，不直接重发。** GitHub 已公开不代表站点已上线。保存 job ID、generation、版本、渠道、SHA 和 GitHub 标识。按原代次查询，只有 `status: success` 且各项一致才算上线；`cleanup: pending` 需核对回收。

- `reserved`：接管前的预约。先确认旧控制端已停、核对现场和同名 Tag、草稿、附件。如果仍是同一意图，在原 `publish` 命令末尾加 `--resume <前次 job ID>`，重新核验门禁；只补一致草稿中缺失的文件，不覆盖冲突内容。若决定换 SHA 或已无法通过原门禁，另获授权后在最新干净 main 运行 `pnpm release:channel abandon --job <原任务 ID> --authorize`。只结算这条预约，保留失败回执、不修改 GitHub；已用版本、构建和代次不重用，空站也一样。
- `dispatched` 仅表示后台已接管，`pending` 仍在执行；不要弃发或重试。`unknown`、`unconfirmed`、缺失记录或遗留锁须核对进程、目录指针、操作记录和 GitHub 状态，禁止强夺锁。`failed` 表示失败；已可见的失败尝试以更高代次恢复，回执 `rolled-back`。不要把恢复代次当成失败候选发布成功。
- 仅首次接管空站时使用 Preview 和 `--initialize`。只交接旧 PWA 端口，失败恢复旧 PWA；不对原项目执行 `down`，不清旧 Relay 或迁移资产。首次失败且已进入事务时，须先确认任务结束、旧站已恢复，核对并保留 `.channel-distribution`、水位和操作证据，只在另获授权后隔离失败的 `web/`、`private/` 再重新初始化。站点成功后各机自行选择安装时间。

成功后对照回执和公开目录核实产品版本、来源 SHA、三组件构建号及实际承载下载的 Tag。验活 `/app`、`/app/settings`、`/sw.js`、版本资源、Relay 健康检查和 WebSocket 握手，核对设置页两条匿名下载链接、建议文件名和实际下载摘要，与 GitHub Release 正文逐项对照。仅 Host 变化时，确认站点与 Relay 容器未重建或重启。各机升级后再用 `~/.pi-air/bin/pi-air status` 核对 `host_build` 和 `relay_online`；格式 2 的包还须核对实际 `state_format: 2`。

### 正式版精确晋升

**原仓仍只发 Preview。** 下列正式发布步骤仅限未来已授权改名的同仓 `yefengr/pi-air`。切换前结清旧预约，核对仓库数字 ID `1480185402`、旧链接、PR、Git 对象和 Release ID；不修改历史证据。查候选也须有远端读取授权：在同步的干净主干运行 `pnpm release:channel candidates`，SSH 临时控制目录只用于读取，不占号、不建发布预约。

1. 用户按试用满意的**产品版本**选择。仅显示现役目录保留的最多五条 Preview，逐条关联成功代次、SHA 和原 PWA、Relay、Host 构建，不按目录当前代次猜测。`reserved` 先对账，`unverified` 先补齐事实。`already-promoted` 只显示原正式号和代次，不再发布；即使后续有新版，重复查询也不要求目标号。新晋升须是当前主干祖先且不早于上一成功 Stable 的来源；三个构建均未变则 `unchanged`。
2. 首选去除 `-rc.N` 的正式号。若不高于最新正式号、已曝光或已结算水位中的最高值，只建议该最高值的下一补丁号。**改号时先说明原因、原版及三构建，取得用户对来源和新号的明确确认。** 目标变化或同名 Tag、Release 冲突时停止，不自行改号。核对原成功回执和完整发布记录后，将选定版本换算为 `--promote` 的成功代次，不要求用户猜代次。
3. 已取得公开分发和部署授权后，在登录图形桌面的独立 Mac 终端执行以下命令。`--main` 是当前可信控制端，`--sha` 和正式 Tag 仍指所选 Preview 的原合入提交。只重验原 PR、树、Tag、Release 和实物，不运行历史构建或全量验证。不能指定新 PR、CI、`--runtime`、`--force`、`--bump` 或 `--initialize`。

```sh
pnpm release:channel publish --stable --promote "$PREVIEW_GENERATION" --target "$CONFIRMED_VERSION" \
  --repo yefengr/pi-air --main "$MAIN_SHA" --sha "$PREVIEW_SHA" --legacy "$LEGACY_HTML" \
  --authorize --authorize-github
pnpm release:channel receipt --generation "$STABLE_GENERATION"
```

4. 先核查现役壳、保留资源、RC.2、全部在用 Relay、网络、镜像及回退空间。控制端核对原 PWA 字节，在隔离浏览器回放首开、已有选择、设置切换和迁移入口，检查两种架构的链接及建议文件名。若实际使用旧仓前缀，另核对旧链；文件名不匹配则拒绝晋升，不替换所选构建。预约后、公开前重核完整预约意图、来源、目录及必要实物，续办同样重新取证。
5. 首次封装核对两架构的原核心和正式 ZIP，仅对本机架构的实际待发包运行隔离安装及本地选路，另一架构只验离线内容。已发布正式包复用首次承载版本，必须找回当时安装证明，并在上传预约前完整匿名核验两件；同轮承载 Release、附件 ID 和摘要都不变才用 Range 复查。
6. **安装冒烟中断**：保留同一 Mac 与控制检出的 `.pi/tmp/channel-proof/smoke.json`、互斥文件及系统短临时目录中的测试副本。下次获准执行首次封装冒烟时，先持互斥核对旧记录、用户、路径、目录身份、应用摘要和测试 plist，只通过已验证副本停止、卸载该 `com.pi-air.host.test-<UUID>`，确认未安装、未加载、plist 和服务锁不存在且 `launchctl print` 确认测试任务不存在，再删副本、摘标并创建新实例。命令退出不明、残锁、被替换或缺失的副本、卸载失败均停下人工核账，不抢锁、不手动清空标记、不操作日常 Host。查询、Preview 和复用正式包不会触发回收。

只有未成功事务可执行失败恢复。**成功后不由发布方撤回、下架或强制降级**；修复应发新 Preview，重新试用后晋升。用户仍可自行选回本渠道保留版本。正常窗口淘汰不改既有 GitHub 资产。

开发期可在临时库和假远端运行 `node --test scripts/test/channel-*.test.mjs`；独立执行 `node --test scripts/test/channel-replay-browser-smoke.mjs` 验证无外联的真实 PWA 回放；`node scripts/test/channel-nginx-smoke.mjs` 使用本地 Docker 缓存镜像和隔离网络。生产构建的 SW 与无 SW 场景见 [PWA 验收](../pwa/README.md#多版本模式)。本地成功不等同于真实 GitHub 门禁、生产回执或系统授权。

### Host 数据格式 2：渠道安装与中断恢复

`host.data` 是渠道包的数据格式声明；本机以私有 `state.json` 的 `format` 为准，两者都不是协议或身份文件版本。新构建、新安装器的待装包与新 Host 的受管启动只接受格式 2。渠道支持初装 2、受支持的格式 1 安装（含可迁移的 RC.2）→ 2、兼容的 2 → 2；未知格式、证据不符或不满足原平台、安装归属及进程检查时停止。迁移只改本机登记的格式，不改身份、配对、最新授权与撤权、项目、槽位、工作树、原生会话或私有边表。格式 1 的旧 Host 无法打开格式 2 的 Store，直接运行旧 CLI 也不行。`status`、`doctor` 和 `service install` 不触发迁移；未加载服务时的 `service start` 和前台 `run` 均要求已完成升级。

- **构建和历史下载分开核对。** arm64、x64 两架构的 `files.json` 中 `core.data`、安装清单的 `data` 和渠道目录的 Host 构建记录 `data` 必须一致；新包内的 `piAirDataFormat` 也须为 2。检查现有安装、旧搜索链接归属、核验及跨渠道重封装历史核心时仍识别 1 和 2，按历史核心的真实格式核对目录、内外清单、索引和摘要。不套用新构建规则改写历史核心、替换旧安装器或重标版本。历史下载仍按原承载版本及文件名使用；不能把后来补进同一渠道的下载包挂到更早的产品版本上。历史附件可下载不表示能装到已迁移的 Mac。
- **停机、验收。** 各机在独立终端或双击安装器择时操作；双击即开始，不加确认。先暂停新操作，等任务、队列、后台工作和传输结束。安装器在停机前提示单向升级，检查其他写入者，正常停服后再核对身份、磁盘格式、进程、文件占用和槽位/工作树租约，停不稳不换包。换包前及恢复旧入口时只认原格式；旧 CLI 缺少 `state_format` 时，只能对已核实的旧安装结合磁盘登记核对。初装已有登记或 2 → 2 只认 2。安装器用正在运行的 Host 核对构建、实际格式和原身份后才报告本机成功；没有未完成事务时，同包重跑也要核对格式和身份，并保持服务原来的启停状态。
- **中断用原包恢复。** 保留 `~/.pi-air-installing/`、Host 登记、备份、凭据和暂存件；有未完成的旧安装事务，先用上次中断的原包处理。`swap` / `setup` 阶段只有确认服务未加载、磁盘仍是旧格式且旧入口确实兼容，才可能恢复旧程序入口；不代表安装成功或服务已启动。事务进入 `starting` 后只向前恢复。同包恢复已核实的 1 → 2 事务且服务未加载时，才可接受源格式 1 或目标格式 2；如果服务已加载，只验收，不重启、不离线改写。无法确认正常运行时，等任务结束后用当前 CLI 正常停服，确认停稳再重跑同包。
- **登记备份与重入。** 渠道与正式版人工维护共用 Host 离线迁移：复核停稳、身份和独占锁，先持久记下操作 ID、原身份及源/目标摘要，备份并校验原登记字节，再原子替换 `state.json`。`state.before-format-2-<操作 ID>.json` 只是原登记备份，不是完整备份。重入按凭据核对磁盘实际字节：仍是源则从经核实的原件重做，已是目标则只核验并收尾；仅看到格式 2 不代表事务已结束。只接受归属明确的本次暂存件，继续拒绝通用登记临时件和 SQLite 残留，遇未知残留、遗留的安装锁/服务锁或其他写入者，保持现场，先人工核实，不直接清锁、不删暂存件或覆盖登记。已经完成的迁移不会重复备份和重写。
- **验收门槛。** 发布前在隔离环境覆盖两种架构的目录和清单、旧版选路及历史核心跨渠道复用，演练初装、在线/停机升级、旧包及旧 CLI 拒绝降级、同包重跑和同格式配套回退。对临时创建、写入、同步、原子替换及启动后未验收等中断点验证同包恢复与人工维护重入。核对登记保留、旧搜索链接迁移与[完成通知](#完成通知的配套切换与验活)；保护、恢复或数据保留验证失败时不得发布。

### Agent 运行环境切换

配套切换 Host 和 PWA，Relay 透明转发不变。切换前在停机窗口备份身份、Store 与 Air 个人资源，旧 `worker-env.json` 存在则一并保留。新安装不生成该文件。旧 Host 不能读取含 `shell_init_failed`、`shell_init_timeout` 的操作记录；有新写入后不要直接降级或用旧备份覆盖当前数据。

升级前核对自定义 PATH、Shell 导出的代理和凭据、私有 CA。`NODE_EXTRA_CA_CERTS` 在登录脚本里设置不会改变已启动 Worker 的信任，不能以关闭证书校验替代验证。升级后分别检查 `doctor`、Relay、真实模型连接和[本机命令来源](../host/README.md#agent-运行环境与本机诊断)。核对原有配对和会话，确认产品 Node 未进入用户命令路径。只有成功且可见的安装或启动入口提示自定义旧配置，服务后台启动不会代为确认。

### 完成通知的配套切换与验活

[完成通知](reference/protocol-v3.md#通知绑定页面活跃与完成记录)首次引入时，Host 与 PWA 配套使用 Control 2，Outer 4 和 Session 2 未变，Relay 仍透明转发。后续切换以候选组件的实际协议配套为准；不匹配的 Host 与 PWA 不进行在线业务。各台 Mac 可择时更新，无需重配或清除浏览器数据。受管 Host 从安装清单的 HTTPS `site` 取得 Web Push 联系地址；使用固定 Relay 的自托管 Host 按[通知配置](../host/README.md#自托管通知配置)设置。推送由每台 Host 直连浏览器服务，不经 Relay 或模型代理。出站被挡时先核对发送端网络；服务受理也不代表锁屏已展示。格式升级不重置通知配置或订阅，也不改变[按需申请、蓝点和异常提醒](../host/docs/sessions.md#会话完成通知)的规则。

- 普通 PWA 和渠道壳都公开固定 `/air-push.js`，不放在 `/versions/<构建号>/` 或产品资源索引。新壳应返回 `200`、`Content-Type: application/javascript`、`Cache-Control: no-cache` 和 `Service-Worker-Allowed: /app/_push/`；`/app/_push` 和其子路径应返回 `404`，不得回落到应用页。反代保留这些响应，不缓存脚本，`/sw.js` 的应用壳路径不变。
- 新构建的壳必须携带脚本并纳入 `shellSha256`。仅发 Host／Relay 或晋升历史产品而复用当前壳时，核对文件清单和摘要与已验证的上一代一致，不能按代次推断脚本存在，也不补写历史壳。切换前验活当前壳，切换后核对候选壳及脚本摘要；失败回退时验活恢复代。正常切换所选产品版本不替换站点壳。
- 首次引入脚本前，在隔离环境演练旧壳 → 新壳 → 失败回退 → 再升级。回退到没有专用脚本的旧壳时，新路由须让 `/air-push.js` 返回 `404` 而不是 HTML。已安装的专用 Service Worker 不会因这个 `404` 立即消失；不能把回退当作撤销系统通知权限。回退使用配套的 Host/PWA，保留身份、授权和原生会话，不用清库作为回退步骤。

### 多版本 Mac 离线包隔离验收

- **构建与签名**：可信 Mac 需 Xcode 命令行工具。两种架构均以官方 Node 的 macOS 13.5 下限为目标。仅对自有 Swift 后台入口做 ad-hoc hardened runtime 签名，不重签 Node、不公证、不移除隔离属性。图标来自 PWA 完整应用图标。`Info.plist` 的 `PiAirNativeInput` 绑定目标、Swift 工具链、SDK、原生源码、资源、编译和签名规则。每个架构在独立目录复编并比较签后成员与 CDHash；与上个可信同架构原件核对成员路径、模式、摘要、ID 和 CDHash。无可信前件则记录新基线；同指纹却不同字节时停发排查，不从未登记缓存补件。首次切换或入口变化须重新做权限验收。
- **布局**：`files.json.core.launcher` 仅新应用包含 `mac-app-v1`，且只配数据格式 2。旧五字段索引仍可能是直启格式 2。七字段清单、目录与协议不新增字段。新安装源只接受新布局。停服仍用已安装版本的 CLI；`setup` 在最终位置核验应用、登记回查再写正式 plist。恢复旧原生包须回到原位置再登记，不启动备份。`starting` 以后只向前，核实已加载则等 socket 并验活，不重启、不迁移。无事务同包可修复登记，不改变启停。既有旧直启安装器可能不认识新 plist；无原件验证过的同格式配套回退路径不得发布，保留数据向前修复。
- **验收界限**：以下双架构原件还原和冒烟不登记正式 ID。同源原生变体只用临时目录与独立作业检查入口和环境；M8 继续按隔离标签直启 Node。正式分发前在 Apple 芯片和原生 Intel 隔离机上分别完成[真机矩阵](plans/active/20261230-mac-host-installation.md#五实施顺序与通过条件)：浏览器下载与 Gatekeeper、后台项登录/禁用、首次允许/拒绝和撤销、无关 Node 和终端反例、整包升级留存和同格式回退。不得用 Rosetta、签名或预授权替代。

在已登录图形会话的 Mac 上，使用冻结安装的工作区。`--runtime` 指向控制端的实际目录（例如 `/private/tmp/air-runtime`，不用 `/tmp` 别名），归档均使用独立的普通文件，不解压、不链接。按下表准备同一目录下的两份 Node 归档；单架构冒烟只需要相应一列。

| 上游 | Apple 芯片 | Intel |
| --- | --- | --- |
| [Node 24.22.3](https://nodejs.org/dist/v24.22.3/) | `node-v24.22.3-darwin-arm64.tar.xz` 改名为 `arm64.tar.xz` | `node-v24.22.3-darwin-x64.tar.xz` 改名为 `x64.tar.xz` |

[核心构建器](../scripts/lib/channel-mac-bundle.mjs)先核对固定 SHA-256，再提取 Node 和许可原文。新包的可选搜索工具只打包 `scripts/channel-install-licenses/search/` 下的许可正文，安装端的官方来源、版本和摘要见[下载模块](../scripts/lib/channel-mac-fetch.mjs)。构建时不从本机 PATH、个人目录或网络补件。安装器按需准备工具，在未加载的服务启动前放置；恢复同一事务只用经核验的本地暂存，迁移旧链接时还会按 `previous-app` 内的原清单、索引与目标文件复核归属。工具缺失或冲突只提示，不阻断 Host 安装，不覆盖用户自己的文件或链接。更新版本时一并核对上游资产摘要、目标架构、最低系统要求、许可和第三方声明，材料不全不得发布。仅复用已验核心或按渠道重封装时不重新取归档。

以下命令只生成并清理临时测试包，使用临时 HOME、专用测试标签、回环站点、真实 Relay 和模型替身，**不执行真实安装、不更新默认服务**。

```sh
pnpm --filter @yefengr/pi-air prepack
pnpm --filter @pi-air/relay build
node scripts/test/channel-mac-identity.mjs "$NODE_ARCHIVES"
node scripts/test/channel-mac-native-smoke.mjs
node scripts/test/channel-mac-smoke.mjs arm64 "$NODE_ARCHIVES/arm64.tar.xz"
node scripts/test/channel-mac-smoke.mjs x64 "$NODE_ARCHIVES/x64.tar.xz"
```

每种架构独立执行，需要本机能运行目标程序。Apple 芯片上用 Rosetta 跑 x64 不算原生 Intel 验收。自动验证核对 ZIP 保留 Pi TUI 的 JavaScript 依赖、不含可选的 `darwin-platform.node`，包含搜索许可且不含 `runtime/search/`，覆盖无工具离线安装、配对、SDK 对话和停服。可在上述命令末尾追加本地测试归档目录（对应 CPU 的 ripgrep 15.1.0、fd 10.3.0 官方 `.tar.gz` 原名），模拟安装下载并增验真实 Bash 搜索、SDK `grep`/`find` 和同名命令优先级，不访问网络。安装事务可用 `node --test scripts/test/channel-mac-*.test.mjs` 做故障演练。真实浏览器下载包、系统隔离与手动授权另验，参见[随包说明](../scripts/channel-install.md)。隔离测试产物不能用于真机升级。

## 先在本机验收

用 `.node-version` 指定的 Node 和根 `package.json` 锁定的 pnpm，从仓库根执行：

```sh
pnpm install --frozen-lockfile
pnpm --filter pwa exec playwright install chromium
pnpm build
docker build -f relay/Dockerfile -t pi-air-relay:local .
docker build -f pwa/Dockerfile -t pi-air-pwa:local .
node pwa/scripts/smoke-containers.mjs pi-air-relay:local pi-air-pwa:local
```

冒烟脚本把镜像固定到本地 image ID，在 `127.0.0.1` 随机发布端口，检查两个容器的 Docker 健康状态和实际运行 UID。浏览器加载容器提供的 PWA，直接使用它注入的 Relay 地址；本机临时 Host 从零 Worker 开始配对，启动真正的 SDK Worker，用 loopback 模型替身完成一轮对话。脚本拦截非本次 PWA/Relay 的浏览器请求，结束后回收自己的进程和容器，不拉镜像、不发布端口到局域网。Linux runner 上首次装 Chromium 时可加 `--with-deps`。

### 工作区生命周期配套切换

以下为 Pi Deck 历史切换，版本与步骤保留供查阅，不用于 Air 首次安装。

工作树独立会话版（Host `0.8.0` / PWA `0.0.69`）要求先发布 `@yefengr/pi-worktree@0.5.0`，再由 Host 核对正式 registry 版本和包完整性、确认根锁文件与发布产物一致并打包。私有协议包 `0.5.0` 随 Host 和 PWA 构建，Relay 无需升级。Host 内置受管入口，不要求用户安装原生扩展。

根构建后执行 `node host/test/manual/workspace-smoke.mjs`，用隔离仓库、临时 Pi profile、loopback Relay 和模型替身验证独立委派、受管加载与安全清理。发布前两仓联调可对 `packed-host-smoke.mjs` 传 `--worktree-archive /path/to/yefengr-pi-worktree-0.5.0.tgz`，只在临时消费者中使用本地包；正式验收必须去掉这个参数，使用已发布的依赖。

切换窗口内先停止新操作，等待在途迁移或清理结算并正常停止受管 Worker，再备份 Host 状态与原生会话。同步切换带内置工作树能力的 Host 和 PWA，刷新所有客户端后再开放使用。Relay 仍透明转发。旧组件不识别新增的严格字段，不能混跑。回退需使用成套组件和匹配的切换前状态；先核对切换后的会话与目录变化，保留全部原生文件，不用删除配对、授权或 `unknown` 登记来恢复服务。

## 内部 RC 试用

> **历史流程，仅限 RC.1 初装和 RC.2 协调升级。** 以下命令保留供查证和恢复评估，不能用于已接管的[多版本站点](#渠道发布与回执)。

当时只准备一套独立的 Pi Air 服务及 `deploy.air.production.env`，不申请预发域名、不部署 staging、不执行预发晋升。Pi Deck 服务与数据原样保留，既不充当预发，也不与 Air 共用站点 origin、部署目录、Compose 项目、回环端口、Host 身份或 Pi 用户配置。新服务试用是对外启用入口，须另获授权并实查 DNS、TLS、SSH 目标、路径、端口和资源；冲突即停。

- **锁定候选。** Host、PWA、Relay 和协议包使用同一 `1.0.0-rc.N`（从 `1.0.0-rc.1` 起）。只认改名前的原仓同仓 PR：开放、非草稿、非 Fast、目标是最新 `main`，以完整 head SHA 为准。要求该 PR 同一次 `verify.yml` 运行的同一轮执行中 `Verify plan`、`Verify required`、Core 与五组 Browser（`e2e-preview`、`e2e-host`、`app`、`layout`、`remaining`）均成功，缺失、跳过或其他来源的同名结果不算。另跑完整本机 macOS 验证、隔离安装与容器冒烟。RC.1 的 [#125 单次例外](#rc1-开发基线例外)仅为开发基线；RC.2 获准的配套内部更新按下方流程合入原仓 `main`，无需 npm 发布授权。这套旧站 RC 更新不走 `pnpm release`、npm publish/stage 或公开 GitHub Release，不放宽正式主干或版本门禁。
- **固定产物后才可激活。** 绑定批准的完整 SHA、干净检出、Host tarball 摘要和两张镜像 ID，记录版本与 SHA；构建时和每次激活前复核远端 PR head、基线、批准项及产物，变化即停。生产试用获准后，只预装载并激活本轮已验收的配套镜像，首次必须同时部署 Relay 和 PWA。确认实际镜像、TLS、`/health`、WSS 长连接、两条 PWA 路由与静态资源摘要，以及浏览器实际连接的 Relay。修复后递增 RC 号并重新验收。改仓库名后不再使用原仓的 RC 校验入口。
- **RC.1 由用户在独立 Mac 终端新装。** 交付已验收的 tarball、摘要和对应安装命令；用户用默认 nvm/npm 全局路径从本地 tarball 以 `--ignore-scripts` 安装，核对 `pi-air` bin 链接、依赖及原生模块。已有目录、安装或 label 来历不明时停止；不走正式升级器，不覆盖或停用 Pi Deck，也不复制旧配置和数据。按[本机使用说明](../host/README.md#首次配置)新建 Air 身份、授权项目并配置模型，再验证 Mac/iPhone 安装、配对与跨端会话。真机结果单独记录，不以浏览器窄屏替代。
- **切换边界。** 后续 RC 或 RC 到正式版不直接走仅支持正式版的常规 Host 升级器。受控维护须在独立终端核对当前安装与目标 tarball，排空会话、队列、后台任务及传输，确认无未知写入者后停机备份。保留 Air 的 Store、用户配置、授权和原生会话，不回退到旧产品数据；并发写入保护阻塞时另约获准窗口，不为升级自动停用备用服务。RC 试用通过也不自动授权仓库改名、正式切换或公开发包。

RC.1 初装固定 `REMOTE_DIR=/home/<DEPLOY_USER>/pi-air`（替换为部署账户），而非下方通用自托管示例的 `/srv/pi-air`。PWA、Relay WebSocket 地址严格使用[本轮约定](plans/active/20261226-pi-air-migration.md#基础设施与短期并行)的完整字符串，Relay HTTPS 为 `https://air-relay.yefengr.cn`，均不加尾斜杠。

首次试用专用命令：在原仓已审 SHA 的干净检出根目录完成冻结安装、全量验证，并准备独立的 `deploy.air.production.env` 后，执行 `node scripts/air-rc.mjs <PR编号> <40位head-SHA> --first-install`。该命令会实际部署，仅限已授权的新站初装。候选记录和安装包保存在 `.pi/tmp/rc/`。若预装载或激活中断，先核实远端状态，不要重复执行初装。初装要求目标目录不存在，即使预装载取消后只留下空目录也会拒绝重试。仅在核实本次任务已结束、没有部署状态、作业锁、容器或端口占用后，由管理员确认并用 `rmdir` 移除本次新建的空目录，再重新验收；非空或来源不明时停止。

### 更新已有试用站

以下是 RC.1 → RC.2 的历史步骤，只适用于原仓 `yefengr/pi-deck` 当时的 `pi-air` 站点和四包配套更新。**合并、上线和各机操作分别需要授权**。不创建标签或 Release，不更改仓名、npm 开关、Pi Deck 或预发环境。发布人和 Mac 使用者须事先约好维护窗口。

1. 在独立干净检出中核对开放 PR 的完整 `HEAD`、最新 `main`、同轮八项成功和完整本机验证。确认 `Protect main` 仍要求最新基线、无绕过、必需检查绑定 GitHub Actions；[发包保护](#host-npm-发布与-github-release)仍关闭。`--macos-passed` 是本人核实结果后的声明，不替代测试。`PREVIOUS` 是**上次实际部署的完整镜像标签**，不是开发分支或基线 SHA。下例前序仅适用于 RC.2。

   ```sh
   PR=126
   HEAD_SHA=$(git rev-parse HEAD)
   PREVIOUS=1.0.0-rc.1-394dac73404e47278034b5cb5b0db46a8f0932e4
   # 证书测试需要 OpenSSL 3；若系统 openssl 为 LibreSSL，先切换 PATH。
   pnpm verify:macos
   # 核实通过后单独执行：
   node scripts/air-rc-update.mjs approve "$PR" "$HEAD_SHA" "$PREVIOUS" --macos-passed
   ```

2. 按获准的 `HEAD_SHA` 绑定 squash 合入。继续使用同一干净检出，保留 `.pi/tmp/rc-<PR>-<head>/approval.json`，从 GitHub 核对实际合入 SHA（下文的 `MERGE_SHA`）。更新检出到该提交，准备自有 `0600` 的 `deploy.air.production.env`。构建时仅通过 SSH 查询目标架构，不更新远端。合入后会重新核对原 PR、最新 `main`、唯一父提交、源码树、记录的运行及轮次；即使原分支删除也不能改用其他运行。

   ```sh
   git fetch origin main
   git switch --detach "$MERGE_SHA"
   pnpm install --frozen-lockfile
   node scripts/air-rc-update.mjs build "$PR" "$HEAD_SHA" "$MERGE_SHA"
   ```

3. 构建通过后，从上述私有目录取 `pi-air-<版本>-mac.zip`，只分发该 ZIP，另通过可信渠道提供 ZIP SHA-256。不要转发整个目录。`candidate.json` 记录源码、验收轮次、镜像、配置和产物摘要；保留命令输出的**候选记录 SHA-256**（`CANDIDATE_SHA256`），它不同于 ZIP 摘要。构建包含解压和真实依赖准备、隔离安装与一次性 LaunchAgent、双容器冒烟。
4. **先停旧版，再切站点，最后启新版。** 所有 Mac 和浏览器暂停操作，确认任务、队列、后台工作与传输结束，关闭 PWA。各机用户在独立终端按[安装说明](../host/README.md#安装)运行安装器，等到旧服务停稳的提示，**先不要继续**。若需手工停机，仅在确认空闲后正常 `pi-air service stop`，不用 `stop --all`。无法确认写入者或仍有冲突则另约窗口。未参与的离线电脑重新接入前须防止旧服务自动上线。
5. 全部停稳并获准后，发布人在独立 Mac 终端执行下列命令。脚本只认 `/home/deploy/pi-air` 既有站点；持锁核验上次标签、容器归属、回环端口、健康和镜像。预装载后再次核对同一候选，才会实际切换。

   ```sh
   node scripts/air-rc-update.mjs activate "$PR" "$HEAD_SHA" "$MERGE_SHA" "$CANDIDATE_SHA256" --hosts-offline
   ```

6. 核对两容器、HTTPS、WSS、入口资源和浏览器连接后通知各机继续。升级器复核离线、备份、换包、启动并检查连接；新电脑此时才开始安装。刷新 PWA，真机核对原身份、授权、会话与跨端操作，记录本次验收版本、两张镜像 ID、安装包摘要和站点标签，供下次更新使用。

**失败处理**：不覆盖批准记录或候选，不重跑首次部署。中断先核对本机与远端实际状态、锁和备份，收集不含凭据的回执。停稳后取消或升级失败不会自动重启旧版；尝试启动新版后不自动回滚。只有确认数据兼容、版本配套并重新获准，才安排恢复或新的 RC；不把旧备份直接覆盖到已写入的新数据上。

### RC.1 开发基线例外

2026-12-27，用户授权仅将原仓 `yefengr/pi-deck` 的 [#125](https://github.com/yefengr/pi-deck/pull/125)（四包 `1.0.0-rc.1`）合入 `main` 作为后续开发基线，无需本次 Host 的 npm 公开发布授权。使用原普通 PR，不走 Fast；合并前核对自动发包保护仍生效、最新基线、最终 head 的本机 macOS 完整验证和同轮八项 Verify，按已核对的 head 合并并比对代码树。

此次只合并代码，继续真机试用。保持仓库名、发布开关、现有部署和本机 Host 不变，不发布 npm、不建标签或 Release、不停用 Pi Deck。合并不改变下方初装产物，也不授权后续 RC 或正式版升版合入。

### 首次试用部署记录

2026-12-27，`1.0.0-rc.1` 已在 [Pi Air](https://air.yefengr.cn/app) 独立上线。**新站初装已完成，不要再次执行 `--first-install`。** 初装时 [开发 PR #125](https://github.com/yefengr/pi-deck/pull/125) 尚未合入 `main`，未公开发包。部署绑定下列产物，不随分支后续提交变化：

| 核对项 | RC.1 验收值 |
| --- | --- |
| 原仓 head | `394dac73404e47278034b5cb5b0db46a8f0932e4`（基线 `e66f861`） |
| Host 安装包 SHA-256 | `d3a88d3bc84e9127d54fe930c32df8ef761a4689b2dc9993be72b31f0789c2c4` |
| Relay 镜像 ID | `sha256:022acbbde6b4fd365666a9801a491031727ccd6a8feca9d6cc5d6df7d749a093` |
| PWA 镜像 ID | `sha256:16b4492b54a70c58e58dadc72e8694abad8b536d7761486622774ec2097e4827` |

- 上线前：[完整 Verify](https://github.com/yefengr/pi-deck/actions/runs/52054240974) 第 1 轮 8 项成功，`pnpm verify`、`pnpm verify:macos`、仓库外安装与隔离 LaunchAgent、双容器配对及 Worker 回复均通过。构建 Relay 时，私有父目录内的公开源码和编译产物须能被镜像内的非 root 用户读取；不要放宽部署配置的 `0600` 权限。
- 上线后：两个容器均健康，运行镜像及 revision 与候选一致；原 Deck、Reach 八个容器的身份、启动时间、健康和端口未变。公网 `/health`、WSS、`/app` 和 `/app/settings` 以及 JS、CSS、Service Worker、清单与图标均已核对。独立 Chromium 验证了 Relay 认证、离线打开两个路由及联网自动恢复；真机结果按 [W30 试用交接](plans/active/20261226-pi-air-migration.md#试用交接) 另行核对。

## 拓扑与环境变量

| 组件 | 对公网入口 | 容器设置 |
| --- | --- | --- |
| Relay | `wss://air-relay.example.com/`；HTTPS `GET /health` 用于探活 | 镜像默认 `PI_AIR_RELAY_HOST=0.0.0.0`、`PI_AIR_RELAY_PORT=3000`；源码 CLI 默认只监听 loopback。`/health` 反映进程存活，不能替代一次 WSS 握手与设备注册。 |
| PWA | `https://air.example.com/app`，根路径跳转 `/app` | `PORT=3000` 为 Nginx 监听端口；通过 `PI_AIR_DEFAULT_RELAY_URL=wss://air-relay.example.com` 在容器启动时注入 `pi-air-default-relay-url` meta。未设置时回退本机 Relay，部署时必须显式提供。 |
| macOS Host | 无公网入站；主动连 Relay | `pi-air run --relay wss://air-relay.example.com`，或用相同 `--relay` 值安装 `com.pi-air.host` LaunchAgent。`PI_AIR_RELAY_URL` 也可作为本机 CLI 默认地址。 |

- 在反向代理或托管入口终止 TLS，给 PWA 与 Relay 的域名配置受客户端信任的证书。Relay 代理须支持 WebSocket Upgrade，长连接空闲超时要大于 25 秒心跳周期（建议至少 60 秒）。Host 的 Relay URL 使用根路径，不带账号、查询参数或片段。Host 和 Safari 都要能解析并访问 Relay 域名；PWA 的公开配置不能填 Docker 内部服务名或明文 `ws://` 地址。
- 两张镜像的构建阶段都使用 `node:24.22.3-alpine`；Relay 运行时也使用该版本，PWA 运行时为 `nginxinc/nginx-unprivileged:1.28-alpine`。基础标签可能更新，晋升以已验收的最终镜像摘要为准。
- 两个容器均非 root。容器端口只对入口层开放。PWA 启动时会写入 `index.html` 的公开 metadata，不能挂成只读文件系统；保持 `/app`、`/app/settings` 的入口不缓存，并允许已有的静态资源缓存策略。发布后确认客户端实际生效的 Relay 地址：已有浏览器资料里手动保存的地址可覆盖新默认值。
- Relay 无持久卷；当前会话内容和文件不靠 Relay 落盘。保留本机 `~/.pi-air/host/`（Store）、`~/.pi-air/agent/`（Pi 用户配置与原生会话）和同级 `~/.pi-air/worktrees/`。`PI_AIR_HOME` 指产品根，不是 Store；隔离测试可用独立产品根派生两侧，或同时显式提供 Store 和 agent 目录，不能只改其一。正式 LaunchAgent 使用系统账户的默认目录。不要为部署把 `auth.json`、设备私钥、本机代理凭据或配对码放进容器、构建上下文或 CI 日志。

在已授权的托管环境中，平台应等价地以镜像摘要和环境变量部署两个服务。以下 `docker run` 示例与后文的生产 Compose 使用相同名称和端口，在同一台机器上只能二选一（域名/TLS 还须由入口层配置）：

```sh
docker run -d --name pi-air-relay --restart unless-stopped \
  -p 127.0.0.1:13200:3000 "$RELAY_IMAGE_DIGEST_REF"
docker run -d --name pi-air-pwa --restart unless-stopped \
  -e PI_AIR_DEFAULT_RELAY_URL=wss://air-relay.example.com \
  -p 127.0.0.1:13201:3000 "$PWA_IMAGE_DIGEST_REF"
```

## 本机 SSH 自托管部署

### 一次性准备

- Linux 服务器安装 Docker Engine、Compose v2（建议 v2.39 或更新，须支持 `up --wait --wait-timeout`）、Bash 和 gzip；脚本优先使用 `docker compose` 插件，也接受独立的 `docker-compose` v2。部署用户须能执行 `docker`、通过 SFTP 上传文件并写入各自的部署目录。Docker 权限等同主机管理权限，只授予可信账号。生产使用独立目录（示例 `/srv/pi-air`）和 Compose 项目 `pi-air`，Relay/PWA 分别占回环 `13200/13201`；常规 Standard 另用 `/srv/pi-air-staging` 和 `pi-air-staging` 项目，占回环 `13300/13301`。不要复用其他服务的目录、端口或镜像保留范围，预留镜像上传所需磁盘空间。
- 本机安装 `.node-version` 锁定的 Node、Docker Buildx、OpenSSH 和 curl。把目标写入 `~/.ssh/config`（例如 `your-ssh-alias`），通过可信渠道核对 SSH 主机指纹并加入 `known_hosts`；脚本只做非交互连接，拒绝未知或变更的主机密钥。
- 将生产的两个 DNS 名称（常规 Standard 再加两个预发名称）指向入口服务器，确认防火墙和受信任证书；仅向公网开放 Caddy 入口，不开放容器的回环端口。先备份 Caddyfile，确认不存在同名站块，**只追加**所需的示例站块；本轮不配置下面的两个预发站块。`reverse_proxy` 原生转发 WebSocket Upgrade，不需要手工重写请求头。生产路由可先准备，但生产服务启动前不会健康。

```caddyfile
air.example.com {
    reverse_proxy 127.0.0.1:13201
}
air-relay.example.com {
    reverse_proxy 127.0.0.1:13200
}
air-stg.example.com {
    reverse_proxy 127.0.0.1:13301
}
air-relay-stg.example.com {
    reverse_proxy 127.0.0.1:13300
}
```

由有权限的管理员运行 `sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy`。部署脚本不编辑或重载 Caddy。

### 部署 staging，打包 Host 并验收真机

仅在常规发布需要 staging 时使用，不是 RC.1 步骤。

```sh
pnpm verify
umask 077
cp -n deploy.env.example deploy.air.staging.env
chmod 600 deploy.air.staging.env
# 编辑 deploy.air.staging.env：填预发 SSH 别名、用户、独立目录、版本及预发 URL。
./scripts/deploy-self-hosted.sh staging both

mkdir -p .pi/tmp
pnpm --filter @yefengr/pi-air pack --out "$PWD/.pi/tmp/pi-air-host.tgz"
shasum -a 256 .pi/tmp/pi-air-host.tgz
node host/test/manual/packed-host-smoke.mjs --prefetch "$PWD/.pi/tmp/pi-air-host.tgz"
```

以下示例在 macOS 上使用仓库外临时测试项目、独立 Host 身份和 Pi profile；换成真机测试专用目录及凭据，不要复制生产身份。先把 `archive` 设为刚生成的 tarball 绝对路径，再执行：

```sh
archive="$PWD/.pi/tmp/pi-air-host.tgz"
smoke_dir=$(mktemp -d "${TMPDIR:-/tmp}/pi-air-staging-host.XXXXXXXX")
smoke_dir=$(cd "$smoke_dir" && pwd -P)
mkdir "$smoke_dir/project" "$smoke_dir/consumer"
cd "$smoke_dir/consumer"
pnpm init
# pnpm 11 默认限制依赖构建脚本；复用打包冒烟的显式许可。
cat > pnpm-workspace.yaml <<'YAML'
allowBuilds:
  '@google/genai': false
  koffi: true
  protobufjs: false
  sharp: true
YAML
pnpm add "$archive"
export PI_AIR_HOME="$smoke_dir/air"
export PI_AIR_RELAY_URL=wss://air-relay-stg.example.com
pnpm exec pi-air init
# 按项目 README 为 "$PI_AIR_HOME/agent" 配置隔离测试模型与凭据。
pnpm exec pi-air doctor
pnpm exec pi-air project add "$smoke_dir/project"
printf '消费者目录：%s\nPI_AIR_HOME：%s\n' "$PWD" "$PI_AIR_HOME"
pnpm exec pi-air run
```

在另一终端进入上一步打印的消费者目录，再设置相同的 `PI_AIR_HOME` 和 `PI_AIR_RELAY_URL`，执行 `pnpm exec pi-air pair --ttl 120`。在真机浏览器用干净的 PWA profile 打开 `https://air-stg.example.com/app`，确认设置页 Relay 地址、配对后零 Worker 控制、启动实例并完成一轮会话。保留候选版本、Git SHA、两张 staging 镜像 ID 和 Host tarball 哈希；记录 macOS / iOS 真机结果。

### 获批准后晋升同一镜像

```sh
umask 077
cp -n deploy.env.example deploy.air.production.env
chmod 600 deploy.air.production.env
# 编辑生产 SSH／目录和生产 URL；镜像命名空间及各服务版本与已验收 staging 相同。
REUSE_STAGING_IMAGES=1 ./scripts/deploy-self-hosted.sh production both
```

在原构建机器保留预发镜像。`REUSE_STAGING_IMAGES=1` 只允许生产，在服务器架构相同的前提下重新标记已部署的本机 staging 镜像，不重新构建；Host 使用同一份已验收的 tarball。生产目标如果架构不同，应先另做相同架构的预发验收。

配置是数据文件，只接受 `KEY=value`、整行注释或空行，不支持引号、变量展开和行尾注释。常规手工排查时，`PWA_URL` / `RELAY_URL` 仅在明确不做对应公网检查时才可留空。脚本按目标使用 `deploy.air.production.env` 或 `deploy.air.staging.env`，不回退旧配置；`DEPLOY_CONFIG` 仅用于发布入口生成的受控预装载快照。真实配置只保留在本机受忽略、当前用户所有的 `0600` 文件。环境不符或 URL 与目录不匹配时停止，不覆盖旧 Pi Deck 状态。版本标签不可变；同一标签对应不同镜像时换新版本。首次无状态部署必须选择 `both` 并备齐两张镜像；后续单服务部署才保留另一服务已生效的版本和运行时配置。

只有容器健康且启用的公网检查成功，才清理已部署服务旧版本；默认保留当前与最近验收版本共 3 个，并额外保护容器（含已停止容器）引用的镜像。`KEEP_IMAGE_ARCHIVE=1` 额外把成功上传包留在远端 `archives/`，须单独管理磁盘占用。脚本失败不会自动回滚：`.env` 是期望配置，不是健康证明；先检查选定容器和此文件，再重试原服务或回滚。若确有残留 `.deploy-lock`，确认没有发布仍在运行后，由管理员仅清理该环境的残留锁。回滚时在对应目录保留 `.env` 的 `0600` 权限，将所选版本改成仍存在的已验收版本，再用 `docker compose up -d --no-deps --pull never --wait <服务>`（独立版用 `docker-compose`）恢复并重新探活。

## 个人上线的执行边界

> 本节的单版本脚本（`pnpm merge`、`pnpm release` 及其 Fast、Standard 变体）限定 `yefengr/pi-air`，不适用于当前原仓 `yefengr/pi-deck`。原仓通过同仓 PR 合并，另按[渠道发布与回执](#渠道发布与回执)上线。

**以下为单版本运维入口。默认 Fast；明确常规或完整验证才走 Standard。** 只授权提交并合并时用 `pnpm merge -m '提交标题'`（已提交则省略 `-m`），完整验证后合并用 `pnpm merge:standard`。两者沿用下方同一套基线和 PR 门禁，不接受组件或预发参数，不读部署配置，确认合入代码树后即结束。**仅合并不部署服务。正式 Host 升版合入 `main` 前仍须确认 npm 发布授权，渠道产品发版不等于 npm 包升版；当前原仓的[自动公开发包](#host-npm-发布与-github-release)已关闭，只在未来新仓满足发布门禁后恢复。**

以下入口用于正式维护流程，从开发分支发起发布。内部 RC 和首次由 RC 转正式版不走这些入口。命令会推送、开 PR、合并及部署，只有这些步骤都获授权才运行。只授权开发、普通 PR 或单独一个环节时不要运行整条命令。指定 `--host` 意味着升级本机，必须明确授权；PWA 或 Relay 部署不隐含本机操作。遇到范围扩大、数据迁移、活跃任务或必要检查失败时停止。

```sh
# 在包含最新 origin/main 的非 main 分支，先逐项检查并暂存本次改动。三选一：
pnpm release --pwa -m 'fix(pwa): 修复阅读位置'    # 等价于 pnpm release:fast
pnpm release:fast --pwa --host                  # 已提交的 HEAD，不再传 -m
pnpm release:standard --pwa --host              # 同一份产物先预发，验收后上线
```

- 用 `-m` 只提交暂存区，工作树不能有未暂存的已跟踪变更，不自动收进未跟踪文件。无组件参数仅发 PWA；`--pwa`、`--relay`、`--host` 可组合。脚本对直接源文件、清单和协议变更做基本范围检查；运行前仍要人工核定依赖、兼容性、版本号和所有受影响电脑。私有协议变化须显式选择 Host 和 PWA，不能混跑。同一窗口暂停操作并保留未发送的本地附件，完成后刷新客户端。
- 需要 Git、登录 GitHub 的 `gh`、上文工具和已准备的构建缓存。首次从 `deploy.env.example` 创建 `0600` 的 `deploy.air.production.env`，将示例中的预发目录和 URL 全部替换为生产目标。Standard 另需独立的 `deploy.air.staging.env`。所需环境均必须填写公网地址并保留至少两个镜像版本；首次部署选择 `--pwa --relay`。脚本用包版本和合入 SHA 生成所选服务的标签，不修改本机配置。版本以实际容器为准。
- **Fast**：旧脚本仍设 180 秒等候上限，但分支名不再减免 [PR 检查](../README.md#本地验证)，超时停止合并。以下仅指旧脚本自身的部署步骤。不跑全量回归、容器冒烟、预发、真机或静态资源逐文件比对。风险是业务缺陷可能直接上线；相关功能在开发阶段测。只对所选端并行构建，服务端先装载并校验镜像，确认 `main` 未变才切换，检查实际运行镜像、容器健康、所选公网 HTTPS 和 PWA 默认 Relay。
- **Standard**：`release/standard-<完整 head SHA>` 保留常规检查，Mac 独立终端执行。`--staging-only` 表示仅到预发验收结束，不切生产、不升级本机；若包含 Host 升版，启用自动发包后，合入即触发 npm 公开发布，不等待预发验收。只想在新版本确认前暂缓生产时，保持同一次流程，在 iPhone 提示时确认，勿将终止的任务视为已晋升。
- **共同门禁**：从 `origin` 核对当前基线，等待本轮 Actions `Verify required` 成功，按 PR head 锁定 squash 合并，核对合入 SHA、父提交和代码树。本机使用同源正式 tarball，不等待独立的 npm 工作流。npm 公开状态和 GitHub Release 单独确认。发布完成记录合入 SHA、组件版本、镜像 ID、包摘要、健康结果与耗时。失败时先核实 PR、远端 `.env`、容器和本机状态，不盲目重复提交或部署。
- **计时**：从命令开始（含 `-m` 提交、推送、排队、CI、合并、构建及切换）到检查完成，扣除 iPhone 交互时间。若提交另行完成，验收还要计入先前的提交时间。Fast 目标 180 秒、Standard 目标 25 分钟；慢网络、冷缓存和 CI 排队都计时。超时如实报告，不中途杀掉切换进程。
- **本机限制**：`--host` 使用独立 Mac 终端、默认 nvm/npm 全局安装及自有 `com.pi-air.host` LaunchAgent，须备好 npm 离线缓存；只接受已安装的正式版 Host。CLI 的 `ready` 不等于后台任务已结束。自动升级只接受零在线 Worker、无未知写入者或未结算操作；否则等自然回收，或先人工确认所有任务、队列、后台工作及传输均已结束，再在独立终端正常 `pi-air service stop`。禁止 `stop --all`。暂停新操作直到完成。升级前离线备份 Store、用户配置和凭据、原生会话、plist 及原安装包，Host 停机期间切生产，随后启动并检查授权、会话与 Relay。若远端切换结果不明，不自动启动可能不兼容的版本，按[回滚说明](#回滚)核实。

## 候选、staging 与生产晋升

本节仅适用于 Standard。常规代码 PR 的完整 CI 与隔离检出的 `pnpm verify:macos` 并行，完整本机套件已覆盖类型、Lint、构建、各包测试、两组 E2E 和仓库外安装，合入树相同不再串行补跑 `pnpm verify`。使用同一份检出的依赖，在实际合入 SHA 上构建发布产物。

1. **冻结候选。** 同一版本并行构建两张镜像和正式 Host 包，再做双容器冒烟和正式包隔离安装。保存 Git SHA、两张镜像的 OCI 摘要及 Host tarball 的 SHA-256、验证结果和上一可回滚版本。Docker 本地 image ID 不是仓库 OCI 摘要；后者在获授权上传到选定 registry 后记录。
2. **先到 staging。** 使用独立的 HTTPS PWA 域名、WSS Relay 域名和测试 Host 数据/Pi profile。先确认 Relay `/health` 与 WSS，再部署 PWA，确认注入的是 staging Relay；最后用候选 tarball 启动 Host，验证零 Worker 配对和一轮会话。Mac 浏览器自动验证后，按终端提示用 iPhone 配对并发送 `test`，确认完整回复后输入 `PASS`。程序核对第二设备、独立会话与回复，再撤销临时授权。未通过则停止。
3. **生产审批后晋升同一候选。** 不重新构建镜像。以 staging 验收的配套版本为准；可以分步替换时按 Relay → PWA → Host 顺序推进，不能混跑时提前备齐受影响组件，在同一维护窗口内切换，需要时准备并行端点，不单独替换会打断现网的组件。上线后检查实际生效的 HTTPS/WSS、重连与基础会话。Host 候选 tarball 可先行部署验收；公开 npm 版本走下文的独立发版流程，上传使用发布脚本自身打包并验收的同一份 tarball。

### GitHub Actions 审批演练

[`deployment-approval.yml`](../.github/workflows/deployment-approval.yml) 仅支持手动触发，校验两张镜像的摘要引用与 Host tarball 的 SHA-256。默认只执行候选校验。平台和审批策略确认后，先建 `pi-air-staging`、`pi-air-production` 两个 GitHub Environments，配置 Required reviewers、禁止发起人自审、限制发布分支并禁止绕过门禁（按仓库套餐可用能力设置），再启用 `PI_AIR_APPROVAL_REHEARSAL=true`。生产演练必须在 staging 演练通过后才能请求审批。

演练不会登录 registry、访问托管平台或部署。接入真实流程时，才替换演练步骤、加入 staging 实际验证并冻结候选摘要；平台凭据应限定到各自 Environment，优先短期 OIDC 身份，不使用该仓库通用的长效管理员密钥。

## 会话体验配套切换

以下保留 Pi Deck 的历史版本、命令与上线记录，供核对同一产品内的切换风险；不作为 Air 初装、导入或正式发布步骤。

### 会话 MP4 预览与文件交付

Host `0.22.0`、PWA `0.0.93` 与私有协议包 `0.19.0` 配套，Relay 不变。Session v2 新增视频预览、封面和时长字段，旧端会拒绝未知字段。Host 先公开到 npm；在包含该版本和协议的基线上，按[个人上线的执行边界](#个人上线的执行边界)从 Mac 独立终端运行 `pnpm release --pwa --host`，同一窗口切换所有受影响的 Host 和生产 PWA。

刷新客户端后，检查会话列表翻页与重连、同轮文件下载、MP4 按需播放和历史重开。[抽帧工具](../host/README.md#mp4-视频封面可选)可选，缺失时仍应能播放和下载。回滚时成套恢复 Host `0.21.0` 与 PWA `0.0.92`，保留配对和会话；旧端不能识别新版写入的视频元数据。

### 输入区命令引用、模型与思考调整

W39 配套版本为 Host `0.21.0`、PWA `0.0.91` 和私有协议包 `0.18.0`，Relay 不变。Control v1 的命令目录、Session v2 的技能标识、模型列表与调档请求均有变化，不能新旧混跑。Host 先在 npm 公开，不自动更新已安装的服务。生产发布从包含上述 Host 和协议的基线，在 Mac 独立终端用 `pnpm release --pwa --host` 同批构建和切换。

暂停新操作，保留未发送的本地附件，确认受影响电脑均已结束在途任务、队列和传输，按[停机与备份流程](#host-会话自动恢复)保留身份、配对和原生会话。切换后刷新浏览器和已安装的 PWA，核对旧会话、技能引用、带附件发送、模型与思考连续调整。回退前注意：新写入的技能消息可能含旧版严格校验不接受的 `skill_ref` 标记。若已有此类记录或不能确认可读性，保留新版并先核实，不删除原生记录或用旧备份覆盖新增会话与最新授权。仅在确认数据可用后同窗回退到 Host `0.20.0`、PWA `0.0.90` 和私有协议包 `0.17.0`。

### 新会话预览、恢复发送与模型错误详情

Host `0.20.0` 与 PWA `0.0.89` 使用私有协议包 `0.17.0`。Control v1 的启动预览与 Session v2 的 `provider_error` 字段有变，Relay 不变。Host 的 npm 公开发布不代表已完成生产切换。在同一维护窗口暂停新操作，确认所有受影响电脑的任务、队列和传输均已结束，按[正常停机流程](#host-会话自动恢复)停机备份。使用同一合入提交的 Host 和 PWA 配套切换，刷新浏览器和已安装的 PWA，核对原有配对、会话、新会话预览与恢复发送。

PWA 首次打开时自动将 IndexedDB 升至 v17，移除旧错误原文并重建预览，保留事件身份和正常历史，不修改 Pi 原生记录。升级前保留未发送的附件并关闭旧页面；回退时 Host 和 PWA 成套处理，不依赖旧版读取新缓存，也不要通过清空站点数据回退。

### 会话手动置顶

Host `0.19.0` 和 PWA `0.0.86` 须使用同一基线的私有协议包 `0.16.0` 配套切换；Relay 不变。按[正常停机流程](#host-会话自动恢复)离线备份，升级不需要重绑项目或迁移 Pi 会话。验证两台已配对终端互相置顶和取消、停机实例不启动、重连后顺序一致。

首次置顶会在 Host 私有状态的对应槽位增加 `pinnedAt`，旧 Host 的严格校验不接受此字段。回退前在新版取消所有置顶，停止操作并核实没有遗留置顶，再停机备份、配套回退。若无法清除，保持新版并先核对状态，不要直接用升级前的备份覆盖后续授权与会话变更。

### 会话按需恢复与只读资源

Host `0.18.0`（含 Worker）、PWA `0.0.85` 与私有协议包 `0.15.0` 须从同一基线构建，不能与旧版混跑。Control v1 更换会话列表游标，文件与工具详情改走 [Daemon 只读请求](reference/protocol-v3.md#会话只读资源)，Session v2 状态订阅增加模型与思考级别。Relay 继续透明转发，无需升级本机扩展。

切换前暂停新操作，等队列、任务、工作树交接和传输结束，另存未发送的草稿与本地附件，再按[服务停机与备份流程](#host-会话自动恢复)操作。同步切换各台 Host 与 PWA，刷新所有标签页及已安装的 PWA。核对原配对、授权和会话，验证切回已连接会话、停机读取文件与工具详情、发送时按需恢复，以及同树忙时不抢占、空闲时可交接。回退时同样先停机，成套恢复 Host `0.17.0` / PWA `0.0.84`（私有协议包 `0.14.0`），保留新增的原生会话和最新授权，不清空浏览器数据。

### Host 执行归属与共享队列

Host `0.17.0`（含 Worker）与 PWA `0.0.84` 从同一代码基线构建，内含私有协议包 `0.14.0`。Session v2 的队列快照、操作请求、定向结果和正文文件版本标识有严格字段变更。两端在同一维护窗口成套切换，不混跑，Relay 不变。切换前停止新操作，排空等待队列，等在途任务、传输和工作树操作结算，留存未发送的本地附件，再按[服务停机与备份流程](#host-会话自动恢复)操作；内存队列不会跨重启恢复。

切换后刷新所有标签页及已安装 PWA。核对原配对、授权、会话和主动停止状态，检查多端队序与私有回填、撤权不终止已接收任务，以及 Host 不依赖来源端自动恢复符合条件的会话。

回退须停服务并成套恢复 Host `0.16.0` / PWA `0.0.83`（私有协议包 `0.13.0`）。保留切换后新增的原生会话文件，按 [Host 回退的授权保留规则](#host-会话自动恢复)处理槽位数据；不得用旧状态整文件覆盖当前授权。

### 会话列表与切换稳定性

Host `0.16.0` / PWA `0.0.83` / 私有协议包 `0.13.0` 配套。Control v1 的 `list_slots` 用 `created_at` 替换 `last_activity_at`，分页游标也按创建时间生成。新旧端不能混跑，Relay 不变。预发核对列表分页、在线切换、停止和恢复后的顺序。生产切换前备齐已验收的 PWA 镜像和 Host 包，等在途任务与传输结束，按[Host 升级流程](#host-会话自动恢复)升级各台 Host，同一窗口切换 PWA 并刷新客户端，重新获取列表。无需清除浏览器数据或重新配对。回退时成套恢复 Host `0.15.0` / PWA `0.0.82` / 私有协议包 `0.12.0`。

### 会话文件链接

Host `0.15.0`、PWA `0.0.82` 与私有协议包 `0.12.0` 配套，包含下节的 Host 会话自动恢复及 W20 会话文件链接。上一组版本为 Host `0.14.2` / PWA `0.0.81` / 私有协议包 `0.11.0`；升级和回退前先按下节备份、核对 Host 状态。

W20 新增 Session v2 的 `file_reference_open` 和 `file_opened.reference`。Host 和 PWA 按同一代码基线配套构建、切换或回滚；Relay 继续透明转发。切换前等运行中的任务和文件传输结束，保留原生会话、配对和授权数据，无需迁移历史消息。验收时从在线会话点击助手给出的 Markdown 文件链接，确认读取来源电脑上的文件，重新打开可见最新版本，原有发布卡片和附件仍可获取。

### Host 会话自动恢复

自动恢复首次引入时只改变 Host 私有状态和配套 Worker。首次切换前停止新操作，等迁移和工作树清理结算，使用 `pi-deck service stop`（前台用 Ctrl-C）并确认旧写入者退出，离线备份 Host 数据目录和 Pi 原生会话，保留原权限。安装新 Host 后重新执行 `service install → service start`，沿用原数据目录、Pi profile 和配对。旧登记不推断停止意图；想让旧会话参与后续自动恢复，需要先手动成功重开一次。

后续升级用同样的服务停机流程。**不要把 `pi-deck stop --all` 当作升级前置步骤**，它表示让这些实例保持停止。用 `ps` 核对非空会话保留原 ID、运行代变化且没有继续执行；核对主动停止的实例仍离线。回退到不识别新私有字段的 Host 时，先停服务并另存最新数据，核对升级后的授权、撤权与会话变化。即使槽位数据需从匹配的切换前备份还原，也必须保留最新 `owners` 和不倒退的 `aclRevision`；无法确认则停止回退。保留切换后新增的原生文件，不删除 `unknown` 或重新 `init`。

### 首条消息交接与原会话重试

PWA `0.0.77` 仅调整启动成功后的首条消息交接与重试，沿用 Host `0.12.0` 和私有协议包 `0.9.0` 的现有能力。只部署 PWA，Host、Relay 和独立扩展保持原样；不涉及配置或数据迁移。回退使用上一已验收的 PWA `0.0.76` 镜像。

刷新前保存未发送的本地附件，再从「设置 → 关于 → 刷新应用」加载新版。核对原有配对和历史、带附件首发及配置读回；连接或准备失败后在原会话重试，不再创建实例。实例运行代已变化或投递结果未知时不得盲目重发。无需重启 Host、清除站点数据或重新配对。

**本次上线记录（2026-12-18）：** 21:03（Asia/Shanghai）将 PWA `0.0.77-a2b9e8e.1` 从预发同镜像晋升生产，21:05 完成上线核对。完整 macOS、CI、隔离 Host 冒烟及公网资源／连接核对通过，Host 与 Relay 保持原样；回退镜像 `0.0.76-adafa75` 已保留。合入提交、不可变镜像 ID、资源哈希和验收详情见 [PR #77 发布记录](https://github.com/yefengr/pi-deck/pull/77#issuecomment-7841235434)。

**后补验收：** iOS 真机尚未完成，用户已明确同意本次先上线、后补验收。后补时核对客户端更新、原有配对与历史、带附件首发及失败后原会话重试，并补记实际结果；本次例外不改变常规生产门禁。

### 单向历史加载与心跳重连

PWA `0.0.75` 与 Host `0.11.1` 沿用私有协议包 `0.8.0`，Relay 不变。从 PWA `0.0.74` 和 Host `0.11.0` 升级时，两端可独立发布和回退；更早版本仍须按下节配套切换。

刷新已安装的 PWA 后，核对在线与只读会话向上自动加载、重新进入时按两屏距离定位。Host 在空闲窗口升级，在隔离环境验证 Relay 心跳中断后自动重连。无需清除浏览器历史或重新配对。

### 独立新建与已停止会话回查

Host `0.11.0` 与 PWA `0.0.74` 使用私有协议包 `0.8.0`，Relay 无需升级。回退版本为 Host `0.10.0` 与 PWA `0.0.73`（私有协议包 `0.7.0`）。

Session v2 删除 `session_new` 请求及回执；Control v1 的 `read_session_history` 改为最新段或锚点起读、双向游标和独立续片，新增 `verify_session_history` 只核验操作。旧 PWA 与新 Host 不能混跑。先重建协议包及依赖它的 Host、PWA，在隔离环境验证后同窗切换，Relay 仍透明转发。切换前保存未发送的附件，等待在途操作结算并正常停止受管 Worker，备份 Host 状态与原生会话；保留配对、授权、租约记录和浏览器缓存。切换后刷新所有标签页与已安装的 PWA，核对旧历史、双端独立新建、停止恢复、工作树占用与扩展迁移。另用空缓存浏览器打开已停止的普通会话和工作树会话，确认能获取正文、继续翻页且 Worker 数不变；已移除工作树仍不能恢复。旧版遗留的离线片段不自动关联或接管，原件查找见[使用说明](../README.md)。回退须成套恢复切换前版本，先核对新增会话与工作树，不能用旧备份覆盖新增原件。

### 会话级停止

Host `0.10.0` 与 PWA `0.0.73` 使用私有协议包 `0.7.0`，Session v2 新增执行状态和停止字段。Relay 透明转发，无需升级。使用子代理的 Pi 环境需安装 `@yefengr/pi-subagents@0.6.0` 才能报告后台状态并响应会话级停止。

切换前留存未发送的附件，等待在途任务结束。先确认 npm 上可安装 `@yefengr/pi-subagents@0.6.0`，在使用子代理的各个 Pi 配置中升级并加载该版本。各台 Host 与 PWA 在同一维护窗口升级，保留原有配对、授权和会话。刷新浏览器及已安装的 PWA，检查重连、历史阅读、附件发送和跨端停止。另在主回复已结束、仅子代理仍运行时从另一端停止，确认后台退出且没有迟到通知唤起新回复。回滚时成套恢复 Host `0.9.1` 与 PWA `0.0.72`。

## 供应商管理配套切换

以下保留 Pi Deck 的历史配置与版本切换信息。Air 使用独立用户配置，首次运行不把这些历史配置迁入 Air。

**历史切换：额度后台刷新（W15）。** 2026-12-19，生产 PWA 已切换到 `0.0.78`，配套 Host `0.13.0` 和私有协议包 `0.10.0`（[PR #80](https://github.com/yefengr/pi-deck/pull/80)）。Control v1 删除旧整组额度查询，改为订阅、续租、取消及刷新指令和独立按项事件。Host 与 PWA 不能新旧混跑；Relay 保持 `0.1.0`，继续透明转发。独立扩展 `@yefengr/pi-provider-manager` 保持 `0.2.0`。本项不迁移配置或认证槽，不改配对与原生会话。切换前确认各 Pi 配置根的全局 `httpProxy` 可用；后台即使没有 PWA 或 Worker，也会在启动后及每 5 分钟查询分组已绑定的额度目标。

该版本的隔离验收项包括零 Worker 启动查询、单项先完成、手动刷新与定时合并、代理按域名连接、已配置内网／本机 HTTP 与 HTTPS、代理失败不回退直连、OAuth 续期、换号/解绑后的旧值清理、撤权和重连。切换后须刷新全部标签页与已安装的 PWA；回退须成套恢复前一 Host/PWA 版本，保留配置、凭据、配对和会话文件。真实三种模板账号联调需另行授权，回环测试不替代真实供应商验收。

**模型分组 V4。** Host `0.12.0` 与 PWA `0.0.76` 使用私有协议包 `0.9.0`，配套 `@yefengr/pi-provider-manager@0.2.0`。Relay 不解析新增字段，无需升级。先核验扩展正式发布包的完整性和 V4 受管入口，确认包中不含迁移工具，再更新 Host 的锁定版本、锁文件和发布年龄例外，使用正式依赖完成仓库外安装冒烟。旧版扩展 `0.1.1` 无法读取 V4；独立 Pi 扩展、Host 与 PWA 须在同一窗口切换，不能混跑。

1. 停止共享同一 Pi 配置根的写入，清点会话、分组及授权，备份配置根和 Host 私有状态。每个已有 V3 文件的根单独执行；空配置无需转换。
2. 在两个仓库之外用独立脚本完成一次性转换。先只读预检，核对结果后再执行并保留原件备份。账号或供应商仍存在但凭据缺失时保留绑定，相关线路保持未授权，不影响其他线路。引用不存在、认证槽类型不符或模型重复时停止，不自动补绑。Deck 和扩展均不提供或调用该脚本。
3. 核对旧组账号已分别绑定订阅模型和生图，API 线路、组 ID、默认组及认证槽不变。启动配套版本，刷新已安装的 PWA，验证新建、重载和恢复。回退先停写，协调还原旧版本、旧分组配置及对应 Host 私有状态，核对后续变更和凭据引用，保留原生会话与配对。

**历史切换（V3）。** Host `0.9.1` 与 PWA `0.0.72` 沿用私有协议包 `0.6.0`，Relay 无需升级。PWA `0.0.72` 只修复 `0.0.71` 的供应商弹窗遮罩闪烁和退场跳位，已配套使用 Host `0.9.1` 时只需更新 PWA。

先发布 `@yefengr/pi-provider-manager@0.1.1`，再核对 npm 包与发布工作流 tarball 的完整性、锁文件和仓库外安装。工作区与安装冒烟的供应商扩展发布年龄例外只覆盖核验过的 `0.1.1`。这组版本调整管理入口、动效和恢复提示，不迁移配置。回退可使用 Host `0.9.0` 和 PWA `0.0.70`。

首次从供应商管理上线前的版本升级时，分组预选、会话绑定和管理字段要求两端在同一维护窗口切换。升级 Host 后刷新浏览器和已安装的 PWA，保留原有配对与会话。

使用受信的 HTTPS/WSS Relay。密钥提交会经过 Relay，禁用请求体、帧内容和设备码日志。已配对 Owner 可管理已授权项目所在 Pi 配置根的共享供应商，包括 API Key 更新和 Codex 设备码授权。通用凭据登录和目录授权仍留在本机。

1. 在隔离配置根用 `node host/test/manual/packed-host-smoke.mjs --provider-archive <扩展包.tgz>` 验收本地包。发布前核对包名、版本及锁文件完整性。
2. 初次迁移个人 Pi、pix 时，配套安装供应商扩展和 `@yefengr/pi-subagents@0.5.1`。独立 Pi 更新安装后移除旧 `extensions/provider-manager` 源码入口。Deck 用户无需安装独立包。
3. 切换前停止相关写入并私下备份配置根、会话和配对数据。切换后检查分组、首发、授权状态和旧会话恢复。需要回退时整套恢复前一版本和对应独立入口，保留配置、认证槽、配对与原生历史。

## Host npm 发布与 GitHub Release

Pi Air 只计划公开 `@yefengr/pi-air`；协议包、Relay 和 PWA 不发布到 npm。正式发布只接受 `X.Y.Z`，发布后不可复用。Pi Air 正式包尚未发布，RC 不进入本节流程。

**当前发布保护已生效。** A0（#124，`e66f861`）已合入原仓，自动发包、finalize 和 GitHub Release 补建均关闭。包括 push、手动和定时触发在内，只有未来新仓 `yefengr/pi-air` 的 `main` 且 `vars.PI_AIR_HOST_PUBLISH_ENABLED == 'true'` 才可运行相关作业，原有作业条件继续有效。变量缺省即关，Verify 独立运行；不通过重跑旧任务验证开关。必须先获准人工首发，并核对 registry、标签与 Trusted Publishing，再经授权开启变量。

### 首次发包（仅维护者）

在 RC 通过并另获授权后，完成改仓库名、正式 PR 和实际合入 SHA 核对；合入 Host 升版前仍须有 npm 公开授权，且自动发包继续关闭。四包统一为正式 `1.0.0`，以新仓同一干净 `main` SHA 完成全量验证和仓库外安装，按受控正式切换窗口验证配套服务与真机；不使用原仓 PR 的 RC 校验或跳过正式主干门禁。确认包名、scope 权限、2FA 和公开发布授权后，才人工首发并配置 Trusted Publishing。使用 `.node-version` 锁定的 Node 及仓库指定的 pnpm：

```sh
pnpm install --frozen-lockfile
bash host/scripts/publish-npm.sh --dry-run --prefetch
npm login --registry https://registry.npmjs.org/
bash host/scripts/publish-npm.sh --prefetch
```

最后一条是实际公开发布命令；只在获准建包时交互执行，并按 npm 提示完成 2FA。脚本会类型检查、测试、独立打包并在仓库外离线安装，启动真实 Pi SDK Worker，只上传它本次验收并核对摘要的 tarball，不复用先前安装的包。`--prefetch` 只在单独的种子目录预取运行依赖；目标项目仍离线安装。干跑打印包名、版本、tarball 名称、SHA-256 和发布模式，退出时清理临时 tarball。已预热依赖缓存且无法访问 registry 时，可用 `SKIP_REGISTRY_CHECK=1 bash host/scripts/publish-npm.sh --dry-run`；真实上传不能跳过版本查询。

首次手工发布不经过 `finalize` 作业。维护者须核对 registry HTTP 200、包名、版本及 `dist.integrity`（SHA-512），再按实际发包的 `main` SHA 建立并推送注解标签 `host-vX.Y.Z`。不要用移动中的 `main` HEAD 代替记录的发包 SHA。配置并核对 Trusted Publishing 后，经授权开启发布变量，再用 `Host GitHub Release` 补建首版 Release。旧包仅在新包干净安装成功并另获授权后才废弃，保留全部历史版本。

### 一次性配置 Trusted Publishing

人工首发后，在 npmjs.com 打开 `@yefengr/pi-air` 的包设置，在 **Trusted publishing** 添加 GitHub Actions：

| 设置 | 填写内容 |
| --- | --- |
| Organization or user | `yefengr` |
| Repository | `pi-air` |
| Workflow filename | `release-host.yml` |
| Environment | 留空 |
| Allowed actions | 勾选直接 `npm publish`；无需 `npm dist-tag` |

工作流使用 GitHub 托管 runner、`.node-version` 对应的 Node 及自带 npm（[Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) 需要 npm `>=11.5.1`）。包的 **Publishing access** 保持 **Require two-factor authentication and disallow tokens**；无需给 Actions 配置 npm token，也无需逐版批准。`publish` 作业只有仓库读取和 OIDC 权限，`finalize` 作业只有仓库内容写权限。安装依赖、构建和冒烟不直接接收 OIDC 变量，但 GitHub 将 OIDC 权限授予整个 `publish` 作业；请保护 `main` 和工作流，只运行受信任的提交。

### 日常发版与补建

以下只在新仓正式首发、开关启用并满足上述门禁后生效。

1. **合入前**确认 npm 公开发布授权。协议变更须提前核定配套组件与切换窗口；不能提前公开时，先不要合入 Host 升版。npm 发布不等待生产切换，也不会替你升级本机或服务器。
2. 提升 `host/package.json` 的版本并合入 `main`。[Host npm](../.github/workflows/release-host.yml) 在版本变更且 registry 确认该版本不存在时执行类型检查、测试、打包和仓库外安装冒烟，通过后用 OIDC 直接 `npm publish`。在 Actions 手动对 `main` 运行也会**实际公开发布**，仅跳过新旧版本比较，已公开版本不会重发。
3. 同次运行的 `finalize` 作业核对 registry 的包名、版本及 `dist.integrity` 与已验收 tarball 的 SHA-512，再在发包提交上打注解标签 `host-vX.Y.Z`，立即创建 GitHub Release。只有当前版本标记为 **Latest**。
4. [Host GitHub Release](../.github/workflows/release-host-github.yml) 保留为补建入口，按 UTC 每小时第 7 和 37 分钟检查当前版本，也可手动在 `main` 填 `version` 补建历史版本。补建要求 npm 版本已公开、远端注解标签存在且版本匹配，不会发包或创建标签。

下列例外记录的是 Pi Deck 历史配套发布，不是 Pi Air 的上线步骤。

**A1 发布例外（PWA `0.0.46` / Host `0.2.0`）：** Relay 不变，PWA 与 Host 必须按配套版本切换，不支持新旧端混跑或降级。Host 升级后，浏览器和已安装的 PWA 须刷新到新版，原有配对与会话保留。切换步骤见 [A1 归档方案](plans/completed/20261203-a1-commands-and-compact.md#4-验收与同版切换)。

**新会话项目目录发布例外：** Relay 不变。PWA 的新会话模型、思考档位与静态 `/` 命令依赖同批 Host 的 Control v1 只读目录，不为旧 Host 提供降级体验。提前锁定配套 PWA 镜像摘要和 Host 版本，在同一维护窗口升级已配对的各台 Host、确认 `service status` / `doctor` 正常，再切换 PWA。切换期间不以混合版本试送首条消息。浏览器标签页和已安装 PWA 都从「设置 → 关于 → 刷新应用」加载新版本（如收到「有新版本」提示也可直接点「刷新」）；核对版本、原有配对以及各台电脑的项目模型与命令，再发一条带附件的测试消息。不需要清除站点数据或重新配对；刷新前先留存尚未发送的本地附件，冷附件不跨页面重载。

**A3 配套发版（Host `0.5.0` / PWA `0.0.57`）：** Relay 不变。在 staging 验收这对版本后，在同一维护窗口切换 PWA 和所有受影响的 Host，不以混合版本验收。Host 沿用已有身份、配对和 Pi profile；升级后刷新浏览器与已安装的 PWA。验收已有会话可继续发送、在线改名能同步、新浏览器可看到已停止会话的名称，以及 `/reload` 能在不重启 Worker 的情况下刷新命令。回滚时同一窗口恢复上一对 PWA／Host，保留原数据与配对。

**W8 配套发版（Host `0.6.0` / PWA `0.0.61`）：** Relay 不变，私有协议包 `0.3.0` 随 Host 和 PWA 构建，不单独上传 npm。`list_slots` 增加活动时间、改变槽位游标并支持按 ID 查询，新旧端不能混跑。先备齐已验证的生产 PWA 镜像和可公开安装的 Host，再安排同一维护窗口：在各台受影响的 Host 结束在途任务后升级，保留身份、配对和原生会话，再切换 PWA 并让客户端刷新。核对重新连接、已有会话收发、在线列表无重复以及旧历史仍可读。回滚用上一对 PWA／Host，Relay 不动。

**故障恢复：** `npm publish` 成功后包已对外可用，即使后续作业失败也不要重发。`finalize` 只对发布后短暂的 404 有限重查；网络故障、其他 HTTP 状态或摘要不符时停止。核对原因后在同一次 `Host npm` 运行中只重试失败作业，复用原 SHA 和摘要。若上传结果不明或已无法重试，先核对公开包、发包日志中的摘要及原提交；不匹配时停止，确认一致后才可补齐缺失的注解标签并运行补建入口。不覆盖冲突标签。

### 非渠道 Host 数据格式维护

正式 npm 和内部 RC 的自动切换仅允许已核实的同格式替换。候选准备后、停服前，升级器核对磁盘 `state.json` 的 `format` 与已核验候选 `package.json` 中明示的 `piAirDataFormat`；缺少声明、格式未知、证据冲突或跨格式时，不停服务、不换包，也不切换远端。不会从版本号猜格式或自动迁移，正常停机检查仍适用。隔离验收须覆盖候选缺少声明、1 → 2 与 2 → 1 均在停服和远端切换前被拒绝，以及核实为兼容的 2 → 2 可以切换。

受支持的 RC.2 转到格式 2 走[渠道安装器](#host-数据格式-2渠道安装与中断恢复)，内部 RC 不用正式版维护工具。正式非渠道安装确需 1 → 2 时，另约维护窗口，在独立终端停稳并离线备份，换入已核验的正式包、登记服务但不启动，再用与包同版本的[历史数据维护工具](../host/README.md#正式-npm-安装单向升级到格式-2)预览并人工确认。只有核验 `state_format: 2`、工具确认事务已结算，才可启动并核对配套连接。中断时保持停机，用同版本工具重新预览同一事务，不直接启服或换回旧包。

## 回滚

正式 Host 升级被历史 `unknown` 阻塞时，按 [Host 历史数据维护](../host/README.md#历史数据维护)在对应电脑独立预览、核验并处理，之后重新执行升级检查。发布流程本身不修数据。后续若不兼容变更涉及 Air 自身的持久化数据，在同一版本的[维护入口](../scripts/maintain-history.mjs)增加明确的处理项和隔离测试，在对应切换说明中注明来源格式、执行时机、保留项与回退边界；不把旧数据推断或自动清理塞进正常启动路径。纯线上协议变更不需要维护脚本。

- **PWA：** 涉及严格会话协议变更时，与 Host 成套回退；[历史配套切换](#会话体验配套切换)只供核对类似风险。可独立回退时，切回上一已验收的镜像摘要和正确的 Relay URL 配置。检查现有客户端的 service worker 更新以及设置页的地址；不要要求用户清空 IndexedDB 作为常规回滚手段。
- **Relay：** 切回上一兼容镜像摘要；保持公开域名和 TLS 不变。切换会中断 WebSocket，已发出的配对码可能需要重新生成。确认 Host 重新注册并恢复设备控制，既有配对仍有效且不会重复发消息或重拉 Worker。
- **Host：** [迁移至格式 2](#host-数据格式-2渠道安装与中断恢复)后，只能切到同为格式 2、能读取当前记录且与 Relay/PWA 协议配套的已核验版本；没有这样的版本就保留当前数据，向前修复。站点回退不得迫使已升级的 Host 降级。确认可回退后，先停止新操作、等任务结算并用 `pi-air service stop` 正常停机；渠道安装用匹配的离线包，正式 npm 安装用已核验的兼容 tarball 和受支持的 Node，按对应流程执行 `service install`、`service start` 和 `doctor`。沿用 Store 和 Air 用户配置，不重新 `init`，不删原生会话。保留新增会话、最新 `owners` 和不倒退的 `aclRevision`；不能用旧 Store 覆盖当前数据。
- **首次 Air 试用：** 部署结果未知时先查实际镜像、健康、WSS 和远端 job，不重复同步或激活。验收未通过时，获准停用新入口后回到未改动的 Pi Deck。切回不搬运 Air 会话，不撤销共享项目文件的变更；有未决写入先人工核对。旧组件及数据的正式退出另行授权。
- **新会话项目目录配套回滚：** 在同一维护窗口恢复上一对已验收的 PWA 镜像摘要与 Host 版本，Relay 保持原样。关闭混用窗口后，让浏览器和已安装 PWA 刷新并核对回滚版本；验证配对、打开既有会话及首条消息发送，不清本地数据、不重新初始化 Host。

实际接入前仍需确认：生产托管平台与部署方式、PWA/Relay 的两个公开域名及 DNS/TLS 管理方、镜像 registry/目标平台、审批人及所需权限；常规 Standard 另核对预发域名、配置和晋升规则。只记录 OIDC 或所需密钥的**名称和权限**，不在文档或对话粘贴密钥值。
