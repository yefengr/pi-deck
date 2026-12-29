import Dexie, { type Table, type Transaction } from "dexie";
import { completionReadIntentPrefix } from "./completion-read-key";
import { clearLocalPush, forgetDevicePush } from "./push-store";
import type { ControlClient } from "../control/control-client";
import type { ProjectSummary, SlotSummary } from "@pi-air/protocol/control";
import type { SessionStatus } from "@pi-air/protocol/session";
import type { SavedExtension, SessionDisplayFields } from "./display-snapshot";
import { projectQuotaPrefix } from "./project-quota-key";
import type { ToolDetailsCacheRecord } from "./tool-details-cache";
import type { PwaOriginalBlobRecord, PwaOriginalRecord } from "./original-cache";
import type { TimelineEvent } from "../pi-air/protocol-v2/schema";
import { ACTIVE_DEVICE_SETTING, ACTIVE_ENDPOINT_SETTING_PREFIX } from "./active-selection-keys";

import { installSelectionGuard } from "../../release/store-guard";

export const RELAY_SETTING = "relay_url";
export const PROJECT_MODEL_PREFIX = "project-model:";

const DATABASE_NAME = "pi-air";
const DATABASE_OPEN_TIMEOUT_MS = 10000;
const CACHE_MIGRATION_BATCH_SIZE = 64;
const PROVIDER_ERROR_PREVIEW = "模型服务错误";
export const SAVED_CONVERSATION_PREVIEW = "Saved conversation";

export type PwaDatabaseErrorCode = "blocked" | "versionchange" | "open_failed";

export class PwaDatabaseError extends Error {
  constructor(public readonly code: PwaDatabaseErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PwaDatabaseError";
  }
}

/** A pairing is device-scoped. Endpoint selection is intentionally separate. */
export type PwaDeviceRecord = {
  id: string;
  lastProtocol?: { control: number; session: number; build: number };
  deviceId: string;
  relayUrl: string;
  pairedAt: string;
  nickname?: string;
  hostname?: string;
  harness?: { name: string; version: string };
};

/** 槽位的会话展示缓存，endpointId 即 slot_id；缓存从不证明在线。 */
export type PwaEndpointRecord = {
  id: string;
  deviceId: string;
  endpointId: string;
  runtimeInstanceId: string;
  name?: string;
  cwd?: string;
  pid?: number;
  startedAt?: number;
  model?: string;
  thinking?: string;
  working?: boolean;
  /** Runtime presence is intentionally not persisted. */
  online?: boolean;
  updatedAt: number;
};

export type PwaProjectRecord = ProjectSummary & { id: string; deviceId: string; updatedAt: number };
export type PwaSlotRecord = SlotSummary & { id: string; deviceId: string; updatedAt: number };

export type PwaTimelineEventRecord = {
  id: string;
  deviceId: string;
  endpointId: string;
  sessionId: string;
  leafId: string | null;
  eventId: string;
  eventSeq?: number;
  hasPreview?: number;
  groupId?: string;
  timestamp: number;
  event: TimelineEvent;
};

export type PwaCacheGuard = { pageId: string; keys: string[] };

export type SavedSessionStatus = Pick<SessionStatus, "context" | "usage" | "branch"> & {
  updatedAt: number;
  extensions?: SavedExtension[];
};

export type PwaTimelineSessionRecord = SessionDisplayFields & {
  id: string;
  /** 旧记录按需分批补计。回收顺序与消息更新时间、分支和运行代相互独立。 */
  cacheEventBytes?: number;
  lastAccessedAt?: number;
  cacheRevision?: string;
  cacheGeneration?: string;
  deviceId: string;
  endpointId: string;
  sessionId: string;
  leafId: string | null;
  name?: string;
  /** 该会话在线时 Pi 最后报告的模型与思考级别，供只读历史显示；不建索引，无需升级版本。 */
  model?: string;
  thinking?: string;
  /** 最近一次有效状态确认，独立于消息更新时间。 */
  lastStatus?: SavedSessionStatus;
  /** 来自匹配槽位的 Pi 会话创建时间；不建索引，不参与 LRU。 */
  createdAt?: number;
  /** 离线列表只读展示；不参与缓存回收或会话身份。 */
  pinnedAt?: number;
  startedAt: number;
  updatedAt: number;
  eventCount: number;
  preview: string;
  /** 与名称和最新消息预览独立；仅由本地已确认的正式开头推算。 */
  firstUserPreview?: string;
  firstUserPreviewState?: { throughSeq: number; settled: boolean };
  previewEventId?: string;
  firstEventId?: string;
  lastEventId?: string;
  /** 待与 Pi 当前分支核对的本地记录；核对通过或整段替换后清除。不建索引，无需升级版本。 */
  branchCheckpoint?: PwaTimelineBranchCheckpoint;
};

