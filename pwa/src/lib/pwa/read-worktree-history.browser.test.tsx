import { beforeEach, expect, test, vi } from "vitest";
import { CONTROL_HISTORY_FRAGMENT_BYTES, MAX_CONTROL_PAGE_ITEMS, type SessionHistoryPage } from "@pi-deck/protocol/control";
import { ControlResponseError, type ControlClient } from "../control/control-client";
import { getPwaDatabase, openPwaDatabase } from "./db";
import { HistoryBudgetExceeded, HistoryReadBudget } from "./history-read-budget";
import { ManagedHistorySource, readableSlot } from "./read-worktree-history";
import { ensureTimelineBranchCheckpoint, loadTimeline, mergeTimelineEvents } from "./timeline-store";
import type { UnifiedSession } from "./unified-sessions";

const slotId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22222222-2222-4222-8222-222222222222";
const header = { session_id: sessionId, leaf_id: "leaf" };
const row: UnifiedSession = {
  key: "test", deviceId: "Mac", slotId, sessionId, title: "test", fallbackTitle: "test", liveness: "stopped",
  canResume: false, canStop: false, working: false, completedUnseen: false, hasLocalHistory: false,
  slot: { slot_id: slotId, session_id: sessionId, project_id: "p", state: "stopped",
    workspace: { kind: "worktree", name: "test", available: false, removed: true } },
};
const event = (seq: number, text = "跨浏览器回读") => ({ ...header, event_id: `A${seq}`, event_seq: seq, timestamp: 100 + seq,
  group_id: "g", kind: "assistant" as const, blocks: [{ type: "text" as const, text }], status: "complete" as const });
function page(start = 1, end = 1, head = 1): SessionHistoryPage {
  return { ...header, slot_id: slotId, snapshot_id: "snapshot", head_seq: head, start_seq: start, end_seq: end,
    ...(start > 1 && { earlier_cursor: `b:${start - 1}` }), ...(end < head && { later_cursor: `f:${end + 1}` }),
    events: head ? Array.from({ length: end - start + 1 }, (_, i) => event(start + i)) : [], fragments: [] };
}
const source = (readSessionHistory: ControlClient["readSessionHistory"], current = () => true, target = row) =>
  new ManagedHistorySource({ readSessionHistory } as ControlClient, target, current);

beforeEach(async () => {
  await openPwaDatabase();
  const db = getPwaDatabase();
  await Promise.all([db.sessions.clear(), db.events.clear(), db.toolDetails.clear()]);
});

const scope = { deviceId: row.deviceId, endpointId: slotId, sessionId, leafId: null };
async function interrupted() {
  await mergeTimelineEvents(scope, page(1, 20, 20).events);
  await ensureTimelineBranchCheckpoint(scope);
  await mergeTimelineEvents(scope, page(21, 30, 30).events);
  await getPwaDatabase().toolDetails.put({ ...scope, id: "old-tool", ownerId: "owner", text: "old", bytes: 3, usedAt: 1 });
}

function hostHistory(head: number, sharedThrough = head) {
  const id = (seq: number) => seq <= sharedThrough ? `A${seq}` : `new-${seq}`;
  return vi.fn<ControlClient["readSessionHistory"]>(async (_slot, _session, query) => {
    const end = Math.min(query?.anchor_seq ?? head, head);
    const result = page(head ? Math.max(1, end - MAX_CONTROL_PAGE_ITEMS + 1) : 0, end, head);
    const checkpoint = query?.checkpoint;
    return { ...result, events: result.events.map(item => ({ ...item, event_id: id(item.event_seq!) })),
      checkpoint_match: checkpoint && checkpoint.event_seq <= head && checkpoint.event_id === id(checkpoint.event_seq) };
  });
}

