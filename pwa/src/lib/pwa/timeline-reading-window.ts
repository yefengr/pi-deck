import type { TimelineEvent } from "../pi-deck/protocol-v2/schema";
import { positionKey, SessionPositionStore } from "./session-position-store";
import { HistoryBudgetExceeded, HistoryReadBudget } from "./history-read-budget";
import type { TimelineHistoryLoader } from "./timeline-history-loader";
import type { ManagedHistorySource, ManagedHistoryView } from "./read-worktree-history";
import { bookmark, cachedWindow, contiguousWindow, eventItems, joinReading, locateReading, missedGroups, orderedEvents } from "./timeline-reading";
import { TIMELINE_RECENT_LIMIT } from "./timeline-reconnect";
import type { TimelinePreviewTarget, TimelineRuntime, TimelineRuntimeChange, TimelineScope, TimelineViewItem } from "./timeline-runtime";
import { loadTimeline, readAttachments } from "./timeline-store";
import type { TimelineViewport } from "./use-timeline-viewport";

export type ReadingSlice = { items: TimelineViewItem[]; related?: TimelineViewItem[]; earlier: boolean; busy?: "earlier" | "later"; failed?: "earlier" | "later" };
type Connection = { loader: TimelineHistoryLoader; head: number; mismatch: () => void; apply: (change: TimelineRuntimeChange) => void; save: (events: TimelineEvent[]) => Promise<void> };
type Target = TimelinePreviewTarget & { runtimeInstanceId?: string };
type Reader = Pick<TimelineViewport, "captureSessionPosition" | "restoreSessionPosition" | "setReadingGap" | "unreadGroups" | "receiveRealtimeOutput" | "whenScrollIdle" | "prepareHistoryPrepend" | "followingNow" | "reset" | "showLatest">;

// 缓存缺失可以继续找权威页；超时不能当作锚点已失效，否则下次保存会覆盖原位置。
function anchorCacheMiss(error: unknown): TimelineEvent[] {
  if (error instanceof HistoryBudgetExceeded) throw error;
  return [];
}

/** 实时端仍是唯一接收者。仅在锚点与实时窗口不能连齐时保留额外的只读展示片段。 */
export class TimelineReadingWindow {
  readonly positions = new SessionPositionStore();
  private target?: Target;
  private slice?: TimelineEvent[];
  private connection?: Connection;
  private adoptLocal?: (events: TimelineEvent[]) => void;
  private managed?: ManagedHistorySource;
  private cancelIdle?: () => void;
  private task?: AbortController;
  private uncertain = false;
  private initialized = false;
  private restoring = false;
  private previewVisible = false;
  private localStart?: number;
  private related?: Map<string, TimelineEvent>;

  constructor(private runtime: TimelineRuntime, private viewport: Reader,
    private display: (slice: ReadingSlice | null) => void, private setUncertain: (value: boolean) => void) {}

  private events() { return this.slice ?? orderedEvents(this.runtime.formalEvents()); }
  private capture(events = this.events()) {
    const position = this.viewport.captureSessionPosition();
    if (!position) return null;
    return bookmark(position, events, this.target?.runtimeInstanceId, this.viewport.unreadGroups(), this.uncertain || !!this.slice);
  }

  remember = () => {
    if (!this.target || this.restoring || this.runtime.replacing || !this.initialized) return;
    const saved = this.capture();
    if (saved) this.positions.set(positionKey(this.target), saved);
  };

  removeDevice = (id: string) => {
    if (this.target?.deviceId === id) this.leave();
    this.positions.removeDevice(id);
  };

  disconnect() {
    this.cancelPage();
    this.connection = undefined;
    // 重连被再次打断时，运行时回滚到原正文；该正文仍能保存位置、切回本地最新段。
    if (this.initialized) this.restoring = false;
    if (this.slice) this.publish(this.slice);
  }

  private cancelPage() {
    this.task?.abort();
    this.task = undefined;
    this.cancelIdle?.();
    this.cancelIdle = undefined;
  }

  leave(invalidate = false) {
    if (invalidate && this.target) this.positions.set(positionKey(this.target), null);
    this.target = undefined;
    this.adoptLocal = undefined;
    this.managed = undefined;
    this.localStart = undefined;
    this.related = undefined;
    this.initialized = this.restoring = this.previewVisible = false;
    this.connection = undefined;
    this.dropSlice();
    this.viewport.restoreSessionPosition(null);
  }

