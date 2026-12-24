import { beforeEach, expect, test, vi } from "vitest";
import { ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE, type AttachmentDescriptor, type AttachmentMetadata, type TimelineEvent } from "../pi-deck/protocol-v2/schema";
import { getPwaDatabase, makePwaDeviceId, openPwaDatabase, type PwaTimelineEventRecord } from "./db";
import { attachmentMessageKey, projectAttachmentMetadata } from "./timeline-attachments";
import {
  saveTimelineSessionOrder,
  clearScope,
  clearTimelineBranchCheckpoint,
  discardTimelineEventsAfter,
  ensureTimelineBranchCheckpoint,
  findTimelineConflict,
  isPersistableTimelineEvent,
  listTimelineSessions,
  latestTimelineEvent,
  loadTimeline,
  makePwaTimelineEventId,
  makeTimelineScopeId,
  mergeTimelineEvents,
  replaceTimelineEvents,
  saveTimelineSessionDetails,
  saveTimelineSessionName,
  selectPersistableTimelineEvents,
  type TimelineScope,
} from "./timeline-store";

const scope: TimelineScope = { deviceId: "device", endpointId: "endpoint", sessionId: "session", leafId: "leaf" };
type UserTimelineEvent = Extract<TimelineEvent, { kind: "user" }>;
function userEvent(eventId: string, groupId: string, timestamp: number, target = scope): UserTimelineEvent {
  return { event_id: eventId, session_id: target.sessionId, leaf_id: target.leafId, timestamp, group_id: groupId, kind: "user", message_id: eventId, blocks: [{ type: "text", text: eventId }], origin: "extension", delivery: "normal", status: "committed" };
}
function record(event: TimelineEvent): PwaTimelineEventRecord {
  const hasPreview = (event.kind === "user" || event.kind === "assistant")
    && event.blocks.some((block) => "text" in block && block.text.trim());
  return {
    id: makePwaTimelineEventId(scope, event.event_id),
    deviceId: scope.deviceId,
    endpointId: scope.endpointId,
    sessionId: scope.sessionId,
    leafId: event.leaf_id,
    eventId: event.event_id,
    eventSeq: event.event_seq,
    ...(hasPreview ? { hasPreview: 1 } : {}),
    groupId: event.group_id,
    timestamp: event.timestamp,
    event,
  };
}

beforeEach(async () => {
  await openPwaDatabase();
  await Promise.all([
    getPwaDatabase().devices.clear(),
    getPwaDatabase().events.clear(),
    getPwaDatabase().sessions.clear(),
  ]);
});

test("stores every formal event, including ungrouped system records", () => {
  const committed = userEvent("committed", "group-1", 1);
  const system: TimelineEvent = { event_id: "system", session_id: scope.sessionId, leaf_id: scope.leafId, timestamp: 2, kind: "custom", payload: { notice: true }, truncated: false };
  expect(isPersistableTimelineEvent(committed)).toBe(true);
  expect(isPersistableTimelineEvent(system)).toBe(true);
  expect(selectPersistableTimelineEvents(scope, [system, committed])).toEqual([committed, system]);
});

test("stores and replays run_end without using it as the history preview", async () => {
  const committed = { ...userEvent("committed", "group-1", 1), event_seq: 1 };
  const runEnd: TimelineEvent = { event_id: "run-end", event_seq: 2, session_id: scope.sessionId, leaf_id: scope.leafId, timestamp: 3, group_id: "group-1", kind: "run_end", status: "complete" };
  await mergeTimelineEvents(scope, [committed, runEnd]);
  expect(await loadTimeline(scope)).toEqual([committed, runEnd]);
  expect((await listTimelineSessions(scope.deviceId))[0]).toMatchObject({ preview: "committed", updatedAt: 3 });
});

test("模型错误缓存保留新契约详情，但预览只用固定文字且不沿用已替换分支的错误", async () => {
  const first = { ...userEvent("first prompt", "group", 1), event_seq: 1 };
  const error: Extract<TimelineEvent, { kind: "provider_error" }> = {
    event_id: "error", event_seq: 2, session_id: scope.sessionId, leaf_id: scope.leafId, timestamp: 2, group_id: "group",
    kind: "provider_error", description: "503 Service Unavailable", provider: "provider", model: "model", retry_count: 1,
  };
  const bareError: Extract<TimelineEvent, { kind: "provider_error" }> = {
    event_id: "bare-error", event_seq: 3, session_id: scope.sessionId, leaf_id: scope.leafId, timestamp: 3, group_id: "group", kind: "provider_error",
  };
  const db = getPwaDatabase();
  const scopeId = makeTimelineScopeId(scope);
  await mergeTimelineEvents(scope, [first, error]);
  expect(await db.sessions.get(scopeId)).toMatchObject({ preview: "模型服务错误", previewEventId: error.event_id, firstUserPreview: "first prompt" });
  await mergeTimelineEvents(scope, [bareError]);
  expect(await loadTimeline(scope, undefined, { limit: 3, preview: true })).toEqual([first, error, bareError]);
  expect(await db.events.get(makePwaTimelineEventId(scope, error.event_id))).toMatchObject({ event: error, hasPreview: 1 });
  expect(await db.sessions.get(scopeId)).toMatchObject({ preview: "模型服务错误", previewEventId: bareError.event_id, firstUserPreview: "first prompt" });

  const runEnd: TimelineEvent = { event_id: "run-end", event_seq: 1, session_id: scope.sessionId, leaf_id: "new-leaf", timestamp: 4, group_id: "new", kind: "run_end", status: "error" };
  await replaceTimelineEvents({ ...scope, leafId: runEnd.leaf_id }, [runEnd]);
  expect(await loadTimeline(scope)).toEqual([runEnd]);
  const summary = await db.sessions.get(scopeId);
  expect(summary).toMatchObject({ preview: "Saved conversation", eventCount: 1 });
  expect(summary).not.toHaveProperty("previewEventId");
  expect(summary).not.toHaveProperty("firstUserPreview");
});