export type PwaTimelineBranchCheckpoint = {
  eventSeq: number;
  eventId: string;
};

export type PwaIdentityRecord = {
  id: "owner";
  publicKey: string;
  secretKey: string;
  createdAt: number;
};

export function timelineEventPreview(event: TimelineEvent): string {
  let text = "";
  if (event.kind === "user" || event.kind === "assistant") {
    text = event.blocks.map((block) => "text" in block ? block.text : "").join(" ");
  } else if (event.kind === "provider_error") return PROVIDER_ERROR_PREVIEW;
  else if (event.kind === "tool") text = event.tool;
  else if (event.kind !== "run_end" && typeof event.payload === "string") text = event.payload;
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

function timelineScopeRecordId(scope: Pick<PwaTimelineSessionRecord, "deviceId" | "endpointId" | "sessionId">): string {
  return [scope.deviceId, scope.endpointId, scope.sessionId].map(encodeURIComponent).join(":");
}

function migrationBatch<Row extends { id: string }>(table: Table<Row, string>, after: string | undefined): Promise<Row[]> {
  return (after === undefined ? table.orderBy("id") : table.where("id").above(after))
    .limit(CACHE_MIGRATION_BATCH_SIZE).toArray();
}

async function removeLegacyProviderErrors(transaction: Transaction): Promise<void> {
  const events = transaction.table<PwaTimelineEventRecord, string>("events");
  const sessions = transaction.table<PwaTimelineSessionRecord, string>("sessions");
  const changedScopes = new Set<string>();
  let after: string | undefined;
  while (true) {
    const batch = await migrationBatch(events, after);
    if (!batch.length) break;
    after = batch.at(-1)!.id;
    const updates = batch.filter((row) => {
      const { event } = row;
      if (event.kind !== "provider_error") return false;
      // v16 的错误详情未经筛选，只能保留正式事件身份。
      const { kind, event_id, event_seq, session_id, leaf_id, timestamp, group_id } = event;
      row.event = { kind, event_id, ...(event_seq === undefined ? {} : { event_seq }), session_id, leaf_id, timestamp, group_id };
      row.hasPreview = 1;
      changedScopes.add(timelineScopeRecordId(row));
      return true;
    });
    if (updates.length) await events.bulkPut(updates);
  }

  after = undefined;
  while (true) {
    const batch: PwaTimelineSessionRecord[] = await migrationBatch(sessions, after);
    if (!batch.length) break;
    after = batch.at(-1)!.id;
    // 旧分支替换可能保留无来源的预览文字，即使原错误事件已经删除，也不能沿用。
    const sourceIds = batch.flatMap((session) => session.previewEventId === undefined
      ? [] : [`${session.id}:${encodeURIComponent(session.previewEventId)}`]);
    const sources = new Map((await events.bulkGet(sourceIds)).flatMap((row) => row ? [[row.id, row] as const] : []));
    const updates = batch.filter((session) => {
      const source = session.previewEventId === undefined
        ? undefined : sources.get(`${session.id}:${encodeURIComponent(session.previewEventId)}`);
      const text = source && timelineEventPreview(source.event);
      const preview = text || SAVED_CONVERSATION_PREVIEW;
      const previewEventId = text ? source?.eventId : undefined;
      // 旧的正文计量已失效，交给现有分批补计，保留访问顺序和会话代次。
      const remeasure = changedScopes.has(session.id) && session.cacheEventBytes !== undefined;
      if (!remeasure && session.preview === preview && session.previewEventId === previewEventId) return false;
      if (remeasure) delete session.cacheEventBytes;
      session.preview = preview;
      if (previewEventId === undefined) delete session.previewEventId;
      else session.previewEventId = previewEventId;
      return true;
    });
    if (updates.length) await sessions.bulkPut(updates);
  }
}

type PwaSettingRecord = {
  key: string;
  value: string;
};

export class PwaDatabase extends Dexie {
  identities!: Table<PwaIdentityRecord, string>;
  devices!: Table<PwaDeviceRecord, string>;
  endpoints!: Table<PwaEndpointRecord, string>;
  projects!: Table<PwaProjectRecord, string>;
  slots!: Table<PwaSlotRecord, string>;
  events!: Table<PwaTimelineEventRecord, string>;
  sessions!: Table<PwaTimelineSessionRecord, string>;
  cacheGuards!: Table<PwaCacheGuard, string>;
  settings!: Table<PwaSettingRecord, string>;
  toolDetails!: Table<ToolDetailsCacheRecord, string>;
  originals!: Table<PwaOriginalRecord, string>;
  originalBlobs!: Table<PwaOriginalBlobRecord, string>;

  private openFailure: PwaDatabaseError | null = null;
  private readonly openFailureListeners = new Set<(error: PwaDatabaseError) => void>();

  constructor(databaseName = DATABASE_NAME) {
    super(databaseName);
    this.on("blocked", () => {
      this.reportOpenFailure(new PwaDatabaseError("blocked", "Another tab is holding an older local workspace open."));
    });
    this.on("versionchange", () => {
      this.reportOpenFailure(new PwaDatabaseError("versionchange", "The local workspace changed in another tab."));
      this.close();
    });

    // Pi Air 使用独立数据库；保留时间线索引演进供迁入组件使用，不读取旧 Pi Reach 库。
    // Plan 69 is deliberately destructive: products were never released, so
    // no room/peer IndexedDB data is migrated or exposed to this schema.
    this.version(7).stores({
      identities: "id, publicKey",
      devices: "id, deviceId, relayUrl, pairedAt",
      endpoints: "id, deviceId, [deviceId+endpointId], endpointId, updatedAt",
      events: "id, [deviceId+endpointId+sessionId+leafId], timestamp, eventId",
      settings: "key",
    });
    this.version(8).stores({
      identities: "id, publicKey",
      devices: "id, deviceId, relayUrl, pairedAt",
      endpoints: "id, deviceId, [deviceId+endpointId], endpointId, updatedAt",
      events: "id, deviceId, [deviceId+endpointId+sessionId+leafId], [deviceId+timestamp], timestamp, eventId",
      settings: "key",
    });
    this.version(9).stores({
      sessions: "id, deviceId, updatedAt",
    });
    this.version(10).stores({
      events: "id, deviceId, [deviceId+endpointId+sessionId], [deviceId+timestamp], timestamp, eventId",
    });
    const eventIndexes = "id, deviceId, [deviceId+endpointId+sessionId], [deviceId+endpointId+sessionId+eventSeq], [deviceId+endpointId+sessionId+timestamp+eventId], [deviceId+endpointId+sessionId+hasPreview+timestamp+eventId], [deviceId+timestamp], timestamp, eventId";
    this.version(11).stores({
      events: eventIndexes,
      sessions: "id, deviceId, updatedAt",
    }).upgrade(async (transaction) => {
      const events = transaction.table<PwaTimelineEventRecord, string>("events");
      const sessions = transaction.table<PwaTimelineSessionRecord, string>("sessions");
      const records = await events.toArray();
      const migratedById = new Map<string, PwaTimelineEventRecord>();
      for (const record of records) {
        record.id = `${timelineScopeRecordId(record)}:${encodeURIComponent(record.eventId)}`;
        record.eventSeq = record.event.event_seq;
        record.hasPreview = timelineEventPreview(record.event) ? 1 : undefined;
        const previous = migratedById.get(record.id);
        const previousSequence = previous?.eventSeq;
        if (!previous || (record.eventSeq !== undefined && (previousSequence === undefined || record.eventSeq >= previousSequence))) {
          migratedById.set(record.id, record);
        }
      }
      const grouped = new Map<string, PwaTimelineEventRecord[]>();
      for (const record of migratedById.values()) {
        const groupKey = JSON.stringify([record.deviceId, record.endpointId, record.sessionId]);
        const group = grouped.get(groupKey) ?? [];
        group.push(record);
        grouped.set(groupKey, group);
      }
      for (const recordsForSession of grouped.values()) {
        const sequenceOwners = new Map<number, string>();
        const hasSequenceConflict = recordsForSession.some((record) => {
          if (record.eventSeq === undefined) return false;
          const owner = sequenceOwners.get(record.eventSeq);
          sequenceOwners.set(record.eventSeq, record.eventId);
          return owner !== undefined && owner !== record.eventId;
        });
        if (hasSequenceConflict) {
          throw new Error("Cannot migrate timeline events with conflicting sequence identities.");
        }
      }
      await events.clear();
      for (const recordsForSession of grouped.values()) {
        const first = recordsForSession[0];
        if (!first) continue;
        const id = timelineScopeRecordId(first);
        await events.bulkPut(recordsForSession);
        const existing = await sessions.get(id);
        const sorted = [...recordsForSession].sort((left, right) => left.timestamp - right.timestamp || left.eventId.localeCompare(right.eventId));
        const previewRecord = [...sorted].reverse().find((record) => record.hasPreview === 1);
        const firstRecord = sorted[0]!;
        const lastRecord = sorted.at(-1)!;
        await sessions.put({
          id,
          deviceId: first.deviceId,
          endpointId: first.endpointId,
          sessionId: first.sessionId,
          leafId: lastRecord.leafId,
          ...(existing?.name === undefined ? {} : { name: existing.name }),
          startedAt: firstRecord.timestamp,
          updatedAt: lastRecord.timestamp,
          eventCount: recordsForSession.length,
          preview: previewRecord ? timelineEventPreview(previewRecord.event) : SAVED_CONVERSATION_PREVIEW,
          ...(previewRecord ? { previewEventId: previewRecord.eventId } : {}),
          firstEventId: firstRecord.eventId,
          lastEventId: lastRecord.eventId,
        });
      }
    });
    this.version(12).stores({ toolDetails: "id, deviceId, usedAt" });
    this.version(13).stores({
      projects: "id, deviceId, [deviceId+project_id]",
      slots: "id, deviceId, [deviceId+slot_id], [deviceId+session_id]",
    });
    // IndexedDB 直接从已保存的 custom 事件建稀疏索引，不重写正文，也不复制附件数据。
    this.version(14).stores({
      events: `${eventIndexes}, [deviceId+endpointId+sessionId+event.payload.data.message_id], [deviceId+endpointId+sessionId+event.payload.data.client_request_id]`,
    });
    this.version(15).stores({ cacheGuards: "pageId" });
    this.version(16).stores({ originals: "id, deviceId, usedAt", originalBlobs: "id, deviceId" });
    this.version(17).stores({}).upgrade(removeLegacyProviderErrors);
    installSelectionGuard(this);
  }

  onOpenFailure(listener: (error: PwaDatabaseError) => void): () => void {
    this.openFailureListeners.add(listener);
    if (this.openFailure) listener(this.openFailure);
    return () => this.openFailureListeners.delete(listener);
  }

  getOpenFailure(): PwaDatabaseError | null {
    return this.openFailure;
  }

  private reportOpenFailure(error: PwaDatabaseError): void {
    if (this.openFailure) return;
    this.openFailure = error;
    for (const listener of this.openFailureListeners) listener(error);
  }
}

export function makePwaDeviceId(deviceId: string): string {
  return encodeURIComponent(deviceId);
}

export function makePwaEndpointId(deviceId: string, endpointId: string): string {
  return `${encodeURIComponent(deviceId)}:${encodeURIComponent(endpointId)}`;
}

let database: PwaDatabase | null = null;

export function getPwaDatabase(): PwaDatabase {
  if (!database) database = new PwaDatabase();
  return database;
}

export async function openPwaDatabase(): Promise<PwaDatabase> {
  const db = getPwaDatabase();
  const existingFailure = db.getOpenFailure();
  if (existingFailure) throw existingFailure;
  if (db.isOpen()) return db;

  let removeFailureListener = () => {};
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  const failure = new Promise<never>((_, reject) => {
    removeFailureListener = db.onOpenFailure(reject);
  });
  const timeout = new Promise<never>((_, reject) => {
    timeoutTimer = setTimeout(() => reject(new PwaDatabaseError("open_failed", "Opening the local workspace took too long.")), DATABASE_OPEN_TIMEOUT_MS);
  });
  try {
    const opening = db.open().catch((error: unknown) => {
      if (error instanceof PwaDatabaseError) throw error;
      throw new PwaDatabaseError("open_failed", "Could not open the local workspace.", { cause: error });
    });
    await Promise.race([opening, failure, timeout]);
    return db;
  } finally {
    removeFailureListener();
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
}

export async function savePairedDevice(device: PwaDeviceRecord): Promise<void> {
  await forgetDevicePush(device.deviceId).catch(() => {});
  const db = getPwaDatabase();
  await db.transaction("rw", db.devices, async () => {
    const previous = await db.devices.get(device.id);
    // pairedAt 同时是本地配对代；同毫秒、系统时钟回拨以及跨窗口写入也不能复用旧代。
    const last = previous && Date.parse(previous.pairedAt);
    const pairedAt = last !== undefined && last >= Date.parse(device.pairedAt) ? new Date(last + 1).toISOString() : device.pairedAt;
    await db.devices.put({ ...device, pairedAt });
  });
}

export async function listPwaDevices(): Promise<PwaDeviceRecord[]> {
  return getPwaDatabase().devices.orderBy("pairedAt").reverse().toArray();
}

export async function listPwaEndpoints(deviceId: string): Promise<PwaEndpointRecord[]> {
  return getPwaDatabase().endpoints.where("deviceId").equals(deviceId).sortBy("updatedAt");
}

export async function removePwaDeviceData(deviceId: string, deviceRecordId: string, activeEndpointSettingKey?: string, client?: ControlClient | null): Promise<void> {
  await forgetDevicePush(deviceId, client).catch(() => {});
  const db = getPwaDatabase();
  await db.transaction("rw", [db.devices, db.endpoints, db.projects, db.slots, db.events, db.sessions, db.settings, db.toolDetails, db.originals, db.originalBlobs], async () => {
    await Promise.all([
      db.devices.delete(deviceRecordId),
      db.settings.where("key").startsWith(completionReadIntentPrefix(deviceId)).delete(),
      db.settings.where('key').startsWith(`${PROJECT_MODEL_PREFIX}${deviceId}:`).delete(),
      db.settings.where('key').startsWith(projectQuotaPrefix(deviceId)).delete(),
      db.projects.where("deviceId").equals(deviceId).delete(),
      db.slots.where("deviceId").equals(deviceId).delete(),
      db.toolDetails.where("deviceId").equals(deviceId).delete(),
      db.originals.where("deviceId").equals(deviceId).delete(),
      db.originalBlobs.where("deviceId").equals(deviceId).delete(),
      db.endpoints.where("deviceId").equals(deviceId).delete(),
      db.events.where("deviceId").equals(deviceId).delete(),
      db.sessions.where("deviceId").equals(deviceId).delete(),
      activeEndpointSettingKey ? db.settings.delete(activeEndpointSettingKey) : Promise.resolve(),
    ]);
  });
}

export async function clearPwaData(getClient?: (deviceId: string) => ControlClient | null): Promise<void> {
  await clearLocalPush(getClient).catch(() => {});
  const db = getPwaDatabase();
  await db.transaction("rw", [db.identities, db.devices, db.endpoints, db.projects, db.slots, db.events, db.sessions, db.settings, db.toolDetails, db.originals, db.originalBlobs], async () => {
    await Promise.all([
      db.identities.clear(),
      db.settings.where("key").startsWith(completionReadIntentPrefix()).delete(),
      db.toolDetails.clear(),
      db.originals.clear(),
      db.originalBlobs.clear(),
      db.devices.clear(),
      db.projects.clear(),
      db.slots.clear(),
      db.endpoints.clear(),
      db.events.clear(),
      db.sessions.clear(),
      db.settings.delete(ACTIVE_DEVICE_SETTING),
      db.settings.where("key").startsWith(ACTIVE_ENDPOINT_SETTING_PREFIX).delete(),
      db.settings.where('key').startsWith(PROJECT_MODEL_PREFIX).delete(),
      db.settings.where('key').startsWith(projectQuotaPrefix()).delete(),
    ]);
  });
}
