import { getPwaDatabase, type PwaTimelineEventRecord, type PwaTimelineSessionRecord } from "./db";
import { historyRecordBytes } from "./history-cache-usage";

type Summary = PwaTimelineSessionRecord;
type Row = PwaTimelineEventRecord;

/** 与正文同事务保存；未补计的旧正文不能只把新写入的部分当作全部。 */
export async function putHistoryRecord(record: Summary, previous?: Summary, eventBytes = previous?.cacheEventBytes) {
  const access = previous?.lastAccessedAt ?? previous?.updatedAt;
  await getPwaDatabase().sessions.put({
    ...record,
    cacheEventBytes: record.eventCount === 0 ? 0 : eventBytes,
    cacheGeneration: previous?.cacheGeneration ?? crypto.randomUUID(),
    cacheRevision: crypto.randomUUID(),
    ...(access === undefined ? {} : { lastAccessedAt: access }),
  });
}

export function mergedHistoryBytes(previous: Summary | undefined, count: number, writes: readonly Row[], byId: Map<string, Row>) {
  if (count === writes.length) return writes.reduce((sum, row) => sum + historyRecordBytes(row), 0);
  if (previous?.cacheEventBytes === undefined) return undefined;
  let bytes = previous.cacheEventBytes;
  for (const row of writes) {
    const existing = byId.get(row.eventId);
    bytes += historyRecordBytes(row) - (existing ? historyRecordBytes(existing) : 0);
  }
  return bytes;
}

/** 以打开时的本地代次约束整条异步写入链。检查与落盘不能隔着另一次删除。 */
export function historyWriter(id: string, generation: Promise<string | undefined>) {
  const captured = generation.catch(() => undefined);
  return async (write: () => Promise<void>) => {
    const expected = await captured;
    if (!expected) return false;
    const db = getPwaDatabase();
    return db.transaction("rw", [db.sessions, db.events], async () => {
      if ((await db.sessions.get(id))?.cacheGeneration !== expected) return false;
      await write();
      return true;
    });
  };
}

export async function touchHistory(id: string, at = Date.now()) {
  const db = getPwaDatabase();
  await db.transaction("rw", db.sessions, async () => {
    const row = await db.sessions.get(id);
    if (row && (row.lastAccessedAt ?? 0) < at) await db.sessions.update(id, { lastAccessedAt: at });
  });
}
