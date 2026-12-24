import Dexie from "dexie";
import { ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE, attachmentMessageBindingSchema } from "@pi-deck/protocol/session";
import { preserveToolInline } from "./tool-details-inline";
import type { TimelineEvent } from "../pi-deck/protocol-v2/schema";
import { getPwaDatabase, makePwaDeviceId, SAVED_CONVERSATION_PREVIEW, timelineEventPreview, type PwaTimelineBranchCheckpoint, type PwaTimelineEventRecord, type PwaTimelineSessionRecord } from "./db";
import { compareSavedTimelineEvents } from "./timeline-order";
import { deriveFirstUserPreview } from "./session-first-user-preview";
import { historyRecordBytes } from "./history-cache-usage";
import { historyWriter, mergedHistoryBytes, putHistoryRecord, type HistoryWriter } from "./history-cache-record";
import { displayOrder, type SessionDisplayFields } from "./display-snapshot";
import { withoutSessionContext } from "./session-display-record";

/** Runtime identity deliberately does not participate in persistent history keys. */
export type TimelineScope = {
  deviceId: string;
  endpointId: string;
  sessionId: string;
  leafId: string | null;
};

export type TimelineSessionSummary = TimelineScope & {
  id: string;
  cacheGeneration?: string;
  createdAt?: number;
  pinnedAt?: number;
  startedAt: number;
  updatedAt: number;
  eventCount: number;
  preview: string;
  firstUserPreview?: string;
  name?: string;
  model?: string;
  thinking?: string;
};

/** 会话在线时从 Pi 状态记下的信息；摘要按记录重建时原样保留。 */
export type TimelineSessionDetails = SessionDisplayFields & Pick<PwaTimelineSessionRecord, "name" | "model" | "thinking" | "lastStatus">;
type SavedSessionDetails = TimelineSessionDetails & Pick<PwaTimelineSessionRecord, "createdAt" | "pinnedAt">;
const SESSION_DETAIL_KEYS = ["name", "model", "thinking"] as const;
const FIRST_USER_PREFIX_READ_LIMIT = 32;
type FirstUserPreviewFields = Pick<PwaTimelineSessionRecord, "firstUserPreview" | "firstUserPreviewState">;

type ScopedTimelineEvent = { event: TimelineEvent; timestamp: number };

export type TimelineBranchCheckpoint = PwaTimelineBranchCheckpoint;

export class TimelineStoreConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimelineStoreConflictError";
  }
}

export function makeTimelineScopeId(scope: Pick<TimelineScope, "deviceId" | "endpointId" | "sessionId"> & Partial<Pick<TimelineScope, "leafId">>): string {
  return [scope.deviceId, scope.endpointId, scope.sessionId]
    .map((value) => encodeURIComponent(value))
    .join(":");
}

export function makePwaTimelineEventId(scope: TimelineScope, eventId: string): string {
  return `${makeTimelineScopeId(scope)}:${encodeURIComponent(eventId)}`;
}

export function isPersistableTimelineEvent(event: TimelineEvent): boolean {
  return "event_id" in event;
}

function assertEventInScope(scope: TimelineScope, event: TimelineEvent): void {
  if (event.session_id !== scope.sessionId) {
    throw new Error("Timeline event does not belong to the active session.");
  }
}

function scopedEvents(scope: TimelineScope, events: readonly TimelineEvent[]): ScopedTimelineEvent[] {
  return events.map((event) => {
    assertEventInScope(scope, event);
    return { event, timestamp: event.timestamp };
  });
}

function compareEvents(a: ScopedTimelineEvent, b: ScopedTimelineEvent): number {
  return compareSavedTimelineEvents(a.event, b.event);
}

export function selectPersistableTimelineEvents(scope: TimelineScope, events: readonly TimelineEvent[]): TimelineEvent[] {
  return scopedEvents(scope, events).sort(compareEvents).map((item) => item.event);
}

