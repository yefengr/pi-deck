import { beforeEach, expect, test } from "vitest";
import type { TimelineEvent } from "@pi-deck/protocol/session";
import { getPwaDatabase } from "./db";
import { bindLiveHistory, clearScope, clearTimelineBranchCheckpoint, discardTimelineEventsAfter, ensureTimelineBranchCheckpoint, invalidateTimelineSessionContext,
  listTimelineSessions, makeTimelineScopeId, mergeTimelineEvents, replaceTimelineEvents, saveTimelineSessionDetails,
  saveTimelineSessionName, type TimelineScope } from "./timeline-store";
import { commitManagedHistory, inspectManagedHistory } from "./managed-history-cache";

const scope: TimelineScope = { deviceId: "computer", endpointId: "00000000-0000-4000-8000-000000000001", sessionId: "00000000-0000-4000-8000-000000000002", leafId: "leaf" };
const id = makeTimelineScopeId(scope);
const db = getPwaDatabase();
const event = (seq: number, text = `正文 ${seq} 📂`): TimelineEvent => ({
  session_id: scope.sessionId, leaf_id: scope.leafId, event_id: `e${seq}`, event_seq: seq, timestamp: 100 + seq,
  group_id: `g${seq}`, kind: "assistant", status: "complete", blocks: [{ type: "text", text }],
});
beforeEach(async () => { await db.events.clear(); await db.sessions.clear(); });
async function check(count: number) {
  const record = (await db.sessions.get(id))!;
  const events = await db.events.toArray();
  expect(record.eventCount).toBe(count);
  expect(events).toHaveLength(count);
  expect(record.cacheEventBytes).toBe(events.reduce((sum, row) => sum + new TextEncoder().encode(JSON.stringify(row)).byteLength, 0));
  expect(record.cacheGeneration).toBeTruthy();
  expect(record.cacheRevision).toBeTruthy();
  return record;
}

test("空摘要、重复序号更新、换支、回退逐次精确计量，后台保存不刷新最近访问", async () => {
  await saveTimelineSessionDetails(scope, { name: "名称" });
  const first = await check(0);
  await mergeTimelineEvents(scope, [event(5), event(3), event(4)]);
  const previous = await check(3);
  await db.sessions.update(id, { lastAccessedAt: 888 });
  await mergeTimelineEvents(scope, [event(3, "修订".repeat(100)), event(2)]);
  const changed = await check(4);
  expect(changed.cacheRevision).not.toBe(previous.cacheRevision);
  await saveTimelineSessionName(scope, "新名");
  await saveTimelineSessionDetails(scope, { model: "model" });
  const checkpoint = await ensureTimelineBranchCheckpoint(scope);
  await clearTimelineBranchCheckpoint(scope, checkpoint!);
  await discardTimelineEventsAfter(scope, 3);
  await check(2);
  await replaceTimelineEvents(scope, [event(2, "替换")]);
  await listTimelineSessions();
  expect(await check(1)).toMatchObject({ lastAccessedAt: 888, cacheGeneration: first.cacheGeneration });
  await discardTimelineEventsAfter(scope, 0);
  await check(0);
  await clearScope(scope);
  await mergeTimelineEvents(scope, [event(1)]);
  expect((await check(1)).cacheGeneration).not.toBe(first.cacheGeneration);
});

test("消息摘要、普通叶推进和正文替换保留状态；已知换支只撤销上下文", async () => {
  await bindLiveHistory(scope)(async () => {});
  const status = { context: { tokens: 120, window: 1000, auto_compact: true, level: "normal" as const }, branch: "master", updatedAt: 700,
    usage: { input: 777, output: 42, cache_read: 0, cache_write: 0, cost: 1, cache_hit_rate_session: null, cache_hit_rate_latest: null } };
  await saveTimelineSessionDetails(scope, { model: "confirmed", thinking: "medium", lastStatus: status });
  await mergeTimelineEvents(scope, [event(2)]);
  const newLeaf = { ...scope, leafId: "new-leaf" };
  await mergeTimelineEvents(newLeaf, [{ ...event(3), leaf_id: newLeaf.leafId }]);
  expect(await check(2)).toMatchObject({ updatedAt: 103, model: "confirmed", thinking: "medium", lastStatus: status });
  await replaceTimelineEvents(newLeaf, [{ ...event(4), leaf_id: newLeaf.leafId }]);
  expect(await check(1)).toMatchObject({ updatedAt: 104, lastStatus: status });
  await discardTimelineEventsAfter(newLeaf, 3);
  expect(await check(0)).toMatchObject({ model: "confirmed", thinking: "medium", lastStatus: { ...status, context: null } });
  await saveTimelineSessionDetails(newLeaf, { lastStatus: { ...status, updatedAt: 800 } });
  await invalidateTimelineSessionContext(newLeaf);
  expect(await check(0)).toMatchObject({ lastStatus: { ...status, context: null, updatedAt: 800 } });
});

test("正文重建保留完整展示，历史列表不携带扩展和额度", async () => {
  await mergeTimelineEvents(scope, [event(1)]);
  const display = { modelDisplay: { provider: "pm", modelId: "m" }, displayMeta: { pairedAt: "paired" },
    quotaSnapshot: { projectId: "p", groupId: "g", batch: "batch", rows: [{ id: "account" }] },
    lastStatus: { context: null, branch: null, updatedAt: 700, extensions: [{ label: "job", text: "done" }],
      usage: { input: 3, output: 4, cache_read: 0, cache_write: 0, cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null } } };
  await db.sessions.update(id, { ...display, name: "name", model: "model", thinking: "high" });
  await mergeTimelineEvents(scope, [event(2)]);
  expect(await check(2)).toMatchObject(display);
  await replaceTimelineEvents(scope, [event(3)]);
  expect(await check(1)).toMatchObject(display);
  const [summary] = await listTimelineSessions(scope.deviceId);
  expect(summary).toMatchObject({ name: "name", model: "model", thinking: "high" });
  for (const field of Object.keys(display)) expect(summary).not.toHaveProperty(field);
});

test("新握手才建立新代次；旧写入不能在清理后或重新打开后回填正文、摘要与名称", async () => {
  const writer = bindLiveHistory(scope);
  expect(await writer(() => mergeTimelineEvents(scope, [event(1)]))).toBe(true);
  await clearScope(scope);
  expect(await writer(() => saveTimelineSessionName(scope, "过期"))).toBe(false);
  expect(await db.sessions.count()).toBe(0);
  const fresh = bindLiveHistory(scope);
  expect(await fresh(() => mergeTimelineEvents(scope, [event(2)]))).toBe(true);
  expect(await writer(() => replaceTimelineEvents(scope, [event(1)]))).toBe(false);
  expect(await writer(() => saveTimelineSessionDetails(scope, { name: "过期" }))).toBe(false);
  expect((await check(1)).name).toBeUndefined();
  expect((await db.events.toArray()).map(row => row.eventSeq)).toEqual([2]);
});

test("实际阅读时间的并发更新不会让正确的只读回包失效或丢失时间", async () => {
  await mergeTimelineEvents(scope, [event(1)]);
  const stamp = await inspectManagedHistory(scope);
  await db.sessions.update(id, { lastAccessedAt: 12345 });
  await commitManagedHistory(scope, stamp, { slot_id: scope.endpointId, session_id: scope.sessionId,
    leaf_id: "leaf", head_seq: 2, snapshot_id: "snap", start_seq: 2, end_seq: 2, events: [event(2)], fragments: [],
    earlier_cursor: "before", checkpoint_match: true }, () => true);
  expect((await check(2)).lastAccessedAt).toBe(12345);
});