test("orders sequenced formal events independently of reversed timestamps", async () => {
  const first = { ...userEvent("first", "group-1", 200), event_seq: 1 };
  const second = { ...userEvent("second", "group-2", 100), event_seq: 2 };

  expect(selectPersistableTimelineEvents(scope, [second, first])).toEqual([first, second]);
  await mergeTimelineEvents(scope, [second, first]);
  expect(await loadTimeline(scope)).toEqual([first, second]);
});

test("keeps first user preview independent from name, latest preview and cached selection", async () => {
  const first = { ...userEvent("first", "g1", 1), event_seq: 1 };
  const latest = { ...userEvent("latest", "g2", 2), event_seq: 2 };
  await mergeTimelineEvents(scope, [first]);
  await mergeTimelineEvents(scope, [latest]);
  await saveTimelineSessionName(scope, "Explicit title");
  await saveTimelineSessionDetails(scope, { model: "Model" });
  getPwaDatabase().close();
  await openPwaDatabase();
  expect((await listTimelineSessions())[0]).toMatchObject({ name: "Explicit title", model: "Model", firstUserPreview: "first", preview: "latest" });
  await saveTimelineSessionName(scope, undefined);
  expect((await listTimelineSessions())[0]).not.toHaveProperty("name");
  expect((await listTimelineSessions())[0]).toMatchObject({ firstUserPreview: "first", preview: "latest" });
});

test("recomputes when an early gap is filled, and discards a title after branch replacement", async () => {
  const late = { ...userEvent("late", "g2", 3), event_seq: 3 };
  const start = { ...userEvent("start", "g1", 1), event_seq: 1, blocks: [] };
  const gap = { ...userEvent("now first", "g2", 2), event_seq: 2 };
  await mergeTimelineEvents(scope, [late]);
  await mergeTimelineEvents(scope, [start]);
  expect((await listTimelineSessions())[0]).not.toHaveProperty("firstUserPreview");
  await mergeTimelineEvents(scope, [gap]);
  expect((await listTimelineSessions())[0]).toMatchObject({ firstUserPreview: "now first", preview: "late" });
  await replaceTimelineEvents(scope, [{ ...late, event_id: "new-branch-tail" }]);
  expect((await listTimelineSessions())[0]).not.toHaveProperty("firstUserPreview");
  await mergeTimelineEvents(scope, [{ ...gap, event_id: "new-first", event_seq: 1 }]);
  expect((await listTimelineSessions())[0]).toHaveProperty("firstUserPreview", "now first");
  await clearScope(scope);
  expect(await listTimelineSessions()).toEqual([]);
});

test("does not rescan a long unlabelled prefix on ordinary tail writes; regular history read can complete it", async () => {
  const db = getPwaDatabase();
  await mergeTimelineEvents(scope, Array.from({ length: 32 }, (_, index) => ({
    ...customEvent(`custom-${index + 1}`, index + 1, {}), event_seq: index + 1,
  })));
  const where = vi.spyOn(db.events, "where");
  try {
    await mergeTimelineEvents(scope, [{ ...userEvent("first readable after budget", "group", 33), event_seq: 33 }]);
    // 序号索引只用于冲突核对，不再查询开头范围。
    expect(where.mock.calls.filter(([index]) => String(index) === "[deviceId+endpointId+sessionId+eventSeq]")).toHaveLength(1);
    expect((await listTimelineSessions())[0]).not.toHaveProperty("firstUserPreview");
  } finally {
    where.mockRestore();
  }
  const notify = vi.fn();
  expect(await loadTimeline(scope, notify)).toHaveLength(33);
  expect(notify).toHaveBeenCalledOnce();
  expect((await listTimelineSessions())[0]).toHaveProperty("firstUserPreview", "first readable after budget");

  await mergeTimelineEvents(scope, [{ ...customEvent("custom-1", 1, {}), event_seq: 1 }]);
  expect((await listTimelineSessions())[0]).toHaveProperty("firstUserPreview", "first readable after budget");
  await discardTimelineEventsAfter(scope, 32);
  expect((await listTimelineSessions())[0]).not.toHaveProperty("firstUserPreview");
});

test("falls back to timestamp and event id when sequence numbers are missing", () => {
  const first = userEvent("a", "group-a", 100);
  const second = userEvent("b", "group-b", 100);
  const third = userEvent("c", "group-c", 200);

  expect(selectPersistableTimelineEvents(scope, [third, second, first])).toEqual([first, second, third]);
});