function toRecord(scope: TimelineScope, event: TimelineEvent): PwaTimelineEventRecord {
  const preview = timelineEventPreview(event);
  return {
    id: makePwaTimelineEventId(scope, event.event_id),
    deviceId: scope.deviceId,
    endpointId: scope.endpointId,
    sessionId: scope.sessionId,
    leafId: event.leaf_id,
    eventId: event.event_id,
    eventSeq: event.event_seq,
    ...(preview ? { hasPreview: 1 } : {}),
    groupId: event.group_id,
    timestamp: event.timestamp,
    event,
  };
}

function recordSequence(record: PwaTimelineEventRecord): number | undefined {
  return record.eventSeq ?? record.event.event_seq;
}

function shouldReplaceRecord(previous: PwaTimelineEventRecord | undefined, incoming: PwaTimelineEventRecord): boolean {
  if (!previous) return true;
  const previousSequence = recordSequence(previous);
  const incomingSequence = recordSequence(incoming);
  return (incomingSequence === undefined && previousSequence === undefined)
    || (incomingSequence !== undefined && (previousSequence === undefined || incomingSequence >= previousSequence));
}

function finalRecordsById(
  existing: readonly PwaTimelineEventRecord[],
  incoming: readonly PwaTimelineEventRecord[],
): Map<string, PwaTimelineEventRecord> {
  const byEventId = new Map(existing.map((record) => [record.eventId, record]));
  for (const record of incoming) {
    const previous = byEventId.get(record.eventId);
    if (shouldReplaceRecord(previous, record)) {
      const event = preserveToolInline(previous?.event, record.event);
      byEventId.set(record.eventId, event === record.event ? record : { ...record, event });
    }
  }
  return byEventId;
}

export function findTimelineConflict(existing: PwaTimelineEventRecord[], incoming: PwaTimelineEventRecord[]): PwaTimelineEventRecord | undefined {
  const bySequence = new Map<number, PwaTimelineEventRecord>();
  for (const record of finalRecordsById(existing, incoming).values()) {
    const sequence = recordSequence(record);
    if (sequence === undefined) continue;
    const previous = bySequence.get(sequence);
    if (previous && previous.eventId !== record.eventId) return record;
    bySequence.set(sequence, record);
  }
  return undefined;
}

export function mergeTimelineRecords(existing: PwaTimelineEventRecord[], incoming: PwaTimelineEventRecord[]): PwaTimelineEventRecord[] {
  if (findTimelineConflict(existing, incoming)) return [];
  const existingById = new Map(existing.map((record) => [record.eventId, record]));
  const finalById = finalRecordsById(existing, incoming);
  return [...new Set(incoming.map((record) => record.eventId))]
    .flatMap((eventId) => {
      const record = finalById.get(eventId);
      return record && record !== existingById.get(eventId) ? [record] : [];
    });
}

function scopeWhere(scope: TimelineScope): readonly [string, string, string] {
  return [scope.deviceId, scope.endpointId, scope.sessionId];
}

async function recordsForScope(scope: TimelineScope): Promise<PwaTimelineEventRecord[]> {
  return getPwaDatabase().events.where("[deviceId+endpointId+sessionId]").equals(scopeWhere(scope)).toArray();
}

async function mergeCandidates(
  scope: TimelineScope,
  incoming: readonly PwaTimelineEventRecord[],
): Promise<PwaTimelineEventRecord[]> {
  const db = getPwaDatabase();
  const byId = await db.events.bulkGet([...new Set(incoming.map((record) => record.id))]);
  const sequenceKeys = [...new Set(incoming.flatMap((record) => record.eventSeq === undefined ? [] : [record.eventSeq]))]
    .map((eventSeq) => [...scopeWhere(scope), eventSeq]);
  const bySequence = sequenceKeys.length === 0
    ? []
    : await db.events.where("[deviceId+endpointId+sessionId+eventSeq]").anyOf(sequenceKeys).toArray();
  return [...new Map([...byId.filter((record): record is PwaTimelineEventRecord => record !== undefined), ...bySequence]
    .map((record) => [record.eventId, record])).values()];
}

async function clearScopeInTransaction(scope: TimelineScope): Promise<void> {
  const db = getPwaDatabase();
  await Promise.all([
    db.events.where("[deviceId+endpointId+sessionId]").equals(scopeWhere(scope)).delete(),
    db.sessions.delete(makeTimelineScopeId(scope)),
    db.toolDetails.where("deviceId").equals(scope.deviceId)
      .filter(record => record.endpointId === scope.endpointId && record.sessionId === scope.sessionId).delete(),
  ]);
}

