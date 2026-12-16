import {
  historyCheckpointSchema, MAX_CONTROL_PAGE_ITEMS, sessionHistoryVerificationSchema,
  type HistoryCheckpoint, type SlotSummary,
} from "@pi-deck/protocol/control";
import type { ControlClient } from "../control/control-client";

export type HistoryCacheClient = Pick<ControlClient, "listSlotsById" | "verifySessionHistory">;
export type HistoryCacheTarget = { id: string; deviceId: string; endpointId: string; sessionId: string };
export type HistoryCacheProbe = ((checkpoint: HistoryCheckpoint, signal?: AbortSignal) => Promise<(() => boolean) | null>)
  & { readonly slot: SlotSummary };
type GetClient = (deviceId: string) => HistoryCacheClient | null;
type Screened = { target: HistoryCacheTarget; slot: SlotSummary; client: HistoryCacheClient; connected: () => boolean };

function readable(target: HistoryCacheTarget, slot: SlotSummary): boolean {
  return slot.slot_id === target.endpointId && slot.session_id === target.sessionId
    && slot.runtime_instance_id === undefined
    && (slot.state === "stopped" || slot.state === "crashed" || slot.state === "failed");
}

function sameClient(getClient: GetClient, deviceId: string, client: HistoryCacheClient): boolean {
  try { return getClient(deviceId) === client; }
  catch { return false; }
}

function probeFor({ target, slot, client, connected }: Screened): HistoryCacheProbe {
  const verify = async (checkpoint: HistoryCheckpoint, signal?: AbortSignal) => {
    try {
      const parsed = historyCheckpointSchema.safeParse(checkpoint);
      if (!parsed.success || parsed.data.event_seq <= 0 || signal?.aborted || !connected() || !readable(target, slot)) return null;
      const bound = parsed.data;
      const startedWall = Date.now();
      const startedMonotonic = performance.now();
      const response = await client.verifySessionHistory(target.endpointId, target.sessionId, bound, undefined, signal);
      const receivedWall = Date.now();
      const receivedMonotonic = performance.now();
      const parsedReceipt = sessionHistoryVerificationSchema.safeParse(response);
      if (!parsedReceipt.success || receivedWall < startedWall || receivedMonotonic < startedMonotonic) return null;
      const receipt = parsedReceipt.data;
      // 客户端已经扣除 RTT；这里只消费回包后的剩余有效期，不再重复扣减。
      const current = (): boolean => {
        try {
          const wallElapsed = Date.now() - receivedWall;
          const monotonicElapsed = performance.now() - receivedMonotonic;
          // 双时钟取较大值，覆盖休眠期间单调时钟停走；回退或异常时钟一律关闭。
          return !signal?.aborted && connected() && readable(target, slot)
            && checkpoint.event_seq === bound.event_seq && checkpoint.event_id === bound.event_id
            && receipt.slot_id === target.endpointId && receipt.session_id === target.sessionId
            && receipt.head_seq >= bound.event_seq
            && Number.isFinite(wallElapsed) && Number.isFinite(monotonicElapsed)
            && wallElapsed >= 0 && monotonicElapsed >= 0
            && Math.max(wallElapsed, monotonicElapsed) < receipt.valid_for_ms;
        } catch { return false; }
      };
      return current() ? current : null;
    } catch { return null; }
  };
  return Object.assign(verify, { slot });
}

/** 仅返回网络侧初筛与无正文核验入口；本地保护、额度和删除仍由调用方决定。 */
export async function historyCacheProbes(targets: readonly HistoryCacheTarget[], getClient: GetClient): Promise<Map<string, HistoryCacheProbe>> {
  const identities = new Map<string, number>();
  for (const target of targets) identities.set(target.id, (identities.get(target.id) ?? 0) + 1);
  const devices = new Map<string, HistoryCacheTarget[]>();
  for (const target of targets) {
    if (identities.get(target.id) !== 1) continue;
    const group = devices.get(target.deviceId) ?? [];
    group.push({ ...target });
    devices.set(target.deviceId, group);
  }
  const screened: Screened[] = [];
  for (const [deviceId, group] of devices) {
    let client: HistoryCacheClient | null;
    try { client = getClient(deviceId); }
    catch { continue; }
    if (!client) continue;
    const activeClient = client;
    const connected = () => sameClient(getClient, deviceId, activeClient);
    const slotIds = [...new Set(group.map(target => target.endpointId))];
    for (let index = 0; index < slotIds.length; index += MAX_CONTROL_PAGE_ITEMS) {
      if (!connected()) break;
      const requested = slotIds.slice(index, index + MAX_CONTROL_PAGE_ITEMS);
      try {
        const page = await client.listSlotsById(requested);
        if (!connected()) break;
        const rows = new Map<string, SlotSummary>();
        const duplicates = new Set<string>();
        for (const slot of page.items) {
          if (!requested.includes(slot.slot_id)) continue;
          if (rows.has(slot.slot_id)) duplicates.add(slot.slot_id);
          rows.set(slot.slot_id, slot);
        }
        for (const target of group) {
          const slot = rows.get(target.endpointId);
          if (!slot || duplicates.has(target.endpointId) || !readable(target, slot)) continue;
          screened.push({ target, slot, client, connected });
        }
      } catch {
        // 一批失败只跳过该批；其他电脑或独立目标仍可取得自己的证明。
      }
    }
  }
  const probes = new Map<string, HistoryCacheProbe>();
  for (const candidate of screened) {
    if (!candidate.connected() || !readable(candidate.target, candidate.slot)) continue;
    probes.set(candidate.target.id, probeFor(candidate));
  }
  return probes;
}
