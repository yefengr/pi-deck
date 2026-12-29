import { pushSubscriptionDataSchema, type NotificationBinding, type NotificationBindingOperation } from "@pi-air/protocol/control";
import type { ControlClient } from "../control/control-client";
import { decodeBase64, encodeBase64 } from "../pi-air/encoding";
import { bounded, preparePushRegistration, unsubscribePush } from "./push-registration";
import { bindingMatches, changePushData, findBinding, type LocalBinding, type PendingPut, type PushPreference } from "./push-state";
import { retireRemoteBinding } from "./push-store";
import type { PushRelease } from "./push-workspace";

export type BindingStatus = "active" | "pending" | "failed" | "gesture" | "unconfigured" | "off";
export type PreparedPush = { row: LocalBinding; client: ControlClient; reg: ServiceWorkerRegistration; key: Uint8Array<ArrayBuffer>; keyId: string };
export type BindingContext = {
  row: LocalBinding;
  pref: PushPreference;
  release: PushRelease;
  client: ControlClient | null;
  permission: NotificationPermission;
  denied: boolean;
  reg?: ServiceWorkerRegistration;
  valid: () => Promise<boolean>;
  prepared: (value: PreparedPush) => void;
  gestureSubscription: (value: PreparedPush) => Promise<PushSubscription> | undefined;
};

export function pushErrorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

export function bindingStatusForError(error: unknown): BindingStatus {
  const code = pushErrorCode(error);
  if (code === "notification_unconfigured") return "unconfigured";
  if (code === "offline" || code === "stale" || code === "timeout" || (error instanceof Error && error.message === "push_superseded")) return "pending";
  return "failed";
}

export function subscribePush({ reg, key }: PreparedPush): Promise<PushSubscription> {
  // 这行也直接从按钮回调调用；此处不能在 subscribe 前等待别的 Promise。
  return reg.pushManager.subscribe({ applicationServerKey: key, userVisibleOnly: true });
}

function matchesKey(sub: PushSubscription, key: Uint8Array): boolean {
  const actual = new Uint8Array(sub.options.applicationServerKey ?? new ArrayBuffer(0));
  return actual.length === key.length && actual.every((byte, index) => byte === key[index]);
}

async function subscriptionData(sub: PushSubscription) {
  const p256dh = sub.getKey("p256dh");
  const auth = sub.getKey("auth");
  const data = pushSubscriptionDataSchema.parse({ endpoint: sub.endpoint,
    p256dh: p256dh && encodeBase64(new Uint8Array(p256dh), "url"), auth: auth && encodeBase64(new Uint8Array(auth), "url") });
  // 摘要只用于核对浏览器实际订阅有没有变化；完整订阅不写专库。
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(data)));
  return { data, fingerprint: encodeBase64(new Uint8Array(digest), "url") };
}

function superseded(): never { throw new Error("push_superseded"); }

async function editBinding(ctx: BindingContext, edit: (row: LocalBinding) => void): Promise<void> {
  if (!await ctx.valid()) superseded();
  await changePushData(data => {
    const row = findBinding(data, ctx.row);
    if (!row || row.scopeId !== ctx.row.scopeId || row.dirty !== ctx.row.dirty || data.preference?.epoch !== ctx.pref.epoch) superseded();
    edit(row);
  });
}

/** 超时重查后可确认已提交，也可重用同一 CAS 意图；不落盘浏览器订阅。 */
export function nextPut(remote: NotificationBinding, fingerprint: string, pending?: PendingPut): PendingPut {
  if (pending && pending.pairingId === remote.pairing_id && pending.keyId === remote.key_id
      && pending.version === remote.version + 1 && pending.fingerprint === fingerprint) return pending;
  return { bindingId: crypto.randomUUID(), mutationId: crypto.randomUUID(), fingerprint,
    version: remote.version + 1, pairingId: remote.pairing_id, keyId: remote.key_id };
}

