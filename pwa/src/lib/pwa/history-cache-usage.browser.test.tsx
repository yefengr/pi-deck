import Dexie from "dexie";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PwaDatabase, type PwaTimelineEventRecord, type PwaTimelineSessionRecord } from "./db";
import {
  HISTORY_CACHE_MAX_BYTES, HISTORY_CACHE_MAX_SESSIONS, compareHistoryAccess,
  historyRecordBytes, historyUsage, measureLegacyHistory,
} from "./history-cache-usage";

let db: PwaDatabase;

function summary(extra: Partial<PwaTimelineSessionRecord> = {}): PwaTimelineSessionRecord {
  const record = {
    deviceId: "computer-a", endpointId: "slot", sessionId: "session", leafId: null,
    startedAt: 1, updatedAt: 2, eventCount: 1, preview: "会话",
    cacheEventBytes: 500, cacheRevision: "revision", cacheGeneration: "generation",
    ...extra,
  };
  return { id: [record.deviceId, record.endpointId, record.sessionId].map(encodeURIComponent).join(":"), ...record };
}

function legacy(extra: Partial<PwaTimelineSessionRecord> = {}): PwaTimelineSessionRecord {
  return summary({ cacheEventBytes: undefined, cacheRevision: undefined, cacheGeneration: undefined, ...extra });
}

function eventRecord(target: PwaTimelineSessionRecord, index: number, text = "正文"): PwaTimelineEventRecord {
  const eventId = `event-${index}`;
  return {
    id: `${target.id}:${encodeURIComponent(eventId)}`,
    deviceId: target.deviceId, endpointId: target.endpointId, sessionId: target.sessionId,
    leafId: null, eventId, eventSeq: index + 1, timestamp: index + 1,
    event: {
      event_id: eventId, event_seq: index + 1, session_id: target.sessionId, leaf_id: null,
      timestamp: index + 1, group_id: `group-${index}`, kind: "assistant", status: "complete", blocks: [{ type: "text", text }],
    },
  };
}

beforeEach(async () => {
  db = new PwaDatabase(`pi-deck-history-usage-test-${crypto.randomUUID()}`);
  await db.open();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db.delete();
});

test("正文会话额度由两台电脑共用，100 个恰好到限，101 个才超限", async () => {
  const rows = Array.from({ length: 101 }, (_, index) => summary({
    deviceId: index % 2 ? "computer-a" : "computer-b", sessionId: `session-${index}`,
  }));
  await db.sessions.bulkPut(rows);
  expect(HISTORY_CACHE_MAX_SESSIONS).toBe(100);
  expect(historyUsage((await db.sessions.toArray()).slice(0, 100))).toMatchObject({ sessions: 100, over: false });
  expect(historyUsage(await db.sessions.toArray())).toMatchObject({ sessions: 101, over: true });
});

test("完整摘要字节也占预算，200 MiB 恰好到限，多一字节才超限", () => {
  const record = summary();
  for (let pass = 0; pass < 4; pass++) record.cacheEventBytes = HISTORY_CACHE_MAX_BYTES - historyRecordBytes(record);
  expect(HISTORY_CACHE_MAX_BYTES).toBe(200 * 1024 * 1024);
  expect(historyUsage([record])).toEqual({ bytes: HISTORY_CACHE_MAX_BYTES, sessions: 1, over: false });
  record.cacheEventBytes!++;
  expect(historyUsage([record])).toEqual({ bytes: HISTORY_CACHE_MAX_BYTES + 1, sessions: 1, over: true });
});

test("空摘要占字节但不占会话数，全空库用量为零", () => {
  const empty = summary({ eventCount: 0, cacheEventBytes: 0, name: "仅有名称" });
  const full = summary({ sessionId: "full" });
  expect(historyUsage([])).toEqual({ bytes: 0, sessions: 0, over: false });
  expect(historyUsage([empty, full])).toEqual({
    bytes: historyRecordBytes(empty) + historyRecordBytes(full) + full.cacheEventBytes!, sessions: 1, over: false,
  });
});

test.each(["短 Unicode 中🙂", "中🙂é".repeat(65536)])("完整行使用 JSON 的 UTF-8 字节而非字符数（%#）", (text) => {
  const record = summary({ preview: text, name: "名称" });
  const event = eventRecord(record, 0, text);
  for (const row of [record, event]) {
    const json = JSON.stringify(row);
    expect(historyRecordBytes(row)).toBe(new Blob([json]).size);
    expect(historyRecordBytes(row)).toBeGreaterThan(json.length);
  }
});

