import { beforeEach, expect, test, vi } from "vitest";
import type { SessionHistoryPage } from "@pi-deck/protocol/control";
import type { TimelineEvent } from "../pi-deck/protocol-v2/schema";
import { getPwaDatabase, makePwaDeviceId, openPwaDatabase, type PwaTimelineEventRecord } from "./db";
import { commitManagedHistory, inspectManagedHistory } from "./managed-history-cache";
import {
  saveTimelineSessionOrder, ensureTimelineBranchCheckpoint, listTimelineSessions, loadTimeline, makePwaTimelineEventId,
  makeTimelineScopeId, mergeTimelineEvents, replaceTimelineEvents, saveTimelineSessionDetails, type TimelineScope,
} from "./timeline-store";

const scope: TimelineScope = {
  deviceId: "Mac", endpointId: "11111111-1111-4111-8111-111111111111",
  sessionId: "22222222-2222-4222-8222-222222222222", leafId: null,
};
function event(seq: number, prefix = "old", leaf: string | null = "leaf", target = scope): TimelineEvent {
  return {
    session_id: target.sessionId, leaf_id: leaf, event_id: `${prefix}-${seq}`, event_seq: seq,
    timestamp: seq, group_id: `g-${seq}`, kind: "assistant", status: "complete",
    blocks: [{ type: "text", text: `${prefix} ${seq}` }],
  };
}
function events(start: number, end: number, prefix = "old", leaf: string | null = "leaf", target = scope): TimelineEvent[] {
  return Array.from({ length: end - start + 1 }, (_, index) => event(start + index, prefix, leaf, target));
}
function page(start: number, end: number, head = end, extra: Partial<SessionHistoryPage> = {}): SessionHistoryPage {
  return {
    slot_id: scope.endpointId, session_id: scope.sessionId, leaf_id: "leaf", snapshot_id: "snapshot",
    head_seq: head, start_seq: start, end_seq: end, events: head ? events(start, end) : [], fragments: [],
    ...(start > 1 ? { earlier_cursor: "earlier" } : {}), ...(end < head ? { later_cursor: "later" } : {}), ...extra,
  };
}
async function seed(start = 1, end = 100, target = scope) {
  await mergeTimelineEvents(target, events(start, end, "old", "leaf", target));
}
async function saved(target = scope) {
  return (await loadTimeline(target)).map(item => item.event_id);
}
async function details(id: string, target = scope) {
  await getPwaDatabase().toolDetails.put({
    id, ownerId: "owner", deviceId: target.deviceId, endpointId: target.endpointId, sessionId: target.sessionId,
    text: "private cached tool", bytes: 19, usedAt: 1,
  });
}

beforeEach(async () => {
  await openPwaDatabase();
  const db = getPwaDatabase();
  await Promise.all([db.devices.clear(), db.sessions.clear(), db.events.clear(), db.toolDetails.clear()]);
});

test("无缓存与可信空可建立摘要，每次返回下一页可直接使用的检查点", async () => {
  const empty = await commitManagedHistory(scope, await inspectManagedHistory(scope), page(0, 0, 0), () => true);
  expect(empty.record.eventCount).toBe(0);
  expect(empty.stamp.checkpoint).toBeUndefined();
  expect(empty.replaced).toBe(false);
  const first = await commitManagedHistory(scope, empty.stamp, page(90, 120), () => true);
  expect(first.record).toMatchObject({ leafId: "leaf", eventCount: 31 });
  expect(first.stamp).toMatchObject({ count: 31, checkpoint: { event_seq: 120, event_id: "old-120" } });
  const earlier = await commitManagedHistory(scope, first.stamp, page(58, 89, 120, { checkpoint_match: true }), () => true);
  expect(earlier.record.eventCount).toBe(63);
  expect(earlier.stamp.checkpoint).toEqual(first.stamp.checkpoint);
});

