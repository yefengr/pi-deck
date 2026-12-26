import { controlErrorCodeSchema, MAX_CONTROL_PAGE_ITEMS, type SlotPage, type SlotSummary } from "@pi-deck/protocol/control";
import { ControlClientError, ControlResponseError } from "../control/control-client";
import type { DiscoveredDevice } from "../pi-deck/device-discovery";
import { workspaceSessionKey } from "./active-selection-keys";
import { compareSessions } from "./unified-sessions";
import type { UnifiedSessionReadError } from "./use-unified-sessions";

export function readError(reason: unknown): UnifiedSessionReadError {
  if (reason instanceof ControlResponseError) return controlErrorCodeSchema.safeParse(reason.code).data ?? "unknown";
  return reason instanceof ControlClientError ? "transport" : "local";
}

export type SlotProgress = {
  pages: Map<string, number>;
  count: number;
  cursors: Set<string>;
  cursor?: string;
  boundary?: SlotSummary;
  pinsComplete: boolean;
  recovered: boolean;
};

export function emptyProgress(recovered = false): SlotProgress {
  return { count: 0, pages: new Map(), cursors: new Set(), pinsComplete: false, recovered };
}

function order(slot: SlotSummary) {
  return { key: workspaceSessionKey("", slot.slot_id, slot.session_id), endpointId: slot.slot_id,
    pinnedAt: slot.pinned_at, createdAt: slot.created_at };
}

/** 只看正常页原值。时间缺失的普通项能证明置顶段结束，不能证明未读项都排在它之后。 */
function advance(progress: SlotProgress, { items, next_cursor: next }: SlotPage): void {
  if (next !== undefined && (!items.length || progress.cursors.has(next))) {
    throw new ControlResponseError("invalid_cursor", "slot cursor did not advance");
  }
  progress.count++;
  for (const slot of items) {
    if (slot.pinned_at !== undefined && progress.pinsComplete) throw new ControlResponseError("invalid_cursor", "pin after regular slot");
    if (slot.pinned_at === undefined) progress.pinsComplete = true;
    if (slot.created_at !== undefined || slot.pinned_at !== undefined) {
      if (progress.boundary && compareSessions(order(progress.boundary), order(slot)) > 0) {
        throw new ControlResponseError("invalid_cursor", "slot order changed");
      }
      progress.boundary = slot;
    }
    progress.pages.set(slot.slot_id, progress.count);
  }
  if (next === undefined) progress.pinsComplete = true;
  else progress.cursors.add(next);
  progress.cursor = next;
}

type ReadRange = {
  previous?: SlotProgress;
  read: (cursor?: string) => Promise<SlotPage>;
  depth: () => number;
  current: () => boolean;
  onRestart: () => void;
  onPage: (items: SlotSummary[]) => void;
};

/** 同代刷新只预读上次贡献的深度。游标失效后的新轮只取首页，把后续覆盖判断交还全局调度。 */
export async function readSlotRange({ previous, read, depth, current, onRestart, onPage }: ReadRange) {
  let append = previous !== undefined;
  let progress = previous ? { ...previous, pages: new Map(previous.pages), cursors: new Set(previous.cursors) } : emptyProgress();
  const items = new Map<string, SlotSummary>();
  while (current()) {
    let page: SlotPage;
    try {
      page = await read(progress.cursor);
      if (!current()) return;
      advance(progress, page);
    } catch (reason) {
      const error = readError(reason);
      // 写入确认会让旧页失效，但同一 reader 的明确撤权仍须立即生效。
      if (error === "unauthorized") throw reason;
      if (!current()) return;
      if (error === "invalid_cursor" && !progress.recovered) {
        progress = emptyProgress(true);
        items.clear();
        append = false;
        onRestart();
        continue;
      }
      if (append || progress.count === 0 || error === "invalid_cursor") throw reason;
      return { items, progress, append, error };
    }
    for (const slot of page.items) items.set(slot.slot_id, slot);
    if (append || progress.recovered || progress.cursor === undefined || progress.count >= depth()) {
      return { items, progress, append, error: null };
    }
    onPage(page.items);
  }
}

