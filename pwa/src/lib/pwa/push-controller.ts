import type { ControlClient } from "../control/control-client";
import type { PwaDeviceRecord } from "./db";
import { bindingStatusForError, pushErrorCode, reconcilePushBinding, subscribePush, type BindingStatus, type PreparedPush } from "./push-binding";
import { pushSignal, validHandle } from "./push-message";
import { readPagePushWorkspace } from "./push-page";
import { bounded, currentPushSource, ownedPushRegistrations, PUSH_CHANGE_CHANNEL, withPushLock } from "./push-registration";
import { changePushData, findBinding, pairIsCurrent, readPushData, samePushPair, type LocalBinding, type PushPair, type PushPreference } from "./push-state";
import { prunePushMappings, prunePushRegistrations, signalPushChange } from "./push-store";
import type { UnifiedSessions } from "./use-unified-sessions";
import { pushRelease, samePushRelease, type PushWorkspace } from "./push-workspace";

export type PushInputs = Pick<UnifiedSessions, "getControlClient" | "deviceReads"> & { ownerId: string | null; devices: readonly PwaDeviceRecord[] };
export type PushStatus = { enabled: boolean; busy: boolean; supported: boolean; permission: NotificationPermission | "unsupported";
  active: number; pending: number; failed: number; needsGesture: boolean; unconfigured: number };
type DeviceTarget = { pair: PushPair; client: ControlClient | null; denied: boolean };
type GestureAttempt = { plan: PreparedPush; promise: Promise<PushSubscription> };
const RETRY_DELAYS_MS = [1_000, 5_000];

export function blankPushStatus(supported: boolean): PushStatus {
  return { enabled: false, busy: false, supported, permission: supported ? Notification.permission : "unsupported",
    active: 0, pending: 0, failed: 0, needsGesture: false, unconfigured: 0 };
}

function matchesPrepared(a: PreparedPush, b: PreparedPush): boolean {
  return a.client === b.client && samePushPair(a.row, b.row) && a.row.scopeId === b.row.scopeId && a.keyId === b.keyId
    && a.key.length === b.key.length && a.key.every((byte, index) => byte === b.key[index]);
}

function scheduleGesture(plan: PreparedPush): GestureAttempt {
  let promise: Promise<PushSubscription>;
  try { promise = bounded(subscribePush(plan), 45_000); }
  catch (error) { promise = Promise.reject(error); }
  void promise.catch(() => {}); // 浏览器手势在锁/事务之前执行，之后才加入串行对账。
  return { plan, promise };
}

function permitsGesture(): boolean {
  return navigator.userActivation?.isActive !== false;
}

export class PushController {
  private live = true;
  private input: PushInputs;
  private targets: DeviceTarget[] = [];
  private queued = false;
  private running = false;
  private intent = 0;
  private preferenceBusy = false;
  private preferenceWrites = Promise.resolve();
  private prepared = new Map<string, PreparedPush>();
  private gesture?: GestureAttempt;
  private permissionRequest?: Promise<NotificationPermission>;
  private status = blankPushStatus(true);
  private retry?: ReturnType<typeof setTimeout>;
  private retries = 0;
  private bus?: BroadcastChannel;
  private permissionStatus?: PermissionStatus;

  constructor(input: PushInputs, private readonly publish: (status: PushStatus) => void) {
    this.input = input;
    this.update(input);
    window.addEventListener(PUSH_CHANGE_CHANNEL, this.refresh);
    window.addEventListener("online", this.refresh);
    window.addEventListener("focus", this.refresh);
    window.addEventListener("pageshow", this.refresh);
    document.addEventListener("visibilitychange", this.visible);
    navigator.serviceWorker.addEventListener("message", this.message);
    if (typeof BroadcastChannel !== "undefined") {
      try {
        this.bus = new BroadcastChannel(PUSH_CHANGE_CHANNEL);
        this.bus.onmessage = this.refresh;
      } catch { /* 同源锁与事务不依赖广播。 */ }
    }
    void navigator.permissions?.query({ name: "notifications" }).then(permission => {
      if (!this.live) return;
      this.permissionStatus = permission;
      permission.addEventListener("change", this.refresh);
    }).catch(() => {});
    this.refresh();
  }

  stop(): void {
    this.live = false;
    window.removeEventListener(PUSH_CHANGE_CHANNEL, this.refresh);
    window.removeEventListener("online", this.refresh);
    window.removeEventListener("focus", this.refresh);
    window.removeEventListener("pageshow", this.refresh);
    document.removeEventListener("visibilitychange", this.visible);
    navigator.serviceWorker.removeEventListener("message", this.message);
    this.permissionStatus?.removeEventListener("change", this.refresh);
    this.bus?.close();
    clearTimeout(this.retry);
  }

