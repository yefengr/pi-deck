import { beforeEach, expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import type { PeerChannel } from "@/lib/pi-deck/peer-channel";
import { getPwaDatabase, makePwaDeviceId, makePwaEndpointId, removePwaDeviceData } from "./db";
import { saveDisplayConfiguration } from "./session-status-persistence";
import { beginTimelinePersistenceEpoch, enqueueTimelinePersistence } from "./timeline-persistence";
import { TimelineRuntime, type TimelineScope } from "./timeline-runtime";
import { bindLiveHistory, makeTimelineScopeId } from "./timeline-store";
import { useHistorySessionDetails } from "./use-history-session-details";

const scope: TimelineScope = { deviceId: "d", endpointId: "e", sessionId: "s", runtimeInstanceId: "r", channelId: "c", leafId: null, selfSenderRef: "self" };
const db = getPwaDatabase();
const device = { deviceId: scope.deviceId, id: makePwaDeviceId(scope.deviceId), pairedAt: "first", relayUrl: "ws://127.0.0.1" };
const key = makeTimelineScopeId(scope);
const row = () => db.sessions.get(key);

beforeEach(async () => {
  await removePwaDeviceData(scope.deviceId, device.id);
  await db.devices.put(device);
});

async function arrange() {
  const runtime = new TimelineRuntime();
  runtime.beginLive(scope, 0);
  const epoch = beginTimelinePersistenceEpoch(runtime, bindLiveHistory(scope));
  const flush = () => enqueueTimelinePersistence(runtime, epoch, async () => {});
  await flush();
  return { runtime, flush };
}

async function discover(runtime: TimelineRuntime, model: string, thinking: string) {
  const onSaved = vi.fn(async () => {});
  const onError = vi.fn();
  const options = {
    endpoint: { id: makePwaEndpointId(scope.deviceId, scope.endpointId), ...scope, model, thinking, online: true, updatedAt: 200 },
    runtimeRef: { current: runtime }, channelRef: { current: { channelId: scope.channelId } as PeerChannel },
    helloRequestRef: { current: null }, onSaved, onError,
  };
  function View() { useHistorySessionDetails(options); return null; }
  const view = await render(<View />);
  // 设备与会话读事务作为屏障，等待发现写入取得并释放事务锁。
  await db.transaction("rw", [db.devices, db.sessions], async () => { await row(); });
  await view.unmount();
  expect(onError).not.toHaveBeenCalled();
  return row();
}

test("已有用量仍可分字段补缺，已有值、确认时间与名称不被覆盖", async () => {
  const { runtime } = await arrange();
  const lastStatus = { context: null, branch: "branch", updatedAt: 100,
    usage: { input: 12, output: 8, cache_read: 0, cache_write: 0, cost: 0, cache_hit_rate_latest: null, cache_hit_rate_session: null } };
  await db.sessions.update(key, { name: "title", thinking: "low", lastStatus });
  expect(await discover(runtime, "Model", "high")).toMatchObject({ name: "title", thinking: "low", model: "Model", lastStatus });
});

test("模型先确认时不混入另一模型的思考，匹配模型可单独补思考，明确清除不恢复", async () => {
  const { runtime, flush } = await arrange();
  saveDisplayConfiguration(runtime, { model: { provider: "pm", id: "m", name: "Confirmed" } });
  await flush();
  const mismatched = await discover(runtime, "Other", "high");
  expect(mismatched?.model).toBe("Confirmed");
  expect(mismatched?.thinking).toBeUndefined();
  expect((await discover(runtime, "Confirmed", "medium"))?.thinking).toBe("medium");
  saveDisplayConfiguration(runtime, { model: null, thinking: null });
  await flush();
  const cleared = await discover(runtime, "Other", "high");
  expect(cleared?.model).toBeUndefined();
  expect(cleared?.thinking).toBeUndefined();
  expect(cleared?.lastStatus).toBeUndefined();
});

test("发现信息不能借用同设备重新配对后的身份", async () => {
  const { runtime } = await arrange();
  await db.devices.put({ ...device, pairedAt: "second" });
  const unchanged = await discover(runtime, "Other", "high");
  expect(unchanged?.model).toBeUndefined();
  expect(unchanged?.thinking).toBeUndefined();
});