  followed = () => {
    if (this.uncertain && !this.slice && this.viewport.followingNow()) this.setUncertain(this.uncertain = false);
  };

  private resetPosition() {
    this.dropSlice();
    this.viewport.restoreSessionPosition(null);
    this.viewport.reset();
  }

  private dropSlice() {
    this.cancelPage();
    this.slice = undefined;
    this.display(null);
    this.viewport.setReadingGap(false);
    this.setUncertain(this.uncertain = false);
  }

  private publish(events: TimelineEvent[], state?: Partial<ReadingSlice>) {
    this.slice = events;
    this.viewport.setReadingGap(true);
    const related = this.related ? eventItems([...this.related.values()]) : undefined;
    this.display({ items: eventItems(events), related, earlier: events[0]!.event_seq! > (this.localStart ?? 1), ...state });
  }

  async preview(target: Target, current: () => boolean, budget: HistoryReadBudget): Promise<TimelineRuntimeChange | null> {
    const saved = this.positions.get(positionKey(target));
    if (target.runtimeInstanceId && saved?.runtime && saved.runtime !== target.runtimeInstanceId) return null;
    const events = await cachedWindow(target, saved, true, undefined, budget).catch(() => []);
    if (!current() || !events.length) return null;
    const position = saved && !saved.following ? locateReading(saved, events) : null;
    if (saved && !saved.following && !position) return null;
    const change = this.runtime.showPreview(target, events);
    if (!change) return null;
    this.target = target;
    this.restoring = this.previewVisible = true;
    if (position) {
      this.viewport.restoreSessionPosition(position);
      this.viewport.setReadingGap(true);
    }
    return change;
  }

  /** 在 prepareLive 可能撤下旧窗口之前留住回看段。已显示过的锚点不再定位第二次。 */
  begin(scope: TimelineScope, invalidated: boolean) {
    const same = this.target && positionKey(this.target) === positionKey(scope);
    if (!same || invalidated) {
      this.leave();
      this.viewport.reset();
    }
    const visible = !!same && !invalidated && (this.initialized || this.previewVisible || !!this.slice);
    const events = visible ? this.events() : [];
    const saved = invalidated ? undefined : visible && !this.restoring ? this.capture(events) ?? undefined : this.positions.get(positionKey(scope));
    this.target = scope;
    this.restoring = true;
    return { visible, saved, events };
  }

  async prepare(connection: Connection, pending: ReturnType<TimelineReadingWindow["begin"]>, stale: boolean, budget: HistoryReadBudget) {
    this.connection = connection;
    const { visible } = pending;
    const target = this.target!;
    if (stale) {
      this.positions.set(positionKey(target), null);
      this.resetPosition();
      return true;
    }
    // 等握手或核验期间也能开始回看。用仍在屏幕上的旧记录解析用户刚选中的行，不能用暂存中的实时段。
    const saved = visible && (!pending.saved || pending.saved.following) && !this.viewport.followingNow()
      ? this.capture(pending.events) : pending.saved;
    if (!saved || saved.following || !saved.anchorEvent) return true;
    const { eventSeq, eventId } = saved.anchorEvent;
    const live = orderedEvents(this.runtime.formalEvents());
    let events = pending.events;
    if (!events.length) {
      events = live.some(event => event.event_seq === eventSeq) ? live : await cachedWindow(target, saved, false, undefined, budget).catch(anchorCacheMiss);
      if (connection !== this.connection) return false;
      if (!events.length && eventSeq <= connection.head) {
        const start = Math.max(1, eventSeq - Math.floor(TIMELINE_RECENT_LIMIT / 3));
        const page = await connection.loader.fetchRange(start, Math.min(start + TIMELINE_RECENT_LIMIT - 1, connection.head), undefined, budget);
        if (!page || connection !== this.connection) return false;
        events = page;
      }
    }
    if (!events.some(event => event.event_seq === eventSeq && event.event_id === eventId)) {
      this.positions.set(positionKey(target), null);
      this.resetPosition();
      return true;
    }
    const end = events.at(-1)!.event_seq!;
    const first = live[0]?.event_seq;
    if (first && end < first && first - end < TIMELINE_RECENT_LIMIT) {
      const bridge = await connection.loader.fetchRange(end, first, undefined, budget);
      if (!bridge || connection !== this.connection) return false;
      const merged = joinReading(events, bridge);
      if (!merged?.length) { connection.mismatch(); return false; }
      events = merged;
    }
    const joined = joinReading(events, live);
    if (!joined) { connection.mismatch(); return false; }
    const shown = joined.length ? joined : events;
    const position = locateReading(saved, shown);
    if (!position) { this.resetPosition(); return true; }
    if (!joined.length) {
      // 旧片段经分支核对后才补查附件。关联事件只参与投影，不占用正文序号或改变阅读边界。
      const related = new Map<string, TimelineEvent>();
      await budget.run(() => readAttachments({ ...target, leafId: null }, events, related).catch(() => related.clear()));
      if (connection !== this.connection) return false;
      this.related = related;
      if (!visible) this.viewport.restoreSessionPosition(position);
      this.publish(events);
    } else {
      if (!visible) this.viewport.restoreSessionPosition(position);
      this.dropSlice();
      this.adopt(joined, live, connection);
      const groups = missedGroups(saved, joined, connection.head);
      this.setUncertain(this.uncertain = !groups);
      for (const group of groups ?? []) this.viewport.receiveRealtimeOutput(group);
    }
    return true;
  }