export type TimelineWindow = { start?: number; end?: number; limit: number; forward?: boolean; preview?: boolean; related?: Map<string, TimelineEvent> };

/** 只查当前页用户消息对应的绑定及元数据；是否允许展示仍由 projectAttachmentMetadata 判定。 */
export async function readAttachments(scope: TimelineScope, rows: TimelineEvent[], related: Map<string, TimelineEvent>) {
  const messages = rows.flatMap(event => event.kind === "user" && event.sender_ref ? [[...scopeWhere(scope), event.message_id]] : []);
  if (!messages.length) return;
  const table = getPwaDatabase().events;
  const bindings = await table.where("[deviceId+endpointId+sessionId+event.payload.data.message_id]").anyOf(messages).toArray();
  const requests = new Set<string>();
  for (const { event } of bindings) {
    if (event.kind !== "custom") continue;
    const payload = event.payload as { custom_type?: string; data?: unknown } | null;
    if (payload?.custom_type !== ATTACHMENT_MESSAGE_TYPE) continue;
    const binding = attachmentMessageBindingSchema.safeParse(payload.data);
    if (!binding.success) continue;
    related.set(event.event_id, event);
    requests.add(binding.data.client_request_id);
  }
  if (!requests.size) return;
  const keys = [...requests].map(id => [...scopeWhere(scope), id]);
  const records = await table.where("[deviceId+endpointId+sessionId+event.payload.data.client_request_id]").anyOf(keys).toArray();
  for (const { event } of records) {
    if (event.kind === "custom" && (event.payload as { custom_type?: string } | null)?.custom_type === ATTACHMENT_METADATA_TYPE) related.set(event.event_id, event);
  }
}

/** 阅读窗口按复合序号索引定位；只读历史允许跨越浏览器未保存的区间。 */
async function readWindow(scope: TimelineScope, window: TimelineWindow): Promise<PwaTimelineEventRecord[]> {
  const { start = 1, end = Number.MAX_SAFE_INTEGER, limit } = window;
  if (start > end || limit <= 0) return [];
  const query = getPwaDatabase().events.where("[deviceId+endpointId+sessionId+eventSeq]")
    .between([...scopeWhere(scope), start], [...scopeWhere(scope), end], true, true);
  return (window.forward ? query : query.reverse()).limit(limit).toArray();
}

export async function loadTimeline(scope: TimelineScope, onFirstUserPreviewChanged?: () => void, window?: TimelineWindow): Promise<TimelineEvent[]> {
  const read = async () => {
    const records = await (window ? readWindow(scope, window) : recordsForScope(scope));
    const events = selectPersistableTimelineEvents(scope, records.map(record => record.event));
    if (window?.related) await readAttachments(scope, events, window.related);
    return events;
  };
  const db = getPwaDatabase();
  if (window?.preview) {
    return db.transaction("r", [db.events, db.sessions], async () => {
      const summary = await db.sessions.get(makeTimelineScopeId(scope));
      // 旧历史需要在正式打开时补齐首条消息摘要，预读期间不写缓存。
      if (!summary || summary.branchCheckpoint || (window.related && !summary.firstUserPreviewState)) return [];
      return read();
    });
  }
  if (!onFirstUserPreviewChanged) return read();
  let loaded: TimelineEvent[] | undefined;
  let changed = false;
  try {
    await db.transaction("rw", [db.events, db.sessions], async () => {
      const events = loaded = await read();
      if (events[0]?.event_seq !== 1 || (window && events.some((event, index) => event.event_seq !== index + 1))) return;
      const session = await db.sessions.get(makeTimelineScopeId(scope));
      if (!session || session.firstUserPreviewState?.settled) return;
      const previous = session.firstUserPreviewState;
      if (previous && previous.throughSeq < FIRST_USER_PREFIX_READ_LIMIT && events.length <= FIRST_USER_PREFIX_READ_LIMIT) return;
      // 旧摘要或超过写入读取预算的开头，在正常打开时用已读事件补齐。
      const preview = deriveFirstUserPreview(events);
      changed = session.firstUserPreview !== preview.firstUserPreview;
      if (!changed && previous?.throughSeq === preview.firstUserPreviewState.throughSeq
        && previous.settled === preview.firstUserPreviewState.settled) return;
      const next = { ...session, ...preview };
      if (!preview.firstUserPreview) delete next.firstUserPreview;
      await putHistoryRecord(next, session);
    });
  } catch (error) {
    // 摘要补齐失败时，已经读到的对话仍然可以打开。
    if (!loaded) throw error;
    return loaded;
  }
  if (changed) onFirstUserPreviewChanged();
  return loaded!;
}

