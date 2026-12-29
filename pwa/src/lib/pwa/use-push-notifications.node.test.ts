import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NotificationBinding, NotificationBindingOperation } from "@pi-air/protocol/control";
import type { ControlClient } from "../control/control-client";
import { bindingStatusForError, reconcilePushBinding, type BindingContext } from "./push-binding";
import { bounded } from "./push-registration";
import { clearLocalPush, forgetDevicePush } from "./push-store";
import { PushController } from "./push-controller";
import type { LocalBinding, PushData, PushPreference } from "./push-state";

const mocks = vi.hoisted(() => ({ data: undefined as PushData | undefined, reg: undefined as ServiceWorkerRegistration | undefined,
  unsubscribe: vi.fn(), workspace: vi.fn(), registrations: vi.fn(), prune: vi.fn(), signal: vi.fn() }));
vi.mock("./push-state", async importOriginal => ({
  ...await importOriginal<typeof import("./push-state")>(),
  readPushData: async (read: (data: PushData) => unknown) => read(structuredClone(mocks.data!)),
  changePushData: async (write: (data: PushData) => unknown) => {
    const data = structuredClone(mocks.data!);
    const result = write(data);
    mocks.data = data;
    return structuredClone(result);
  },
}));
vi.mock("./push-page", () => ({ readPagePushWorkspace: mocks.workspace }));
vi.mock("./push-registration", async importOriginal => ({
  ...await importOriginal<typeof import("./push-registration")>(),
  preparePushRegistration: async () => mocks.reg,
  unsubscribePush: mocks.unsubscribe,
  ownedPushRegistrations: mocks.registrations,
  withPushLock: async (task: () => unknown) => task(),
}));
vi.mock("./push-store", async importOriginal => ({
  ...await importOriginal<typeof import("./push-store")>(),
  prunePushMappings: mocks.prune, prunePushRegistrations: mocks.prune, signalPushChange: mocks.signal,
}));

const pair = { ownerId: "owner", deviceId: "device", pairedAt: "2026-12-29T00:00:00.000Z" };
const rawKey = new Uint8Array(65).fill(1);
rawKey[0] = 4;
const old = { pairing_id: crypto.randomUUID(), key_id: crypto.randomUUID(), version: 1, configured: true, public_key: Buffer.from(rawKey).toString("base64url") } satisfies NotificationBinding;
const browserSubscription = {
  endpoint: "https://push.example/test", options: { applicationServerKey: rawKey.buffer },
  getKey: (name: string) => new Uint8Array(name === "p256dh" ? 65 : 16).fill(7).buffer,
};
const request = vi.fn<(op: NotificationBindingOperation) => Promise<NotificationBinding>>();
const subscribe = vi.fn();
const getSubscription = vi.fn();
const requestPermission = vi.fn();
const pref: PushPreference = { ownerId: pair.ownerId, enabled: true, epoch: "enable-1" };
const row: LocalBinding = { ...pair, scopeId: crypto.randomUUID() };
const client = { notificationBinding: request } as unknown as ControlClient;

function context(change: Partial<BindingContext> = {}): BindingContext {
  return { row: structuredClone(mocks.data!.bindings[0]!), pref: mocks.data!.preference!, release: null, permission: "granted", denied: false,
    reg: mocks.reg, client, valid: async () => true, gestureSubscription: () => undefined, prepared: vi.fn(), ...change };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.data = { preference: { ...pref }, bindings: [{ ...row }], forgotten: [], clicks: [] };
  mocks.reg = { pushManager: { subscribe, getSubscription } } as unknown as ServiceWorkerRegistration;
  mocks.registrations.mockResolvedValue(new Map([[row.scopeId, mocks.reg]]));
  mocks.workspace.mockResolvedValue({ selection: "legacy", ownerId: pair.ownerId, devices: new Map([[pair.deviceId, pair.pairedAt]]) });
  getSubscription.mockResolvedValue(browserSubscription);
  subscribe.mockResolvedValue(browserSubscription);
  request.mockResolvedValue(old);
  vi.stubGlobal("Notification", { permission: "granted", requestPermission });
});
afterEach(() => vi.unstubAllGlobals());

it("对结果未知的登记先查 Host，再确认已提交，专库不留端点和订阅密钥", async () => {
  request.mockImplementation(async op => {
    if (op.kind === "get") return old;
    throw Object.assign(new Error("timeout"), { code: "timeout" });
  });
  await expect(reconcilePushBinding(context())).rejects.toMatchObject({ code: "timeout" });
  const pending = mocks.data!.bindings[0]!.pending!;
  expect(mocks.data!.bindings[0]!.confirmed).toBeUndefined();
  expect(JSON.stringify(mocks.data)).not.toContain("https://push.example/test");
  request.mockClear().mockResolvedValue({ ...old, version: pending.version, binding_id: pending.bindingId });
  expect(await reconcilePushBinding(context())).toBe("active");
  expect(request.mock.calls).toEqual([[{ kind: "get" }]]);
  expect(mocks.data!.bindings[0]!.pending).toBeUndefined();
  expect(mocks.data!.bindings[0]!.confirmed).toMatchObject({ bindingId: pending.bindingId, pairingId: pending.pairingId, epoch: pref.epoch });
});

