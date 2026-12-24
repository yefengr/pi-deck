import { beforeEach, expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import { getPwaDatabase, makePwaDeviceId, removePwaDeviceData } from "./db";
import { endDisplayBatch, invalidateDisplayContext, saveDisplayConfiguration, sessionQuotaWriter, sessionStatusPersistence } from "./session-status-persistence";
import { clearProjectQuota, pruneProjectQuotas } from './project-quota';
import { displayOrder, type QuotaChange } from "./display-snapshot";
import { beginTimelinePersistenceEpoch, enqueueTimelinePersistence } from "./timeline-persistence";
import { TimelineRuntime, type TimelineScope } from "./timeline-runtime";
import { bindLiveHistory, clearScope, listTimelineSessions, makeTimelineScopeId, mergeTimelineEvents } from "./timeline-store";
import { branchCheck } from "./use-timeline";
import { BackgroundSessions, subscribeSessionStatus } from "./background-sessions";
import type { ConnectionContext } from "./runtime";
import { SessionStatusController } from "./session-status";
import { useSavedSessionStatus } from "./use-saved-session-status";
import type { ClientFrame, SessionStatus } from "@pi-deck/protocol/session";

const scope: TimelineScope = { deviceId: "device", endpointId: "slot", sessionId: "session", leafId: "tip", channelId: "channel", runtimeInstanceId: "runtime", selfSenderRef: "owner" };
const device = { id: makePwaDeviceId(scope.deviceId), deviceId: scope.deviceId, pairedAt: "", relayUrl: "ws://127.0.0.1" };
const status: SessionStatus = { model: { provider: "local", name: "Confirmed", id: "test", context_window: 1000, reasoning: true, vision: false },
  thinking_level: "high", context: { tokens: 75, window: 1000, level: "normal", auto_compact: true },
  usage: { input: 100, output: 37, cache_read: 0, cache_write: 0, cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null },
  branch: "confirmed-branch", extensions: [{ key: "extension", label: "status", text: "3 / 5" }], provider_binding: { groupId: null, stale: false } };
const db = getPwaDatabase();
const row = () => db.sessions.get(makeTimelineScopeId(scope));
beforeEach(async () => { await removePwaDeviceData(scope.deviceId, device.id); await db.devices.put(device); });

async function live(target = scope) {
  const runtime = new TimelineRuntime();
  runtime.beginLive(target, 0);
  const epoch = beginTimelinePersistenceEpoch(runtime, bindLiveHistory(target));
  await enqueueTimelinePersistence(runtime, epoch, async () => {});
  return { runtime, epoch, save: sessionStatusPersistence(runtime, () => true) };
}

test("状态按身份独立读取，无正文也可重开，切换和清理不留旧值", async () => {
  const { save } = await live();
  save(status, 123);
  await expect.poll(row).toMatchObject({ model: "Confirmed", thinking: "high", eventCount: 0,
    lastStatus: { context: status.context, usage: status.usage, branch: status.branch, updatedAt: 123 } });
  expect((await row())?.lastStatus).toEqual({ context: status.context, usage: status.usage, branch: status.branch, updatedAt: 123,
    extensions: [{ label: "status", text: "3 / 5" }] });
  expect(await listTimelineSessions(scope.deviceId)).toHaveLength(0);
  function View({ target }: { target: TimelineScope }) {
    const result = useSavedSessionStatus(target);
    return <output>{result?.lastStatus?.branch ?? "missing"}</output>;
  }
  const first = await render(<View target={scope} />);
  await expect.element(first.getByText(status.branch!, { exact: true })).toBeVisible();
  await first.unmount();
  const reopened = await render(<View target={scope} />);
  try {
    await expect.element(reopened.getByText(status.branch!, { exact: true })).toBeVisible();
    await reopened.rerender(<View target={{ ...scope, sessionId: "another" }} />);
    expect(reopened.getByText("missing").query()).not.toBeNull();
    await reopened.rerender(<View target={scope} />);
    await expect.element(reopened.getByText(status.branch!, { exact: true })).toBeVisible();
    await clearScope(scope);
    await bindLiveHistory(scope)(async () => {});
    await expect.element(reopened.getByText("missing")).toBeVisible();
  } finally { await reopened.unmount(); }
});

test.each(["epoch", "generation", "pairing", "repair"] as const)("排队的旧确认在 %s 失效后不能回填状态", async invalidation => {
  const { runtime, epoch, save } = await live();
  let unblock!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  // 用与运行时相同的队列，但让阻塞任务在 IndexedDB 事务外等待。
  const queueEpoch = beginTimelinePersistenceEpoch(runtime, async write => { entered(); await blocked; await write(); return true; });
  const pending = enqueueTimelinePersistence(runtime, queueEpoch, async () => {});
  await started;
  beginTimelinePersistenceEpoch(runtime, bindLiveHistory(scope));
  expect(queueEpoch).toBeGreaterThan(epoch);
  const currentSave = sessionStatusPersistence(runtime, () => true);
  currentSave(status, 777);
  await db.devices.get(device.id);
  if (invalidation === "epoch") beginTimelinePersistenceEpoch(runtime);
  if (invalidation === "generation") { await clearScope(scope); await bindLiveHistory(scope)(async () => {}); }
  if (invalidation === "pairing") await removePwaDeviceData(scope.deviceId, device.id);
  if (invalidation === "repair") await db.devices.put({ ...device, pairedAt: "new" });
  unblock();
  await pending;
  save(status, 999);
  await enqueueTimelinePersistence(runtime, queueEpoch + 1, async () => {});
  expect((await row())?.lastStatus).toBeUndefined();
  if (invalidation === "pairing") expect(await row()).toBeUndefined();
});

async function blockedLive() {
  const runtime = new TimelineRuntime();
  runtime.beginLive(scope, 0);
  const blocked = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const blocker = beginTimelinePersistenceEpoch(runtime, async write => { entered.resolve(); await blocked.promise; await write(); return true; });
  void enqueueTimelinePersistence(runtime, blocker, async () => {});
  await entered.promise;
  const epoch = beginTimelinePersistenceEpoch(runtime, bindLiveHistory(scope));
  const save = sessionStatusPersistence(runtime, () => true);
  return { runtime, save, flush: async () => { blocked.resolve(); await enqueueTimelinePersistence(runtime, epoch, async () => {}); } };
}

test.each(["leave", "invalidate"] as const)("非驻留 %s 封闭旧接收；只有正常离开可用原代次写完", async reason => {
  const { runtime, save, flush } = await blockedLive();
  save(status, 111);
  save({ ...status, branch: "B" }, 222);
  save(status, 333);
  endDisplayBatch(runtime, reason);
  endDisplayBatch(runtime, "leave");
  save({ ...status, branch: "late" }, 444);
  const next = { ...scope, sessionId: "other" };
  runtime.beginLive(next, 0);
  beginTimelinePersistenceEpoch(runtime, bindLiveHistory(next));
  await flush();
  if (reason === "leave") expect((await row())?.lastStatus).toMatchObject({ updatedAt: 333, branch: status.branch });
  else expect((await row())?.lastStatus).toBeUndefined();
  expect((await db.sessions.get(makeTimelineScopeId(next)))?.lastStatus).toBeUndefined();
});

test("配置与状态分别确认，不以渠道补全回写旧模型；无效绑定撤下额度", async () => {
  const { runtime, epoch, save } = await live();
  const flush = () => enqueueTimelinePersistence(runtime, epoch, async () => {});
  const binding = { groupId: "group", groupName: "Group", imageAccount: "Image", stale: false, channel: "Channel" };
  const model = status.model!;
  const projectId = "project";
  saveDisplayConfiguration(runtime, { model, binding, projectId });
  saveDisplayConfiguration(runtime, { model, binding, projectId, channelKind: "codex" });
  await flush();
  expect((await row())?.lastStatus).toBeUndefined();
  expect((await row())?.modelDisplay).toEqual({ provider: model.provider, modelId: model.id, binding, projectId, channelKind: "codex" });
  save({ ...status, provider_binding: binding }, 123);
  saveDisplayConfiguration(runtime, { thinking: "medium" });
  await flush();
  expect(await row()).toMatchObject({ thinking: "medium", modelDisplay: { binding, channelKind: "codex" } });
  const target = { deviceId: device.deviceId, pairedAt: device.pairedAt, projectId, groupId: binding.groupId };
  const write = sessionQuotaWriter(runtime, target);
  const batch = displayOrder();
  const ids = Array.from({ length: 256 }, (_, i) => `account-${i}`);
  const puts = vi.spyOn(db.sessions, "put");
  try {
    write([{ order: batch, batch, update: { kind: "reset", ids } }]);
    for (const id of ids) {
      const update: QuotaChange["update"] = { kind: "item", entry: { id, name: "test", value: { kind: "sub2api", balance: 360 } }, refreshing: false };
      write([{ order: displayOrder(), batch, update }]);
    }
    await flush();
    expect(puts.mock.calls.length).toBeLessThanOrEqual(2);
  } finally { puts.mockRestore(); }
  expect((await row())?.quotaSnapshot?.rows.filter(item => item.entry)).toHaveLength(256);
  saveDisplayConfiguration(runtime, { binding: { ...binding, channel: undefined }, model: { provider: "other", id: "direct" } });
  saveDisplayConfiguration(runtime, { model, binding, projectId, channelKind: "api_key" });
  await flush();
  const direct = await row();
  expect(direct).toMatchObject({ model: "direct", lastStatus: { updatedAt: 123 }, modelDisplay: { binding: { imageAccount: "Image" } } });
  expect(direct?.modelDisplay?.binding?.channel).toBeUndefined();
  expect(direct?.modelDisplay?.channelKind).toBeUndefined();
  expect(direct?.quotaSnapshot?.rows).toHaveLength(256);
  saveDisplayConfiguration(runtime, { binding: { ...binding, stale: true } });
  await flush();
  expect((await row())?.modelDisplay?.binding).toEqual({ groupId: "group", groupName: "Group", stale: true });
  expect((await row())?.quotaSnapshot).toBeUndefined();
  save({ ...status, provider_binding: undefined, branch: null, extensions: [], context: null }, 456);
  await flush();
  expect((await row())?.modelDisplay?.binding).toBeUndefined();
  expect((await row())?.lastStatus).toMatchObject({ context: null, branch: null, extensions: [], updatedAt: 456 });
});

test("同组两会话独立保存，允许首发真实预览交接；错误项目、旧组回调与旧代次不得回填", async () => {
  const target = { deviceId: device.deviceId, pairedAt: device.pairedAt, projectId: "project", groupId: "group" };
  const binding = { groupId: target.groupId, stale: false };
  function entries(balance: number): QuotaChange[] {
    const batch = displayOrder();
    return [{ batch, order: batch, update: { kind: "reset", ids: ["a"] } }, { batch, order: displayOrder(),
      update: { kind: "item", refreshing: false, entry: { id: "a", name: "A", value: { kind: "sub2api", balance } } } }];
  }
  const second = { ...scope, sessionId: "another" };
  const preview = entries(100);
  const a = await live();
  const b = await live(second);
  const flush = async () => { for (const active of [a, b]) await enqueueTimelinePersistence(active.runtime, active.epoch, async () => {}); };
  for (const { runtime } of [a, b]) saveDisplayConfiguration(runtime, { binding, projectId: target.projectId });
  const write = sessionQuotaWriter(a.runtime, target);
  write(preview);
  sessionQuotaWriter(b.runtime, target)(entries(80));
  sessionQuotaWriter(a.runtime, { ...target, projectId: "different" })(entries(70));
  sessionQuotaWriter(a.runtime, { ...target, pairedAt: "different" })(entries(50));
  await flush();
  expect((await row())?.quotaSnapshot?.rows[0].entry?.value).toEqual({ kind: "sub2api", balance: 100 });
  expect((await db.sessions.get(makeTimelineScopeId(second)))?.quotaSnapshot?.rows[0].entry?.value).toEqual({ kind: "sub2api", balance: 80 });
  saveDisplayConfiguration(a.runtime, { binding: null });
  saveDisplayConfiguration(a.runtime, { binding });
  write(entries(40));
  await flush();
  expect((await row())?.quotaSnapshot).toBeUndefined();
  const current = sessionQuotaWriter(a.runtime, target);
  await clearScope(scope);
  await bindLiveHistory(scope)(async () => {});
  current(entries(30));
  await flush();
  expect((await row())?.quotaSnapshot).toBeUndefined();
});

test('会话额度清单初次提交与重试均失败，后续单项结果可在同一订阅内恢复', async () => {
  const { runtime, epoch } = await live();
  const target = { deviceId: device.deviceId, pairedAt: device.pairedAt, projectId: 'project', groupId: 'group' };
  saveDisplayConfiguration(runtime, { binding: { groupId: target.groupId, stale: false }, projectId: target.projectId });
  const flush = () => enqueueTimelinePersistence(runtime, epoch, async () => {});
  await flush();
  const write = sessionQuotaWriter(runtime, target);
  const batch = displayOrder();
  const put = vi.spyOn(db.sessions, 'put');
  try {
    put.mockRejectedValueOnce(new Error('busy')).mockRejectedValueOnce(new Error('busy'));
    write([{ batch, order: batch, update: { kind: 'reset', ids: ['a', 'b'] } }]);
    await flush();
    expect(put).toHaveBeenCalledTimes(2);
    expect((await row())?.quotaSnapshot).toBeUndefined();
  } finally { put.mockRestore(); }
  write([{ batch, order: displayOrder(), update: { kind: 'item', refreshing: false,
    entry: { id: 'a', name: 'A', value: { kind: 'sub2api', balance: 42 } } } }]);
  await flush();
  expect((await row())?.quotaSnapshot).toMatchObject({ batch, rows: [{ id: 'a', entry: { value: { balance: 42 } } }, { id: 'b' }] });
});

test('撤权、删除组和账号同步清理会话快照，旧清单不能复活；其他项目不受影响', async () => {
  const project = { deviceId: device.deviceId, pairedAt: device.pairedAt, projectId: 'project' };
  async function populate(sessionId: string, groupId: string, projectId = project.projectId) {
    const identity = { ...scope, sessionId };
    const { runtime, epoch } = await live(identity);
    saveDisplayConfiguration(runtime, { model: status.model, binding: { groupId, stale: false }, projectId });
    const write = sessionQuotaWriter(runtime, { ...project, groupId, projectId });
    const batch = displayOrder();
    const reset: QuotaChange = { batch, order: batch, update: { kind: 'reset', ids: ['a', 'b'] } };
    const report = async (source = write, next = reset) => {
      source([next, { batch: next.batch, order: displayOrder(), update: { kind: 'item', refreshing: false,
        entry: { id: 'a', name: 'A', value: { kind: 'sub2api', balance: 42 } } } }]);
      await enqueueTimelinePersistence(runtime, epoch, async () => {});
    };
    const read = () => db.sessions.get(makeTimelineScopeId(identity));
    await report();
    expect((await read())?.quotaSnapshot?.rows[0].entry).toBeDefined();
    const resetAgain = (renew: boolean) => {
      const order = displayOrder();
      return report(renew ? sessionQuotaWriter(runtime, { ...project, groupId, projectId }) : write, { ...reset, batch: order, order });
    };
    return { read, report, resetAgain };
  }
  const a = await populate('one', 'first');
  const b = await populate('two', 'second');
  const other = await populate('three', 'first', 'project:other');
  await clearProjectQuota(project, 'first');
  await a.report();
  await a.resetAgain(false);
  expect((await a.read())?.quotaSnapshot).toBeUndefined();
  expect((await a.read())?.model).toBe(status.model!.name);
  expect((await b.read())?.quotaSnapshot).toBeDefined();
  await pruneProjectQuotas(project, ['second'], ['b']);
  await b.report();
  expect((await b.read())?.quotaSnapshot?.rows.map(item => item.id)).toEqual(['b']);
  await clearProjectQuota(project);
  expect((await b.read())?.quotaSnapshot).toBeUndefined();
  await b.resetAgain(true);
  expect((await b.read())?.quotaSnapshot?.rows[0].entry).toBeDefined();
  expect((await other.read())?.quotaSnapshot).toBeDefined();
});

test("事务失败只有限重试，重复结果可再报；状态写不推进消息和访问时间", async () => {
  const { save } = await live();
  const before = (await row())!;
  const put = vi.spyOn(db.sessions, "put");
  try {
    put.mockRejectedValueOnce(new Error("busy")).mockRejectedValueOnce(new Error("busy"));
    expect(await save(status, 111)).toBe(false);
    expect(put).toHaveBeenCalledTimes(2);
    expect((await row())?.lastStatus).toBeUndefined();
    expect(await save(status, 222)).toBe(true);
    expect(put).toHaveBeenCalledTimes(3);
  } finally { put.mockRestore(); }
  const after = (await row())!;
  expect(after.lastStatus?.updatedAt).toBe(222);
  expect(after.cacheRevision).not.toBe(before.cacheRevision);
  expect(after.updatedAt).toBe(before.updatedAt);
  expect(after.lastAccessedAt).toBe(before.lastAccessedAt);
});

test.each(["expired", "disconnect", "bye", "reset", "revoked"] as const)("后台 %s 即刻封闭接收，并区分正常释放和作废", async reason => {
  const { runtime, save, flush } = await blockedLive();
  const sessions = new BackgroundSessions({ active: vi.fn(), canSend: () => true, onMalformed: vi.fn(), noteReply: vi.fn(), history: vi.fn() });
  const frames: ClientFrame[] = [];
  const channel = { channelId: scope.channelId, closed: false, close() { this.closed = true; },
    send(frame: ClientFrame) { frames.push(frame); return true; } };
  const context = { ...scope, generation: 1, channel, relay: { state: "open" } } as unknown as ConnectionContext;
  const controller = new SessionStatusController();
  subscribeSessionStatus(controller, context.channel, runtime);
  sessions.retain({ context, runtime, fragments: null, status: controller, execution: null });
  const first = frames[0];
  const base = { protocol_version: 2, session_id: scope.sessionId, leaf_id: scope.leafId } as const;
  try {
    sessions.route({ ...base, type: "session_status", subscription_id: first.id, in_reply_to: first.id, target_channel_id: scope.channelId, status }, context);
    if (reason === "expired") sessions.route({ protocol_version: 2, type: "protocol_error", code: "invalid_channel", message: "invalid", in_reply_to: first.id, target_channel_id: scope.channelId }, context);
    if (reason === "disconnect") sessions.disconnect();
    if (reason === "bye") sessions.route({ ...base, type: "bye", reason: "peer_stop" }, context);
    if (reason === "reset") sessions.route({ ...base, type: "reset", target_channel_id: scope.channelId, reason: "branch_changed" }, context);
    if (reason === "revoked") sessions.clear(scope.deviceId);
    if (reason === "reset" || reason === "expired") expect(frames.at(-1)?.type).toBe("session_hello");
    const late = save({ ...status, branch: "late" }, Date.now());
    await flush();
    expect(await late).toBe(false);
    const result = await row();
    if (reason === "reset" || reason === "revoked") expect(result?.lastStatus).toBeUndefined();
    else expect(result?.lastStatus?.branch).toBe(status.branch);
    if (reason === "reset") expect(result?.displayMeta?.contextInvalidated).toBeTruthy();
  } finally { sessions.clear(); }
});

test("迟到旧标签不能倒灌确认；握手回退按握手起点截断，不能撤销后到的新上下文", async () => {
  const old = await blockedLive();
  old.save({ ...status, branch: "old" }, 100);
  const next = await live();
  await next.save(status, 200);
  saveDisplayConfiguration(next.runtime, { thinking: null });
  await enqueueTimelinePersistence(next.runtime, next.epoch, async () => {});
  await old.flush();
  await mergeTimelineEvents(scope, [{ session_id: scope.sessionId, leaf_id: scope.leafId, event_id: "e", event_seq: 1, timestamp: 400,
    group_id: "g", kind: "assistant", status: "complete", blocks: [{ type: "text", text: "sample" }] }]);
  const report = vi.fn();
  branchCheck(next.runtime, next.epoch, { scope, headSeq: 0, send: () => true, onHistoryChanged: vi.fn(), onBranchMismatch: vi.fn() },
    false, () => true, report);
  await enqueueTimelinePersistence(next.runtime, next.epoch, async () => {});
  expect(report).not.toHaveBeenCalled();
  expect(await row()).toMatchObject({ eventCount: 0, lastStatus: { branch: status.branch, context: status.context, updatedAt: 200 } });
  expect((await row())?.thinking).toBeUndefined();
});

test("空上下文也记录换支界线；迟到状态不能恢复旧上下文，迟到失效不能抹掉新确认", async () => {
  const old = await blockedLive();
  old.save(status, 100);
  const fresh = await live();
  invalidateDisplayContext(fresh.runtime);
  endDisplayBatch(fresh.runtime, "invalidate");
  beginTimelinePersistenceEpoch(fresh.runtime);
  await enqueueTimelinePersistence(fresh.runtime, fresh.epoch, async () => {});
  expect((await row())?.displayMeta?.contextInvalidated).toBeTruthy();
  await old.flush();
  expect((await row())?.lastStatus).toMatchObject({ context: null, updatedAt: 100, usage: status.usage });
  const late = await blockedLive();
  invalidateDisplayContext(late.runtime);
  const next = await live();
  next.save(status, 200);
  await enqueueTimelinePersistence(next.runtime, next.epoch, async () => {});
  await late.flush();
  expect((await row())?.lastStatus).toMatchObject({ context: status.context, updatedAt: 200 });
});