test("keeps a stable total order when sequenced and unsequenced events are mixed", () => {
  const first = { ...userEvent("first", "group-1", 300), event_seq: 1 };
  const second = { ...userEvent("second", "group-2", 100), event_seq: 2 };
  const unsequenced = userEvent("unsequenced", "group-legacy", 200);
  const expected = [first, second, unsequenced];
  const permutations = [
    [first, second, unsequenced],
    [first, unsequenced, second],
    [second, first, unsequenced],
    [second, unsequenced, first],
    [unsequenced, first, second],
    [unsequenced, second, first],
  ];

  for (const events of permutations) {
    expect(selectPersistableTimelineEvents(scope, events)).toEqual(expected);
  }
});

test("keeps all formal groups when newer history windows arrive", async () => {
  const first = Array.from({ length: 6 }, (_, index) => userEvent(`event-${index}`, `group-${index}`, index));
  await mergeTimelineEvents(scope, first);
  await mergeTimelineEvents(scope, [userEvent("event-6", "group-6", 6)]);
  expect((await loadTimeline(scope)).map((event) => event.event_id)).toEqual([
    "event-0", "event-1", "event-2", "event-3", "event-4", "event-5", "event-6",
  ]);
});

test("lists stable history summaries across endpoints and sessions", async () => {
  const secondScope = { ...scope, endpointId: "other-endpoint", sessionId: "other-session", leafId: "other-leaf" };
  const otherDeviceScope = { ...scope, deviceId: "other-device" };
  await mergeTimelineEvents(scope, [userEvent("first", "group", 1)]);
  await mergeTimelineEvents(secondScope, [userEvent("second", "group", 3, secondScope)]);
  await mergeTimelineEvents(otherDeviceScope, [userEvent("hidden", "group", 4, otherDeviceScope)]);

  const summaries = await listTimelineSessions(scope.deviceId);
  expect(summaries).toHaveLength(2);
  expect(summaries.map((summary) => summary.endpointId)).toEqual([secondScope.endpointId, scope.endpointId]);
  expect(summaries[0]).toMatchObject({ sessionId: secondScope.sessionId, leafId: secondScope.leafId, eventCount: 1, preview: "second" });
});

test("only backfills missing creation times on still-paired and unchanged cache generations", async () => {
  const db = getPwaDatabase();
  const device = { id: makePwaDeviceId(scope.deviceId), deviceId: scope.deviceId, relayUrl: "ws://127.0.0.1", pairedAt: "2026-01-01" };
  const id = makeTimelineScopeId(scope);
  await db.devices.put(device);
  await mergeTimelineEvents(scope, [userEvent("old", "group", 10)]);
  const [stale] = await listTimelineSessions();
  const update = (history: typeof stale, createdAt = 0) => saveTimelineSessionOrder([{ history, createdAt }]);
  expect(stale).not.toHaveProperty("createdAt");

  await clearScope(scope);
  expect(await update(stale)).toBe(false);
  expect(await db.sessions.get(id)).toBeUndefined();
  await mergeTimelineEvents(scope, [userEvent("replacement", "group", 20)]);
  const [current] = await listTimelineSessions();
  expect(current.cacheGeneration).not.toBe(stale.cacheGeneration);
  expect(await update(stale)).toBe(false);

  await db.devices.delete(device.id);
  expect(await update(current)).toBe(false);
  await db.devices.put(device);
  const previous = await db.sessions.get(id);
  expect(await update(current)).toBe(true);
  expect(await update(current, 99)).toBe(false);
  expect(await db.sessions.get(id)).toEqual({ ...previous, createdAt: 0 });
  expect(await saveTimelineSessionOrder([{ history: current, pinnedAt: 20 }])).toBe(true);
  expect(await db.sessions.get(id)).toEqual({ ...previous, createdAt: 0, pinnedAt: 20 });
  expect(await saveTimelineSessionOrder([{ history: current }])).toBe(true);
  expect(await db.sessions.get(id)).toEqual({ ...previous, createdAt: 0 });

  await mergeTimelineEvents(scope, [userEvent("added", "group", 30)]);
  expect((await listTimelineSessions())[0]).toMatchObject({ createdAt: 0, updatedAt: 30 });
  await replaceTimelineEvents(scope, [userEvent("replaced", "group", 40)]);
  db.close();
  await openPwaDatabase();
  expect((await listTimelineSessions())[0]).toMatchObject({ createdAt: 0, startedAt: 40, updatedAt: 40 });
});

test("keeps event-only history records untitled", async () => {
  await mergeTimelineEvents(scope, [userEvent("legacy", "group", 1)]);

  const [summary] = await listTimelineSessions(scope.deviceId);
  expect(summary).not.toHaveProperty("name");
});