  finish() { this.restoring = this.previewVisible = false; this.initialized = true; }

  /** 回包按发起时的位置取页，用户可能已经翻到另一段。只保留同一会话、已核实的连续缓存，不另发定位请求。 */
  handoff(target: TimelinePreviewTarget, view: ManagedHistoryView): ManagedHistoryView {
    const tail = view.verifiedTail;
    if (!tail || !this.initialized || !this.runtime.readOnlyView || !this.target || positionKey(this.target) !== positionKey(target)) return view;
    const saved = this.positions.get(positionKey(target));
    if (!saved || saved.following || !saved.anchorEvent) return view;
    const latest = orderedEvents(this.runtime.formalEvents());
    const last = latest.at(-1);
    if (last?.event_seq !== tail.event_seq || last.event_id !== tail.event_id) return view;
    const local = contiguousWindow(this.slice ?? latest, saved.anchorEvent);
    if (!local.length) return view;
    const anchor = view.anchor ? joinReading(local, view.anchor) : [];
    if (!anchor) return view;
    const retained = anchor.length ? anchor : local;
    const joined = joinReading(retained, view.latest);
    if (!joined) return view;
    const related = new Map([...this.related ?? [], ...view.related]);
    return joined.length ? { ...view, latest: joined, anchor: undefined, related } : { ...view, anchor: retained, related };
  }

  /** 只读历史也只按序号读取锚点附近；与最新缓存之间允许有未保存区间，交给原有缺口提示。 */
  history(target: TimelinePreviewTarget, latest: TimelineEvent[], current: () => boolean, related: Map<string, TimelineEvent>,
    adopt: (events: TimelineEvent[]) => void, budget: HistoryReadBudget, managed?: ManagedHistoryView): void | Promise<void> {
    this.adoptLocal = adopt;
    this.managed = managed?.source;
    this.related = related;
    const saved = this.positions.get(positionKey(target));
    this.target = target;
    this.restoring = true;
    if (!saved || saved.following || !saved.anchorEvent) return this.finish();
    const inPage = locateReading(saved, latest);
    const restore = (events: TimelineEvent[]) => {
      if (!current()) return;
      const position = inPage ?? locateReading(saved, events);
      if (position) {
        this.viewport.restoreSessionPosition(position);
        if (!inPage) this.publish(events);
      }
      this.finish();
    };
    if (inPage) return restore(latest);
    if (managed) return restore(managed.anchor ?? []);
    return cachedWindow(target, saved, false, related, budget).catch(anchorCacheMiss).then(restore);
  }

  private adopt(joined: TimelineEvent[], live: TimelineEvent[], connection: Connection) {
    const before = joined.filter(event => event.event_seq! < live[0]!.event_seq!);
    if (!before.length) return;
    connection.loader.adoptBoundary(before[0]!.event_seq!);
    connection.apply(this.runtime.prependHistory(before));
  }

