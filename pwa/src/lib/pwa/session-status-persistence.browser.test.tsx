import { beforeEach, expect, test } from "vitest";
import { render } from "vitest-browser-react";
import { getPwaDatabase, makePwaDeviceId, removePwaDeviceData } from "./db";
import { sessionStatusPersistence } from "./session-status-persistence";
import { beginTimelinePersistenceEpoch, enqueueTimelinePersistence } from "./timeline-persistence";
import { TimelineRuntime, type TimelineScope } from "./timeline-runtime";
import { bindLiveHistory, clearScope, listTimelineSessions, makeTimelineScopeId } from "./timeline-store";
import { useSavedSessionStatus } from "./use-saved-session-status";
import type { SessionStatus } from "@pi-deck/protocol/session";

const scope: TimelineScope = { deviceId: "device", endpointId: "slot", sessionId: "session", leafId: "tip", channelId: "channel", runtimeInstanceId: "runtime", selfSenderRef: "owner" };
const device = { id: makePwaDeviceId(scope.deviceId), deviceId: scope.deviceId, pairedAt: "", relayUrl: "ws://127.0.0.1" };
const status: SessionStatus = { model: { provider: "local", name: "Confirmed", id: "test", context_window: 1000, reasoning: true, vision: false },
  thinking_level: "high", context: { tokens: 75, window: 1000, level: "normal", auto_compact: true },
  usage: { input: 100, output: 37, cache_read: 0, cache_write: 0, cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null },
  branch: "confirmed-branch", extensions: [{ key: "extension", label: "status", text: "not persisted" }], provider_binding: { groupId: null, stale: false } };
const db = getPwaDatabase();
const row = () => db.sessions.get(makeTimelineScopeId(scope));
beforeEach(async () => { await removePwaDeviceData(scope.deviceId, device.id); await db.devices.put(device); });

async function live() {
  const runtime = new TimelineRuntime();
  runtime.beginLive(scope, 0);
  const epoch = beginTimelinePersistenceEpoch(runtime, bindLiveHistory(scope));
  await enqueueTimelinePersistence(runtime, epoch, async () => {});
  return { runtime, epoch, save: sessionStatusPersistence(runtime, () => true) };
}

test("状态按身份独立读取，无正文也可重开，切换和清理不留旧值", async () => {
  const { save } = await live();
  save(status, 123);
  await expect.poll(row).toMatchObject({ model: "Confirmed", thinking: "high", eventCount: 0,
    lastStatus: { context: status.context, usage: status.usage, branch: status.branch, updatedAt: 123 } });
  expect((await row())?.lastStatus).toEqual({ context: status.context, usage: status.usage, branch: status.branch, updatedAt: 123 });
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

test.each(["epoch", "generation", "pairing"] as const)("排队的旧确认在 %s 失效后不能回填状态", async invalidation => {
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
  unblock();
  await pending;
  save(status, 999);
  await enqueueTimelinePersistence(runtime, queueEpoch + 1, async () => {});
  expect((await row())?.lastStatus).toBeUndefined();
  if (invalidation === "pairing") expect(await row()).toBeUndefined();
});