test("补存会话创建时间和置顶不影响正在分页的正文检查点", async () => {
  const db = getPwaDatabase();
  await db.devices.put({ id: makePwaDeviceId(scope.deviceId), deviceId: scope.deviceId, relayUrl: "ws://127.0.0.1", pairedAt: "2026-01-01" });
  const first = await commitManagedHistory(scope, await inspectManagedHistory(scope), page(90, 120), () => true);
  const [history] = await listTimelineSessions();
  expect(await saveTimelineSessionOrder([{ history, createdAt: 5, pinnedAt: 8 }])).toBe(true);
  expect(await inspectManagedHistory(scope)).toEqual(first.stamp);
  const earlier = await commitManagedHistory(scope, first.stamp, page(58, 89, 120, { checkpoint_match: true }), () => true);
  expect(earlier.record).toMatchObject({ eventCount: 63, createdAt: 5, pinnedAt: 8 });
  expect(earlier.stamp.checkpoint).toEqual(first.stamp.checkpoint);
});

test("旧1-100，新分支81-120，首批90-120必须整体替换，不能夹带旧81-89", async () => {
  await seed();
  await saveTimelineSessionDetails(scope, { name: "用户名称", model: "模型", thinking: "high" });
  await ensureTimelineBranchCheckpoint(scope);
  await details("invalid-tool");
  const other = { ...scope, deviceId: "other" };
  await seed(1, 2, other);
  await details("other-tool", other);
  const result = await commitManagedHistory(scope, await inspectManagedHistory(scope), page(90, 120, 120, {
    events: events(90, 120, "new"), checkpoint_match: false,
  }), () => true);
  expect(result.replaced).toBe(true);
  expect(await saved()).toEqual(events(90, 120, "new").map(item => item.event_id));
  expect(result.record).toMatchObject({ name: "用户名称", model: "模型", thinking: "high", eventCount: 31 });
  expect(result.record.branchCheckpoint).toBeUndefined();
  expect((await getPwaDatabase().toolDetails.toArray()).map(item => item.id)).toEqual(["other-tool"]);
  expect(await saved(other)).toEqual(["old-1", "old-2"]);
});

test("检查点匹配容许不重叠页和显式缺口，叶变化不清空旧记录", async () => {
  await seed(1, 20);
  await details("retained");
  await ensureTimelineBranchCheckpoint(scope);
  const result = await commitManagedHistory(scope, await inspectManagedHistory(scope), page(90, 120, 120, {
    leaf_id: "new-leaf", events: events(90, 120, "old", "new-leaf"), checkpoint_match: true,
  }), () => true);
  expect(result.replaced).toBe(false);
  expect(result.record).toMatchObject({ leafId: "new-leaf", eventCount: 51 });
  expect(result.record.branchCheckpoint).toBeUndefined();
  expect(await saved()).toEqual([...events(1, 20), ...events(90, 120)].map(item => item.event_id));
  expect(await getPwaDatabase().toolDetails.count()).toBe(1);
});

test("真实检查点确认回退后才可整体替换，包括权威空历史", async () => {
  await seed();
  const result = await commitManagedHistory(scope, await inspectManagedHistory(scope), page(20, 40, 40, {
    checkpoint_match: false,
  }), () => true);
  expect(result.replaced).toBe(true);
  expect(await saved()).toEqual(events(20, 40).map(item => item.event_id));
  const empty = await commitManagedHistory(scope, result.stamp, page(0, 0, 0, { checkpoint_match: false }), () => true);
  expect(empty.record.eventCount).toBe(0);
  expect(empty.stamp.checkpoint).toBeUndefined();
  expect(await saved()).toEqual([]);
});

test("非空缓存缺回执、或无检查点的空回包不能覆盖本地", async () => {
  await seed();
  const stamp = await inspectManagedHistory(scope);
  for (const bad of [page(90, 120), page(0, 0, 0)]) {
    await expect(commitManagedHistory(scope, stamp, bad, () => true)).rejects.toThrow();
  }
  expect(await saved()).toHaveLength(100);
  await getPwaDatabase().events.update(makePwaTimelineEventId(scope, "old-100"), {
    eventSeq: undefined, event: { ...event(100), event_seq: undefined },
  });
  const unnumbered = await inspectManagedHistory(scope);
  expect(unnumbered.usable).toBe(false);
  await expect(commitManagedHistory(scope, unnumbered, page(0, 0, 0, { checkpoint_match: false }), () => true)).rejects.toThrow();
  expect(await saved()).toHaveLength(100);
});