export async function listTimelineSessions(deviceId?: string): Promise<TimelineSessionSummary[]> {
  const db = getPwaDatabase();
  const records = deviceId
    ? await db.sessions.where("deviceId").equals(deviceId).toArray()
    : await db.sessions.toArray();
  return records
    .filter((record) => record.eventCount > 0)
    .map((record) => ({
      id: record.id,
      deviceId: record.deviceId,
      endpointId: record.endpointId,
      sessionId: record.sessionId,
      leafId: record.leafId,
      ...(record.cacheGeneration === undefined ? {} : { cacheGeneration: record.cacheGeneration }),
      startedAt: record.startedAt,
      updatedAt: record.updatedAt,
      eventCount: record.eventCount,
      preview: record.preview,
      ...(record.firstUserPreview ? { firstUserPreview: record.firstUserPreview } : {}),
      ...listSessionDetails(record),
    }))
    .sort((left, right) => right.updatedAt - left.updatedAt || right.id.localeCompare(left.id));
}

function listSessionDetails(record: SavedSessionDetails) {
  const { name, model, thinking, createdAt, pinnedAt } = record;
  return { ...(name !== undefined && { name }), ...(model !== undefined && { model }), ...(thinking !== undefined && { thinking }),
    ...(createdAt !== undefined && { createdAt }), ...(pinnedAt !== undefined && { pinnedAt }) };
}

/** 仅单条读取、正文重建保留完整快照。 */
export function timelineSessionDetails(record: TimelineSessionDetails): TimelineSessionDetails {
  const { lastStatus, modelDisplay, displayMeta, quotaSnapshot } = record;
  return { ...listSessionDetails(record), ...(lastStatus && { lastStatus }), ...(modelDisplay && { modelDisplay }),
    ...(displayMeta && { displayMeta }), ...(quotaSnapshot && { quotaSnapshot }) };
}

function savedSessionDetails(record: PwaTimelineSessionRecord | undefined): SavedSessionDetails {
  return record ? timelineSessionDetails(record) : {};
}

function firstUserFields(record: PwaTimelineSessionRecord | undefined): FirstUserPreviewFields {
  return {
    ...(record?.firstUserPreview ? { firstUserPreview: record.firstUserPreview } : {}),
    ...(record?.firstUserPreviewState ? { firstUserPreviewState: record.firstUserPreviewState } : {}),
  };
}

function firstUserFieldsFromRecords(records: readonly PwaTimelineEventRecord[]): FirstUserPreviewFields {
  return deriveFirstUserPreview(records.map((record) => record.event).sort(compareSavedTimelineEvents));
}

async function readFirstUserPrefix(scope: TimelineScope, knownThroughSeq = 0): Promise<FirstUserPreviewFields> {
  // 改到已知标题的依据时，至少要重新读到原依据；普通尾部不会走到这里。
  const limit = Math.max(FIRST_USER_PREFIX_READ_LIMIT, knownThroughSeq);
  const records = await getPwaDatabase().events.where("[deviceId+endpointId+sessionId+eventSeq]")
    .between([...scopeWhere(scope), 1], [...scopeWhere(scope), limit], true, true)
    .limit(limit).toArray();
  return deriveFirstUserPreview(records.map((record) => record.event));
}

