import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { SlotSummary } from "@pi-deck/protocol/control";
import { getPwaDatabase, makePwaDeviceId, type PwaTimelineSessionRecord as Summary } from "./db";
import { DRAFT_STORAGE_KEY, writeStoredDrafts } from "./draft-storage";
import { createHistoryCacheGuard } from "./history-cache-guards";
import { historyProtectionKeys } from "./history-cache-protection";
import type { HistoryCacheClient } from "./history-cache-proof";
import { HistoryCacheSweep } from "./history-cache-reclaim";
import { HISTORY_CACHE_MAX_BYTES, historyUsage } from "./history-cache-usage";
import { touchHistory } from "./history-cache-record";
import { makeTimelineScopeId, mergeTimelineEvents, saveTimelineSessionName } from "./timeline-store";

const db = getPwaDatabase();
const uuid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const scope = (i: number) => ({ deviceId: `pc-${i % 2}`, endpointId: uuid(i), sessionId: uuid(i + 1000), leafId: null });
const key = (i: number) => makeTimelineScopeId(scope(i));
const guard = () => createHistoryCacheGuard(db);
let page: ReturnType<typeof guard>;
const slots = new Map<string, SlotSummary>();
let beforeReceipt: (slot: string) => Promise<void>;
const list = vi.fn<HistoryCacheClient["listSlotsById"]>(async ids => ({ items: ids.flatMap(id => slots.get(id) ?? []) }));
const verify = vi.fn<HistoryCacheClient["verifySessionHistory"]>(async (slot, session, checkpoint) => {
  await beforeReceipt(slot);
  return { slot_id: slot, session_id: session, snapshot_id: "snap", head_seq: checkpoint.event_seq, valid_for_ms: 30000 };
});
const client = { listSlotsById: list, verifySessionHistory: verify };
const sweep = (current = () => true) => new HistoryCacheSweep({ getClient: () => client, current });
const ids = async () => new Set(await db.sessions.toCollection().primaryKeys());

async function seed(count: number) {
  const target = scope(0);
  await mergeTimelineEvents(target, [{ session_id: target.sessionId, leaf_id: null, event_id: "event", event_seq: 1,
    kind: "assistant", timestamp: 1, group_id: "g", status: "complete", blocks: [{ type: "text", text: "内容" }] }]);
  const first = (await db.sessions.get(key(0)))!;
  const event = (await db.events.toArray())[0];
  const records = Array.from({ length: count }, (_, i) => {
    const item = scope(i);
    slots.set(item.endpointId, { slot_id: item.endpointId, session_id: item.sessionId, project_id: uuid(2000), state: "stopped" });
    return { ...first, ...item, id: key(i), cacheGeneration: crypto.randomUUID(), lastAccessedAt: i + 1 };
  });
  await db.sessions.bulkPut(records);
  await db.events.bulkPut(records.map((row, i) => ({ ...event, ...scope(i), id: `${row.id}:event`, event: { ...event.event, session_id: row.sessionId } })));
  return records;
}

beforeEach(async () => {
  await db.open();
  await Promise.all([db.sessions.clear(), db.events.clear(), db.devices.clear(), db.toolDetails.clear(), db.cacheGuards.clear()]);
  localStorage.removeItem(DRAFT_STORAGE_KEY);
  for (const deviceId of ["pc-0", "pc-1"]) await db.devices.put({ deviceId, id: makePwaDeviceId(deviceId), relayUrl: "loopback", pairedAt: "paired" });
  page = guard();
  await page.update([]);
  slots.clear(); list.mockClear(); verify.mockClear(); beforeReceipt = async () => {};
});
afterEach(async () => {
  await page.dispose(); localStorage.removeItem(DRAFT_STORAGE_KEY); vi.restoreAllMocks();
});

async function finish(job: HistoryCacheSweep) {
  for (let round = 0; round < 40; round++) {
    const result = await job.step();
    if (result !== "more") return result;
  }
  throw new Error("cache sweep did not stop");
}

test("两电脑共 100 个正文 + 空摘要不回收；101 个时定向越过前 32 个无受管入口的旧记录", async () => {
  await seed(100);
  await saveTimelineSessionName(scope(200), "只有名字");
  expect(await finish(sweep())).toBe("done");
  expect(list).not.toHaveBeenCalled();
  await seed(101);
  for (let i = 0; i < 32; i++) slots.delete(uuid(i));
  await touchHistory(key(32), 2000);
  const job = sweep();
  expect(await finish(job)).toBe("done");
  expect(job.removed).toEqual([key(33)]);
  expect(job.skipped.get(key(0))?.reason).toBe("unavailable");
  expect(list.mock.calls.every(([ids]) => ids.length <= 32)).toBe(true);
  expect(verify).toHaveBeenCalledExactlyOnceWith(uuid(33), uuid(1033), { event_seq: 1, event_id: "event" }, undefined, undefined);
  expect((await ids()).has(key(200))).toBe(true);
  expect(await db.events.count()).toBe(100);
  expect(await db.devices.count()).toBe(2);
});

