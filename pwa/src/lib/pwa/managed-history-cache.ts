import Dexie from "dexie";
import { sessionHistoryPageSchema, type HistoryCheckpoint, type SessionHistoryPage } from "@pi-deck/protocol/control";
import { getPwaDatabase, type PwaTimelineEventRecord, type PwaTimelineSessionRecord } from "./db";
import { markOf } from "./timeline-reading";
import { putHistoryRecord } from "./history-cache-record";
import {
  clearTimelineBranchCheckpoint, makePwaTimelineEventId, makeTimelineScopeId,
  mergeTimelineEvents, replaceTimelineEvents, TimelineStoreConflictError, type TimelineScope,
} from "./timeline-store";

export type ManagedHistoryStamp = {
  checkpoint?: HistoryCheckpoint;
  count: number;
  /** 仅用于本次读取的乐观并发核对，不是远程授权或持久快照。 */
  revision: string;
  highest?: HistoryCheckpoint;
  pending?: HistoryCheckpoint;
  splitCheckpoint: boolean;
  usable: boolean;
};

function fail(): never {
  throw new TimelineStoreConflictError("Managed history could not be verified against the local cache.");
}

function samePoint(left: HistoryCheckpoint | undefined, right: HistoryCheckpoint | undefined): boolean {
  return left?.event_seq === right?.event_seq && left?.event_id === right?.event_id;
}

function key(scope: TimelineScope): [string, string, string] {
  return [scope.deviceId, scope.endpointId, scope.sessionId];
}

function validPoint(point: HistoryCheckpoint): boolean {
  return Number.isSafeInteger(point.event_seq) && point.event_seq > 0 && Boolean(point.event_id);
}

/** 只保存检查点身份，避免把大事件正文序列化多份并长期挂在当前阅读器上。 */
function eventRevision(row?: PwaTimelineEventRecord) {
  if (!row) return null;
  const { event, ...metadata } = row;
  return [metadata, event.event_id, event.event_seq, event.leaf_id, event.timestamp];
}

/** 调用方须已持有 events/sessions 事务；只读取摘要、计数和有限索引端点。 */
async function inspect(scope: TimelineScope): Promise<ManagedHistoryStamp> {
  const db = getPwaDatabase();
  const range = db.events.where("[deviceId+endpointId+sessionId+eventSeq]")
    .between([...key(scope), Dexie.minKey], [...key(scope), Dexie.maxKey], true, true);
  const [summary, count, numberedCount, latest] = await Promise.all([
    db.sessions.get(makeTimelineScopeId(scope)),
    db.events.where("[deviceId+endpointId+sessionId]").equals(key(scope)).count(),
    range.count(),
    range.clone().last(),
  ]);
  const mark = latest && markOf(latest.event);
  const highest = mark ? { event_seq: mark.eventSeq, event_id: mark.eventId } : undefined;
  const saved = summary?.branchCheckpoint;
  const pending = saved ? { event_seq: saved.eventSeq, event_id: saved.eventId } : undefined;
  // 待核点先于最新记录，避免补入的新页遮盖旧分支的证据。
  const checkpoint = pending ?? highest;
  const witnesses = checkpoint && validPoint(checkpoint)
    ? await db.events.where("[deviceId+endpointId+sessionId+eventSeq]")
      .equals([...key(scope), checkpoint.event_seq]).limit(2).toArray()
    : [];
  const witness = witnesses[0];
  const usable = count === numberedCount && (count === 0 || Boolean(summary && highest))
    && (!summary || summary.eventCount === count)
    && (!latest || (latest.eventSeq === highest?.event_seq && latest.eventId === highest?.event_id && validPoint(highest!)))
    && (!checkpoint || (validPoint(checkpoint) && witnesses.length === 1
      && witness?.eventId === checkpoint.event_id && witness.event.event_id === checkpoint.event_id
      && witness.event.event_seq === checkpoint.event_seq));
  return {
    ...(checkpoint ? { checkpoint } : {}), count,
    revision: JSON.stringify([key(scope), scope.leafId,
      summary && { ...summary, lastAccessedAt: undefined, cacheEventBytes: undefined, createdAt: undefined, pinnedAt: undefined },
      count, numberedCount, eventRevision(latest), witnesses.map(eventRevision)]),
    ...(highest ? { highest } : {}), ...(pending ? { pending } : {}),
    splitCheckpoint: Boolean(pending && !samePoint(pending, highest)), usable,
  };
}

export async function inspectManagedHistory(scope: TimelineScope): Promise<ManagedHistoryStamp> {
  const db = getPwaDatabase();
  return db.transaction("r", [db.events, db.sessions], () => inspect(scope));
}

