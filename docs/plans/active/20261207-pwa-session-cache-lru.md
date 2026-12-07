# PWA 本地会话缓存容量上限与 LRU 淘汰（W5）

> 状态来源：[ROADMAP](../../ROADMAP.md)（W5）

## 目标与背景

IndexedDB 的 `toolDetails` 已按字节数和条目数做最近最少使用（LRU）淘汰；时间线 `events` 与会话摘要 `sessions` 目前没有自动上限。长期重度使用会持续占用存储，尤其在 iOS PWA 上，可能耗尽配额或导致系统回收整个站点数据库。历史以 Host 的 Pi 原生会话文件为真源，PWA 缓存只用于离线回看和加速增量同步。

## 范围与不变量

- 只回收本地 `events`、`sessions` 及对应失去归属的 `toolDetails`，以 `deviceId + endpointId + sessionId` 为单位；与工具详情写入共享 Dexie 事务锁，避免迟到写入重新产生孤立详情。
- 不动 `identities`（Owner 密钥）、`devices`（配对电脑）、`settings` 等身份与配置表，也不改配对、授权、槽位记录或 Host 原生文件。
- 当前活跃或正在查看的会话不可淘汰；未完成的冷启动草稿或投递状态不得清除，其关联会话如已绑定也应跳过。没有可淘汰的会话时，宁可暂时超预算，不扩大清理范围。
- 槽位仍在 Host 时，在线会话重连可按 `event_seq` 重新同步；缓存全无则从空缓存重新分页，直至重建完整历史。[C2](20261203-pi-parity-guide.md#c2-零-worker-只读历史与接管终端既有-pi-会话resume) 落地前，被淘汰的已停止槽位历史不能离线查看，须在 Host 在线时显式恢复槽位后再同步；C2 落地且 Host 支持时，可零 Worker 只读回拉，无需先恢复。Host 不可达时仍只能看尚存的本地缓存。

## 涉及模块

- [`pwa/src/lib/pwa/db.ts`](../../../pwa/src/lib/pwa/db.ts)：会话记录的访问元数据及预算统计。已有 `clearPwaData()` 包含身份与配对清除，不能复用为只清历史的入口。
- [`pwa/src/lib/pwa/timeline-store.ts`](../../../pwa/src/lib/pwa/timeline-store.ts)：时间线读写、会话摘要重建及 `clearScope` 的事务清理。
- [`pwa/src/lib/pwa/tool-details-cache.ts`](../../../pwa/src/lib/pwa/tool-details-cache.ts)：沿用详情写入在同一事务内核验会话存在的保护；详情自身仍保留字节数、条目数上限。
- [`pwa/src/components/pwa/settings-page.tsx`](../../../pwa/src/components/pwa/settings-page.tsx)：若需要显式清理入口，与现有清除本地数据操作分开。

## 实施步骤

1. 在 `sessions` 加可选的最近访问时间，旧记录缺字段时用 `updatedAt` 作首次排序后备值，摘要重建时保留访问时间。优先不新增索引、不升级 IndexedDB schema；定义会话数、事件条数、估算字节数的预算常量，不把估算值当作浏览器配额。
2. 在时间线写入和切换会话读取时记录访问，在覆盖 `events` / `sessions` / `toolDetails` 的 Dexie 事务内按最近访问时间分批淘汰最久未用的会话。复用作用域清理和详情的会话存在检查；不因列出侧栏而触碰全部缓存。无法可靠读取记录或判断预算时，跳过本轮淘汰，不扩大为清表或清库。
3. 评估设置页的「只清理本地会话缓存」。若提供，沿用保护范围与事务边界，确认文案明确已清历史无法离线回看，在线会话、配对、授权与设置不受影响。
4. 用单元测试与浏览器 IndexedDB 测试覆盖预算、旧记录回退、访问排序、活跃/在看/未完成操作保护、并发清除与详情晚到；另验证淘汰后在线会话从 Host 重连并完整回填。

## 验收标准

- [ ] 分别超出会话数、事件条数或估算字节预算时，从最久未访问的可淘汰会话开始回收；预算或记录不可可靠读取时不误删。
- [ ] 活跃或正在查看的会话、未完成的草稿和投递状态保持不变；身份、配对、授权、设置及 Host 原生历史不受影响。
- [ ] 会话清理与并发工具详情写入不会留下孤立 `toolDetails`；在线会话重连可按 `event_seq` 完整重同步。
- [ ] C2 落地前，已停止槽位缓存被淘汰后按现有无缓存流程显示，显式恢复后重新同步，不自动启动 Worker；C2 的零 Worker 回读由该项验收。