it("允许、但离线时保留原订阅；关闭后先本地退订、保留等待删除的 Host 证明", async () => {
  const confirmed = { bindingId: crypto.randomUUID(), pairingId: old.pairing_id, keyId: old.key_id, version: old.version,
    fingerprint: "hash", epoch: pref.epoch, release: null };
  mocks.data!.bindings[0]!.confirmed = confirmed;
  expect(await reconcilePushBinding(context({ client: null }))).toBe("pending");
  expect(mocks.unsubscribe).not.toHaveBeenCalled();
  expect(mocks.data!.bindings[0]!.confirmed).toEqual(confirmed);
  mocks.data!.preference = { ...pref, enabled: false, epoch: "disable-2" };
  expect(await reconcilePushBinding(context({ client: null }))).toBe("pending");
  expect(mocks.unsubscribe).toHaveBeenCalledOnce();
  expect(mocks.data!.bindings[0]!.confirmed).toEqual(confirmed);
});

it("关闭时用空绑定的 CAS 截断未确认的旧登记，不把暂未查到当成已清除", async () => {
  mocks.data!.bindings[0]!.pending = { bindingId: crypto.randomUUID(), pairingId: old.pairing_id, keyId: old.key_id,
    version: old.version + 1, fingerprint: "hash", mutationId: crypto.randomUUID() };
  mocks.data!.preference = { ...pref, enabled: false, epoch: "disable-2" };
  request.mockImplementation(async op => op.kind === "delete" ? { ...old, version: op.expected_version + 1 } : old);
  expect(await reconcilePushBinding(context())).toBe("off");
  expect(request.mock.calls).toEqual([[{ kind: "get" }], [expect.objectContaining({ kind: "delete", expected_version: old.version, pairing_id: old.pairing_id })]]);
  expect(mocks.data!.bindings[0]!.pending).toBeUndefined();
});

it("旧取消不删除 Host 上已经换代的绑定", async () => {
  mocks.data!.bindings[0]!.confirmed = { bindingId: crypto.randomUUID(), pairingId: old.pairing_id, keyId: old.key_id,
    version: old.version, fingerprint: "hash", epoch: pref.epoch, release: null };
  mocks.data!.preference = { ...pref, enabled: false, epoch: "disable-2" };
  request.mockResolvedValue({ ...old, version: 2, binding_id: crypto.randomUUID() });
  expect(await reconcilePushBinding(context())).toBe("off");
  expect(request.mock.calls).toEqual([[{ kind: "get" }]]);
});

it.each(["remove", "clear"])("%s：主库丢弃客户端前提交确切旧代删除，不等待网络或注册锁", async action => {
  vi.stubGlobal("indexedDB", {});
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("BroadcastChannel", undefined);
  mocks.data!.bindings[0]!.confirmed = { bindingId: crypto.randomUUID(), pairingId: old.pairing_id, keyId: old.key_id,
    version: old.version, fingerprint: "hash", epoch: pref.epoch, release: null };
  request.mockImplementation(() => new Promise(() => {}));
  if (action === "remove") await forgetDevicePush(pair.deviceId, client);
  else await clearLocalPush(() => client);
  expect(mocks.data!.bindings).toEqual([]);
  expect(request.mock.calls).toEqual([[expect.objectContaining({ kind: "delete", pairing_id: old.pairing_id, expected_version: old.version })]]);
});

it("浏览器超时进入待同步；关闭状态的已撤权电脑只清理本地注册", async () => {
  expect(await bounded(new Promise(() => {}), 1).catch(bindingStatusForError)).toBe("pending");
  mocks.data!.preference = { ...pref, enabled: false };
  expect(await reconcilePushBinding(context({ denied: true }))).toBe("off");
  expect(mocks.unsubscribe).toHaveBeenCalledWith(mocks.reg, true);
  expect(request).not.toHaveBeenCalled();
});

it("后台只能预备注册；用户手势内发起权限请求，已允许时点继续立即订阅", async () => {
  const sw = new EventTarget();
  const activation = { isActive: false };
  const permission = { permission: "default", requestPermission };
  const publish = vi.fn();
  vi.stubGlobal("Notification", permission);
  vi.stubGlobal("navigator", { serviceWorker: sw, userActivation: activation });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("BroadcastChannel", undefined);
  getSubscription.mockResolvedValue(null);
  requestPermission.mockImplementation(async () => {
    expect(activation.isActive).toBe(true);
    return "default";
  });
  subscribe.mockImplementation(async () => {
    if (!activation.isActive) throw new DOMException("needs gesture", "NotAllowedError");
    return browserSubscription;
  });
  request.mockImplementation(async op => op.kind === "put"
    ? { ...old, version: op.expected_version + 1, binding_id: op.binding_id } : old);
  mocks.data!.preference = { ...pref, enabled: false };
  const controller = new PushController({ ownerId: pair.ownerId, devices: [{ ...pair, id: pair.deviceId, relayUrl: "wss://example" }],
    getControlClient: () => client, deviceReads: new Map() }, publish);
  try {
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
    expect(requestPermission).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
    activation.isActive = true;
    controller.setEnabled(true);
    expect(requestPermission).toHaveBeenCalledOnce();
    activation.isActive = false;
    await vi.waitFor(() => expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true, needsGesture: true })));
    permission.permission = "granted";
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ needsGesture: true })));
    activation.isActive = true;
    controller.continueSetup();
    expect(subscribe).toHaveBeenCalledTimes(2);
    activation.isActive = false;
    await vi.waitFor(() => expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ active: 1, needsGesture: false })));
  } finally { controller.stop(); }
});