test("updates a saved name without changing event-derived metadata", async () => {
  await mergeTimelineEvents(scope, [userEvent("first", "group", 10)]);
  const beforeRename = (await listTimelineSessions(scope.deviceId))[0]!;

  await saveTimelineSessionName(scope, "First local title");
  await saveTimelineSessionName(scope, "  Updated local title  ");
  const afterRename = (await listTimelineSessions(scope.deviceId))[0]!;
  expect(afterRename).toMatchObject({
    name: "Updated local title",
    startedAt: beforeRename.startedAt,
    updatedAt: beforeRename.updatedAt,
    eventCount: beforeRename.eventCount,
  });

  await mergeTimelineEvents(scope, [userEvent("second", "group", 20)]);
  expect((await listTimelineSessions(scope.deviceId))[0]).toMatchObject({
    name: "Updated local title",
    updatedAt: 20,
    eventCount: 2,
  });
});

test("saves the last reported model with the session and keeps it through merges and replacements", async () => {
  await mergeTimelineEvents(scope, [userEvent("first", "group", 10)]);
  await saveTimelineSessionName(scope, "Titled");

  await saveTimelineSessionDetails(scope, { model: " Model A ", thinking: "low" });
  await saveTimelineSessionDetails(scope, { model: "Model B" });
  // 空值不覆盖已保存的模型与思考级别。
  await saveTimelineSessionDetails(scope, { model: "  ", thinking: "" });
  expect((await listTimelineSessions(scope.deviceId))[0]).toMatchObject({ name: "Titled", model: "Model B", thinking: "low", eventCount: 1 });

  await mergeTimelineEvents(scope, [userEvent("second", "group", 20)]);
  expect((await listTimelineSessions(scope.deviceId))[0]).toMatchObject({ name: "Titled", model: "Model B", thinking: "low", eventCount: 2 });

  await replaceTimelineEvents(scope, [userEvent("replaced", "group", 30)]);
  expect((await listTimelineSessions(scope.deviceId))[0]).toMatchObject({ name: "Titled", model: "Model B", thinking: "low", eventCount: 1 });
});

test("shares names across leaf changes and isolates sessions", async () => {
  const nextLeaf = { ...scope, leafId: "next-leaf" };
  const nextSession = { ...scope, sessionId: "next-session" };
  await mergeTimelineEvents(scope, [userEvent("base", "group", 1)]);
  await mergeTimelineEvents(nextLeaf, [userEvent("next-leaf", "group", 2, nextLeaf)]);
  await mergeTimelineEvents(nextSession, [userEvent("next-session", "group", 3, nextSession)]);
  await saveTimelineSessionName(scope, "Base title");
  await saveTimelineSessionName(nextSession, "Next session title");

  const summaries = await listTimelineSessions(scope.deviceId);
  const namesById = new Map(summaries.map((summary) => [summary.id, summary.name]));
  expect(namesById.get(makeTimelineScopeId(scope))).toBe("Base title");
  expect(namesById.get(makeTimelineScopeId(nextLeaf))).toBe("Base title");
  expect(namesById.get(makeTimelineScopeId(nextSession))).toBe("Next session title");
});

test("persists saved names after reopening IndexedDB", async () => {
  await mergeTimelineEvents(scope, [userEvent("persisted", "group", 1)]);
  await saveTimelineSessionName(scope, "Persistent title");

  getPwaDatabase().close();
  await openPwaDatabase();

  expect((await listTimelineSessions(scope.deviceId))[0]).toMatchObject({ name: "Persistent title" });
});

test("clears a session name with its scoped events", async () => {
  const retainedScope = { ...scope, sessionId: "retained-session" };
  await mergeTimelineEvents(scope, [userEvent("cleared", "group", 1)]);
  await mergeTimelineEvents(retainedScope, [userEvent("retained", "group", 2, retainedScope)]);
  await saveTimelineSessionName(scope, "Clear me");
  await saveTimelineSessionName(retainedScope, "Keep me");

  await clearScope(scope);

  expect(await loadTimeline(scope)).toEqual([]);
  expect(await getPwaDatabase().sessions.get(makeTimelineScopeId(scope))).toBeUndefined();
  expect(await loadTimeline(retainedScope)).toHaveLength(1);
  expect((await listTimelineSessions(scope.deviceId))[0]).toMatchObject({
    id: makeTimelineScopeId(retainedScope),
    name: "Keep me",
  });
});

test("detects divergent event IDs sharing one stable sequence", () => {
  const existing = [record({ ...userEvent("event-a", "group", 1), event_seq: 7 })];
  const incoming = [record({ ...userEvent("event-b", "group", 1), event_seq: 7 })];
  expect(findTimelineConflict(existing, incoming)?.eventId).toBe("event-b");
});

test("rejects a late old-branch event with an occupied sequence", async () => {
  const oldBranch = { ...scope, leafId: "old-leaf" };
  const nextBranch = { ...scope, leafId: "next-leaf" };
  const current = { ...userEvent("current", "group", 2, nextBranch), event_seq: 7 };
  const late = { ...userEvent("late", "group", 1, oldBranch), event_seq: 7 };

  await replaceTimelineEvents(nextBranch, [current]);
  await expect(mergeTimelineEvents(nextBranch, [late])).rejects.toThrow("conflicting event sequence");
  expect(await loadTimeline(nextBranch)).toEqual([current]);

  getPwaDatabase().close();
  await openPwaDatabase();
  expect(await loadTimeline(nextBranch)).toEqual([current]);
});


