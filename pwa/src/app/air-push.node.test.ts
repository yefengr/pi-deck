import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationPayload } from "@pi-air/protocol/control";
import type { PushData } from "../lib/pwa/push-state";
import type { PushWorkspace } from "../lib/pwa/push-workspace";
import { PUSH_MESSAGE_VERSION, pushScope, pushTarget } from "../lib/pwa/push-message";

const db = vi.hoisted(() => ({ data: undefined as PushData | undefined }));
const workspace = vi.hoisted(() => ({ read: vi.fn<() => Promise<PushWorkspace | null>>() }));
vi.mock("../lib/pwa/push-workspace", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/pwa/push-workspace")>(), readPushWorkspace: workspace.read,
}));
vi.mock("../lib/pwa/push-idb", () => ({
  PUSH_STORE: "state", pushDatabase: async () => ({ close() {} }), requestValue: async (value: unknown) => value,
  transact: async (_db: unknown, _stores: unknown, _mode: unknown, run: (tx: unknown) => Promise<unknown>) => run({
    objectStore: () => ({ get: () => structuredClone(db.data), put: (value: PushData) => { db.data = structuredClone(value); } }),
  }),
}));

const origin = "https://pi-air.example";
const scope = "23b99c65-940a-4436-8f73-a57622222222";
const pairedAt = "2026-12-29T03:15:01.000Z";
const device = Buffer.alloc(32, 3).toString("base64");
const owner = Buffer.alloc(32, 2).toString("base64");
const payload: NotificationPayload = {
  v: 1, device_id: device, project_id: crypto.randomUUID(), slot_id: crypto.randomUUID(), session_id: crypto.randomUUID(),
  pairing_id: crypto.randomUUID(), binding_id: crypto.randomUUID(), result_id: "event-1", title: "真实标题", body: "真实正文",
};
const release = { channel: "preview", version: "1.0.0-rc.1", host: 1, cache: 1, pwa: 1, generation: 1,
  cacheName: "cache", indexSha256: "1".repeat(64) } as const;
const readOk = (selection: PushWorkspace["selection"] = "legacy", paired = pairedAt): PushWorkspace => ({ selection, ownerId: owner, devices: new Map([[device, paired]]) });

const showNotification = vi.fn();
const openWindow = vi.fn();
const matchAll = vi.fn();
const events = new Map<string, (event: unknown) => void>();

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  events.clear();
  workspace.read.mockResolvedValue(readOk());
  db.data = { preference: { ownerId: owner, enabled: true, epoch: "epoch-1" }, forgotten: [], clicks: [], bindings: [{
    ownerId: owner, deviceId: device, pairedAt, scopeId: scope, confirmed: { bindingId: payload.binding_id,
      pairingId: payload.pairing_id, keyId: crypto.randomUUID(), version: 1, fingerprint: "fingerprint", release: null, epoch: "epoch-1" },
  }] };
  matchAll.mockResolvedValue([]);
  vi.stubGlobal("self", {
    location: { origin }, navigator: { language: "zh-CN" }, registration: { scope: `${origin}${pushScope(scope)}`, showNotification },
    clients: { matchAll, openWindow }, addEventListener: (type: string, listener: (event: unknown) => void) => events.set(type, listener),
  });
  await import("./air-push");
});
afterEach(() => vi.unstubAllGlobals());

function push(data: unknown): Promise<unknown> {
  const waitUntil = vi.fn();
  events.get("push")!({ waitUntil, data: { arrayBuffer: () => new TextEncoder().encode(JSON.stringify(data)).buffer } });
  return waitUntil.mock.calls[0]![0];
}

function click(data: unknown): Promise<unknown> {
  const waitUntil = vi.fn();
  const close = vi.fn();
  events.get("notificationclick")!({ action: "", notification: { data, close }, waitUntil });
  expect(close).toHaveBeenCalledOnce();
  return waitUntil.mock.calls[0]![0];
}

describe("专用通知 worker", () => {
  it("只向仍匹配的作用域展示正文；通知点击数据不保留预览", async () => {
    await push(payload);
    expect(showNotification).toHaveBeenCalledWith(payload.title, { body: payload.body, data: pushTarget(payload),
      tag: JSON.stringify([device, payload.slot_id, payload.session_id, payload.result_id]) });
    expect([...events.keys()]).not.toContain("fetch");
  });

  it("在配对、选择、订阅或存储异常时只展示通用提示", async () => {
    await push({ ...payload, binding_id: crypto.randomUUID() });
    await push({ ...payload, body: "太".repeat(1400) });
    await push({ ...payload, url: "/elsewhere" });
    workspace.read.mockResolvedValueOnce(readOk("legacy", "2026-12-29T03:15:01.001Z"));
    await push(payload);
    workspace.read.mockResolvedValueOnce(readOk(release));
    await push(payload);
    workspace.read.mockRejectedValueOnce(new Error("storage unavailable"));
    await push(payload);
    expect(showNotification.mock.calls).toEqual(Array.from({ length: 6 }, () => ["Pi Air", { body: "有一条会话通知。" }]));
  });

  it("冷启动 URL 只带一次性句柄，取后不重放、不含预览", async () => {
    const before = Date.now();
    await click(pushTarget(payload));
    const [url] = openWindow.mock.calls[0]!;
    expect(url).toMatch(/^\/app\?air-push=[\da-f-]{36}$/);
    const handle = new URL(url, origin).searchParams.get("air-push")!;
    const { claimPushClick } = await import("../lib/pwa/push-state");
    const intent = await claimPushClick(handle, () => true);
    expect(intent).toMatchObject({ payload: pushTarget(payload), pairedAt, ownerId: owner });
    expect(intent?.clickedAt).toBeGreaterThanOrEqual(before);
    expect(intent?.payload.body).not.toBe(payload.body);
    expect(await claimPushClick(handle, () => true)).toBeNull();
  });

  it("热启动只聚焦同源且确认消息格式的应用窗口", async () => {
    const focus = vi.fn();
    const postMessage = vi.fn((event, ports) => {
      if (event.kind === "air-push:offer") ports[0].postMessage({ kind: "air-push:accept", v: PUSH_MESSAGE_VERSION });
    });
    const client = { url: `${origin}/app/settings`, focus, postMessage };
    const unrelated = { url: `${origin}/app/_push/pretend/`, focus: vi.fn(), postMessage: vi.fn() };
    focus.mockResolvedValue(client);
    matchAll.mockResolvedValue([unrelated, client]);
    await click(pushTarget(payload));
    expect(focus).toHaveBeenCalledOnce();
    expect(unrelated.postMessage).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
    expect(postMessage.mock.calls[1]![0]).toEqual({ kind: "air-push:click", v: PUSH_MESSAGE_VERSION, scopeId: scope, handle: expect.any(String) });
  });

  it("点击时和领取时都复核换绑，拒绝无目标、任意 URL 和过期意图", async () => {
    await click({ ...pushTarget(payload), url: "/evil" });
    expect(openWindow).not.toHaveBeenCalled();
    await click(pushTarget(payload));
    workspace.read.mockResolvedValue(readOk("legacy", "2026-12-29T03:15:02.000Z"));
    const { claimPushClick, savePushClick } = await import("../lib/pwa/push-state");
    const [intent] = db.data!.clicks;
    expect(await claimPushClick(intent!.handle, () => true)).toBeNull();
    expect(await savePushClick(scope, pushTarget(payload), Date.now())).toBeNull();
    workspace.read.mockResolvedValue(readOk());
    expect(await savePushClick(scope, pushTarget(payload), Date.now() - 60_000)).toBeNull();
  });
});