  latest = () => {
    if (this.restoring) return;
    if (this.slice) this.resetPosition();
    else {
      this.viewport.showLatest();
      this.followed();
    }
  };

  request = (direction: "earlier" | "later", budget = new HistoryReadBudget()) => {
    const events = this.slice;
    const live = orderedEvents(this.runtime.formalEvents());
    const connection = this.connection;
    if (!events || !live.length || this.restoring || this.task || (!connection && !this.runtime.readOnlyView)) return;
    const earlier = direction === "earlier";
    const edge = earlier ? events[0]!.event_seq! : events.at(-1)!.event_seq!;
    const first = live[0]!.event_seq!;
    const start = earlier ? Math.max(1, edge - TIMELINE_RECENT_LIMIT + 1) : edge;
    const end = earlier ? edge : Math.min(edge + TIMELINE_RECENT_LIMIT - 1, first, connection?.head ?? first);
    if (start >= end) return;
    if (earlier) this.viewport.prepareHistoryPrepend();
    this.publish(events, { busy: direction });
    const controller = this.task = new AbortController();
    const boundary = earlier ? events[0]! : events.at(-1)!;
    const managed = this.managed?.active ? this.managed : undefined;
    const additional = new Map<string, TimelineEvent>();
    const local = async () => {
      const limit = Math.min(TIMELINE_RECENT_LIMIT, budget.remainingEvents);
      // 首条用于核对衔接点，额度只够一条时不能据此判定已到历史开头。
      if (limit < 2) throw new HistoryBudgetExceeded();
      const page = await budget.run(() => loadTimeline({ ...this.target!, leafId: null }, undefined, {
        ...(earlier ? { end } : { start, end: first }), forward: !earlier, limit, related: additional,
      }));
      budget.consumeEvents(page.length);
      return page;
    };
    const read = connection ? connection.loader.fetchRange(start, end, controller.signal, budget)
      : managed ? managed.adjacent(boundary, direction, additional, first, budget).then(rows => earlier ? [...rows, boundary] : [boundary, ...rows])
      : local();
    void read.then(async page => {
      if (controller.signal.aborted) return;
      if (!page || page.length <= 1) {
        if (earlier && !connection && page?.length === 1 && page[0]?.event_id === events[0]!.event_id) {
          this.task = undefined;
          this.localStart = edge;
          this.publish(events);
          return;
        }
        throw new Error();
      }
      const overlap = earlier ? page.at(-1)! : page[0]!;
      if (overlap.event_seq !== edge || overlap.event_id !== (earlier ? events[0] : events.at(-1))!.event_id) {
        if (connection) { connection.mismatch(); return; }
        throw new Error();
      }
      const extended = connection || managed ? joinReading(events, page)
        : earlier ? [...page.slice(0, -1), ...events] : [...events, ...page.slice(1)];
      if (!extended?.length) { connection?.mismatch(); return; }
      const connected = !earlier && extended.at(-1)!.event_seq === first;
      if (connected && extended.at(-1)!.event_id !== live[0]!.event_id) {
        if (connection) { connection.mismatch(); return; }
        throw new Error();
      }
      if (connection) {
        await budget.run(() => connection.save(page));
        if (controller.signal.aborted) return;
        if (!connected && this.related) {
          await budget.run(() => readAttachments({ ...this.target!, leafId: null }, page, additional).catch(() => additional.clear()));
        }
      }
      if (controller.signal.aborted) return;
      this.cancelIdle = this.viewport.whenScrollIdle(() => {
        if (controller.signal.aborted) return;
        this.task = undefined;
        if (managed && !managed.active) { this.publish(events); return; }
        for (const [id, event] of additional) this.related?.set(id, event);
        if (!connected) { this.publish(extended); return; }
        if (connection) this.adopt(extended, live, connection);
        else this.adoptLocal?.([...extended.slice(0, -1), ...live]);
        this.dropSlice();
        if (connection) this.setUncertain(this.uncertain = true);
      });
    }).catch(() => {
      if (controller.signal.aborted) return;
      this.task = undefined;
      this.publish(events, { failed: direction });
    });
  };
}
