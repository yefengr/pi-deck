import type { TimelineEvent } from "@pi-deck/protocol/session";
import type { ControlClient } from "../control/control-client";
import { getPwaDatabase, type PwaTimelineSessionRecord } from "./db";
import { makeTimelineScopeId, replaceTimelineEvents } from "./timeline-store";
import { TimelineEventFragmentAssembler } from "./timeline-transfer";
import type { UnifiedSession } from "./unified-sessions";

/** 只在完整且仍属于本次选择的快照到齐后替换缓存，不能把某一页当成完整历史。 */
export async function readWorktreeHistory(
  client: ControlClient, row: UnifiedSession, stillCurrent: () => boolean,
): Promise<PwaTimelineSessionRecord> {
  const slot = row.slot;
  if (!slot || slot.workspace?.kind !== "worktree" || slot.slot_id !== row.slotId || slot.session_id !== row.sessionId ||
      slot.runtime_instance_id || slot.state === "unknown") throw new Error("history_unavailable");
  const events: TimelineEvent[] = [];
  const cursors = new Set<string>();
  const fragments = new Set<string>();
  let assembler: TimelineEventFragmentAssembler | undefined;
  let cursor: string | undefined;
  let leafId: string | null;
  do {
    if (!stillCurrent()) throw new Error("history_cancelled");
    const page = await client.readSessionHistory(slot.slot_id, slot.session_id, cursor);
    if (!stillCurrent() || page.session_id !== slot.session_id) throw new Error("history_stale");
    leafId = page.leaf_id;
    const scope = { session_id: page.session_id, leaf_id: leafId };
    assembler ??= new TimelineEventFragmentAssembler(scope);
    if (!assembler.matchesScope(scope)) throw new Error("history_stale");
    events.push(...page.events);
    for (const fragment of page.fragments) {
      const result = assembler.accept({ ...fragment, ...scope, protocol_version: 2, type: "timeline_event_fragment" });
      if (result.status === "pending") fragments.add(fragment.event_id);
      else if (result.status === "complete") {
        fragments.delete(fragment.event_id);
        events.push(result.event);
      } else throw new Error("invalid_history_fragment");
    }
    cursor = page.next_cursor;
    if (cursor && cursors.has(cursor)) throw new Error("invalid_history_cursor");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  events.sort((a, b) => (a.event_seq ?? 0) - (b.event_seq ?? 0));
  if (fragments.size || events.some((e, i) => e.session_id !== slot.session_id || e.leaf_id !== leafId || e.event_seq !== i + 1) ||
      new Set(events.map((e) => e.event_id)).size !== events.length) throw new Error("invalid_history");
  const scope = { deviceId: row.deviceId, endpointId: slot.slot_id, sessionId: slot.session_id, leafId };
  const db = getPwaDatabase();
  return db.transaction("rw", [db.events, db.sessions], async () => {
    if (!stillCurrent()) throw new Error("history_cancelled");
    await replaceTimelineEvents(scope, events);
    const record = await db.sessions.get(makeTimelineScopeId(scope));
    if (!record || !stillCurrent()) throw new Error("history_cancelled");
    return record;
  });
}