test("overwrites a duplicate event ID without deleting saved history", async () => {
  const original = userEvent("event", "group", 1);
  await mergeTimelineEvents(scope, [original]);

  const replacement = { ...original, blocks: [{ type: "text" as const, text: "different" }] };
  await mergeTimelineEvents(scope, [replacement]);

  expect(await loadTimeline(scope)).toEqual([replacement]);
});

test("does not let an older same-ID sequence overwrite a newer revision", async () => {
  const newer = { ...userEvent("event", "group", 2), event_seq: 11 };
  const older = { ...newer, event_seq: 10, blocks: [{ type: "text" as const, text: "older" }] };
  await mergeTimelineEvents(scope, [newer]);
  await mergeTimelineEvents(scope, [older]);
  expect(await loadTimeline(scope)).toEqual([newer]);
});


test("does not let an unnumbered same-ID revision overwrite a numbered event", async () => {
  const numbered = { ...userEvent("event", "group", 2), event_seq: 11 };
  const unnumbered = { ...userEvent("event", "group", 3), blocks: [{ type: "text" as const, text: "unnumbered" }] };
  await mergeTimelineEvents(scope, [numbered]);
  await mergeTimelineEvents(scope, [unnumbered]);
  expect(await loadTimeline(scope)).toEqual([numbered]);
});

test("rejects a batch sequence swap that would downgrade one event", async () => {
  const first = { ...userEvent("first", "group", 1), event_seq: 1 };
  const second = { ...userEvent("second", "group", 2), event_seq: 2 };
  await mergeTimelineEvents(scope, [first, second]);
  const firstMoved = { ...first, event_seq: 2 };
  const secondMoved = { ...second, event_seq: 1 };
  await expect(mergeTimelineEvents(scope, [firstMoved, secondMoved])).rejects.toThrow("conflicting event sequence");
  expect(await loadTimeline(scope)).toEqual([first, second]);
});


test("allows an event to move sequences before another event takes the released sequence", async () => {
  const first = { ...userEvent("first", "group", 1), event_seq: 7 };
  await mergeTimelineEvents(scope, [first]);
  const moved = { ...first, event_seq: 8, blocks: [{ type: "text" as const, text: "moved" }] };
  await mergeTimelineEvents(scope, [moved]);
  const replacement = { ...userEvent("replacement", "group", 2), event_seq: 7 };
  await mergeTimelineEvents(scope, [replacement]);

  expect(await loadTimeline(scope)).toEqual([replacement, moved]);
  expect(await getPwaDatabase().sessions.get(makeTimelineScopeId(scope))).toMatchObject({ eventCount: 2 });
});

test("recomputes summary sources after a revision changes preview and time order", async () => {
  const first = { ...userEvent("first", "group", 1), event_seq: 1 };
  const latest = { ...userEvent("latest", "group", 2), event_seq: 2 };
  await mergeTimelineEvents(scope, [first, latest]);

  const withoutPreview = { ...latest, blocks: [] };
  await mergeTimelineEvents(scope, [withoutPreview]);
  expect(await getPwaDatabase().sessions.get(makeTimelineScopeId(scope))).toMatchObject({
    eventCount: 2,
    preview: "first",
    previewEventId: "first",
    firstEventId: "first",
    lastEventId: "latest",
  });

  const movedFirst = { ...first, event_seq: 3, timestamp: 3, blocks: [{ type: "text" as const, text: "moved first" }] };
  await mergeTimelineEvents(scope, [movedFirst]);
  expect(await getPwaDatabase().sessions.get(makeTimelineScopeId(scope))).toMatchObject({
    eventCount: 2,
    startedAt: 2,
    updatedAt: 3,
    preview: "moved first",
    previewEventId: "first",
    firstEventId: "latest",
    lastEventId: "first",
  });
});


test("is idempotent for duplicate formal events", async () => {
  const event = userEvent("event", "group", 1);
  await mergeTimelineEvents(scope, [event, event]);
  await mergeTimelineEvents(scope, [event]);

  expect(await loadTimeline(scope)).toEqual([event]);
});

test("atomically replaces the current branch projection while preserving the session name", async () => {
  const nextLeaf = { ...scope, leafId: "next-leaf" };
  await mergeTimelineEvents(scope, [userEvent("old-1", "old", 1), userEvent("old-2", "old", 2)]);
  await saveTimelineSessionName(scope, "Pinned session");
  const replacement = userEvent("new-1", "new", 3, nextLeaf);

  await replaceTimelineEvents(nextLeaf, [replacement]);

  expect(await loadTimeline(scope)).toEqual([replacement]);
  expect(await loadTimeline(nextLeaf)).toEqual([replacement]);
  expect(await getPwaDatabase().events.where("[deviceId+endpointId+sessionId]").equals([scope.deviceId, scope.endpointId, scope.sessionId]).count()).toBe(1);
  expect(await getPwaDatabase().sessions.get(makeTimelineScopeId(scope))).toMatchObject({
    name: "Pinned session",
    leafId: nextLeaf.leafId,
    eventCount: 1,
    preview: "new-1",
  });
});