test.each([true, false])("中断核验后连续两次回查远端末页，待核点匹配=%s", async matched => {
  await interrupted();
  const read = hostHistory(120, matched ? 120 : 0);
  const history = source(read);
  const prefix = matched ? "A" : "new-";
  const ids = [...page(1, 30, 30).events, ...page(89, 120, 120).events].map(item => `${prefix}${item.event_seq}`);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const view = await history.open();
      expect(view.latest.at(-1)?.event_id).toBe(`${prefix}120`);
      expect(view.verifiedTail).toEqual(attempt ? { event_seq: 120, event_id: `${prefix}120` }
        : matched ? { event_seq: 30, event_id: "A30" } : undefined);
      expect(view.record.branchCheckpoint).toBeUndefined();
      expect(view.record.eventCount).toBe(ids.length);
      expect((await loadTimeline(scope)).map(item => item.event_id)).toEqual(ids);
      expect(await getPwaDatabase().toolDetails.count()).toBe(matched ? 1 : 0);
    }
    expect(read.mock.calls.map(call => call[2])).toEqual([
      { anchor_seq: 30, checkpoint: { event_seq: 20, event_id: "A20" } },
      { checkpoint: { event_seq: 30, event_id: `${prefix}30` } },
      { checkpoint: { event_seq: 120, event_id: `${prefix}120` } },
    ]);
  } finally { history.dispose(); }
});

test.each([[0, 0], [10, 10], [25, 25], [30, 20]])("中断核验后 Host 回退或从待核点后换支，head=%i，公共前缀=%i", async (head, shared) => {
  await interrupted();
  const read = hostHistory(head, shared);
  const history = source(read);
  const view = await history.open();
  expect(view.verifiedTail).toBeUndefined();
  expect(view.record.eventCount).toBe(head);
  expect(view.record.branchCheckpoint).toBeUndefined();
  expect(read.mock.calls.map(call => call[2]?.checkpoint?.event_seq)).toEqual(head < 20 ? [20] : [20, 30]);
  const ids = Array.from({ length: head }, (_, i) => i < shared ? `A${i + 1}` : `new-${i + 1}`);
  expect((await loadTimeline(scope)).map(item => item.event_id)).toEqual(ids);
  expect(await getPwaDatabase().toolDetails.count()).toBe(0);
  expect((await history.open()).latest.map(item => item.event_id)).toEqual(ids);
  history.dispose();
});

