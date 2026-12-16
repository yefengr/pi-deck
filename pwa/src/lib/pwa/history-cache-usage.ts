import { makePwaEndpointId, type PwaDatabase, type PwaTimelineEventRecord, type PwaTimelineSessionRecord } from "./db";

export const HISTORY_CACHE_MAX_SESSIONS = 100;
export const HISTORY_CACHE_MAX_BYTES = 200 * 1024 * 1024;

const encoder = new TextEncoder();
const SESSION_EVENT_INDEX = "[deviceId+endpointId+sessionId]";

export function historyRecordBytes(row: PwaTimelineSessionRecord | PwaTimelineEventRecord): number {
  return encoder.encode(JSON.stringify(row)).length;
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function cacheToken(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function scopeId(record: PwaTimelineSessionRecord): string {
  // 不依赖 timeline-store，避免写入方消费本模块时形成循环依赖。
  return `${makePwaEndpointId(record.deviceId, record.endpointId)}:${encodeURIComponent(record.sessionId)}`;
}

function validSummary(record: PwaTimelineSessionRecord): boolean {
  if (![record.deviceId, record.endpointId, record.sessionId].every(cacheToken)
    || !nonnegativeInteger(record.eventCount) || !nonnegativeInteger(record.startedAt)
    || !nonnegativeInteger(record.updatedAt)
    || (record.lastAccessedAt !== undefined && !nonnegativeInteger(record.lastAccessedAt))
    || (record.cacheEventBytes !== undefined && !nonnegativeInteger(record.cacheEventBytes))
    || (record.cacheRevision !== undefined && !cacheToken(record.cacheRevision))
    || (record.cacheGeneration !== undefined && !cacheToken(record.cacheGeneration))) return false;
  try {
    return record.id === scopeId(record);
  } catch {
    return false;
  }
}

function trustedSummary(record: PwaTimelineSessionRecord): boolean {
  return validSummary(record) && cacheToken(record.cacheRevision) && cacheToken(record.cacheGeneration)
    && nonnegativeInteger(record.cacheEventBytes)
    && (record.eventCount === 0 ? record.cacheEventBytes === 0 : record.cacheEventBytes >= record.eventCount);
}

export function historyUsage(records: readonly PwaTimelineSessionRecord[]): { bytes: number; sessions: number; over: boolean } | null {
  let bytes = 0;
  let sessions = 0;
  const ids = new Set<string>();
  for (const record of records) {
    if (!trustedSummary(record) || ids.has(record.id)) return null;
    ids.add(record.id);
    try {
      bytes += record.cacheEventBytes! + historyRecordBytes(record);
    } catch {
      return null;
    }
    sessions += record.eventCount > 0 ? 1 : 0;
    if (!nonnegativeInteger(bytes) || !nonnegativeInteger(sessions)) return null;
  }
  return { bytes, sessions, over: bytes > HISTORY_CACHE_MAX_BYTES || sessions > HISTORY_CACHE_MAX_SESSIONS };
}

export function compareHistoryAccess(a: PwaTimelineSessionRecord, b: PwaTimelineSessionRecord): number {
  return (a.lastAccessedAt ?? a.updatedAt) - (b.lastAccessedAt ?? b.updatedAt) || a.id.localeCompare(b.id);
}

function summarySnapshot(record: PwaTimelineSessionRecord): string | null {
  try {
    return JSON.stringify(record);
  } catch {
    return null;
  }
}

function eventInScope(row: PwaTimelineEventRecord, record: PwaTimelineSessionRecord, primaryKey: unknown): boolean {
  if (row.deviceId !== record.deviceId || row.endpointId !== record.endpointId || row.sessionId !== record.sessionId
    || !cacheToken(row.eventId) || !row.event
    || row.event.event_id !== row.eventId || row.event.session_id !== record.sessionId) return false;
  try {
    return primaryKey === row.id && row.id === `${record.id}:${encodeURIComponent(row.eventId)}`;
  } catch {
    return false;
  }
}

/** 只补传入的旧摘要；正文在只读事务中逐条计量，最终写入只占用短摘要事务。 */
export async function measureLegacyHistory(db: PwaDatabase, record: PwaTimelineSessionRecord): Promise<boolean> {
  if (!validSummary(record)) return false;
  const original = summarySnapshot(record);
  if (original === null) return false;
  const measurement = await db.transaction("r", [db.sessions, db.events], async (): Promise<number | "trusted" | null> => {
    const current = await db.sessions.get(record.id);
    if (!current || summarySnapshot(current) !== original || !validSummary(current)) return null;
    if (current.cacheEventBytes !== undefined && current.cacheRevision !== undefined && current.cacheGeneration !== undefined) {
      return trustedSummary(current) ? "trusted" : null;
    }
    let bytes = 0;
    let count = 0;
    let valid = true;
    await db.events.where(SESSION_EVENT_INDEX).equals([current.deviceId, current.endpointId, current.sessionId])
      .until(() => !valid).each((row, cursor) => {
        if (!valid) return;
        if (!eventInScope(row, current, cursor.primaryKey)) {
          valid = false;
          return;
        }
        try {
          bytes += historyRecordBytes(row);
          count++;
          valid = nonnegativeInteger(bytes) && nonnegativeInteger(count) && count <= current.eventCount;
        } catch {
          valid = false;
        }
      });
    return valid && count === current.eventCount ? bytes : null;
  });
  if (measurement === null) return false;
  if (measurement === "trusted") return true;
  return db.transaction("rw", db.sessions, async () => {
    const current = await db.sessions.get(record.id);
    // 包括后台访问、改名和删除重建；任何并发变化都留给下轮重新取摘要。
    if (!current || summarySnapshot(current) !== original) return false;
    await db.sessions.put({
      ...current,
      cacheEventBytes: measurement,
      cacheRevision: current.cacheRevision ?? crypto.randomUUID(),
      cacheGeneration: current.cacheGeneration ?? crypto.randomUUID(),
    });
    return true;
  });
}
