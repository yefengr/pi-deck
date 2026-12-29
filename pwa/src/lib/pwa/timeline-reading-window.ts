import type { TimelineEvent } from "../pi-air/protocol-v2/schema";
import { chatFooterOf, effectiveFooterHeight } from "./chat-footer-space";
import { HistoryReadBudget, readThroughFragments } from "./history-read-budget";
import type { ManagedHistoryView } from "./read-worktree-history";
import { fromStoredPosition, positionKey, SessionPositionStore, type ReadingPosition } from "./session-position-store";
import { TIMELINE_PAGE_SIZE, type TimelineHistoryLoader } from "./timeline-history-loader";
import { bookmark, cachedWindow, continuousTail, joinReading, locateReading, missedGroups, orderedEvents } from "./timeline-reading";
import type { TimelinePreviewTarget, TimelineRuntime, TimelineRuntimeChange, TimelineScope } from "./timeline-runtime";
import { timelineAnchorDelta } from "./timeline-viewport-anchor";
import type { TimelineViewport } from "./use-timeline-viewport";

const RESTORE_SCREENS = 2;
export type TimelinePreview = {
  target: TimelinePreviewTarget;
  budget: HistoryReadBudget;
  events: TimelineEvent[] | Promise<TimelineEvent[]>;
  related?: Map<string, TimelineEvent>;
};

/** 淡出期只读取目标最近的一页；已经读完时，交接可同步取用，不先渲染空列表。 */
export function readTimelinePreview(target: TimelinePreviewTarget, mode: "live" | "history" = "live"): TimelinePreview {
  const budget = new HistoryReadBudget();
  const related = mode === "history" ? new Map<string, TimelineEvent>() : undefined;
  const events = cachedWindow(target, budget, related).catch(() => []);
  const preview: TimelinePreview = { target, budget, events, related };
  void events.then(rows => { preview.events = rows; });
  return preview;
}

type Bookmark = ReadingPosition & { following: false };
type Landing = { saved: Bookmark; preserve: boolean; head?: number };
type Pending = { generation: number; visible: boolean; saved?: ReadingPosition; events: TimelineEvent[] };
type Connection = { loader: TimelineHistoryLoader; head: number; mismatch: () => void; current: () => boolean };

/** 重进只恢复最新连续段里的近处位置。已在屏幕上阅读的同一会话不受两屏限制。 */
export class TimelineReadingWindow {
  readonly positions = new SessionPositionStore();
  private target?: TimelinePreviewTarget;
  private landing?: Landing;
  private initialized = false;
  private previewVisible = false;
  private restoring = false;
  private uncertain = false;
  private generation = 0;

  constructor(private runtime: TimelineRuntime, private viewport: TimelineViewport, private setUncertain: (value: boolean) => void) {}

  select(runtime: TimelineRuntime) {
    this.leave();
    this.runtime = runtime;
  }

  private capture(events: TimelineEvent[]) {
    const position = this.viewport.captureSessionPosition();
    return position && bookmark(position, events, this.viewport.unreadGroups(), this.uncertain);
  }

  remember = () => {
    if (!this.target || this.restoring || this.landing || this.runtime.replacing || !this.initialized) return;
    const saved = this.capture(orderedEvents(this.runtime.formalEvents()));
    if (saved) this.positions.set(positionKey(this.target), saved);
  };

  removeDevice = (id: string) => {
    if (this.target?.deviceId === id) this.leave();
    this.positions.removeDevice(id);
  };

  get waitingForBoundary() { return this.restoring && !this.initialized && !this.previewVisible; }

  disconnect() {
    if (this.initialized) this.restoring = false;
  }

  leave(invalidate = false) {
    if (invalidate && this.target) this.positions.set(positionKey(this.target), null);
    this.target = this.landing = undefined;
    this.initialized = this.restoring = this.previewVisible = false;
    this.followed();
    this.viewport.restoreSessionPosition(null);
  }

  followed = () => {
    if (this.uncertain) this.setUncertain(this.uncertain = false);
  };

