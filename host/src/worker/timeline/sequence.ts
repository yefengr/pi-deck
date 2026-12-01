import { TimelineEventSchema, type TimelineEvent } from '@pi-deck/protocol/session';

export type TimelineProjection = Readonly<{
  branchPosition: number;
  event: TimelineEvent;
}>;

/** 只为已持久化的正式目标编号；恢复遍历顺序和 marker 本身不参与序号。 */
export function sequenceTimelineProjections(projections: readonly TimelineProjection[]): TimelineEvent[] {
  const ordered = [...projections].sort((left, right) => left.branchPosition - right.branchPosition);
  const positions = new Set<number>();
  const eventIds = new Set<string>();
  return ordered.map(({ branchPosition, event }, index) => {
    if (positions.has(branchPosition) || eventIds.has(event.event_id)) {
      throw new Error('timeline projection contains a duplicate formal target');
    }
    positions.add(branchPosition);
    eventIds.add(event.event_id);
    return TimelineEventSchema.parse({ ...event, event_seq: index + 1 });
  });
}
