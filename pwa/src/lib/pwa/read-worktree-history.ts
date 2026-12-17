import { MAX_CONTROL_PAGE_ITEMS, type HistoryCheckpoint, type SessionHistoryPage } from "@pi-deck/protocol/control";
import type { TimelineEvent } from "@pi-deck/protocol/session";
import { ControlResponseError, type ControlClient } from "../control/control-client";
import { ControlHistoryReader, type HistoryQuery } from "./control-history-reader";
import type { PwaTimelineSessionRecord } from "./db";
import { HistoryBudgetExceeded, HistoryReadBudget } from "./history-read-budget";
import { commitManagedHistory, inspectManagedHistory, type ManagedHistoryStamp } from "./managed-history-cache";
import { loadTimeline, readAttachments, type TimelineScope } from "./timeline-store";
import type { UnifiedSession } from "./unified-sessions";

export type ManagedHistoryView = {
  budget: HistoryReadBudget;
  source: ManagedHistorySource;
  record: PwaTimelineSessionRecord;
  latest: TimelineEvent[];
  /** 仅首个回执能证明接管前的本地历史；后续页核验的已是新缓存。 */
  verifiedTail?: HistoryCheckpoint;
  related: Map<string, TimelineEvent>;
};

type Boundary = { edge: number; cursor: string };
type Loaded = { page: SessionHistoryPage; record: PwaTimelineSessionRecord; verifiedTail?: HistoryCheckpoint };
const stale = () => new Error("history_stale");

export function readableSlot(row?: UnifiedSession | null) {
  const slot = row?.slot;
  if (!slot || row.liveness !== "stopped" || row.stopPending || slot.runtime_instance_id
      || slot.slot_id !== row.slotId || slot.session_id !== row.sessionId
      || !["stopped", "crashed", "failed"].includes(slot.state)) return undefined;
  return slot;
}

/** 一次选择只有一个读取器；续片、检查点和页边界不跨选择、控制连接或快照复用。 */
export class ManagedHistorySource {
  private readonly reader: ControlHistoryReader;
  private readonly scope: TimelineScope;
  private stamp?: ManagedHistoryStamp;
  private snapshot?: Pick<SessionHistoryPage, "snapshot_id" | "leaf_id" | "head_seq">;
  private boundary?: Boundary;
  private unconfirmed?: SessionHistoryPage;
  private witness?: Loaded;
  private opening?: Loaded;
  private closed = false;

  constructor(client: ControlClient, row: UnifiedSession, private readonly current: () => boolean) {
    const slot = readableSlot(row);
    if (!slot) throw stale();
    this.scope = { deviceId: row.deviceId, endpointId: slot.slot_id, sessionId: slot.session_id, leafId: null };
    this.reader = new ControlHistoryReader((query, signal) => {
      this.check();
      return client.readSessionHistory(slot.slot_id, slot.session_id, query, signal);
    });
  }

  get active() { return !this.closed && this.current(); }
  private check() { if (!this.active) throw stale(); }

  dispose() {
    this.closed = true;
    this.reader.dispose();
    this.boundary = undefined;
    this.unconfirmed = this.witness = this.opening = undefined;
  }

  private async load(query: HistoryQuery, budget: HistoryReadBudget, edge?: number): Promise<Loaded> {
    this.check();
    const stamp = this.stamp;
    if (!stamp) throw stale();
    let requested = stamp;
    let page = this.unconfirmed ?? await this.reader.readPage({ ...query, ...(stamp.checkpoint && { checkpoint: stamp.checkpoint }) }, budget);
    this.check();
    const { slot_id, session_id, snapshot_id, head_seq, leaf_id, start_seq, end_seq } = page;
    if (slot_id !== this.scope.endpointId || session_id !== this.scope.sessionId) throw stale();
    const prior = this.snapshot;
    // 除了明确按邻接序号重新定位，核验页与最新页不能跨快照拼接。
    if ((query.cursor || prior && !edge) && prior?.snapshot_id !== snapshot_id) throw stale();
    if (!query.cursor && end_seq !== Math.min(query.anchor_seq ?? head_seq, head_seq)) throw stale();
    // 回退到空历史后不再有检查点，同一空快照的再次读取也没有回执。
    if (prior && (prior.head_seq !== head_seq || prior.leaf_id !== leaf_id || (head_seq > 0 && page.checkpoint_match !== true))) throw stale();
    if (edge !== undefined && end_seq !== edge - 1) throw stale();
    const highest = stamp.highest;
    if (stamp.splitCheckpoint && highest && page.checkpoint_match
      && (end_seq !== highest.event_seq || page.events.at(-1)?.event_id !== highest.event_id)) {
      // 待核点之后可能发生过回退或换支。不能只因页内少了最高点就删缓存，再向同一快照索取错配回执。
      this.unconfirmed = page;
      const confirmation = await this.reader.readPage({ ...query, checkpoint: highest }, budget);
      this.check();
      if (confirmation.checkpoint_match !== false || confirmation.slot_id !== slot_id || confirmation.session_id !== session_id
        || confirmation.snapshot_id !== snapshot_id || confirmation.head_seq !== head_seq || confirmation.leaf_id !== leaf_id
        || confirmation.start_seq !== start_seq || confirmation.end_seq !== end_seq
        || confirmation.events.some((event, index) => event.event_id !== page.events[index]?.event_id)) throw stale();
      this.unconfirmed = undefined;
      requested = { ...stamp, checkpoint: highest };
      page = confirmation;
    }
    const { record, stamp: next } = await budget.run(signal => commitManagedHistory(this.scope, requested, page, () => this.active && !signal.aborted));
    this.check();
    this.stamp = next;
    this.snapshot = { snapshot_id, head_seq, leaf_id };
    this.boundary = page.earlier_cursor ? { edge: start_seq, cursor: page.earlier_cursor } : undefined;
    return { page, record, verifiedTail: page.checkpoint_match ? stamp.highest : undefined };
  }