function assertMatch(checkpoint: HistoryCheckpoint, page: SessionHistoryPage): void {
  const atCheckpoint = page.events.find(event => event.event_seq === checkpoint.event_seq);
  const sameId = page.events.find(event => event.event_id === checkpoint.event_id);
  if ((sameId && sameId.event_seq !== checkpoint.event_seq)
    || checkpoint.event_seq > page.head_seq || (atCheckpoint && atCheckpoint.event_id !== checkpoint.event_id)) fail();
}

function assertReceipt(stamp: ManagedHistoryStamp, checkpoint: HistoryCheckpoint | undefined, page: SessionHistoryPage): void {
  const highest = stamp.highest;
  if (!samePoint(checkpoint, stamp.checkpoint)) {
    // 待核点仍在，但之后的尾段已回退或换支。只允许以同一最高点的明确错配回执替换。
    if (!stamp.splitCheckpoint || !stamp.pending || !highest || !samePoint(checkpoint, highest)
      || page.checkpoint_match !== false || page.end_seq !== Math.min(highest.event_seq, page.head_seq)) fail();
    assertMatch(stamp.pending, page);
  }
  if (!checkpoint) {
    if (stamp.count > 0 || page.checkpoint_match !== undefined) fail();
    return;
  }
  if (typeof page.checkpoint_match !== "boolean") fail();
  if (!page.checkpoint_match) {
    if (page.events.some(event => event.event_seq === checkpoint.event_seq && event.event_id === checkpoint.event_id)) fail();
    return;
  }
  assertMatch(checkpoint, page);
  // 只有合并才会保留旧尾段，必须在同一页直接证明不同的最高点。
  if (stamp.splitCheckpoint && (!highest || !page.events.some(event =>
    event.event_seq === highest.event_seq && event.event_id === highest.event_id))) fail();
}

async function assertCompatible(scope: TimelineScope, page: SessionHistoryPage): Promise<void> {
  const db = getPwaDatabase();
  const [byId, bySequence] = await Promise.all([
    db.events.bulkGet(page.events.map(event => makePwaTimelineEventId(scope, event.event_id))),
    page.events.length ? db.events.where("[deviceId+endpointId+sessionId+eventSeq]")
      .anyOf(page.events.map(event => [...key(scope), event.event_seq!])).toArray() : [],
  ]);
  const ids = new Map(page.events.map(event => [event.event_id, event.event_seq]));
  const sequences = new Map(page.events.map(event => [event.event_seq, event.event_id]));
  for (const record of [...byId, ...bySequence]) {
    if (!record) continue;
    if ((ids.has(record.eventId) && ids.get(record.eventId) !== record.eventSeq)
      || (sequences.has(record.eventSeq) && sequences.get(record.eventSeq) !== record.eventId)) fail();
  }
}

export async function commitManagedHistory(
  scope: TimelineScope, stamp: ManagedHistoryStamp, page: SessionHistoryPage, current: () => boolean,
): Promise<{ record: PwaTimelineSessionRecord; stamp: ManagedHistoryStamp; replaced: boolean }> {
  const db = getPwaDatabase();
  return db.transaction("rw", [db.events, db.sessions, db.toolDetails], async () => {
    if (!current()) fail();
    const actual = await inspect(scope);
    if (actual.revision !== stamp.revision || !samePoint(actual.pending, stamp.pending)
      || !samePoint(actual.highest, stamp.highest) || !actual.usable || !current()) fail();
    if (!sessionHistoryPageSchema.safeParse(page).success || page.fragments.length || page.fragment_cursor
      || page.slot_id !== scope.endpointId || page.session_id !== scope.sessionId) fail();
    assertReceipt(actual, stamp.checkpoint, page);
    const replaced = Boolean(actual.checkpoint && page.checkpoint_match === false);
    const nextScope = { ...scope, leafId: page.leaf_id };
    if (!replaced) await assertCompatible(scope, page);
    if (!current()) fail();
    if (replaced) {
      await replaceTimelineEvents(nextScope, page.events);
      await db.toolDetails.where("deviceId").equals(scope.deviceId)
        .filter(record => record.endpointId === scope.endpointId && record.sessionId === scope.sessionId).delete();
    } else if (page.events.length) {
      await mergeTimelineEvents(nextScope, page.events);
      if (actual.pending) await clearTimelineBranchCheckpoint(scope, {
        eventSeq: actual.pending.event_seq, eventId: actual.pending.event_id,
      });
    } else {
      const existing = await db.sessions.get(makeTimelineScopeId(scope));
      if (existing) await putHistoryRecord({ ...existing, leafId: page.leaf_id }, existing);
      else await replaceTimelineEvents(nextScope, []);
    }
    const record = await db.sessions.get(makeTimelineScopeId(scope));
    const nextStamp = await inspect(scope);
    // 离开页面或撤权即便发生在写入之后，也必须让整个事务回滚。
    if (!record || !nextStamp.usable || !current()) fail();
    return { record, stamp: nextStamp, replaced };
  });
}