test("匹配回执与重叠页冲突时拒绝，不以页顶替真实检查点", async () => {
  await seed();
  const stamp = await inspectManagedHistory(scope);
  for (const bad of [
    page(90, 120, 120, { checkpoint_match: true, events: events(90, 120, "new") }),
    page(20, 40, 120, { checkpoint_match: true, events: events(20, 40, "new") }),
    page(101, 110, 110, { checkpoint_match: true, events: [event(101, "old"), ...events(102, 110)].map((item, index) => index ? item : { ...item, event_id: "old-50" }) }),
  ]) await expect(commitManagedHistory(scope, stamp, bad, () => true)).rejects.toThrow();
  expect(await saved()).toHaveLength(100);
});

test("回执必须和页内检查点、权威head及请求检查点自洽", async () => {
  await seed(1, 20);
  const stamp = await inspectManagedHistory(scope);
  for (const bad of [
    page(10, 20, 20, { checkpoint_match: false }),
    page(1, 10, 10, { checkpoint_match: true }),
    page(20, 30, 30, { checkpoint_match: true, events: events(20, 30, "changed") }),
  ]) await expect(commitManagedHistory(scope, stamp, bad, () => true)).rejects.toThrow();
  expect(await saved()).toHaveLength(20);
  const other = { ...scope, deviceId: "fresh" };
  await expect(commitManagedHistory(other, await inspectManagedHistory(other), page(1, 1, 1, { checkpoint_match: true }), () => true)).rejects.toThrow();
});

test("待核点优先；两个不同本地点只有同时得到证明才可合并", async () => {
  await seed(1, 20);
  await ensureTimelineBranchCheckpoint(scope);
  await seed(21, 30);
  const stamp = await inspectManagedHistory(scope);
  expect(stamp).toMatchObject({ checkpoint: { event_seq: 20, event_id: "old-20" }, highest: { event_seq: 30, event_id: "old-30" }, splitCheckpoint: true });
  for (const bad of [
    page(90, 120, 120, { checkpoint_match: true }),
    page(25, 30, 40, { checkpoint_match: true, events: events(25, 30, "new") }),
    page(1, 20, 40, { checkpoint_match: false }),
    page(1, 10, 10, { checkpoint_match: true }),
  ]) await expect(commitManagedHistory(scope, stamp, bad, () => true)).rejects.toThrow();
  const rollback = page(1, 25, 25, { checkpoint_match: false });
  for (const changed of [
    { ...stamp, checkpoint: { event_seq: 30, event_id: "wrong-id" } },
    { ...stamp, checkpoint: stamp.highest, pending: undefined },
    { ...stamp, checkpoint: stamp.highest, highest: undefined },
  ]) await expect(commitManagedHistory(scope, changed, rollback, () => true)).rejects.toThrow();
  expect(await saved()).toHaveLength(30);
  const accepted = await commitManagedHistory(scope, stamp, page(25, 40, 40, { checkpoint_match: true }), () => true);
  expect(accepted.record.eventCount).toBe(40);
  expect(accepted.record.branchCheckpoint).toBeUndefined();
});

test.each([[90, 120], [1, 10], [0, 0]])("待核点与最高点不同，权威错配整体替换为 %i～%i", async (start, end) => {
  await seed(1, 20);
  await ensureTimelineBranchCheckpoint(scope);
  await seed(21, 30);
  await details("old-tool");
  const stamp = await inspectManagedHistory(scope);
  const replacement = end ? events(start, end, "new") : [];
  const result = await commitManagedHistory(scope, stamp, page(start, end, end, {
    checkpoint_match: false, events: replacement,
  }), () => true);
  expect(result.replaced).toBe(true);
  expect(result.record.branchCheckpoint).toBeUndefined();
  expect(await saved()).toEqual(replacement.map(item => item.event_id));
  expect(await getPwaDatabase().toolDetails.count()).toBe(0);
});