  update(input: PushInputs): void {
    this.input = input;
    const targets = input.ownerId ? input.devices.map(({ deviceId, pairedAt }) => {
      const read = input.deviceReads.get(deviceId);
      const denied = read?.error === "unauthorized" || read?.slotError === "unauthorized" || read?.projectError === "unauthorized";
      return { pair: { deviceId, ownerId: input.ownerId!, pairedAt }, client: input.getControlClient(deviceId), denied };
    }) : [];
    if (targets.length === this.targets.length && targets.every((item, i) => samePushPair(item.pair, this.targets[i]!.pair)
      && item.client === this.targets[i]!.client && item.denied === this.targets[i]!.denied)) return;
    this.targets = targets;
    this.refresh();
  }

  setEnabled(enabled: boolean): void {
    const ownerId = this.input.ownerId;
    if (!ownerId || !this.live) return;
    const intent = ++this.intent;
    if (enabled) this.tryUserGesture();
    else this.gesture = undefined;
    this.preferenceBusy = true;
    this.emit({ busy: true });
    this.preferenceWrites = this.preferenceWrites.then(async () => {
      const workspace = await readPagePushWorkspace();
      if (!this.live || intent !== this.intent || workspace?.ownerId !== ownerId) return;
      await changePushData(data => {
        if (intent !== this.intent || !this.live) return;
        if (data.preference?.ownerId === ownerId && data.preference.enabled === enabled) return;
        data.preference = { ownerId, enabled, epoch: crypto.randomUUID() };
        // 重新开启不恢复旧窗口的点击意图，也不把旧订阅当作已确认生效。
        data.clicks = [];
      });
      if (this.live && intent === this.intent) {
        this.emit({ enabled, ...(enabled ? {} : { active: 0, needsGesture: false }) });
        signalPushChange();
      }
    }).catch(() => { if (this.live && intent === this.intent) this.emit({ failed: Math.max(1, this.status.failed) }); }).finally(() => {
      if (!this.live || intent !== this.intent) return;
      this.preferenceBusy = false;
      this.emit({ busy: false });
      this.refresh();
    });
  }

  continueSetup(): void {
    if (this.status.enabled && this.live) this.tryUserGesture();
  }

  private tryUserGesture(): void {
    if (!permitsGesture()) return;
    if (Notification.permission === "default") {
      if (this.permissionRequest) return;
      try {
        this.permissionRequest = Notification.requestPermission();
        void this.permissionRequest.catch(() => {}).finally(() => { this.permissionRequest = undefined; this.refresh(); });
      } catch { this.refresh(); }
      return;
    }
    if (Notification.permission !== "granted" || this.gesture) return;
    const plan = [...this.prepared.values()].find(candidate => this.currentTarget(candidate.row, candidate.client));
    if (!plan) { this.refresh(); return; }
    const gesture = this.gesture = scheduleGesture(plan);
    void gesture.promise.catch(() => {}).finally(() => {
      if (this.gesture !== gesture && !this.status.enabled) this.refresh();
    });
    this.refresh();
  }

  private currentTarget(pair: PushPair, client: ControlClient | null): DeviceTarget | undefined {
    if (!this.live || pair.ownerId !== this.input.ownerId || this.input.getControlClient(pair.deviceId) !== client) return;
    return this.targets.find(item => samePushPair(item.pair, pair));
  }

  private emit(update: Partial<PushStatus>): void {
    this.status = { ...this.status, ...update };
    this.publish(this.status);
  }

  private visible = () => { if (document.visibilityState === "visible") this.refresh(); };
  private message = (event: MessageEvent<unknown>) => {
    if (!pushSignal(event.data, "air-push:changed") || !validHandle(event.data.scopeId)) return;
    void currentPushSource(event.source, event.data.scopeId).then(valid => { if (valid) this.refresh(); }).catch(() => {});
  };

  private refresh = () => {
    if (!this.live) return;
    this.retries = 0;
    clearTimeout(this.retry);
    this.enqueue();
  };

  private enqueue(): void {
    this.queued = true;
    if (!this.running && !this.preferenceBusy) queueMicrotask(() => { void this.drain(); });
  }