test.each([
  { cacheEventBytes: undefined }, { cacheRevision: undefined }, { cacheGeneration: undefined },
  { cacheEventBytes: -1 }, { cacheEventBytes: 0.5 }, { cacheEventBytes: NaN }, { cacheEventBytes: Infinity },
  { cacheEventBytes: Number.MAX_SAFE_INTEGER + 1 }, { eventCount: -1 }, { eventCount: 1.5 },
  { eventCount: Number.MAX_SAFE_INTEGER + 1 }, { eventCount: 0, cacheEventBytes: 1 },
  { eventCount: 1, cacheEventBytes: 0 }, { cacheRevision: "" }, { cacheGeneration: "" },
  { updatedAt: NaN }, { lastAccessedAt: Infinity }, { id: "wrong-key" },
])("统计异常时不提供回收依据（%#）", (extra) => {
  expect(historyUsage([summary(extra)])).toBeNull();
});

test("汇总溢出、重复摘要或不可 JSON 序列化时统计不可信", () => {
  expect(historyUsage([summary({ cacheEventBytes: Number.MAX_SAFE_INTEGER })])).toBeNull();
  const same = summary();
  expect(historyUsage([same, { ...same }])).toBeNull();
  const circular = summary();
  Object.assign(circular, { circular });
  expect(historyUsage([circular])).toBeNull();
});

test("访问时间优先，否则回退 updatedAt，相同时间以主键稳定排序", () => {
  const oldest = summary({ sessionId: "old", updatedAt: 4 });
  const read = summary({ sessionId: "read", updatedAt: 1, lastAccessedAt: 9 });
  const tiedA = summary({ sessionId: "a", updatedAt: 9 });
  const tiedB = summary({ sessionId: "b", updatedAt: 100, lastAccessedAt: 9 });
  const zero = summary({ sessionId: "zero", updatedAt: 100, lastAccessedAt: 0 });
  expect([read, oldest, tiedB, zero, tiedA].sort(compareHistoryAccess).map(row => row.sessionId))
    .toEqual(["zero", "old", "a", "b", "read"]);
});

test("逐条补计一个旧会话，不扫描同槽其他会话、其他电脑或独立详情", async () => {
  const record = legacy({ eventCount: 520, name: "保留名称", lastAccessedAt: 7, branchCheckpoint: { eventSeq: 1, eventId: "event-0" } });
  const rows = Array.from({ length: record.eventCount }, (_, index) => eventRecord(record, index, index ? "正文" : "中🙂".repeat(65536)));
  const others = [summary({ sessionId: "other-session" }), summary({ deviceId: "computer-b" })];
  await db.sessions.bulkPut([record, ...others]);
  await db.events.bulkPut([...rows, ...others.map(target => eventRecord(target, 0))]);
  await db.toolDetails.put({ id: "tool", ownerId: "owner", deviceId: record.deviceId, endpointId: record.endpointId, sessionId: record.sessionId, text: "工具详情", bytes: 12, usedAt: 1 });
  const read: string[] = [];
  db.events.hook("reading", row => { read.push(row.id); return row; });
  const where = vi.spyOn(db.events, "where");
  expect(await measureLegacyHistory(db, record)).toBe(true);
  expect(where).toHaveBeenCalledExactlyOnceWith("[deviceId+endpointId+sessionId]");
  expect(read.sort()).toEqual(rows.map(row => row.id).sort());
  const measured = (await db.sessions.get(record.id))!;
  expect(measured.cacheEventBytes).toBe(rows.reduce((bytes, row) => bytes + historyRecordBytes(row), 0));
  expect(measured.cacheGeneration).toMatch(/^[\da-f-]{36}$/);
  expect(measured.cacheRevision).toMatch(/^[\da-f-]{36}$/);
  expect(measured.cacheGeneration).not.toBe(measured.cacheRevision);
  expect({ ...measured, cacheEventBytes: undefined, cacheGeneration: undefined, cacheRevision: undefined }).toEqual(record);
  expect(await db.sessions.bulkGet(others.map(row => row.id))).toEqual(others);
  expect(await db.toolDetails.count()).toBe(1);
});

test.each(["cacheEventBytes", "cacheRevision", "cacheGeneration"] as const)("任一计量字段缺失都补计，保留已有有效代次与访问（%s）", async (field) => {
  const record = summary({ [field]: undefined, lastAccessedAt: 11 });
  const event = eventRecord(record, 0);
  await db.sessions.put(record);
  await db.events.put(event);
  expect(await measureLegacyHistory(db, record)).toBe(true);
  const measured = (await db.sessions.get(record.id))!;
  expect(measured.cacheEventBytes).toBe(historyRecordBytes(event));
  expect(measured.cacheGeneration).toBe(record.cacheGeneration ?? measured.cacheGeneration);
  expect(measured.cacheRevision).toBe(record.cacheRevision ?? measured.cacheRevision);
  expect(measured.lastAccessedAt).toBe(11);
  expect(historyUsage([measured])).not.toBeNull();
});