function firstUserPrefixAffected(
  session: PwaTimelineSessionRecord | undefined,
  writes: readonly PwaTimelineEventRecord[],
  previous: ReadonlyMap<string, PwaTimelineEventRecord>,
): boolean {
  const state = session?.firstUserPreviewState;
  // 旧摘要不随普通尾部增量回填；写到开头或正常打开时才补齐。
  const affectedThrough = state ? state.throughSeq + (!state.settled && state.throughSeq < FIRST_USER_PREFIX_READ_LIMIT ? 1 : 0) : 1;
  return writes.some((record) => {
    const prior = previous.get(record.eventId);
    return (recordSequence(record) ?? Infinity) <= affectedThrough
      || (prior !== undefined && (recordSequence(prior) ?? Infinity) <= affectedThrough);
  });
}

function summarizeSession(
  scope: TimelineScope,
  records: readonly PwaTimelineEventRecord[],
  existing: PwaTimelineSessionRecord | undefined,
  preserveEmptySummary = false,
): PwaTimelineSessionRecord {
  const sorted = [...records].sort((left, right) => left.timestamp - right.timestamp || left.eventId.localeCompare(right.eventId));
  const previewRecord = [...sorted].reverse().find((record) => record.hasPreview === 1);
  const first = sorted[0];
  const last = sorted.at(-1);
  return {
    id: makeTimelineScopeId(scope),
    deviceId: scope.deviceId,
    endpointId: scope.endpointId,
    sessionId: scope.sessionId,
    leafId: scope.leafId,
    ...savedSessionDetails(existing),
    startedAt: first?.timestamp ?? existing?.startedAt ?? Date.now(),
    updatedAt: last?.timestamp ?? existing?.updatedAt ?? Date.now(),
    eventCount: records.length > 0 || !preserveEmptySummary ? records.length : existing?.eventCount ?? 0,
    preview: previewRecord ? timelineEventPreview(previewRecord.event) : SAVED_CONVERSATION_PREVIEW,
    ...(preserveEmptySummary ? firstUserFields(existing) : firstUserFieldsFromRecords(records)),
    ...(previewRecord
      ? { previewEventId: previewRecord.eventId }
      : preserveEmptySummary && existing?.previewEventId ? { previewEventId: existing.previewEventId } : {}),
    ...(first
      ? { firstEventId: first.eventId }
      : preserveEmptySummary && existing?.firstEventId ? { firstEventId: existing.firstEventId } : {}),
    ...(last
      ? { lastEventId: last.eventId }
      : preserveEmptySummary && existing?.lastEventId ? { lastEventId: existing.lastEventId } : {}),
    // 只有改名沿用检查点；整段替换后的记录来自当前分支，无需再核对。
    ...(preserveEmptySummary && existing?.branchCheckpoint ? { branchCheckpoint: existing.branchCheckpoint } : {}),
  };
}

function scopeTimeRange(scope: TimelineScope): { lower: unknown[]; upper: unknown[] } {
  return {
    lower: [...scopeWhere(scope), Dexie.minKey, Dexie.minKey],
    upper: [...scopeWhere(scope), Dexie.maxKey, Dexie.maxKey],
  };
}

async function summarizeStoredSession(
  scope: TimelineScope,
  eventCount: number,
  existing: PwaTimelineSessionRecord | undefined,
  firstUser: FirstUserPreviewFields,
): Promise<PwaTimelineSessionRecord> {
  const db = getPwaDatabase();
  const range = scopeTimeRange(scope);
  const ordered = db.events.where("[deviceId+endpointId+sessionId+timestamp+eventId]")
    .between(range.lower, range.upper, true, true);
  const previewRange = {
    lower: [...scopeWhere(scope), 1, Dexie.minKey, Dexie.minKey],
    upper: [...scopeWhere(scope), 1, Dexie.maxKey, Dexie.maxKey],
  };
  const [first, last, previewRecord] = await Promise.all([
    ordered.first(),
    ordered.clone().reverse().first(),
    db.events.where("[deviceId+endpointId+sessionId+hasPreview+timestamp+eventId]")
      .between(previewRange.lower, previewRange.upper, true, true)
      .reverse()
      .first(),
  ]);
  if (!first || !last) return summarizeSession(scope, [], existing);
  return {
    id: makeTimelineScopeId(scope),
    deviceId: scope.deviceId,
    endpointId: scope.endpointId,
    sessionId: scope.sessionId,
    leafId: scope.leafId,
    ...savedSessionDetails(existing),
    startedAt: first.timestamp,
    updatedAt: last.timestamp,
    eventCount,
    preview: previewRecord ? timelineEventPreview(previewRecord.event) : SAVED_CONVERSATION_PREVIEW,
    ...firstUser,
    ...(previewRecord ? { previewEventId: previewRecord.eventId } : {}),
    firstEventId: first.eventId,
    lastEventId: last.eventId,
    ...(existing?.branchCheckpoint ? { branchCheckpoint: existing.branchCheckpoint } : {}),
  };
}

