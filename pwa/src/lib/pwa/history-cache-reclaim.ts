import { MAX_CONTROL_PAGE_ITEMS, type SlotSummary } from "@pi-deck/protocol/control";
import { uuidSchema } from "@pi-deck/protocol/outer";
import { getPwaDatabase, makePwaDeviceId, makePwaEndpointId, type PwaTimelineSessionRecord as Summary } from "./db";
import { pruneHistoryCacheGuards, readHistoryCacheGuards, withHistoryCacheDeletion } from "./history-cache-guards";
import { historyCacheProbes, type HistoryCacheClient } from "./history-cache-proof";
import { storedDraftGuards } from "./history-cache-protection";
import { compareHistoryAccess, historyRecordBytes, historyUsage, measureLegacyHistory } from "./history-cache-usage";
import { inspectManagedHistory, type ManagedHistoryStamp } from "./managed-history-cache";
import { clearScope } from "./timeline-store";

const MAX_PROOFS_PER_ROUND = 4;
const MAX_MEASUREMENTS_PER_ROUND = 4;
type Reason = "protected" | "local" | "offline" | "unavailable" | "unverified" | "changed";
type Skipped = { reason: Reason; bytes: number; revision?: string };
type Result = "done" | "more" | "blocked" | "busy";
type Options = {
  getClient(deviceId: string): HistoryCacheClient | null;
  current(): boolean;
  signal?: AbortSignal;
};

async function protections() {
  const keys = await readHistoryCacheGuards(getPwaDatabase());
  for (const key of storedDraftGuards()) keys.add(key);
  return (row: Summary) => keys.has("*") || keys.has(row.id) || keys.has(makePwaDeviceId(row.deviceId))
    || keys.has(makePwaEndpointId(row.deviceId, row.endpointId));
}

async function inventory() {
  const db = getPwaDatabase();
  const rows = (await db.sessions.toArray()).sort(compareHistoryAccess);
  const usage = historyUsage(rows);
  // 即使某条摘要看起来合法，孤儿事件或不一致的总数也不能作为回收依据。
  if (!usage || rows.reduce((n, row) => n + row.eventCount, 0) !== await db.events.count()) return null;
  return { rows, usage, guarded: await protections() };
}

/** 一次巡检分轮让出主线程；跳过的旧项不挡住后续目标，下一次巡检重新核实。 */
export class HistoryCacheSweep {
  readonly skipped = new Map<string, Skipped>();
  readonly removed: string[] = [];
  private readonly db = getPwaDatabase();
  constructor(private readonly options: Options) {}

  private current() { return !this.options.signal?.aborted && this.options.current(); }

  private skip(row: Summary, reason: Reason) {
    this.skipped.set(row.id, { reason, revision: row.cacheRevision, bytes: historyRecordBytes(row) + (row.cacheEventBytes ?? 0) });
  }

  private candidates(state: NonNullable<Awaited<ReturnType<typeof inventory>>>) {
    const batch: Summary[] = [];
    for (const row of state.rows) {
      if (this.skipped.get(row.id)?.revision === row.cacheRevision) continue;
      if (state.guarded(row)) this.skip(row, "protected");
      else if (!row.eventCount || !uuidSchema.safeParse(row.endpointId).success || !uuidSchema.safeParse(row.sessionId).success) this.skip(row, "local");
      else if (!this.options.getClient(row.deviceId)) this.skip(row, "offline");
      else batch.push(row);
      if (batch.length === MAX_CONTROL_PAGE_ITEMS) break;
    }
    return batch;
  }

  private async remove(row: Summary, stamp: ManagedHistoryStamp, slot: SlotSummary, valid: () => boolean) {
    const db = this.db;
    return withHistoryCacheDeletion(db, () => db.transaction("rw", [db.sessions, db.events, db.devices, db.slots, db.cacheGuards, db.toolDetails], async () => {
      if (!this.current() || !valid()) return false;
      const state = await inventory();
      if (!state?.usage.over || state.guarded(row)) return false;
      const candidate = this.candidates(state)[0];
      if (candidate?.id !== row.id || candidate.cacheRevision !== row.cacheRevision || candidate.cacheGeneration !== row.cacheGeneration
        || candidate.lastAccessedAt !== row.lastAccessedAt || candidate.updatedAt !== row.updatedAt) return false;
      const paired = await db.devices.get(makePwaDeviceId(row.deviceId));
      if (paired?.deviceId !== row.deviceId) return false;
      const latest = await inspectManagedHistory(row);
      if (!latest.usable || latest.splitCheckpoint || latest.revision !== stamp.revision || !this.current() || !valid()) return false;
      // 只留 Host 返回的槽位信息供离线定位，不能把历史预览或恢复权限写进清单。
      const createdAt = slot.created_at ?? candidate.createdAt;
      await db.slots.put({ ...slot, ...(createdAt === undefined ? {} : { created_at: createdAt }),
        deviceId: row.deviceId, id: makePwaEndpointId(row.deviceId, row.endpointId), updatedAt: Date.now() });
      await clearScope(row);
      // 撤权、切换或到期必须回滚整笔删除。活页登记持有事务锁，落盘文字单独复核。
      if ((await protections())(row) || !this.current() || !valid()) throw new Error("Stale history cache proof");
      return true;
    }));
  }

  async step(): Promise<Result> {
    const db = this.db;
    if (!this.current()) return "blocked";
    const legacy = await db.sessions.filter(row => row.cacheEventBytes === undefined || !row.cacheGeneration || !row.cacheRevision)
      .limit(MAX_MEASUREMENTS_PER_ROUND).toArray();
    for (const row of legacy) {
      if (!this.current() || !await measureLegacyHistory(db, row)) return "blocked";
    }
    if (legacy.length === MAX_MEASUREMENTS_PER_ROUND) return "more";
    const state = await db.transaction("r", [db.events, db.sessions, db.cacheGuards], inventory);
    if (!state) return "blocked";
    if (!state.usage.over) return "done";
    if (!await pruneHistoryCacheGuards(db)) return "busy";
    const latest = await db.transaction("r", [db.events, db.sessions, db.cacheGuards], inventory);
    if (!latest) return "blocked";
    if (!latest.usage.over) return "done";
    const batch = this.candidates(latest);
    if (!batch.length || !this.current()) return "blocked";
    const probes = await historyCacheProbes(batch, this.options.getClient);
    let proofs = 0;
    for (const row of batch) {
      if (!this.current()) return "blocked";
      const probe = probes.get(row.id);
      if (!probe) { this.skip(row, "unavailable"); continue; }
      const stamp = await inspectManagedHistory(row);
      if (!stamp.usable || !stamp.checkpoint || stamp.splitCheckpoint) { this.skip(row, "unverified"); continue; }
      const valid = await probe(stamp.checkpoint, this.options.signal);
      if (!valid) this.skip(row, "unverified");
      else {
        const deleted = await this.remove(row, stamp, probe.slot, valid);
        if (deleted === undefined) return "busy";
        if (deleted) {
          this.removed.push(row.id);
          // 每次成功后重新计算双额度，避免为了凑满一批继续核验、删除。
          return "more";
        }
        this.skip(row, "changed");
      }
      if (++proofs === MAX_PROOFS_PER_ROUND) return "more";
    }
    return batch.length === MAX_CONTROL_PAGE_ITEMS ? "more" : "blocked";
  }
}