test("旧空摘要补为零字节而不改名、不制造访问时间", async () => {
  const record = legacy({ eventCount: 0, name: "空会话" });
  await db.sessions.put(record);
  expect(await measureLegacyHistory(db, record)).toBe(true);
  const measured = (await db.sessions.get(record.id))!;
  expect(measured).toMatchObject({ name: "空会话", cacheEventBytes: 0, updatedAt: record.updatedAt, eventCount: 0 });
  expect(measured.lastAccessedAt).toBeUndefined();
});

test("已有可信统计不重扫正文，过期快照仍安全失败", async () => {
  const record = summary();
  await db.sessions.put(record);
  const where = vi.spyOn(db.events, "where");
  expect(await measureLegacyHistory(db, record)).toBe(true);
  expect(where).not.toHaveBeenCalled();
  await db.sessions.update(record.id, { cacheRevision: "new-revision" });
  expect(await measureLegacyHistory(db, record)).toBe(false);
  expect(where).not.toHaveBeenCalled();
});

test("完整但不可信的统计不被当作旧数据重扫或覆盖", async () => {
  const record = summary({ cacheEventBytes: 0 });
  await db.sessions.put(record);
  await db.events.put(eventRecord(record, 0));
  const where = vi.spyOn(db.events, "where");
  expect(await measureLegacyHistory(db, record)).toBe(false);
  expect(where).not.toHaveBeenCalled();
  expect(await db.sessions.get(record.id)).toEqual(record);
});

test.each([0, 2, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("旧摘要计数与正文不一致时不补计（%s）", async (eventCount) => {
  const record = legacy({ eventCount });
  await db.sessions.put(record);
  await db.events.put(eventRecord(record, 0));
  expect(await measureLegacyHistory(db, record)).toBe(false);
  expect(await db.sessions.get(record.id)).toEqual(record);
});

test.each(["primary-key", "event-id", "event-session", "scope-key"])("主键或作用域异常时不补计（%s）", async (kind) => {
  const record = legacy();
  const event = eventRecord(record, 0);
  if (kind === "primary-key") event.id = "invalid";
  if (kind === "event-id") event.event.event_id = "wrong-event";
  if (kind === "event-session") event.event.session_id = "wrong-session";
  if (kind === "scope-key") record.id = "wrong-scope";
  await db.sessions.put(record);
  await db.events.put(event);
  expect(await measureLegacyHistory(db, record)).toBe(false);
  expect(await db.sessions.get(record.id)).toEqual(record);
});

test("缺失、过期与损坏的摘要保持原样", async () => {
  const record = legacy();
  expect(await measureLegacyHistory(db, record)).toBe(false);
  await db.sessions.put({ ...record, name: "已改名" });
  await db.events.put(eventRecord(record, 0));
  expect(await measureLegacyHistory(db, record)).toBe(false);
  const corrupt = legacy({ cacheEventBytes: -1 });
  await db.sessions.put(corrupt);
  expect(await measureLegacyHistory(db, corrupt)).toBe(false);
  expect(await db.sessions.get(record.id)).toEqual(corrupt);
});

test.each(["revision", "access", "recreated", "deleted"])("只读补计与短写入之间的并发改动不被覆盖（%s）", async (kind) => {
  const record = legacy({ eventCount: 32 });
  await db.sessions.put(record);
  await db.events.bulkPut(Array.from({ length: record.eventCount }, (_, index) => eventRecord(record, index)));
  let concurrent: Promise<unknown> | undefined;
  const next = { ...record, ...(kind === "access" ? { lastAccessedAt: 100 } : { cacheRevision: "concurrent-revision", cacheGeneration: "new-generation" }) };
  db.sessions.hook("reading", row => {
    if (!concurrent) {
      // 在只读事务存活时排入独立写事务，确保它先于最终短写入取得锁。
      concurrent = Dexie.ignoreTransaction(() => db.transaction("rw", [db.sessions, db.events], async () => {
        if (kind === "deleted" || kind === "recreated") await db.sessions.delete(record.id);
        if (kind === "deleted") return;
        if (kind === "revision") await db.events.put(eventRecord(record, 0, "并发修改的正文"));
        await db.sessions.put(next);
      }));
    }
    return row;
  });
  expect(await measureLegacyHistory(db, record)).toBe(false);
  await concurrent;
  expect(await db.sessions.get(record.id)).toEqual(kind === "deleted" ? undefined : next);
  if (kind === "revision") expect(await db.events.get(eventRecord(record, 0).id)).toEqual(eventRecord(record, 0, "并发修改的正文"));
});

test("数据库错误直接抛给调用方", async () => {
  db.close({ disableAutoOpen: true });
  await expect(measureLegacyHistory(db, legacy())).rejects.toThrow();
});