test("persists an empty replacement as the current session projection", async () => {
  const emptyBranch = { ...scope, leafId: null };
  await mergeTimelineEvents(scope, [userEvent("old", "old", 1)]);
  await saveTimelineSessionName(scope, "Keep the title");

  await replaceTimelineEvents(emptyBranch, []);

  expect(await loadTimeline(scope)).toEqual([]);
  expect(await getPwaDatabase().sessions.get(makeTimelineScopeId(scope))).toMatchObject({
    name: "Keep the title",
    leafId: null,
    eventCount: 0,
  });
  expect(await listTimelineSessions(scope.deviceId)).toEqual([]);
});

test("roundtrips null leaf events and clears the stable session projection", async () => {
  const emptyLeaf = { ...scope, leafId: null };
  const first = userEvent("first", "g1", 1, emptyLeaf);
  const second = userEvent("second", "g2", 2, emptyLeaf);
  await mergeTimelineEvents(emptyLeaf, [first]);
  await mergeTimelineEvents(emptyLeaf, [second]);
  await mergeTimelineEvents(scope, [userEvent("retained", "g3", 3)]);
  const replacement = { ...first, blocks: [{ type: "text" as const, text: "edited" }] };
  await mergeTimelineEvents(emptyLeaf, [replacement]);
  getPwaDatabase().close();
  await openPwaDatabase();
  expect(await loadTimeline(emptyLeaf)).toEqual([replacement, second, userEvent("retained", "g3", 3)]);
  expect((await listTimelineSessions()).find((entry) => entry.sessionId === emptyLeaf.sessionId)).toMatchObject({ eventCount: 3, preview: "retained", leafId: null });
  await clearScope(emptyLeaf);
  expect(await loadTimeline(emptyLeaf)).toEqual([]);
  expect(await getPwaDatabase().sessions.get(makeTimelineScopeId(emptyLeaf))).toBeUndefined();
  expect(await loadTimeline(scope)).toEqual([]);
});

test("reads the latest saved sequence and discards records past a regressed head", async () => {
  const other = { ...scope, sessionId: "other" };
  const latestSequence = async (target: TimelineScope) => (await latestTimelineEvent(target))?.event_seq ?? 0;
  expect(await latestTimelineEvent(scope)).toBeNull();
  await mergeTimelineEvents(scope, [1, 2, 3, 4].map((seq) => ({ ...userEvent(`e-${seq}`, "group", seq), event_seq: seq })));
  await mergeTimelineEvents(other, [{ ...userEvent("o-9", "group", 9, other), event_seq: 9 }]);
  await saveTimelineSessionName(scope, "Kept name");
  expect(await latestTimelineEvent(scope)).toMatchObject({ event_id: "e-4", event_seq: 4 });

  await discardTimelineEventsAfter(scope, 2);
  expect((await loadTimeline(scope)).map((event) => event.event_seq)).toEqual([1, 2]);
  expect(await latestSequence(scope)).toBe(2);
  const summary = (await listTimelineSessions(scope.deviceId)).find((session) => session.sessionId === scope.sessionId);
  expect(summary).toMatchObject({ eventCount: 2, name: "Kept name", updatedAt: 2, preview: "e-2" });
  // 其他会话不受影响。
  expect(await latestSequence(other)).toBe(9);

  await discardTimelineEventsAfter(scope, 0);
  expect(await loadTimeline(scope)).toEqual([]);
  expect((await listTimelineSessions(scope.deviceId)).some((session) => session.sessionId === scope.sessionId)).toBe(false);
});

test("bounded reads keep saved gaps, while unverified branches cannot be previewed", async () => {
  const rows = [1, 10, 11, 12, 50, 51].map(seq => ({ ...userEvent(`e-${seq}`, "group", seq), event_seq: seq }));
  await mergeTimelineEvents(scope, rows);
  const window = { start: 10, end: 50, limit: 2, preview: true };
  expect((await loadTimeline(scope, undefined, window)).map(event => event.event_seq)).toEqual([12, 50]);
  expect((await loadTimeline(scope, undefined, { ...window, forward: true })).map(event => event.event_seq)).toEqual([10, 11]);
  const checkpoint = await ensureTimelineBranchCheckpoint(scope);
  expect(await loadTimeline(scope, undefined, window)).toEqual([]);
  expect(await loadTimeline(scope, undefined, { ...window, preview: false })).toHaveLength(2);
  await clearTimelineBranchCheckpoint(scope, checkpoint!);
  expect(await loadTimeline(scope, undefined, window)).toHaveLength(2);
});

