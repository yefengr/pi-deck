import { beforeEach, expect, test, vi } from "vitest";
import { CONTROL_HISTORY_FRAGMENT_BYTES, MAX_CONTROL_PAGE_ITEMS, type SessionHistoryPage } from "@pi-deck/protocol/control";
import { ControlResponseError, type ControlClient } from "../control/control-client";
import { getPwaDatabase, openPwaDatabase } from "./db";
import { HistoryBudgetExceeded, HistoryReadBudget, readThroughFragments } from "./history-read-budget";
import { ManagedHistorySource, readableSlot } from "./read-worktree-history";
import { ensureTimelineBranchCheckpoint, loadTimeline, mergeTimelineEvents } from "./timeline-store";
import type { UnifiedSession } from "./unified-sessions";

const slotId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22222222-2222-4222-8222-222222222222";
const header = { session_id: sessionId, leaf_id: "leaf" };
const row: UnifiedSession = {
  key: "test", deviceId: "Mac", slotId, sessionId, title: "test", fallbackTitle: "test", liveness: "stopped",
  canResume: false, liveReady: false, working: false, completedUnseen: false, hasLocalHistory: false,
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

test("核验定位与最新共用本轮预算，额度不足重试不丢首个错配回执", async () => {
  await interrupted();
  const read = hostHistory(120, 0);
  const history = source(read);
  const budget = new HistoryReadBudget();
  for (let i = 0; i < 7; i++) budget.beginRequest();
  await expect(history.open(budget)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(budget.requests).toBe(8);
  expect(budget.remainingEvents).toBe(290);
  expect(read).toHaveBeenCalledTimes(1);
  const retry = new HistoryReadBudget();
  const view = await history.open(retry);
  expect(view.budget).toBe(retry);
  expect(retry.requests).toBe(1);
  expect(view.verifiedTail).toBeUndefined();
  expect(view).not.toHaveProperty("anchor");
  expect(view.latest.at(-1)?.event_id).toBe("new-120");
  expect(read.mock.calls.map(call => call[2]?.anchor_seq)).toEqual([30, undefined]);
  history.dispose();
});

test("待核点已确认但最高点尚未确认时耗尽预算，保留旧分支和详情，重试仅续核最高点", async () => {
  await interrupted();
  const read = hostHistory(25);
  const history = source(read);
  const budget = new HistoryReadBudget();
  for (let i = 0; i < 7; i++) budget.beginRequest();
  await expect(history.open(budget)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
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

test("主工作区从最新逐页向上，已核实的连续缓存不重复请求，到头停止", async () => {
  const read = vi.fn<ControlClient["readSessionHistory"]>()
    .mockResolvedValueOnce(page(65, 96, 96))
    .mockResolvedValueOnce({ ...page(33, 64, 96), checkpoint_match: true })
    .mockResolvedValueOnce({ ...page(1, 32, 96), checkpoint_match: true });
  const history = source(read, undefined, { ...row, slot: { ...row.slot!, workspace: undefined } });
  const view = await history.open();
  expect(read.mock.calls.map(call => call[2])).toEqual([{}]);
  expect(view.record.eventCount).toBe(32);
  expect(view).not.toHaveProperty("anchor");
  expect(view.latest).toEqual(page(65, 96, 96).events);
  expect(await history.adjacent(event(65), view.related)).toEqual(page(33, 64, 96).events);
  expect(await history.adjacent(event(33), view.related)).toEqual(page(1, 32, 96).events);
  expect(read.mock.calls.slice(1).map(call => call[2]?.cursor)).toEqual(["b:64", "b:32"]);
  expect(await history.adjacent(event(65), view.related)).toEqual(page(33, 64, 96).events);
  expect(await history.adjacent(event(1), view.related)).toEqual([]);
  expect(read).toHaveBeenCalledTimes(3);
  expect(await getPwaDatabase().events.count()).toBe(96);
  history.dispose();
  await expect(history.adjacent(event(33), view.related)).rejects.toThrow();
});

test("最新页按字节截短后仍只从其更早边界续读，不另建锚点窗口", async () => {
  const read = vi.fn<ControlClient["readSessionHistory"]>()
    .mockResolvedValueOnce(page(31, 35, 35))
    .mockResolvedValueOnce({ ...page(1, 30, 35), checkpoint_match: true });
  const history = source(read);
  const view = await history.open();
  expect(read).toHaveBeenCalledTimes(1);
  expect(view.latest).toEqual(page(31, 35, 35).events);
  expect(view.record.eventCount).toBe(5);
  expect(await history.adjacent(event(31), view.related)).toEqual(page(1, 30, 35).events);
  expect(read.mock.calls.map(call => call[2])).toEqual([{}, { cursor: "b:30", checkpoint: { event_seq: 35, event_id: "A35" } }]);
  expect(await getPwaDatabase().events.count()).toBe(35);
  history.dispose();
});

test("核验页和最新页不能跨快照拼接，连接层重试仍核对已保存检查点", async () => {
  await interrupted();
  const read = vi.fn<ControlClient["readSessionHistory"]>()
    .mockResolvedValueOnce({ ...page(1, 30, 120), checkpoint_match: true })
    .mockResolvedValueOnce({ ...page(89, 120, 120), snapshot_id: "changed", checkpoint_match: true })
    .mockResolvedValueOnce({ ...page(89, 120, 120), snapshot_id: "changed", checkpoint_match: true });
  const history = source(read);
  await expect(history.open()).rejects.toThrow();
  expect(await getPwaDatabase().events.count()).toBe(30);
  const view = await history.open();
  expect(read.mock.calls[2][2]).toEqual({ checkpoint: { event_seq: 30, event_id: "A30" } });
  expect(view.record.eventCount).toBe(62);
  expect(view.latest).toEqual(page(89, 120, 120).events);
  expect(view.verifiedTail).toEqual({ event_seq: 30, event_id: "A30" });
  history.dispose();
});

test("快照过期后按相邻序号重新定位，检查点改变不再前插或覆盖已有正文", async () => {
  const read = vi.fn<ControlClient["readSessionHistory"]>()
    .mockResolvedValueOnce(page(33, 64, 64))
    .mockRejectedValueOnce(new ControlResponseError("invalid_cursor", "expired"))
    .mockResolvedValueOnce({ ...page(1, 32, 64), snapshot_id: "new", checkpoint_match: false });
  const history = source(read);
  await history.open();
  await expect(history.adjacent(event(33), new Map())).rejects.toThrow();
  expect(read.mock.calls[2][2]).toEqual({ anchor_seq: 32, checkpoint: { event_seq: 64, event_id: "A64" } });
  expect(await getPwaDatabase().events.count()).toBe(32);
});

test.each(["open", "adjacent"] as const)("%s 的大事件跨轮保留已核实分片，安全续点之后只提交一次", async mode => {
  const big = event(1, "x".repeat(12 * CONTROL_HISTORY_FRAGMENT_BYTES));
  const bytes = new TextEncoder().encode(JSON.stringify(big));
  const head = mode === "open" ? 1 : 2;
  const fragments: SessionHistoryPage[] = [];
  for (let offset = 0; offset < bytes.length; offset += CONTROL_HISTORY_FRAGMENT_BYTES) {
    const index = offset / CONTROL_HISTORY_FRAGMENT_BYTES;
    const data = bytes.slice(offset, offset + CONTROL_HISTORY_FRAGMENT_BYTES);
    const final = offset + data.length === bytes.length;
    fragments.push({ ...page(1, 1, head), events: [],
      fragments: [{ event_id: big.event_id, index, final, data_base64: btoa(String.fromCharCode(...data)) }],
      ...(!final && { fragment_cursor: `fragment:${index + 1}` }),
      ...(mode === "adjacent" && { checkpoint_match: true }) });
  }
  expect(fragments).toHaveLength(13);
  const read = vi.fn<ControlClient["readSessionHistory"]>(async (_slot, _session, query) => {
    if (mode === "adjacent" && !query?.cursor) return page(2, 2, 2);
    const index = query?.cursor?.startsWith("fragment:") ? Number(query.cursor.slice("fragment:".length)) : 0;
    return fragments[index];
  });
  const history = source(read);
  const view = mode === "adjacent" ? await history.open() : undefined;
  const perform = (budget: HistoryReadBudget) => view
    ? history.adjacent(event(2), view.related, budget)
    : history.open(budget).then(result => result.latest);
  const first = new HistoryReadBudget();
  const { value, budget: second } = await readThroughFragments(first, async round => {
    if (round !== first) expect((await loadTimeline(scope)).map(item => item.event_seq)).toEqual(view ? [2] : []);
    return perform(round);
  });
  expect(first.requests).toBe(10);
  expect(first.fragmentProgress).toBe(10);
  expect(second).not.toBe(first);
  expect(value).toEqual([big]);
  expect(second.requests).toBe(3);
  expect(second.fragmentProgress).toBe(2);
  expect(read.mock.calls[view ? 11 : 10][2]?.cursor).toBe("fragment:10");
  expect(read.mock.calls.filter(call => call[2]?.cursor === "fragment:10")).toHaveLength(1);
  expect((await loadTimeline(scope)).map(item => item.event_seq)).toEqual(view ? [1, 2] : [1]);
  expect(await getPwaDatabase().events.count()).toBe(view ? 2 : 1);
  history.dispose();
});

test("整页额度不足但尚有事件额度时停止本轮，续轮只读相邻页", async () => {
  const read = vi.fn<ControlClient["readSessionHistory"]>()
    .mockResolvedValueOnce(page(33, 64, 64))
    .mockResolvedValueOnce({ ...page(1, 32, 64), checkpoint_match: true });
  const history = source(read);
  const view = await history.open();
  const budget = new HistoryReadBudget();
  budget.consumeEvents(288);
  await expect(history.adjacent(event(33), view.related, budget)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(budget.remainingEvents).toBe(31);
  expect(budget.exhausted).toBe(false);
  expect(budget.controlPageExhausted).toBe(true);
  expect(budget.requests).toBe(0);
  expect(budget.fragmentProgress).toBe(0);
  expect(read).toHaveBeenCalledTimes(1);
  expect(await history.adjacent(event(33), view.related)).toEqual(page(1, 32, 64).events);
  expect(read.mock.calls[1][2]?.cursor).toBe("b:32");
  expect(await getPwaDatabase().events.count()).toBe(64);
  history.dispose();
});

test("过期游标仅在同一分支证明下按相邻序号重新定位", async () => {
  const read = vi.fn<ControlClient["readSessionHistory"]>()
    .mockResolvedValueOnce(page(33, 64, 64))
    .mockRejectedValueOnce(new ControlResponseError("invalid_cursor", "expired"))
    .mockResolvedValueOnce({ ...page(1, 32, 64), snapshot_id: "renewed", checkpoint_match: true });
  const history = source(read);
  const view = await history.open();
  expect(await history.adjacent(event(33), view.related)).toEqual(page(1, 32, 64).events);
  expect(read.mock.calls[2][2]).toEqual({ anchor_seq: 32, checkpoint: { event_seq: 64, event_id: "A64" } });
  expect(await getPwaDatabase().events.count()).toBe(64);
  history.dispose();
});

test("运行中、未知状态、错会话及本地历史不发回查请求", () => {
  for (const target of [{ ...row, liveness: "online" as const }, { ...row, sessionId: slotId }, { ...row, slot: undefined },
    { ...row, slot: { ...row.slot!, state: "unknown" as const } }, { ...row, slot: { ...row.slot!, runtime_instance_id: "live" } }]) {
    expect(readableSlot(target)).toBeUndefined();
  }
});