test("待核点自身丢失或被改写不能冒用最高点恢复为可合并", async () => {
  await seed(1, 20);
  await ensureTimelineBranchCheckpoint(scope);
  await seed(21, 30);
  const db = getPwaDatabase();
  const id = makePwaTimelineEventId(scope, "old-20");
  await db.events.update(id, { event: event(20, "changed") });
  const changed = await inspectManagedHistory(scope);
  expect(changed.usable).toBe(false);
  await expect(commitManagedHistory(scope, changed, page(1, 10, 10, { checkpoint_match: false }), () => true)).rejects.toThrow();
  await db.events.delete(id);
  await db.sessions.update(makeTimelineScopeId(scope), { eventCount: 29 });
  const stamp = await inspectManagedHistory(scope);
  expect(stamp.checkpoint).toEqual({ event_seq: 20, event_id: "old-20" });
  expect(stamp.usable).toBe(false);
  await expect(commitManagedHistory(scope, stamp, page(90, 120, 120, { checkpoint_match: false }), () => true)).rejects.toThrow();
  expect(await saved()).toHaveLength(29);
});

test("摘要、最高事件、待核点与计数发生变化时旧stamp全部拒绝", async () => {
  await seed(1, 20);
  const old = await inspectManagedHistory(scope);
  await saveTimelineSessionDetails(scope, { name: "changed" });
  await expect(commitManagedHistory(scope, old, page(90, 120, 120, { checkpoint_match: true }), () => true)).rejects.toThrow();
  const renamed = await inspectManagedHistory(scope);
  await ensureTimelineBranchCheckpoint(scope);
  await expect(commitManagedHistory(scope, renamed, page(90, 120, 120, { checkpoint_match: true }), () => true)).rejects.toThrow();
  const pending = await inspectManagedHistory(scope);
  await getPwaDatabase().events.update(makePwaTimelineEventId(scope, "old-20"), { event: { ...event(20), timestamp: 999 } });
  await expect(commitManagedHistory(scope, pending, page(90, 120, 120, { checkpoint_match: true }), () => true)).rejects.toThrow();
  const changed = await inspectManagedHistory(scope);
  await seed(21, 21);
  await expect(commitManagedHistory(scope, changed, page(90, 120, 120, { checkpoint_match: true }), () => true)).rejects.toThrow();
  expect(await saved()).toHaveLength(21);
});

test("并发旧页不能撤销已经提交的新页，返回stamp可用于后续页", async () => {
  await seed(1, 20);
  const initial = await inspectManagedHistory(scope);
  const result = await commitManagedHistory(scope, initial, page(90, 120, 120, { checkpoint_match: true }), () => true);
  await expect(commitManagedHistory(scope, initial, page(21, 40, 120, { checkpoint_match: true }), () => true)).rejects.toThrow();
  await commitManagedHistory(scope, result.stamp, page(58, 89, 120, { checkpoint_match: true }), () => true);
  expect(await saved()).toHaveLength(83);
});

test("错scope、非连续正序、重复ID及未完成分片都不能写入", async () => {
  const stamp = await inspectManagedHistory(scope);
  for (const bad of [
    page(1, 2, 2, { slot_id: "33333333-3333-4333-8333-333333333333" }),
    page(1, 2, 2, { session_id: "33333333-3333-4333-8333-333333333333" }),
    page(1, 2, 2, { events: [event(2), event(1)] }),
    page(1, 2, 2, { events: [event(1)] }),
    page(1, 2, 2, { events: [event(1), { ...event(2), event_id: "old-1" }] }),
    page(1, 1, 1, { events: [], fragments: [{ event_id: "old-1", index: 0, data_base64: "e30=", final: true }] }),
    page(1, 1, 1, { fragment_cursor: "pending" }),
  ]) await expect(commitManagedHistory(scope, stamp, bad, () => true)).rejects.toThrow();
  expect(await saved()).toEqual([]);
  expect(await getPwaDatabase().sessions.count()).toBe(0);
});

