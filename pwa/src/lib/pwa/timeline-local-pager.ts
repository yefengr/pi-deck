import type { TimelineEvent } from "../pi-deck/protocol-v2/schema";
import { TIMELINE_PAGE_SIZE } from "./timeline-history-loader";

/** 时间线向前翻页的来源：在线会话经 Relay 补齐（TimelineHistoryLoader），只读历史读本地（TimelineLocalPager）。 */
export interface TimelineEarlierSource {
  readonly hasEarlier: boolean;
  loadEarlier(): Promise<boolean>;
  dispose(): void;
}

export type TimelineLocalPagerOptions = {
  /** 已读取的最近记录，按显示顺序排列。 */
  events: readonly TimelineEvent[];
  readBefore?: (end: number) => Promise<TimelineEvent[]>;
  onError?: (message: string) => void;
  /** 已显示的末尾记录条数。 */
  shown: number;
  onPage: (events: TimelineEvent[]) => void;
  onState: (state: { hasEarlier: boolean; loading: boolean }) => void;
};

/**
 * 只读历史的向前分页。按条数而不是序号区间翻页：本地缺口再大也不会出现空页，
 * 也不请求 Relay、不写回本地。回调时序与 TimelineHistoryLoader 一致：先 loading，页到达后再结束。
 */
export class TimelineLocalPager implements TimelineEarlierSource {
  private shown: number;
  private loading = false;
  private disposed = false;
  private more = false;
  private events: readonly TimelineEvent[];

  constructor(private readonly options: TimelineLocalPagerOptions) {
    this.events = options.events;
    this.shown = Math.max(0, Math.min(Math.floor(options.shown), options.events.length));
    this.more = !!options.readBefore;
    this.emitState(false);
  }

  get hasEarlier(): boolean {
    return this.shown < this.events.length || this.more;
  }

  /** 已显示的条数；离开时保存，切回后按它展开到同一位置。 */
  get shownCount(): number {
    return this.shown;
  }

  /** 首屏显示的末尾记录。 */
  initialEvents(): TimelineEvent[] {
    return this.shown === 0 ? [] : this.events.slice(-this.shown);
  }

  loadEarlier(): Promise<boolean> {
    if (this.disposed || this.loading || !this.hasEarlier) return Promise.resolve(false);
    this.loading = true;
    this.emitState(true);
    // 与 Relay 分页一样异步交付，调用方在发起后、页到达前完成的状态登记不受影响。
    return Promise.resolve().then(async () => {
      if (this.disposed) return false;
      if (this.more && this.options.readBefore && this.events.length - this.shown < TIMELINE_PAGE_SIZE) {
        const first = this.events[0]?.event_seq ?? 1;
        try {
          const page = await this.options.readBefore(first - 1);
          if (this.disposed) return false;
          if (page.some(event => !event.event_seq || event.event_seq >= first)) throw new Error();
          this.more = page.length > TIMELINE_PAGE_SIZE;
          this.events = [...page, ...this.events];
        } catch {
          if (!this.disposed) {
            this.loading = false;
            this.options.onError?.("Could not load earlier history.");
            this.emitState(false);
          }
          return false;
        }
      }
      this.loading = false;
      const end = this.events.length - this.shown;
      const start = Math.max(0, end - TIMELINE_PAGE_SIZE);
      this.shown += end - start;
      this.options.onPage(this.events.slice(start, end));
      this.emitState(false);
      return true;
    });
  }

  dispose(): void {
    this.disposed = true;
  }

  private emitState(loading: boolean): void {
    if (!this.disposed) this.options.onState({ hasEarlier: this.hasEarlier, loading });
  }
}

/** 本地记录按序号排列后的完整性：首条之前和中间缺少的区间都未保存在此浏览器。 */
export function savedRangeGaps(events: readonly TimelineEvent[]): { gapBefore: Set<string>; missingStart: boolean } {
  const gapBefore = new Set<string>();
  let previous: number | null = null;
  let missingStart = false;
  for (const event of events) {
    if (event.event_seq === undefined) continue;
    const sequence = event.event_seq;
    if (previous === null) missingStart = sequence > 1;
    else if (sequence > previous + 1) gapBefore.add(event.event_id);
    previous = sequence;
  }
  return { gapBefore, missingStart };
}
