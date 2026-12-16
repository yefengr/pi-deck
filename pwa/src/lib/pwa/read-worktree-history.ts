import { MAX_CONTROL_PAGE_ITEMS, type HistoryCheckpoint, type SessionHistoryPage } from "@pi-deck/protocol/control";
import type { TimelineEvent } from "@pi-deck/protocol/session";
import { ControlResponseError, type ControlClient } from "../control/control-client";
import { ControlHistoryReader, type HistoryQuery } from "./control-history-reader";
import type { PwaTimelineSessionRecord } from "./db";
import { HistoryBudgetExceeded, HistoryReadBudget } from "./history-read-budget";
import { commitManagedHistory, inspectManagedHistory, type ManagedHistoryStamp } from "./managed-history-cache";
import type { ReadingPosition } from "./session-position-store";
import { joinReading, readingWindowEnd } from "./timeline-reading";
import { loadTimeline, readAttachments, type TimelineScope } from "./timeline-store";
import type { UnifiedSession } from "./unified-sessions";

export type ManagedHistoryView = {
  budget: HistoryReadBudget;
  source: ManagedHistorySource;
  record: PwaTimelineSessionRecord;
  latest: TimelineEvent[];
  anchor?: TimelineEvent[];
  /** 仅首个回执能证明接管前的本地历史；后续页核验的已是新缓存。 */
  verifiedTail?: HistoryCheckpoint;
  related: Map<string, TimelineEvent>;
};