  /** 仅放弃被点击会话的书签和已取出的恢复计划。后续手动阅读仍由普通视口接管。 */
  forceLatest = (key: string) => {
    this.positions.set(key, null);
    if (!this.target || positionKey(this.target) !== key) return;
    this.generation++;
    this.latest();
  };

  latest = () => {
    this.landing = undefined;
    this.viewport.showLatest();
    this.followed();
  };

  preview(target: TimelinePreviewTarget, events: TimelineEvent[]): TimelineRuntimeChange | null {
    if (!events.length) return null;
    const saved = this.positions.get(positionKey(target));
    const change = this.runtime.showPreview(target, events);
    if (!change) return null;
    this.target = target;
    this.restoring = true;
    // 未核实最新边界前只预热数据，不先画旧锚点再跳底，也不先画底部再跳回。
    this.previewVisible = !saved || saved.following;
    return this.previewVisible ? change : null;
  }

  begin(scope: TimelineScope, invalidated: boolean): Pending {
    const same = this.target && positionKey(this.target) === positionKey(scope);
    if (!same || invalidated) {
      this.leave();
      this.viewport.reset();
    }
    const visible = !!same && !invalidated && (this.initialized || this.previewVisible);
    const events = visible ? orderedEvents(this.runtime.formalEvents()) : [];
    const saved = invalidated ? undefined : this.landing?.saved ?? (visible ? this.capture(events) ?? undefined : this.positions.get(positionKey(scope)));
    this.target = scope;
    this.restoring = true;
    return { generation: this.generation, visible, saved, events };
  }

  /** 同一页面重连时保留已在读的正文。只从新末段向前补到已核对的重叠事件，不靠向下滚动填洞。 */
  async prepare(connection: Connection, pending: Pending, stale: boolean, budget: HistoryReadBudget): Promise<boolean> {
    if (stale) {
      this.positions.set(positionKey(this.target!), null);
      this.landing = undefined;
      this.viewport.restoreSessionPosition(null);
      this.viewport.reset();
      return true;
    }
    if (pending.generation !== this.generation) return true;
    const { events, visible } = pending;
    const saved = visible && !this.landing ? this.capture(events) : pending.saved;
    if (!saved || saved.following || !saved.anchorEvent) return true;
    const preserve = visible && !this.landing;
    if (preserve && events.length && this.runtime.replacing) {
      const { loader, current, mismatch } = connection;
      const edge = events.at(-1)!.event_seq!;
      let live = orderedEvents(this.runtime.formalEvents());
      while (live.length && live[0]!.event_seq! > edge) {
        if (!current()) return false;
        if (this.viewport.followingNow()) return true;
        const first = live[0]!.event_seq!;
        const count = Math.min(TIMELINE_PAGE_SIZE, first - edge);
        if (!await loader.loadEarlier(count, budget) || !current()) return false;
        live = orderedEvents(this.runtime.formalEvents());
        if (!live.length || live[0]!.event_seq! >= first) return false;
        if (budget.exhausted && live[0]!.event_seq! > edge) budget = new HistoryReadBudget();
      }
      const joined = joinReading(events, live.filter(event => event.event_seq! <= connection.head));
      if (!joined?.length) { mismatch(); return false; }
      if (events[0]!.event_seq! < live[0]!.event_seq!) {
        this.runtime.prependHistory(events);
        loader.adoptBoundary(events[0]!.event_seq!);
      }
    }
    // 补齐期间也允许往回读或点「最新」，以交接时的手势为准。
    if (pending.generation !== this.generation) return true;
    const final = preserve ? this.capture(events) : saved;
    if (final && !final.following) this.landing = { saved: final, preserve, head: connection.head };
    return true;
  }

  finish() { this.restoring = this.previewVisible = false; this.initialized = true; }