test("keeps a pending branch checkpoint across merges and renames until it is verified or replaced", async () => {
  const numbered = (seq: number, id = `e-${seq}`) => ({ ...userEvent(id, "group", seq), event_seq: seq });
  expect(await ensureTimelineBranchCheckpoint(scope)).toBeNull();
  await mergeTimelineEvents(scope, [1, 2, 3].map((seq) => numbered(seq)));
  const checkpoint = { eventSeq: 3, eventId: "e-3" };
  expect(await ensureTimelineBranchCheckpoint(scope)).toEqual(checkpoint);

  // 补齐写入更新的记录后，仍返回原检查点，而不是新的最新记录。
  await mergeTimelineEvents(scope, [numbered(4, "branch-4")]);
  await saveTimelineSessionName(scope, "Kept name");
  await discardTimelineEventsAfter(scope, 4);
  expect(await ensureTimelineBranchCheckpoint(scope)).toEqual(checkpoint);
  expect((await listTimelineSessions())[0]).toMatchObject({ name: "Kept name", eventCount: 4 });

  // 只清除与核对时一致的检查点。
  await clearTimelineBranchCheckpoint(scope, { eventSeq: 3, eventId: "other" });
  expect(await ensureTimelineBranchCheckpoint(scope)).toEqual(checkpoint);
  await clearTimelineBranchCheckpoint(scope, checkpoint);
  expect(await ensureTimelineBranchCheckpoint(scope)).toEqual({ eventSeq: 4, eventId: "branch-4" });

  // 整段替换后的记录来自当前分支，检查点随之清除。
  await replaceTimelineEvents(scope, [numbered(1, "fresh-1")]);
  expect((await getPwaDatabase().sessions.get(makeTimelineScopeId(scope)))?.branchCheckpoint).toBeUndefined();
  expect(await ensureTimelineBranchCheckpoint(scope)).toEqual({ eventSeq: 1, eventId: "fresh-1" });
});

test("serializes renames with event summary updates", async () => {
  await mergeTimelineEvents(scope, [userEvent("first", "g1", 1)]);
  await Promise.all([
    saveTimelineSessionName(scope, "Renamed"),
    mergeTimelineEvents(scope, [userEvent("second", "g2", 2)]),
  ]);
  expect((await listTimelineSessions())[0]).toMatchObject({ name: "Renamed", eventCount: 2, preview: "second", updatedAt: 2 });
});

test.each([10, 1_000, 10_000])("keeps single-event merge reads bounded with %i saved events", async (size) => {
  const db = getPwaDatabase();
  const seeded = Array.from({ length: size }, (_, index) => record({
    ...userEvent(`seed-${index}`, `group-${index}`, index + 1),
    event_seq: index + 1,
  }));
  await db.events.bulkPut(seeded);
  await db.sessions.put({
    id: makeTimelineScopeId(scope),
    ...scope,
    startedAt: 1,
    updatedAt: size,
    eventCount: size,
    preview: `seed-${size - 1}`,
    previewEventId: `seed-${size - 1}`,
    firstEventId: "seed-0",
    lastEventId: `seed-${size - 1}`,
  });

  let materializedRecords = 0;
  let materializedBytes = 0;
  const readingHook = (value: PwaTimelineEventRecord | undefined) => {
    if (value) {
      materializedRecords += 1;
      materializedBytes += JSON.stringify(value).length;
    }
    return value;
  };
  db.events.hook("reading", readingHook);
  const baselineStartedAt = performance.now();
  await db.events.where("[deviceId+endpointId+sessionId]").equals([scope.deviceId, scope.endpointId, scope.sessionId]).toArray();
  const baseline = {
    queryCount: 1,
    materializedRecords,
    materializedBytes,
    durationMs: performance.now() - baselineStartedAt,
  };
  materializedRecords = 0;
  materializedBytes = 0;
  const bulkGet = vi.spyOn(db.events, "bulkGet");
  const where = vi.spyOn(db.events, "where");
  const startedAt = performance.now();
  try {
    await mergeTimelineEvents(scope, [{
      ...userEvent(`appended-${size}`, "appended", size + 1),
      event_seq: size + 1,
    }]);
  } finally {
    db.events.hook("reading").unsubscribe(readingHook);
  }
  const durationMs = performance.now() - startedAt;
  const queryCount = bulkGet.mock.calls.length + where.mock.calls.length;
  bulkGet.mockRestore();
  where.mockRestore();

  expect(baseline.materializedRecords).toBe(size);
  expect(materializedRecords).toBe(3);
  expect(materializedBytes).toBeLessThanOrEqual(2_048);
  expect(queryCount).toBe(4);
  expect((await db.sessions.get(makeTimelineScopeId(scope)))?.eventCount).toBe(size + 1);
  console.info(JSON.stringify({ size, baseline, optimized: { queryCount, materializedRecords, materializedBytes, durationMs } }));
});


test("omits runtime identity from the persistent key", () => {
  expect(makeTimelineScopeId({ ...scope, leafId: null })).toBe(makeTimelineScopeId({ ...scope, leafId: "null" }));
  expect(makePwaTimelineEventId(scope, "event/1")).toBe("device:endpoint:session:event%2F1");
});