test("独立新建稿不阻塞无关历史；两页查看、草稿、暗存附件、未知投递和恢复台账分别保护原会话", async () => {
  await seed(101);
  const other = guard();
  try {
    const declaration = historyProtectionKeys({ viewing: scope(0), active: [scope(1)], files: [scope(2)], pending: [scope(3)],
      drafts: { '["new-session"]': "新会话", [JSON.stringify(["pc-0", "new-worktree", "project", "tree"])]: "未启动",
        [JSON.stringify(["pc-0", uuid(4), "runtime", uuid(1004)])]: "文字" },
      launching: [{ deviceId: "pc-1", slot: slots.get(uuid(5)) }],
      operations: () => [{ deviceId: "pc-0", operation: "resume_slot", requestId: "request", slotId: uuid(6), sessionId: uuid(1006) }] });
    await other.update(declaration);
    writeStoredDrafts({ [JSON.stringify(["pc-1", "resume", uuid(7), uuid(1007)])]: "稍后再发" });
    const job = sweep();
    expect(await finish(job)).toBe("done");
    expect(job.removed).toEqual([key(8)]);
    expect(await db.events.count()).toBe(100);
    expect(localStorage.getItem(DRAFT_STORAGE_KEY)).toContain("稍后再发");
  } finally { await other.dispose(); }
});

function setBytes(records: Summary[], bytes: number) {
  records[0].cacheEventBytes = bytes;
  records[0].cacheEventBytes += bytes - historyUsage(records)!.bytes;
  expect(historyUsage(records)!.bytes).toBe(bytes);
  return db.sessions.bulkPut(records);
}

test("200 MiB 整不删，多 1 字节且唯一目标被保护时允许超限，释放后复查", async () => {
  const records = await seed(1);
  await setBytes(records, HISTORY_CACHE_MAX_BYTES);
  expect(await finish(sweep())).toBe("done");
  expect(list).not.toHaveBeenCalled();
  await setBytes(records, HISTORY_CACHE_MAX_BYTES + 1);
  await page.update([key(0)]);
  const blocked = sweep();
  expect(await finish(blocked)).toBe("blocked");
  expect(blocked.skipped.get(key(0))?.bytes).toBe(HISTORY_CACHE_MAX_BYTES + 1);
  expect(await db.events.count()).toBe(1);
  await page.update([]);
  expect(await finish(sweep())).toBe("done");
  expect(await db.sessions.count()).toBe(0);
});

test("双超限时降到 100 个仍超字节额度，继续按顺序清理至两项都满足", async () => {
  const records = await seed(101);
  records[1].cacheEventBytes = HISTORY_CACHE_MAX_BYTES;
  await db.sessions.bulkPut(records);
  const job = sweep();
  expect(await finish(job)).toBe("done");
  expect(job.removed).toEqual([key(0), key(1)]);
  expect(await db.events.count()).toBe(99);
});

test.each(["查看", "访问", "改名", "撤销配对", "损坏统计"])("核验期间%s，不能删除旧候选", async change => {
  await seed(101);
  beforeReceipt = async slot => {
    if (slot !== uuid(0)) return;
    if (change === "查看") await page.update([key(0)]);
    if (change === "访问") await touchHistory(key(0), 1000);
    if (change === "改名") await saveTimelineSessionName(scope(0), "新名字");
    if (change === "撤销配对") await db.devices.delete(makePwaDeviceId("pc-0"));
    if (change === "损坏统计") await db.sessions.update(key(0), { cacheEventBytes: -1 });
  };
  const job = sweep();
  await job.step();
  expect(verify).toHaveBeenCalled();
  expect((await ids()).has(key(0))).toBe(true);
});

test("删除末尾失去授权，整笔正文、摘要与详情一起回滚", async () => {
  await seed(101);
  await db.toolDetails.put({ ...scope(0), id: "detail", ownerId: "owner", usedAt: 1, text: "ok", bytes: 2 });
  let authorized = true;
  const deleted = () => { authorized = false; };
  db.sessions.hook("deleting", deleted);
  try { await expect(sweep(() => authorized).step()).rejects.toThrow(); }
  finally { db.sessions.hook("deleting").unsubscribe(deleted); }
  expect(await db.sessions.count()).toBe(101);
  expect(await db.events.count()).toBe(101);
  expect(await db.toolDetails.count()).toBe(1);
  expect(await finish(sweep())).toBe("done");
  expect(await db.toolDetails.count()).toBe(0);
});