/** 仅新握手能建立新的实时写入代次。普通后台任务不能自行重建已淘汰的会话。 */
export function bindLiveHistory(scope: TimelineScope) {
  const db = getPwaDatabase();
  const id = makeTimelineScopeId(scope);
  const target = { ...scope, id };
  return historyWriter(target, db.transaction("rw", [db.sessions, db.devices], async () => {
    const [previous, paired] = await Promise.all([db.sessions.get(id), db.devices.get(makePwaDeviceId(target.deviceId))]);
    if (!previous?.cacheGeneration) await putHistoryRecord(previous ?? summarizeSession(target, [], undefined), previous);
    const generation = previous?.cacheGeneration ?? (await db.sessions.get(id))?.cacheGeneration;
    return { generation, pairedAt: paired?.pairedAt };
  }));
}

/** 仅更新仍配对、同一代的现有摘要。创建时间只补缺，置顶可取消；均不触发访问计时。 */
export async function saveTimelineSessionOrder(entries: readonly { history: TimelineSessionSummary; createdAt?: number; pinnedAt?: number }[]): Promise<boolean> {
  const db = getPwaDatabase();
  return db.transaction("rw", [db.devices, db.sessions], async () => {
    const paired = await db.devices.bulkGet([...new Set(entries.map(({ history }) => makePwaDeviceId(history.deviceId)))]);
    const deviceIds = new Set(paired.map(device => device?.deviceId));
    const records = await db.sessions.bulkGet(entries.map(({ history }) => makeTimelineScopeId(history)));
    let changed = false;
    for (const [index, { history, createdAt, pinnedAt }] of entries.entries()) {
      const record = records[index];
      if (!deviceIds.has(history.deviceId) || !record?.eventCount
        || record.deviceId !== history.deviceId || record.endpointId !== history.endpointId || record.sessionId !== history.sessionId
        || record.cacheGeneration !== history.cacheGeneration) continue;
      const fillCreation = record.createdAt === undefined && createdAt !== undefined;
      if (!fillCreation && record.pinnedAt === pinnedAt) continue;
      await db.sessions.update(record.id, { ...(fillCreation ? { createdAt } : {}), pinnedAt });
      changed = true;
    }
    return changed;
  });
}

export async function saveTimelineSessionName(scope: TimelineScope, name: string | undefined): Promise<void> {
  const db = getPwaDatabase();
  const id = makeTimelineScopeId(scope);
  const next = name?.trim() || undefined;
  await db.transaction("rw", db.sessions, async () => {
    const existing = await db.sessions.get(id);
    if (existing?.name === next) return;
    const record = existing ?? summarizeSession(scope, [], undefined);
    if (next === undefined) delete record.name;
    else record.name = next;
    await putHistoryRecord(record, existing);
  });
}

/** 合并保存会话信息；空名称、模型、思考不覆盖已有值。有效状态只能更新现有代次。 */
export async function saveTimelineSessionDetails(scope: TimelineScope, details: TimelineSessionDetails, current?: () => boolean): Promise<void> {
  const updates: TimelineSessionDetails = details.lastStatus ? { lastStatus: details.lastStatus } : {};
  for (const key of SESSION_DETAIL_KEYS) {
    const value = details[key]?.trim();
    if (value) updates[key] = value;
  }
  if (Object.keys(updates).length === 0) return;
  const db = getPwaDatabase();
  const id = makeTimelineScopeId(scope);
  await db.transaction("rw", db.sessions, async () => {
    const existing = await db.sessions.get(id);
    if (current && !current() || updates.lastStatus && (!existing || (existing.lastStatus?.updatedAt ?? 0) > updates.lastStatus.updatedAt)) return;
    await putHistoryRecord(existing ? { ...existing, ...updates } : { ...summarizeSession(scope, [], undefined), ...updates }, existing);
  });
}