function attachmentDescriptor(attachmentId: string): AttachmentDescriptor {
  return { attachment_id: attachmentId, file_name: `${attachmentId}.png`, mime_type: "image/png", byte_length: 4, sha256: "a".repeat(64) };
}
function attachmentMetadata(clientRequestId: string, text: string, attachmentId: string): AttachmentMetadata {
  return { version: 1, client_request_id: clientRequestId, sender_ref: "owner", text, attachments: [attachmentDescriptor(attachmentId)] };
}
function customEvent(eventId: string, timestamp: number, payload: unknown): TimelineEvent {
  return { event_id: eventId, session_id: scope.sessionId, leaf_id: scope.leafId, timestamp, kind: "custom", payload: payload as TimelineEvent extends { payload: infer P } ? P : never, truncated: false };
}
function metadataEvent(eventId: string, timestamp: number, value: AttachmentMetadata): TimelineEvent {
  return customEvent(eventId, timestamp, { custom_type: ATTACHMENT_METADATA_TYPE, data: value });
}
function bindingEvent(eventId: string, timestamp: number, clientRequestId: string, messageId: string): TimelineEvent {
  return customEvent(eventId, timestamp, { custom_type: ATTACHMENT_MESSAGE_TYPE, data: { version: 1, client_request_id: clientRequestId, sender_ref: "owner", message_id: messageId } });
}
function attachmentUserEvent(messageId: string, leafId: string, timestamp: number): UserTimelineEvent {
  return { event_id: messageId, message_id: messageId, session_id: scope.sessionId, leaf_id: leafId, timestamp, group_id: "group", kind: "user", blocks: [{ type: "text", text: messageId }], origin: "pwa", delivery: "normal", status: "committed", sender_ref: "owner" };
}

test("a single indexed user row finds distant binding and metadata without adding them to the page or leaking another session", async () => {
  const metadata = attachmentMetadata("req", "file", "asset");
  const rows = [
    { ...metadataEvent("meta", 1, metadata), event_seq: 1 },
    { ...attachmentUserEvent("msg", scope.leafId!, 1001), event_seq: 1001 },
    { ...bindingEvent("bind", 2050, "req", "msg"), event_seq: 2050 },
  ];
  await mergeTimelineEvents(scope, rows);
  const other = { ...scope, sessionId: "other" };
  await mergeTimelineEvents(other, rows.map(e => ({ ...e, session_id: "other", event_id: `other-${e.event_id}` })));
  const related = new Map<string, TimelineEvent>();
  const page = await loadTimeline(scope, undefined, { start: 1001, end: 1001, limit: 1, related });
  expect(page.map(event => event.event_id)).toEqual(["msg"]);
  expect([...related.keys()].sort()).toEqual(["bind", "meta"]);
  const projection = projectAttachmentMetadata([...page, ...related.values()].map(event => ({ kind: "event", event })));
  expect(projection.messages.get(attachmentMessageKey(scope.sessionId, "msg"))).toEqual(metadata);
});

test("persists only trustworthy attachment body and invalidates it if the binding is discarded", async () => {
  const sidecar = { ...metadataEvent("meta", 1, attachmentMetadata("req", "Keep draft.txt", "file")), event_seq: 1 };
  const projected = { ...attachmentUserEvent("msg", scope.leafId!, 2), event_seq: 2,
    blocks: [{ type: "text" as const, text: "Keep draft.txt\nfile.png" }] };
  const binding = { ...bindingEvent("bind", 3, "req", "msg"), event_seq: 3 };
  await mergeTimelineEvents(scope, [sidecar, projected]);
  expect((await listTimelineSessions())[0]).not.toHaveProperty("firstUserPreview");
  await mergeTimelineEvents(scope, [binding]);
  expect((await listTimelineSessions())[0]).toMatchObject({ firstUserPreview: "Keep draft.txt", preview: "Keep draft.txt file.png" });
  await discardTimelineEventsAfter(scope, 2);
  expect((await listTimelineSessions())[0]).not.toHaveProperty("firstUserPreview");
});

test("roundtrips attachment metadata and bindings across leaves and pages into projected messages", async () => {
  const firstLeaf = { ...scope, leafId: "first-leaf" };
  const secondLeaf = { ...scope, leafId: "second-leaf" };
  const first = attachmentMetadata("req-a", "first", "a1");
  const second = attachmentMetadata("req-b", "second", "b1");
  // 分页式多次写入，且 metadata / binding / user 分处不同 leaf，重载后仍应各自关联。
  await mergeTimelineEvents(firstLeaf, [metadataEvent("meta-a", 1, first)]);
  await mergeTimelineEvents(secondLeaf, [metadataEvent("meta-b", 2, second)]);
  await mergeTimelineEvents(firstLeaf, [attachmentUserEvent("msg-a", firstLeaf.leafId, 3), bindingEvent("bind-a", 4, "req-a", "msg-a")]);
  await mergeTimelineEvents(secondLeaf, [attachmentUserEvent("msg-b", secondLeaf.leafId, 5), bindingEvent("bind-b", 6, "req-b", "msg-b")]);

  getPwaDatabase().close();
  await openPwaDatabase();

  const reloaded = await loadTimeline(scope);
  expect(reloaded.map((event) => event.event_id)).toEqual(["meta-a", "meta-b", "msg-a", "bind-a", "msg-b", "bind-b"]);
  const projection = projectAttachmentMetadata(reloaded.map((event) => ({ kind: "event" as const, event })));
  expect(projection.requests.size).toBe(2);
  expect(projection.messages.size).toBe(2);
  expect(projection.messages.get(attachmentMessageKey(scope.sessionId, "msg-a"))).toEqual(first);
  expect(projection.messages.get(attachmentMessageKey(scope.sessionId, "msg-b"))).toEqual(second);
});