test("切走时不写入；在事务已写入和清详情后撤权也整体回滚", async () => {
  await seed(1, 20);
  await details("tool");
  const db = getPwaDatabase();
  const stamp = await inspectManagedHistory(scope);
  const before = await db.sessions.get(makeTimelineScopeId(scope));
  await expect(commitManagedHistory(scope, stamp, page(1, 10, 10, { checkpoint_match: false }), () => false)).rejects.toThrow();
  let current = true;
  const revoked = () => { current = false; };
  db.toolDetails.hook("deleting", revoked);
  try {
    await expect(commitManagedHistory(scope, stamp, page(1, 10, 10, { checkpoint_match: false }), () => current)).rejects.toThrow();
  } finally {
    db.toolDetails.hook("deleting").unsubscribe(revoked);
  }
  expect(current).toBe(false);
  expect(await saved()).toHaveLength(20);
  expect(await db.toolDetails.get("tool")).toBeDefined();
  expect(await db.sessions.get(makeTimelineScopeId(scope))).toEqual(before);
  expect(await inspectManagedHistory(scope)).toEqual(stamp);
});

test("相同session在不同设备和槽位隔离，stamp不能跨scope使用", async () => {
  await seed(1, 20);
  const other = { ...scope, endpointId: "33333333-3333-4333-8333-333333333333" };
  await seed(1, 20, other);
  const stamp = await inspectManagedHistory(scope);
  await expect(commitManagedHistory(other, stamp, page(21, 30, 30, { slot_id: other.endpointId, checkpoint_match: true }), () => true)).rejects.toThrow();
  await commitManagedHistory(other, await inspectManagedHistory(other), page(21, 30, 30, { slot_id: other.endpointId, checkpoint_match: true }), () => true);
  expect(await saved()).toHaveLength(20);
  expect(await saved(other)).toHaveLength(30);
});

test("检查点读取不扫描整个会话，摘要不一致不能当成可信空", async () => {
  await seed();
  const db = getPwaDatabase();
  const read = vi.fn((record: PwaTimelineEventRecord) => record);
  db.events.hook("reading", read);
  try {
    expect((await inspectManagedHistory(scope)).checkpoint).toEqual({ event_seq: 100, event_id: "old-100" });
    expect(read.mock.calls.length).toBeGreaterThan(0);
    expect(read.mock.calls.length).toBeLessThanOrEqual(3);
  } finally { db.events.hook("reading").unsubscribe(read); }
  await db.sessions.update(makeTimelineScopeId(scope), { eventCount: 0 });
  const stamp = await inspectManagedHistory(scope);
  expect(stamp.usable).toBe(false);
  await expect(commitManagedHistory(scope, stamp, page(0, 0, 0), () => true)).rejects.toThrow();
  expect(await saved()).toHaveLength(100);
});

test("权威错配允许事件在新分支改用其他序号，不将它误当成匹配回执", async () => {
  await seed(1, 20);
  const moved = { ...event(10), event_id: "old-20" };
  const result = await commitManagedHistory(scope, await inspectManagedHistory(scope), page(10, 10, 10, {
    checkpoint_match: false, events: [moved],
  }), () => true);
  expect(result.replaced).toBe(true);
  expect(await loadTimeline(scope)).toEqual([moved]);
});

test("相同检查点的重复完整页幂等，替换后的旧stamp失效", async () => {
  await seed(1, 20);
  const initial = await inspectManagedHistory(scope);
  const first = await commitManagedHistory(scope, initial, page(10, 20, 20, { checkpoint_match: true }), () => true);
  const repeated = await commitManagedHistory(scope, first.stamp, page(10, 20, 20, { checkpoint_match: true }), () => true);
  expect(repeated.record.eventCount).toBe(20);
  await replaceTimelineEvents(scope, events(1, 20, "replacement"));
  await expect(commitManagedHistory(scope, repeated.stamp, page(21, 30, 30, { checkpoint_match: true }), () => true)).rejects.toThrow();
  expect(await saved()).toEqual(events(1, 20, "replacement").map(item => item.event_id));
});
