import type { SlotSummary } from "@pi-deck/protocol/control";
import type { DiscoveredDevice } from "../pi-deck/device-discovery";

export type StopTarget = {
  readonly deviceId: string;
  readonly endpointId: string;
  readonly runtimeInstanceId: string;
  readonly sessionId?: string;
};

export function matchesStopTarget(stop: StopTarget, target: StopTarget): boolean {
  return stop.deviceId === target.deviceId && stop.endpointId === target.endpointId
    && stop.runtimeInstanceId === target.runtimeInstanceId && (target.sessionId === undefined || stop.sessionId === target.sessionId);
}

export function isStoppedResult(slot: SlotSummary, result: SlotSummary): boolean {
  return result.state === "stopped" && result.runtime_instance_id === undefined && result.slot_id === slot.slot_id
    && result.session_id === slot.session_id && result.project_id === slot.project_id;
}

function withKnownCreation(slot: SlotSummary, previous?: SlotSummary): SlotSummary {
  if (slot.created_at !== undefined || previous?.created_at === undefined || previous.slot_id !== slot.slot_id
    || previous.session_id !== slot.session_id || previous.project_id !== slot.project_id) return slot;
  return { ...slot, created_at: previous.created_at };
}

/** 每个控制 reader 独立持有；操作句柄不会作用于替换后的 reader。 */
export class SessionStopProjection {
  private version = 0;
  private readonly pending = new Map<string, { slot: SlotSummary; token: symbol }>();
  private readonly settled = new Map<string, { version: number; slot: SlotSummary }>();
  private readonly residual = new Map<string, string>();

  get epoch(): number { return this.version; }
  get pendingSlots(): readonly SlotSummary[] { return [...this.pending.values()].map((entry) => entry.slot); }
  get residualRuntimes(): ReadonlyMap<string, string> { return new Map(this.residual); }

  begin(slot: SlotSummary): symbol | null {
    if (this.pending.has(slot.slot_id)) return null;
    const token = Symbol();
    this.pending.set(slot.slot_id, { slot, token });
    return token;
  }

  finish(slot: SlotSummary, token: symbol, result: SlotSummary | null, items: SlotSummary[], discovery: DiscoveredDevice | undefined): SlotSummary[] {
    if (this.pending.get(slot.slot_id)?.token !== token) return items;
    this.pending.delete(slot.slot_id);
    if (!result || !isStoppedResult(slot, result)) return items;
    const current = items.find((candidate) => candidate.slot_id === slot.slot_id);
    const endpoint = discovery?.endpoints.find((candidate) => candidate.endpoint_id === slot.slot_id);
    if (current && (current.session_id !== slot.session_id || current.project_id !== slot.project_id
      || current.runtime_instance_id !== undefined && current.runtime_instance_id !== slot.runtime_instance_id)
      || endpoint && endpoint.runtime_instance_id !== slot.runtime_instance_id) return items;
    if (endpoint) this.residual.set(slot.slot_id, endpoint.runtime_instance_id);
    const stopped = withKnownCreation(withKnownCreation(result, current), slot);
    this.settled.set(slot.slot_id, { version: ++this.version, slot: stopped });
    return current ? items.map((candidate) => candidate === current ? stopped : candidate) : [...items, stopped];
  }

  observeDiscovery(discovery: DiscoveredDevice): boolean {
    let changed = false;
    for (const endpoint of discovery.endpoints) {
      const pending = this.pending.get(endpoint.endpoint_id);
      if (pending && pending.slot.runtime_instance_id !== endpoint.runtime_instance_id) {
        this.pending.delete(endpoint.endpoint_id);
        changed = true;
      }
    }
    for (const [id, runtime] of this.residual) {
      if (discovery.endpoints.some((endpoint) => endpoint.endpoint_id === id && endpoint.runtime_instance_id === runtime)) continue;
      this.residual.delete(id);
      changed = true;
    }
    return changed;
  }

  mergePage(before: number, previous: SlotSummary[], page: SlotSummary[], append: boolean): SlotSummary[] {
    const known = new Map(previous.map((item) => [item.slot_id, item]));
    const slots = append ? new Map(known) : new Map<string, SlotSummary>();
    for (const slot of page) {
      const confirmed = this.settled.get(slot.slot_id);
      if (confirmed && confirmed.version > before) continue;
      this.settled.delete(slot.slot_id);
      const operation = this.pending.get(slot.slot_id)?.slot;
      if (operation && (operation.session_id !== slot.session_id || operation.project_id !== slot.project_id
        || slot.runtime_instance_id !== undefined && operation.runtime_instance_id !== slot.runtime_instance_id)) this.pending.delete(slot.slot_id);
      slots.set(slot.slot_id, withKnownCreation(withKnownCreation(slot, known.get(slot.slot_id)), operation));
    }
    // 首屏没有翻页项不代表删除；只在到达已结算槽位的新读结果时交回列表权威。
    for (const [id, confirmed] of this.settled) slots.set(id, confirmed.slot);
    return [...slots.values()];
  }
}