export function withKnownCreation(slot: SlotSummary, known: Map<string, number>): SlotSummary {
  const key = `${slot.slot_id}\0${slot.session_id}\0${slot.project_id}`;
  if (slot.created_at !== undefined) known.set(key, slot.created_at);
  const time = known.get(key);
  return slot.created_at === undefined && time !== undefined ? { ...slot, created_at: time } : slot;
}

const LIVE_SLOT_STATES: ReadonlySet<SlotSummary["state"]> = new Set(["starting", "ready", "running", "stopping"]);

type SupplementSource = {
  discovery: () => DiscoveredDevice | undefined;
  lookup: (ids: string[]) => Promise<SlotPage | undefined>;
  selectedKey?: string;
  selectedLookup?: symbol;
};

/** 实例退出后可能不再出现在发现清单中。仅为当前目标查询，不从缓存推断恢复资格。 */
export async function readSelectedSlot(reader: SupplementSource, listed: ReadonlyMap<string, SlotSummary>) {
  const [, slotId, sessionId] = reader.selectedKey?.split("\0") ?? [];
  if (!slotId || !sessionId || listed.has(slotId) || reader.discovery()?.endpoints.some(e => e.endpoint_id === slotId)) return;
  const lookup = Symbol();
  reader.selectedLookup = lookup;
  const page = await reader.lookup([slotId]);
  if (reader.selectedLookup !== lookup) return;
  return page?.items.find(item => item.slot_id === slotId && item.session_id === sessionId);
}

function liveEndpointRuntimes(reader: SupplementSource): Map<string, string> {
  return new Map(reader.discovery()?.endpoints.map(({ endpoint_id, runtime_instance_id }) => [endpoint_id, runtime_instance_id]));
}

/** 同一目标在本轮只补查一次。活跃实例必须匹配运行代，其他待核置顶仅在置顶段不完整时查证。 */
export async function supplementFirst(
  reader: SupplementSource, items: Map<string, SlotSummary>, progress: SlotProgress,
  pinTargets: ReadonlySet<string>, current: () => boolean,
) {
  const selected = reader.selectedKey?.split("\0")[1];
  if (progress.cursor !== undefined && (progress.pinsComplete || !selected || !pinTargets.has(selected))) {
    const slot = await readSelectedSlot(reader, items);
    if (slot && current()) items.set(slot.slot_id, slot);
  }
  const active = liveEndpointRuntimes(reader);
  const missing: [string, string | undefined][] = [...active].filter(([id, runtime]) => {
    const slot = items.get(id);
    return !slot || !LIVE_SLOT_STATES.has(slot.state) || slot.runtime_instance_id !== runtime;
  });
  if (!progress.pinsComplete) {
    for (const id of pinTargets) if (!items.has(id) && !active.has(id)) missing.push([id, undefined]);
  }
  const found = new Map<string, SlotSummary>();
  const absent = new Set<string>();
  for (let i = 0; i < missing.length; i += MAX_CONTROL_PAGE_ITEMS) {
    if (!current()) return absent;
    const latest = liveEndpointRuntimes(reader);
    const batch = missing.slice(i, i + MAX_CONTROL_PAGE_ITEMS).filter(([id, runtime]) => latest.get(id) === runtime);
    if (!batch.length) continue;
    const requested = new Map(batch);
    const page = await reader.lookup([...requested.keys()]);
    if (!page || !current()) break;
    for (const slot of page.items) {
      if (!requested.has(slot.slot_id)) continue;
      const runtime = requested.get(slot.slot_id);
      if (runtime === undefined || (runtime === slot.runtime_instance_id && LIVE_SLOT_STATES.has(slot.state))) found.set(slot.slot_id, slot);
      requested.delete(slot.slot_id);
    }
    if (page.next_cursor === undefined) for (const id of requested.keys()) if (pinTargets.has(id)) absent.add(id);
  }
  const latest = liveEndpointRuntimes(reader);
  for (const [id, slot] of found) if (latest.get(id) === active.get(id)) items.set(id, slot);
  return absent;
}