async function writeBinding(ctx: BindingContext, client: ControlClient, remote: NotificationBinding, sub: PushSubscription): Promise<void> {
  const { data, fingerprint } = await subscriptionData(sub);
  let proof = [ctx.row.confirmed, ctx.row.pending].find(current => current?.fingerprint === fingerprint && bindingMatches(current, remote));
  if (!proof) {
    const pending = nextPut(remote, fingerprint, ctx.row.pending);
    await editBinding(ctx, row => { row.pending = pending; row.suspended = true; });
    if (!await ctx.valid()) superseded();
    const op: NotificationBindingOperation = { kind: "put", pairing_id: pending.pairingId, key_id: pending.keyId,
      binding_id: pending.bindingId, expected_version: remote.version, mutation_id: pending.mutationId, subscription: data };
    const result = await client.notificationBinding(op);
    if (!bindingMatches(pending, result)) superseded();
    proof = pending;
  }
  const { bindingId, pairingId, keyId, version } = proof;
  await editBinding(ctx, row => {
    row.confirmed = { bindingId, pairingId, keyId, version, fingerprint, release: ctx.release, epoch: ctx.pref.epoch };
    delete row.pending;
    delete row.dirty;
    delete row.suspended;
  });
}

async function cleanupBinding(ctx: BindingContext): Promise<BindingStatus> {
  if (!await ctx.valid()) superseded();
  const { row, reg, client } = ctx;
  const hasRemote = !!(row.confirmed || row.pending);
  const [local, remote] = await Promise.allSettled([
    reg ? unsubscribePush(reg, ctx.denied) : Promise.resolve(),
    client && hasRemote ? retireRemoteBinding(row, client, ctx.valid).then(async settled => {
      if (!settled) return false;
      await editBinding(ctx, current => {
        delete current.confirmed;
        delete current.pending;
      });
      return true;
    }) : Promise.resolve(!hasRemote),
  ]);
  if (ctx.denied) return "failed";
  if (remote.status === "rejected") return bindingStatusForError(remote.reason);
  if (local.status === "rejected") return "failed";
  return remote.value ? "off" : "pending";
}

export async function reconcilePushBinding(ctx: BindingContext): Promise<BindingStatus> {
  const { row, client, permission, pref, reg } = ctx;
  if (ctx.denied) {
    await editBinding(ctx, current => { current.dirty = crypto.randomUUID(); });
    if (reg) await unsubscribePush(reg, true);
    return pref.enabled ? "failed" : "off";
  }
  const enroll = pref.enabled && permission === "granted";
  if (!enroll && (row.confirmed || row.pending || permission === "denied")) return cleanupBinding(ctx);
  if (!await ctx.valid()) superseded();
  if (!enroll && reg) await unsubscribePush(reg);
  if (!client) return enroll ? "pending" : "off";
  const remote = await client.notificationBinding({ kind: "get" });
  if (row.confirmed && (!remote.configured || !bindingMatches(row.confirmed, remote))) {
    await editBinding(ctx, current => { current.suspended = true; });
  }
  if (!remote.configured) return "unconfigured";
  if (!await ctx.valid()) superseded();
  const registration = await preparePushRegistration(row.scopeId, reg);
  const key = new Uint8Array(decodeBase64(remote.public_key, "url"));
  if (key.length !== 65 || key[0] !== 4) throw new Error("push_invalid_key");
  const prepared = { row, client, reg: registration, key, keyId: remote.key_id };
  const gesture = ctx.gestureSubscription(prepared);
  let sub = await bounded(registration.pushManager.getSubscription());
  if (enroll && sub && (!matchesKey(sub, key) || (row.confirmed?.pairingId === remote.pairing_id
      && row.confirmed.keyId === remote.key_id && remote.binding_id === undefined && remote.version > row.confirmed.version))) {
    await editBinding(ctx, current => { current.suspended = true; });
    if (!await ctx.valid()) superseded();
    await unsubscribePush(registration);
    sub = null;
  }
  if (!sub) {
    if (row.confirmed) await editBinding(ctx, current => { current.suspended = true; });
    ctx.prepared(prepared);
  }
  if (!enroll) {
    if (sub && await ctx.valid()) await unsubscribePush(registration);
    return pref.enabled ? "pending" : "off";
  }
  if (!await ctx.valid()) superseded();
  try {
    if (gesture) sub = await gesture;
    else sub ??= await bounded(subscribePush(prepared), 45_000);
  } catch (error) {
    if (error instanceof Error && error.name === "NotAllowedError" && Notification.permission === "granted") return "gesture";
    throw error;
  }
  if (!matchesKey(sub, key)) throw new Error("push_invalid_subscription");
  await writeBinding(ctx, client, remote, sub);
  return "active";
}
