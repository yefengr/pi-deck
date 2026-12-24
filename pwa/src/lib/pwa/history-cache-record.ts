import { getPwaDatabase, makePwaDeviceId, type PwaTimelineEventRecord, type PwaTimelineSessionRecord } from "./db";
import { displayOrder } from "./display-snapshot";
import { historyRecordBytes } from "./history-cache-usage";

type Summary = PwaTimelineSessionRecord;
type Row = PwaTimelineEventRecord;

/** 与正文同事务保存；未补计的旧正文不能只把新写入的部分当作全部。 */
export async function putHistoryRecord(record: Summary, previous?: Summary, eventBytes = previous?.cacheEventBytes, mode?: "display") {
  const access = previous?.lastAccessedAt ?? (mode === "display" ? undefined : previous?.updatedAt);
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

type Identity = Pick<Summary, "id" | "deviceId" | "endpointId" | "sessionId"> & { runtimeInstanceId?: string; channelId?: string };
type Handshake = { generation?: string; pairedAt?: string };
export type DisplayResult = "committed" | "unchanged" | "invalid" | "failed";
export type DisplayUpdate = (row: Summary, pairedAt: string) => Summary | undefined;
export type HistoryWriter = ((write: () => Promise<void>, truncate?: boolean) => Promise<boolean>) & {
  target?: Identity;
  started?: string;
  display?: (update: DisplayUpdate, valid?: () => boolean) => Promise<DisplayResult>;
};

/** 以打开时的本地代次约束整条异步写入链。检查与落盘不能隔着另一次删除。 */
export function historyWriter(target: Identity, handshake: Promise<Handshake>): HistoryWriter {
  const { id, deviceId, endpointId, sessionId } = target;
  const captured = handshake.catch(() => undefined);
  const deviceKey = makePwaDeviceId(deviceId);
  const writer: HistoryWriter = async (write, truncate = false) => {
    const expected = await captured;
    if (!expected?.generation) return false;
    const db = getPwaDatabase();
    const tables = truncate ? [db.sessions, db.events, db.devices] : [db.sessions, db.events];
    return db.transaction("rw", tables, async () => {
      if ((await db.sessions.get(id))?.cacheGeneration !== expected.generation) return false;
      if (truncate && (await db.devices.get(deviceKey))?.pairedAt !== expected.pairedAt) return false;
      await write();
      return true;
    });
  };
  writer.target = target;
  writer.started = displayOrder();
  // 展示写不打开正文表，也不能用已断开的通道重新取得写入代次。
  writer.display = async (update, valid = () => true) => {
    const expected = await captured;
    if (!expected?.generation || expected.pairedAt === undefined || !valid()) return "invalid";
    const db = getPwaDatabase();
    return db.transaction("rw", [db.devices, db.sessions], async (transaction): Promise<DisplayResult> => {
      const [device, row] = await Promise.all([db.devices.get(deviceKey), db.sessions.get(id)]);
      if (!valid() || !device || device.deviceId !== deviceId || device.pairedAt !== expected.pairedAt
        || !row || row.cacheGeneration !== expected.generation || row.deviceId !== deviceId || row.endpointId !== endpointId
        || row.sessionId !== sessionId || (row.displayMeta && row.displayMeta.pairedAt !== device.pairedAt)) return "invalid";
      const next = update(row, device.pairedAt);
      if (!next) return "invalid";
      if (next === row) return "unchanged";
      await putHistoryRecord(next, row, row.cacheEventBytes, "display");
      if (!valid()) transaction.abort();
      return "committed";
    }).catch(() => valid() ? "failed" as const : "invalid" as const);
  };
  return writer;
}

export async function touchHistory(id: string, at = Date.now()) {
  const db = getPwaDatabase();
  await db.transaction("rw", db.sessions, async () => {
    const row = await db.sessions.get(id);
    if (row && (row.lastAccessedAt ?? 0) < at) await db.sessions.update(id, { lastAccessedAt: at });
  });
}
