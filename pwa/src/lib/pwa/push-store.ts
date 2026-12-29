import type { ControlClient } from "../control/control-client";
import { readPagePushWorkspace } from "./push-page";
import { ownedPushRegistrations, PUSH_CHANGE_CHANNEL, unsubscribePush, withPushLock } from "./push-registration";
import { bindingMatches, changePushData, pairIsCurrent, readPushData, samePushPair, type LocalBinding, type PushPair } from "./push-state";
import type { PushWorkspace } from "./push-workspace";

type DeleteClient = Pick<ControlClient, "notificationBinding">;

export function signalPushChange(): void {
  window.dispatchEvent(new Event(PUSH_CHANGE_CHANNEL));
  if (typeof BroadcastChannel !== "undefined") {
    try {
      const bus = new BroadcastChannel(PUSH_CHANGE_CHANNEL);
      bus.postMessage("changed");
      bus.close();
    } catch { /* 同页事件和前台重查仍可收敛。 */ }
  }
}

/** 仅删除本安装确实拥有的绑定；未知提交先查，不用新配对代补写旧取消。 */
export async function retireRemoteBinding(row: LocalBinding, client: DeleteClient, valid?: () => Promise<boolean>): Promise<boolean> {
  if (!row.confirmed && !row.pending) return true;
  if (valid && !await valid()) return false;
  const remote = await client.notificationBinding({ kind: "get" });
  const own = bindingMatches(row.confirmed, remote) || bindingMatches(row.pending, remote);
  const outstanding = !!row.pending && row.pending.pairingId === remote.pairing_id && row.pending.keyId === remote.key_id
    && row.pending.version === remote.version + 1;
  if (!own && (!outstanding || remote.binding_id !== undefined)) return !outstanding;
  if (valid && !await valid()) return false;
  // 结果未知且当前为空时推进一次版本，挡住尚未提交、仍持旧版本的 PUT。
  const result = await client.notificationBinding({ kind: "delete", pairing_id: remote.pairing_id, expected_version: remote.version, mutation_id: crypto.randomUUID() });
  return result.pairing_id === remote.pairing_id && result.version === remote.version + 1 && result.binding_id === undefined;
}

export async function prunePushMappings(workspace: PushWorkspace | null): Promise<void> {
  await changePushData(data => {
    data.bindings = data.bindings.filter(row => pairIsCurrent(workspace, row));
    data.forgotten = data.forgotten.filter(row => pairIsCurrent(workspace, row));
    data.clicks = data.clicks.filter(click => data.bindings.some(row => row.scopeId === click.scopeId));
    if (data.preference && workspace?.ownerId !== data.preference.ownerId) delete data.preference;
  });
}

/** 专库没有映射的注册才可移除；不认仅有相似前缀的别的 worker。 */
export async function prunePushRegistrations(registrations: Map<string, ServiceWorkerRegistration>): Promise<void> {
  const scopes = await readPushData(data => new Set(data.bindings.map(row => row.scopeId)));
  await Promise.allSettled([...registrations].flatMap(([id, reg]) => scopes.has(id) ? [] : [unsubscribePush(reg, true)]));
}

async function forget(deviceId: string | undefined, getClient?: (id: string) => DeleteClient | null): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const workspace = await readPagePushWorkspace(deviceId);
  const rows = await changePushData(data => {
    const removed = data.bindings.filter(row => deviceId === undefined || row.deviceId === deviceId);
    data.bindings = data.bindings.filter(row => !removed.includes(row));
    data.clicks = data.clicks.filter(click => deviceId !== undefined && click.target.device_id !== deviceId);
    if (workspace?.ownerId) {
      const ownerId = workspace.ownerId;
      for (const [id, pairedAt] of workspace.devices) {
        if (deviceId !== undefined && id !== deviceId) continue;
        const pair: PushPair = { ownerId, deviceId: id, pairedAt };
        if (!data.forgotten.some(row => samePushPair(row, pair))) data.forgotten.push(pair);
      }
    }
    if (deviceId === undefined) delete data.preference;
    return removed;
  });
  // 主库删除后客户端会关闭。在交还控制权前用旧配对代和确切版本发出条件删除，不等待网络。
  // 未决 PUT 不能猜提交版本，仍须先查询，且不能依赖已删除的主库记录。
  for (const row of rows) {
    if (!pairIsCurrent(workspace, row)) continue;
    const client = getClient?.(row.deviceId);
    if (!client) continue;
    if (row.pending) void retireRemoteBinding(row, client).catch(() => {});
    else if (row.confirmed) void client.notificationBinding({ kind: "delete", pairing_id: row.confirmed.pairingId,
      expected_version: row.confirmed.version, mutation_id: crypto.randomUUID() }).catch(() => {});
  }
  signalPushChange();
  if (!navigator.locks) return;
  void withPushLock(async () => prunePushRegistrations(await ownedPushRegistrations())).catch(() => {});
}

export function forgetDevicePush(deviceId: string, client?: ControlClient | null): Promise<void> {
  return forget(deviceId, () => client ?? null);
}

export function clearLocalPush(getClient?: (id: string) => ControlClient | null): Promise<void> {
  return forget(undefined, getClient);
}