type Direction = "earlier" | "later";
type Boundary = { direction: Direction; edge: number; cursor: string };
type Loaded = { page: SessionHistoryPage; record: PwaTimelineSessionRecord; verifiedTail?: HistoryCheckpoint };
const stale = () => new Error("history_stale");
// 最新段和锚点段各有两个边界，同时保留刚取到的相邻页，防止向下续读挤掉上翻游标。
const MAX_SAVED_BOUNDARIES = 6;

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
  private boundaries: Boundary[] = [];
  private unconfirmed?: SessionHistoryPage;
  private witness?: Loaded;
  private opening?: Loaded;
  private exactAnchor?: Loaded;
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
    this.boundaries = [];
    this.unconfirmed = this.witness = this.opening = this.exactAnchor = undefined;
  }

  private async load(query: HistoryQuery, budget: HistoryReadBudget, edge?: { seq: number; direction: Direction }): Promise<Loaded> {
    this.check();
    const stamp = this.stamp;
    if (!stamp) throw stale();
    let requested = stamp;
    let page = this.unconfirmed ?? await this.reader.readPage({ ...query, ...(stamp.checkpoint && { checkpoint: stamp.checkpoint }) }, budget);
    this.check();
    const { slot_id, session_id, snapshot_id, head_seq, leaf_id, start_seq, end_seq } = page;
    if (slot_id !== this.scope.endpointId || session_id !== this.scope.sessionId) throw stale();
    const prior = this.snapshot;
    // 除了明确按邻接序号重新定位，正在准备的锚点和末段不能跨快照拼接。
    if ((query.cursor || prior && !edge) && prior?.snapshot_id !== snapshot_id) throw stale();
    if (!query.cursor && end_seq !== Math.min(query.anchor_seq ?? head_seq, head_seq)) throw stale();
    // 回退到空历史后不再有检查点，同一空快照的再次读取也没有回执。
    if (prior && (prior.head_seq !== head_seq || prior.leaf_id !== leaf_id || (head_seq > 0 && page.checkpoint_match !== true))) throw stale();
    if (edge && (edge.direction === "earlier" ? end_seq !== edge.seq - 1 : !(start_seq <= edge.seq + 1 && end_seq >= edge.seq + 1))) throw stale();
    if (query.cursor && edge?.direction === "later" && start_seq !== edge.seq + 1) throw stale();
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
    if (snapshot_id !== prior?.snapshot_id) this.boundaries = [];
    this.snapshot = { snapshot_id, head_seq, leaf_id };
    if (page.earlier_cursor) this.boundaries.push({ direction: "earlier", edge: start_seq, cursor: page.earlier_cursor });
    if (page.later_cursor) this.boundaries.push({ direction: "later", edge: end_seq, cursor: page.later_cursor });
    this.boundaries = this.boundaries.slice(-MAX_SAVED_BOUNDARIES);
    return { page, record, verifiedTail: page.checkpoint_match ? stamp.highest : undefined };
  }

  /** 只准备锚点与末段，二者之间的正文由用户继续阅读时再取。 */
  async open(position?: ReadingPosition, budget = new HistoryReadBudget()): Promise<ManagedHistoryView> {
    try {
      return await this.prepare(position, budget);
    } catch (error) {
      // 超时后允许沿用已核实的锚点和未完成分片；其他失败重试时重新核实本地检查点。
      if (!(error instanceof HistoryBudgetExceeded)) {
        this.stamp = this.snapshot = this.unconfirmed = this.witness = this.opening = this.exactAnchor = undefined;
        this.boundaries = [];
      }
      throw error;
    }
  }

  private async prepare(position: ReadingPosition | undefined, budget: HistoryReadBudget): Promise<ManagedHistoryView> {
    this.check();
    const stamp = this.stamp ??= await budget.run(() => inspectManagedHistory(this.scope));
    this.check();
    if (!stamp.usable) throw stale();
    // 上次在核验中途退出时，先定位到本地最高点，一页同时核对待核点与尾段。
    if (stamp.splitCheckpoint && stamp.highest) this.witness = await this.load({ anchor_seq: stamp.highest.event_seq }, budget);
    const witness = this.witness;
    const mark = position && !position.following ? position.anchorEvent : undefined;
    const target = mark && readingWindowEnd(mark.eventSeq);
    const window = this.opening ??= witness && witness.page.end_seq === Math.min(target ?? Infinity, witness.page.head_seq)
      ? witness : await this.load(target ? { anchor_seq: target } : {}, budget);
    // 字节上限可能把锚点挤出窗口。只在确实缺失时按原序号再定位，共用本轮预算。
    const first = mark && window.page.start_seq > mark.eventSeq
      ? this.exactAnchor ??= await this.load({ anchor_seq: mark.eventSeq }, budget) : window;
    const end = window.page.end_seq === window.page.head_seq ? window
      : witness && witness.page.end_seq === witness.page.head_seq ? witness : await this.load({}, budget);
    const anchored = mark && first.page.events.some(event => event.event_seq === mark.eventSeq && event.event_id === mark.eventId);
    const anchor = anchored && first !== end ? first.page.events : undefined;
    const joined = anchor && joinReading(anchor, end.page.events);
    if (joined === null) throw stale();
    const related = new Map<string, TimelineEvent>();
    await budget.run(() => readAttachments(this.scope, [...(anchor ?? []), ...end.page.events], related));
    this.check();
    this.witness = this.opening = this.exactAnchor = undefined;
    return { source: this, budget, record: end === window || end === witness ? first.record : end.record, related, latest: joined?.length ? joined : end.page.events,
      anchor: joined?.length ? undefined : anchor, verifiedTail: (witness ?? window).verifiedTail };
  }

  /** 优先使用相邻且连续的已核实缓存；缺口只从当前边界接一页，不跨缺口拼接。 */
  async adjacent(edge: TimelineEvent, direction: Direction, related: Map<string, TimelineEvent>, stop?: number, budget = new HistoryReadBudget()): Promise<TimelineEvent[]> {
    this.check();
    const seq = edge.event_seq;
    const earlier = direction === "earlier";
    if (!seq || !this.snapshot || !this.stamp) throw stale();
    if (earlier ? seq <= 1 : seq >= (stop ?? this.snapshot.head_seq)) return [];
    const rows = await budget.run(() => loadTimeline(this.scope, undefined, {
      ...(earlier ? { end: seq } : { start: seq, end: stop, forward: true }), limit: Math.min(MAX_CONTROL_PAGE_ITEMS + 1, budget.remainingEvents),
    }));
    this.check();
    budget.consumeEvents(rows.length);
    if (earlier) rows.reverse();
    if (rows[0]?.event_seq !== seq || rows[0]?.event_id !== edge.event_id) throw stale();
    const adjacent: TimelineEvent[] = [];
    for (const event of rows.slice(1)) {
      if (event.event_seq !== seq + (earlier ? -1 : 1) * (adjacent.length + 1)) break;
      adjacent.push(event);
    }
    if (adjacent.length) {
      const local = await budget.run(() => inspectManagedHistory(this.scope));
      this.check();
      if (!local.usable || local.revision !== this.stamp.revision) throw stale();
      if (earlier) adjacent.reverse();
    } else {
      const cursor = this.boundaries.findLast(item => item.direction === direction && item.edge === seq)?.cursor;
      const fallback = { anchor_seq: earlier ? seq - 1 : seq + 1 };
      let loaded: Loaded;
      try {
        loaded = await this.load(cursor ? { cursor } : fallback, budget, { seq, direction });
      } catch (error) {
        if (!cursor || !(error instanceof ControlResponseError) || error.code !== "invalid_cursor") throw error;
        this.boundaries = [];
        loaded = await this.load(fallback, budget, { seq, direction });
      }
      adjacent.push(...loaded.page.events.filter(event => earlier || (event.event_seq! > seq && event.event_seq! <= (stop ?? Infinity))));
    }
    if (!adjacent.length) throw stale();
    await budget.run(() => readAttachments(this.scope, adjacent, related));
    this.check();
    return adjacent;
  }
}