  private async drain(): Promise<void> {
    if (!this.live || !this.queued || this.running || this.preferenceBusy) return;
    this.queued = false;
    this.running = true;
    const intent = this.intent;
    try {
      await withPushLock(() => this.reconcile(intent));
    } catch {
      if (this.live && intent === this.intent) this.emit({ permission: Notification.permission, active: 0, failed: Math.max(1, this.targets.length) });
    } finally {
      this.running = false;
      if (this.live && this.queued) this.enqueue();
    }
  }

  private async reconcile(intent: number): Promise<void> {
    if (!this.live || intent !== this.intent || this.preferenceBusy) return;
    const workspace = await readPagePushWorkspace();
    if ((workspace?.ownerId ?? null) !== this.input.ownerId) return;
    await prunePushMappings(workspace);
    const registrations = await ownedPushRegistrations();
    await prunePushRegistrations(registrations);
    if (!workspace?.ownerId) {
      if (this.live && intent === this.intent) this.emit(blankPushStatus(true));
      return;
    }
    const ownerId = workspace.ownerId;
    const pref = await changePushData(data => data.preference ??= { ownerId, enabled: false, epoch: crypto.randomUUID() });
    const permission = Notification.permission;
    const gesture = this.gesture;
    if (gesture && Notification.permission !== "granted") this.gesture = undefined;
    const ready = new Map<string, PreparedPush>();
    const results = await Promise.all(this.targets.map(target => this.reconcileDevice(workspace, pref, target, ready, registrations, permission, intent)));
    if (gesture && this.gesture === gesture) this.gesture = undefined;
    if (!this.live || intent !== this.intent || pref.epoch !== await readPushData(data => data.preference?.epoch)) return;
    this.prepared = ready;
    const count = (status: BindingStatus) => results.filter(item => item === status).length;
    const pending = count("pending");
    this.emit({ enabled: pref.enabled, permission, pending, active: count("active"), failed: count("failed"), unconfigured: count("unconfigured"),
      needsGesture: pref.enabled && (permission === "default" || count("gesture") > 0) });
    if (pending && permission !== "default" && !this.queued && this.targets.some(target => target.client) && this.retries < RETRY_DELAYS_MS.length) {
      this.retry = setTimeout(() => this.enqueue(), RETRY_DELAYS_MS[this.retries++]);
    }
  }

  private async reconcileDevice(workspace: PushWorkspace, pref: PushPreference,
    target: DeviceTarget, ready: Map<string, PreparedPush>, registrations: Map<string, ServiceWorkerRegistration>, permission: NotificationPermission,
    intent: number): Promise<BindingStatus> {
    const { pair, client, denied } = target;
    if (!pairIsCurrent(workspace, pair) || pair.ownerId !== pref.ownerId || !this.currentTarget(pair, client)) return "off";
    const row = await changePushData(data => {
      if (data.preference?.epoch !== pref.epoch || data.forgotten.some(item => samePushPair(item, pair))) return;
      const existing = findBinding(data, pair);
      if (existing || !client || denied || permission === "denied") return existing;
      const created: LocalBinding = { ...pair, scopeId: crypto.randomUUID() };
      data.bindings.push(created);
      return created;
    });
    if (!row) return !pref.enabled || permission === "denied" ? "off" : denied ? "failed" : "pending";
    const release = pushRelease(workspace.selection);
    const valid = async () => {
      if (this.currentTarget(pair, client)?.denied !== denied || this.intent !== intent || Notification.permission !== permission) return false;
      const latest = await readPagePushWorkspace(pair.deviceId);
      if (!latest || !pairIsCurrent(latest, pair) || !samePushRelease(release, pushRelease(latest.selection))) return false;
      return readPushData(data => {
        const current = findBinding(data, pair);
        return data.preference?.epoch === pref.epoch && current?.scopeId === row.scopeId && current.dirty === row.dirty;
      });
    };
    try {
      return await reconcilePushBinding({ row, pref, release, client, denied, permission, valid, reg: registrations.get(row.scopeId),
        prepared: plan => { ready.set(pair.deviceId, plan); },
        gestureSubscription: plan => this.gesture && matchesPrepared(plan, this.gesture.plan) ? this.gesture.promise : undefined });
    } catch (error) {
      if (pushErrorCode(error) === "unauthorized" && await valid()) await changePushData(data => {
        const current = findBinding(data, pair);
        if (current?.scopeId === row.scopeId) current.dirty = crypto.randomUUID();
      });
      // 默认关闭时，预备注册失败不等于用户的开关操作失败。实际退订失败仍需显示。
      if (!pref.enabled && !row.confirmed && !row.pending && !registrations.has(row.scopeId)) return "off";
      return bindingStatusForError(error);
    }
  }
}
