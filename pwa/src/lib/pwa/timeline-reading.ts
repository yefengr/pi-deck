import type { TimelineEvent } from "../pi-deck/protocol-v2/schema";
import { publishedFileFromEvent } from "@pi-deck/protocol/session";
import { entryGroupId, projectTimeline } from "./timeline-presentation";
import { TIMELINE_RECENT_LIMIT } from "./timeline-reconnect";
import { loadTimeline, type TimelineBranchCheckpoint } from "./timeline-store";
import type { TimelinePreviewTarget, TimelineViewItem } from "./timeline-runtime";
import { MAX_UNREAD_GROUPS, toStoredPosition, type ReadingPosition } from "./session-position-store";
import type { HistoryReadBudget } from "./history-read-budget";
import type { TimelineSessionPosition } from "./use-timeline-viewport";

export function isVisibleItem(item: TimelineViewItem): boolean {
  if (item.kind !== "event") return true;
  const event = item.event;
  if (event.kind === "run_end") return false;
  if (event.kind === "custom") return publishedFileFromEvent(event) !== null;
  return event.kind !== "assistant" || event.blocks.some(block => block.type === "thinking" || block.text.trim());
}

export const eventItems = (events: readonly TimelineEvent[]): TimelineViewItem[] => events.map(event => ({ kind: "event", event }));
export const orderedEvents = (events: TimelineEvent[]) => events.sort((a, b) => a.event_seq! - b.event_seq!);
export function markOf(event?: TimelineEvent): TimelineBranchCheckpoint | undefined {
  return event?.event_seq ? { eventSeq: event.event_seq, eventId: event.event_id } : undefined;
}

export function bookmark(position: TimelineSessionPosition, events: TimelineEvent[], runtime: string | undefined,
  unread: string[], uncertain: boolean): ReadingPosition | null {
  const stored = toStoredPosition(position);
  if (!stored || !events.length) return null;
  const boundary = markOf(events.at(-1));
  if (stored.following) return { ...stored, runtime, boundary };
  const entry = projectTimeline(eventItems(events)).entries.find(item => item.key === stored.row || `process:${item.key}` === stored.row);
  const anchorEvent = markOf(events.find(event => event.event_seq === entry?.seq));
  if (!anchorEvent) return null;
  return { ...stored, runtime, anchorEvent, boundary, ...(uncertain || unread.length > MAX_UNREAD_GROUPS ? { uncertain: true } : { unread }) };
}

/** 在线只复用最新连续段；只读历史保留缺口和附件关联，多读一条供分页器判断是否到头。 */
export async function cachedWindow(target: TimelinePreviewTarget, budget: HistoryReadBudget, related?: Map<string, TimelineEvent>): Promise<TimelineEvent[]> {
  const limit = Math.min(TIMELINE_RECENT_LIMIT + (related ? 1 : 0), budget.remainingEvents);
  if (!limit) return [];
  const events = await budget.run(() => loadTimeline({ ...target, leafId: null }, undefined, { limit, preview: true, related }));
  budget.consumeEvents(events.length);
  return related ? events : continuousTail(events);
}

export function continuousTail(events: TimelineEvent[]): TimelineEvent[] {
  let first = events.length - 1;
  if (first < 0 || !events[first]?.event_seq) return [];
  while (first > 0 && events[first - 1]!.event_seq === events[first]!.event_seq! - 1) first--;
  return events.slice(first);
}

/** 过程组合并或原来临时的行 key 改变时，在本次有界窗口内选最近的可见行。 */
export function locateReading(saved: ReadingPosition, events: TimelineEvent[]): ReadingPosition | null {
  if (saved.following || !saved.anchorEvent) return null;
  const mark = saved.anchorEvent;
  if (!events.some(event => event.event_seq === mark.eventSeq && event.event_id === mark.eventId)) return null;
  const rows = projectTimeline(eventItems(events).filter(isVisibleItem)).entries;
  const nearest = rows.reduce<typeof rows[number] | undefined>((best, row) => {
    if (row.key === saved.row) return row;
    if (!best || Math.abs(row.seq! - mark.eventSeq) < Math.abs(best.seq! - mark.eventSeq)) return row;
    return best;
  }, undefined);
  if (!nearest) return null;
  let row = nearest.key;
  if (nearest.kind === "thinking" || nearest.kind === "tool") {
    const group = entryGroupId(nearest);
    for (let i = rows.indexOf(nearest); i >= 0; i--) {
      const part = rows[i]!;
      if ((part.kind !== "thinking" && part.kind !== "tool") || entryGroupId(part) !== group) break;
      row = `process:${part.key}`;
    }
  }
  return row === saved.row ? saved : { ...saved, row, block: null, offsetTop: saved.rowOffsetTop };
}

/** 只统计离开后完整、可核实区间中的输出；流式与正式落盘由视口同一个集合去重。 */
export function missedGroups(saved: ReadingPosition, events: TimelineEvent[], head: number): string[] | null {
  const mark = saved.boundary;
  if (!mark || saved.uncertain || mark.eventSeq > head) return null;
  const index = events.findIndex(event => event.event_seq === mark.eventSeq && event.event_id === mark.eventId);
  if (index < 0) return null;
  const groups = new Set(saved.unread);
  for (let seq = mark.eventSeq + 1; seq <= head; seq++) {
    const event = events[index + seq - mark.eventSeq];
    if (!event || event.event_seq !== seq) return null;
    if (event.kind === "assistant" || event.kind === "tool" || event.kind === "provider_error") groups.add(event.group_id);
  }
  return [...groups];
}

/** 两段须共享真实衔接点。null 表示冲突，空数组表示仍有缺口。 */
export function joinReading(left: TimelineEvent[], right: TimelineEvent[]): TimelineEvent[] | null {
  if (!left.length || !right.length || right[0]!.event_seq! > left.at(-1)!.event_seq! || left[0]!.event_seq! > right.at(-1)!.event_seq!) return [];
  const bySeq = new Map<number, TimelineEvent>();
  const ids = new Map<string, number>();
  for (const event of [...left, ...right]) {
    const seq = event.event_seq;
    if (!seq || (bySeq.has(seq) && bySeq.get(seq)!.event_id !== event.event_id) || (ids.has(event.event_id) && ids.get(event.event_id) !== seq)) return null;
    bySeq.set(seq, event);
    ids.set(event.event_id, seq);
  }
  const joined = orderedEvents([...bySeq.values()]);
  return joined.at(-1)!.event_seq! - joined[0]!.event_seq! + 1 === joined.length ? joined : [];
}