  /** 从最新页开始；独立核验页只用于确认缓存，不形成第二段正文。 */
  async open(budget = new HistoryReadBudget()): Promise<ManagedHistoryView> {
    try {
      return await this.prepare(budget);
    } catch (error) {
      // 额度耗尽后沿用已核实页和未完成分片；连接层的其他恢复仍重新核实检查点。
      if (!(error instanceof HistoryBudgetExceeded)) {
        this.stamp = this.snapshot = this.unconfirmed = this.witness = this.opening = undefined;
        this.boundary = undefined;
      }
      throw error;
    }
  }

  private async prepare(budget: HistoryReadBudget): Promise<ManagedHistoryView> {
    this.check();
    const stamp = this.stamp ??= await budget.run(() => inspectManagedHistory(this.scope));
    this.check();
    if (!stamp.usable) throw stale();
    // 上次在核验中途退出时，先定位到本地最高点，一页同时核对待核点与尾段。
    if (stamp.splitCheckpoint && stamp.highest) this.witness ??= await this.load({ anchor_seq: stamp.highest.event_seq }, budget);
    const witness = this.witness;
    const latest = this.opening ??= witness && witness.page.end_seq === witness.page.head_seq
      ? witness : await this.load({}, budget);
    const related = new Map<string, TimelineEvent>();
    await budget.run(() => readAttachments(this.scope, latest.page.events, related));
    this.check();
    this.witness = this.opening = undefined;
    return { source: this, budget, record: latest.record, related, latest: latest.page.events,
      verifiedTail: (witness ?? latest).verifiedTail };
  }

  /** 优先使用相邻且连续的已核实缓存；缺口只从当前边界接一页，不跨缺口拼接。 */
  async adjacent(edge: TimelineEvent, related: Map<string, TimelineEvent>, budget = new HistoryReadBudget()): Promise<TimelineEvent[]> {
    this.check();
    const seq = edge.event_seq;
    if (!seq || !this.snapshot || !this.stamp) throw stale();
    if (seq <= 1) return [];
    if (budget.exhausted) throw new HistoryBudgetExceeded();
    const rows = await budget.run(() => loadTimeline(this.scope, undefined, {
      end: seq, limit: Math.min(MAX_CONTROL_PAGE_ITEMS + 1, budget.remainingEvents),
    }));
    this.check();
    budget.consumeEvents(rows.length);
    rows.reverse();
    if (rows[0]?.event_seq !== seq || rows[0]?.event_id !== edge.event_id) throw stale();
    const adjacent: TimelineEvent[] = [];
    for (const event of rows.slice(1)) {
      if (event.event_seq !== seq - adjacent.length - 1) break;
      adjacent.push(event);
    }
    if (adjacent.length) {
      const local = await budget.run(() => inspectManagedHistory(this.scope));
      this.check();
      if (!local.usable || local.revision !== this.stamp.revision) throw stale();
      adjacent.reverse();
    } else {
      const cursor = this.boundary?.edge === seq ? this.boundary.cursor : undefined;
      const fallback = { anchor_seq: seq - 1 };
      let loaded: Loaded;
      try {
        loaded = await this.load(cursor ? { cursor } : fallback, budget, seq);
      } catch (error) {
        if (!cursor || !(error instanceof ControlResponseError) || error.code !== "invalid_cursor") throw error;
        this.boundary = undefined;
        loaded = await this.load(fallback, budget, seq);
      }
      adjacent.push(...loaded.page.events);
    }
    if (!adjacent.length) throw stale();
    await budget.run(() => readAttachments(this.scope, adjacent, related));
    this.check();
    return adjacent;
  }
}