test("核验定位与锚点、最新共用本轮预算，额度不足重试不丢首个错配回执", async () => {
  await interrupted();
  const read = hostHistory(120, 0);
  const history = source(read);
  const budget = new HistoryReadBudget();
  for (let i = 0; i < 7; i++) budget.beginRequest();
  const position = { following: false as const, row: "new-50", block: null, rowOffsetTop: 0, offsetTop: 0,
    anchorEvent: { eventSeq: 50, eventId: "new-50" } };
  await expect(history.open(position, budget)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(budget.requests).toBe(8);
  expect(budget.remainingEvents).toBe(290);
  expect(read).toHaveBeenCalledTimes(1);
  const retry = new HistoryReadBudget();
  const view = await history.open(position, retry);
  expect(view.budget).toBe(retry);
  expect(retry.requests).toBe(2);
  expect(view.verifiedTail).toBeUndefined();
  expect(view.anchor?.map(item => item.event_id)).toContain("new-50");
  expect(view.latest.at(-1)?.event_id).toBe("new-120");
  expect(read.mock.calls.map(call => call[2]?.anchor_seq)).toEqual([30, 70, undefined]);
  history.dispose();
});

test("待核点已确认但最高点尚未确认时耗尽预算，保留旧分支和详情，重试仅续核最高点", async () => {
  await interrupted();
  const read = hostHistory(25);
  const history = source(read);
  const budget = new HistoryReadBudget();
  for (let i = 0; i < 7; i++) budget.beginRequest();
  await expect(history.open(undefined, budget)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(await loadTimeline(scope)).toEqual(page(1, 30, 30).events);
  expect(await getPwaDatabase().toolDetails.count()).toBe(1);
  const view = await history.open();
  expect(view.record.eventCount).toBe(25);
  expect(read.mock.calls.map(call => call[2]?.checkpoint?.event_seq)).toEqual([20, 30]);
  expect(await getPwaDatabase().toolDetails.count()).toBe(0);
  history.dispose();
});

test("仅待核点匹配而最高点已回退，确认回执不一致或跨快照不能丢弃本地记录", async () => {
  await interrupted();
  for (const patch of [{ checkpoint_match: true }, { snapshot_id: "changed" }, { slot_id: sessionId }]) {
    const read = vi.fn<ControlClient["readSessionHistory"]>()
      .mockResolvedValueOnce({ ...page(1, 25, 25), checkpoint_match: true })
      .mockResolvedValueOnce({ ...page(1, 25, 25), checkpoint_match: false, ...patch });
    const history = source(read);
    await expect(history.open()).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(2);
    expect(await loadTimeline(scope)).toEqual(page(1, 30, 30).events);
    expect(await getPwaDatabase().toolDetails.count()).toBe(1);
    history.dispose();
  }
});

test("无本地缓存时跨页重组原生历史，只提交完整事件，离线仍可查看", async () => {
  const big = event(1, "跨".repeat(16_000));
  const bytes = new TextEncoder().encode(JSON.stringify(big));
  const part = (index: number) => ({ event_id: big.event_id, index, final: index === 1,
    data_base64: btoa(String.fromCharCode(...bytes.slice(index * CONTROL_HISTORY_FRAGMENT_BYTES, (index + 1) * CONTROL_HISTORY_FRAGMENT_BYTES))) });
  const read = vi.fn<ControlClient["readSessionHistory"]>()
    .mockResolvedValueOnce({ ...page(), events: [], fragments: [part(0)], fragment_cursor: "C" })
    .mockResolvedValueOnce({ ...page(), events: [], fragments: [part(1)] });
  const { record } = await source(read).open();
  expect(read).toHaveBeenLastCalledWith(slotId, sessionId, { cursor: "C" }, expect.any(AbortSignal));
  expect(record).toMatchObject({ deviceId: "Mac", sessionId, endpointId: slotId, eventCount: 1 });
  expect((await getPwaDatabase().events.toArray()).map((r) => r.event)).toEqual([big]);
});

test("重选、部分回执、错槽位、跨会话或游标重复都不能清掉已有缓存", async () => {
  await source(async () => page()).open();
  for (const bad of [
    { ...page(), events: [], earlier_cursor: "loop" }, { ...page(), session_id: slotId }, { ...page(), slot_id: sessionId },
    { ...page(), events: [event(2)] }, { ...page(), events: [], fragments: [{ event_id: "A1", index: 0, final: false, data_base64: "e30=" }] },
  ]) await expect(source(async () => ({ ...bad, checkpoint_match: true })).open()).rejects.toThrow();
  let current = true;
  await expect(source(async () => { current = false; return { ...page(), checkpoint_match: true }; }, () => current).open()).rejects.toThrow();
  expect((await getPwaDatabase().events.toArray()).map((r) => r.event)).toEqual([event(1)]);
});

test("主工作区先定位锚点和末段，向两侧按需补页，到达本地邻接点优先复用缓存", async () => {
  const read = vi.fn<ControlClient["readSessionHistory"]>()
    .mockResolvedValueOnce(page(19, 50, 300))
    .mockResolvedValueOnce({ ...page(269, 300, 300), checkpoint_match: true })
    .mockResolvedValueOnce({ ...page(51, 82, 300), checkpoint_match: true })
    .mockResolvedValueOnce({ ...page(1, 18, 300), checkpoint_match: true });
  const history = source(read, undefined, { ...row, slot: { ...row.slot!, workspace: undefined } });
  const view = await history.open({ following: false, row: "A30", block: null, rowOffsetTop: 50, offsetTop: 0,
    anchorEvent: { eventSeq: 30, eventId: "A30" } });
  expect(read.mock.calls.map(call => call[2])).toEqual([{ anchor_seq: 50 }, { checkpoint: { event_seq: 50, event_id: "A50" } }]);
  expect(view.record.eventCount).toBe(64);
  expect(view.anchor?.at(-1)?.event_seq).toBe(50);
  expect(view.latest[0].event_seq).toBe(269);
  expect(await history.adjacent(event(50), "later", view.related, 269)).toEqual(page(51, 82, 300).events);
  expect(await history.adjacent(event(19), "earlier", view.related)).toEqual(page(1, 18, 300).events);
  expect(read.mock.calls.slice(2).map(call => call[2]?.cursor)).toEqual(["f:51", "b:18"]);
  expect(await history.adjacent(event(50), "later", view.related, 269)).toEqual(page(51, 82, 300).events);
  expect(read).toHaveBeenCalledTimes(4);
  expect(await getPwaDatabase().events.count()).toBe(114);
  history.dispose();
  await expect(history.adjacent(event(82), "later", view.related)).rejects.toThrow();
});

test("页内字节截断挤出锚点时按原序号核对，已取得末页则不重复拉取", async () => {
  const read = vi.fn<ControlClient["readSessionHistory"]>()
    .mockResolvedValueOnce(page(31, 35, 35))
    .mockResolvedValueOnce({ ...page(1, 20, 35), checkpoint_match: true });
  const view = await source(read).open({ following: false, row: "A20", block: null, rowOffsetTop: 0, offsetTop: 0,
    anchorEvent: { eventSeq: 20, eventId: "A20" } });
  expect(read.mock.calls.map(call => call[2]?.anchor_seq)).toEqual([40, 20]);
  expect(view.anchor?.at(-1)?.event_id).toBe("A20");
  expect(view.latest.at(-1)?.event_seq).toBe(35);
  expect(view.record.eventCount).toBe(25);
});

test("定位中途更换快照不能把旧锚点和新末段当成同一视图，重试会核对已保存的锚点", async () => {
  const read = vi.fn<ControlClient["readSessionHistory"]>()
    .mockResolvedValueOnce(page(9, 40, 100))
    .mockResolvedValueOnce({ ...page(69, 100, 100), snapshot_id: "changed", checkpoint_match: true })
    .mockResolvedValueOnce({ ...page(9, 40, 100), snapshot_id: "changed", checkpoint_match: true })
    .mockResolvedValueOnce({ ...page(69, 100, 100), snapshot_id: "changed", checkpoint_match: true });
  const history = source(read);
  const position = { following: false as const, row: "A20", block: null, rowOffsetTop: 0, offsetTop: 0,
    anchorEvent: { eventSeq: 20, eventId: "A20" } };
  await expect(history.open(position)).rejects.toThrow();
  expect(await getPwaDatabase().events.count()).toBe(32);
  const view = await history.open(position);
  expect(read.mock.calls[2][2]).toEqual({ anchor_seq: 40, checkpoint: { event_seq: 40, event_id: "A40" } });
  expect(view.record.eventCount).toBe(64);
  expect(view.anchor).toContainEqual(event(20));
});

test("快照过期后按相邻序号重新定位，检查点改变不再前插或覆盖已有正文", async () => {
  const read = vi.fn<ControlClient["readSessionHistory"]>()
    .mockResolvedValueOnce(page(33, 64, 64))
    .mockRejectedValueOnce(new ControlResponseError("invalid_cursor", "expired"))
    .mockResolvedValueOnce({ ...page(1, 32, 64), snapshot_id: "new", checkpoint_match: false });
  const history = source(read);
  await history.open();
  await expect(history.adjacent(event(33), "earlier", new Map())).rejects.toThrow();
  expect(read.mock.calls[2][2]).toEqual({ anchor_seq: 32, checkpoint: { event_seq: 64, event_id: "A64" } });
  expect(await getPwaDatabase().events.count()).toBe(32);
});

test("未确认停止、未知状态、错会话及本地历史不发回查请求", () => {
  for (const target of [{ ...row, stopPending: true }, { ...row, sessionId: slotId }, { ...row, slot: undefined },
    { ...row, slot: { ...row.slot!, state: "unknown" as const } }, { ...row, slot: { ...row.slot!, runtime_instance_id: "live" } }]) {
    expect(readableSlot(target)).toBeUndefined();
  }
});