/** 分支已变化，只使旧上下文失效；会话累计用量和确认时间不变。 */
export async function invalidateTimelineSessionContext(scope: TimelineScope, order = displayOrder(), writer?: HistoryWriter): Promise<void> {
  const id = makeTimelineScopeId(scope);
  if (writer) {
    if (writer.target?.id !== id) return;
    const result = await writer.display?.((row, pairedAt) => withoutSessionContext(row, order, pairedAt));
    if (result === "failed") throw new Error("Could not update local history.");
    return;
  }
  const db = getPwaDatabase();
  await db.transaction("rw", [db.sessions, db.devices], async () => {
    const existing = await db.sessions.get(id);
    if (!existing) return;
    const next = withoutSessionContext(existing, order, (await db.devices.get(makePwaDeviceId(scope.deviceId)))?.pairedAt);
    if (next !== existing) await putHistoryRecord(next, existing, existing.cacheEventBytes, "display");
  });
}

export async function mergeTimelineEvents(scope: TimelineScope, events: readonly TimelineEvent[]): Promise<void> {
  const db = getPwaDatabase();
  const incoming = scopedEvents(scope, events).map((item) => toRecord(scope, item.event));
  if (incoming.length === 0) return;
  await db.transaction("rw", [db.events, db.sessions], async () => {
    const existing = await mergeCandidates(scope, incoming);
    const conflict = findTimelineConflict(existing, incoming);
    if (conflict) throw new TimelineStoreConflictError("Local timeline contains a conflicting event sequence.");
    const writes = mergeTimelineRecords(existing, incoming);
    if (writes.length === 0) return;
    const existingById = new Map(existing.map((record) => [record.eventId, record]));
    const addedCount = writes.filter((record) => !existingById.has(record.eventId)).length;
    await db.events.bulkPut(writes);
    const existingSession = await db.sessions.get(makeTimelineScopeId(scope));
    const eventCount = existingSession
      ? existingSession.eventCount + addedCount
      : await db.events.where("[deviceId+endpointId+sessionId]").equals(scopeWhere(scope)).count();
    const firstUser = eventCount === writes.length ? firstUserFieldsFromRecords(writes)
      : firstUserPrefixAffected(existingSession, writes, existingById)
        ? await readFirstUserPrefix(scope, existingSession?.firstUserPreview ? existingSession.firstUserPreviewState?.throughSeq : undefined)
        : firstUserFields(existingSession);
    const bytes = mergedHistoryBytes(existingSession, eventCount, writes, existingById);
    await putHistoryRecord(await summarizeStoredSession(scope, eventCount, existingSession, firstUser), existingSession, bytes);
  });
}

/** 本地已保存的序号最大的正式事件；没有带序号的记录时为 null。 */
export async function latestTimelineEvent(scope: TimelineScope): Promise<TimelineEvent | null> {
  const latest = await getPwaDatabase().events.where("[deviceId+endpointId+sessionId+eventSeq]")
    .between([...scopeWhere(scope), Dexie.minKey], [...scopeWhere(scope), Dexie.maxKey], true, true)
    .last();
  return latest?.event ?? null;
}