  /** 停机只读回包只有证明当前本地末条后才能复用正在读的内容。连续时同步交接，避免提示行先消失一帧。 */
  handoff(target: TimelinePreviewTarget, view: ManagedHistoryView): ManagedHistoryView | Promise<ManagedHistoryView> {
    const tail = view.verifiedTail;
    if (!tail || !this.initialized || this.landing || !this.runtime.readOnlyView || !this.target || positionKey(this.target) !== positionKey(target)) return view;
    const local = continuousTail(orderedEvents(this.runtime.formalEvents()));
    const last = local.at(-1);
    if (last?.event_seq !== tail.event_seq || last.event_id !== tail.event_id || this.viewport.followingNow()) return view;
    const joined = joinReading(local, view.latest);
    if (joined?.length) return { ...view, latest: joined };
    if (!joined || !view.latest.length) return view;
    return this.bridgeHistory(view, local);
  }

  private async bridgeHistory(view: ManagedHistoryView, local: TimelineEvent[]): Promise<ManagedHistoryView> {
    const edge = local.at(-1)!.event_seq!;
    let latest = view.latest;
    let budget = view.budget;
    while (latest[0]!.event_seq! > edge && view.source.active && !this.viewport.followingNow()) {
      if (budget.controlAdjacentExhausted) budget = new HistoryReadBudget();
      const { value: page, budget: used } = await readThroughFragments(budget, round => view.source.adjacent(latest[0]!, view.related, round));
      budget = used;
      if (!page.length || page.at(-1)!.event_seq! !== latest[0]!.event_seq! - 1) throw new Error("History is not contiguous");
      latest = [...page, ...latest];
    }
    const joined = joinReading(local, latest);
    if (!joined) throw new Error("History changed");
    return { ...view, latest: joined.length ? joined : latest, budget };
  }

  history(target: TimelinePreviewTarget, preserve: boolean, head?: number) {
    const saved = this.positions.get(positionKey(target));
    this.target = target;
    if (saved && !saved.following && saved.anchorEvent) this.landing = { saved, preserve, head };
    this.finish();
    return !!this.landing;
  }

  /** 由消息列表在绘制前调用。只读 DOM，不通过试滚测距；首屏约 1.5 屏不代表已能判定两屏距离。 */
  resolvePosition = (list: HTMLDivElement, canLoad: boolean): "earlier" | "ready" | undefined => {
    const pending = this.landing;
    if (!pending || this.runtime.replacing || this.restoring) return;
    const { saved, preserve, head } = pending;
    const events = orderedEvents(this.runtime.formalEvents());
    const rows = list.querySelectorAll<HTMLElement>(":scope > [data-viewport-row]");
    const footer = chatFooterOf(list);
    const height = list.clientHeight - (footer ? effectiveFooterHeight(footer) : 0);
    if (height <= 0) return;
    const last = rows[rows.length - 1]?.getBoundingClientRect().bottom;
    const bottom = last === undefined ? 0 : last - list.getBoundingClientRect().top - height;
    const limit = RESTORE_SCREENS * height;
    const position = locateReading(saved, events);
    if (!position && canLoad && saved.anchorEvent && saved.anchorEvent.eventSeq < (events[0]?.event_seq ?? 0)) {
      const span = last === undefined ? 0 : last - rows[0]!.getBoundingClientRect().top;
      if (preserve || span <= limit + height) return "earlier";
    }
    this.landing = undefined;
    if (!position || position.following) return "ready";
    const resolved = fromStoredPosition(list, position);
    const delta = resolved.following ? null : timelineAnchorDelta(list, resolved.anchor);
    if (delta === null || (!preserve && bottom - delta > limit)) return "ready";
    // 原行恰好位于本页开头时，可能还缺顶部用于恢复正偏移的正文。
    if (canLoad && list.scrollTop + delta < -1) {
      this.landing = pending;
      return "earlier";
    }
    this.viewport.restoreSessionPosition(position);
    if (head !== undefined) {
      // 核验期间可能已有新输出到达，恢复锚点之前它们还处在跟随状态，需连同已验证区间一起去重。
      const groups = missedGroups(saved, events, Math.max(head, events.at(-1)?.event_seq ?? 0));
      this.setUncertain(this.uncertain = !groups);
      for (const group of groups ?? []) this.viewport.receiveRealtimeOutput(group);
    }
    return "ready";
  };
}