/** 删除序号高于 headSeq 的记录：Pi 切换分支后序号回退，留下的是旧分支内容。会话摘要随之更新。 */
export async function discardTimelineEventsAfter(scope: TimelineScope, headSeq: number, order = displayOrder()): Promise<void> {
  const db = getPwaDatabase();
  await db.transaction("rw", [db.events, db.sessions, db.devices], async () => {
    const tail = db.events.where("[deviceId+endpointId+sessionId+eventSeq]")
      .between([...scopeWhere(scope), headSeq + 1], [...scopeWhere(scope), Dexie.maxKey], true, true);
    const existingSession = await db.sessions.get(makeTimelineScopeId(scope));
    let removedBytes = 0;
    if (existingSession?.cacheEventBytes !== undefined) await tail.clone().each(row => { removedBytes += historyRecordBytes(row); });
    if (await tail.delete() === 0) return;
    const eventCount = await db.events.where("[deviceId+endpointId+sessionId]").equals(scopeWhere(scope)).count();
    const firstUser = headSeq < (existingSession?.firstUserPreviewState?.throughSeq ?? 0)
      ? await readFirstUserPrefix(scope, existingSession?.firstUserPreview ? headSeq : undefined) : firstUserFields(existingSession);
    const bytes = existingSession?.cacheEventBytes;
    const next = await summarizeStoredSession(scope, eventCount, existingSession, firstUser);
    const pairedAt = (await db.devices.get(makePwaDeviceId(scope.deviceId)))?.pairedAt;
    await putHistoryRecord(withoutSessionContext(next, order, pairedAt), existingSession,
      bytes === undefined ? undefined : bytes - removedBytes);
  });
}

/**
 * 返回待与当前分支核对的检查点：沿用尚未核对通过的检查点，没有时以本地序号最大的记录建立。
 * 须在补齐写入新记录前调用，否则新写入的当前分支记录会顶替真正待核对的旧记录。
 */
export async function ensureTimelineBranchCheckpoint(scope: TimelineScope): Promise<TimelineBranchCheckpoint | null> {
  const db = getPwaDatabase();
  return db.transaction("rw", [db.events, db.sessions], async () => {
    const session = await db.sessions.get(makeTimelineScopeId(scope));
    if (!session) return null;
    if (session.branchCheckpoint) return session.branchCheckpoint;
    const latest = await latestTimelineEvent(scope);
    if (latest?.event_seq === undefined) return null;
    const checkpoint = { eventSeq: latest.event_seq, eventId: latest.event_id };
    await putHistoryRecord({ ...session, branchCheckpoint: checkpoint }, session);
    return checkpoint;
  });
}

/** 核对通过后清除检查点；已被替换为其他检查点时保持不变。 */
export async function clearTimelineBranchCheckpoint(scope: TimelineScope, checkpoint: TimelineBranchCheckpoint): Promise<void> {
  const db = getPwaDatabase();
  await db.transaction("rw", db.sessions, async () => {
    const session = await db.sessions.get(makeTimelineScopeId(scope));
    const current = session?.branchCheckpoint;
    if (!session || current?.eventSeq !== checkpoint.eventSeq || current.eventId !== checkpoint.eventId) return;
    const next = { ...session };
    delete next.branchCheckpoint;
    await putHistoryRecord(next, session);
  });
}

export async function replaceTimelineEvents(scope: TimelineScope, events: readonly TimelineEvent[]): Promise<void> {
  const db = getPwaDatabase();
  const incoming = scopedEvents(scope, events).map((item) => toRecord(scope, item.event));
  const conflict = findTimelineConflict([], incoming);
  if (conflict) throw new TimelineStoreConflictError("Replacement contains a conflicting event sequence.");
  const records = mergeTimelineRecords([], incoming);
  await db.transaction("rw", [db.events, db.sessions], async () => {
    const existingSession = await db.sessions.get(makeTimelineScopeId(scope));
    const previous = await db.events.bulkGet(records.map(record => record.id));
    const retained = records.map((record, index) => ({ ...record, event: preserveToolInline(previous[index]?.event, record.event) }));
    await db.events.where("[deviceId+endpointId+sessionId]").equals(scopeWhere(scope)).delete();
    if (retained.length > 0) await db.events.bulkPut(retained);
    await putHistoryRecord(summarizeSession(scope, retained, existingSession), existingSession,
      retained.reduce((sum, record) => sum + historyRecordBytes(record), 0));
  });
}

export async function clearScope(scope: TimelineScope): Promise<void> {
  const db = getPwaDatabase();
  await db.transaction("rw", [db.events, db.sessions, db.toolDetails], () => clearScopeInTransaction(scope));
}
