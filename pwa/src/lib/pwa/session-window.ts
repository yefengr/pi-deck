import { workspaceSessionKey } from "./active-selection-keys";
import { compareSessions, type SessionOrder, type UnifiedSession } from "./unified-sessions";
import type { UnifiedSessionDeviceState } from "./use-unified-sessions";

export const SESSION_BATCH = 32;

// 已发布的窗口只记外观。即使 key 还在，也必须重新查业务行才能操作。
export type SessionFace = SessionOrder & Pick<UnifiedSession,
  "deviceId" | "projectId" | "projectName" | "slotId" | "sessionId" | "title" | "sessionName" | "navigationWorkspace"> & {
    pairedAt?: string; projectTitle: boolean;
  };

type Source = Pick<UnifiedSessionDeviceState,
  "slotBoundary" | "slotCursor" | "slotsLoaded" | "slotsLoading" | "slotAppending" | "slotError" | "slotAppendError">;

/** 候选数量不是覆盖证明：名称查询可能丢失分页排序时使用的创建时间。 */
export function coverage(sources: ReadonlyMap<string, Source | undefined>, rows: readonly SessionOrder[], capacity: number) {
  const cut = rows[capacity - 1];
  let waiting = false, more = rows.length > capacity;
  const missing: string[] = [], failed: string[] = [];
  for (const [id, read] of sources) {
    if (!read || read.slotsLoading) { waiting = true; continue; }
    if (read.slotError) { failed.push(id); continue; }
    if (!read.slotsLoaded) { waiting = true; continue; }
    if (!read.slotCursor) continue;
    more = true;
    const edge = read.slotBoundary;
    if (cut && edge && (edge.pinned_at !== undefined || edge.created_at !== undefined) && compareSessions({
      key: workspaceSessionKey(id, edge.slot_id, edge.session_id), endpointId: edge.slot_id,
      createdAt: edge.created_at, pinnedAt: edge.pinned_at,
    }, cut) >= 0) continue;
    if (read.slotAppending) waiting = true;
    else if (read.slotAppendError) failed.push(id);
    else missing.push(id);
  }
  return { more, failed, missing, waiting, covered: !waiting && !failed.length && !missing.length };
}

export function sessionFace(row: UnifiedSession, pairedAt?: string, prior?: SessionFace, knownProject?: string): SessionFace {
  const { key, deviceId, endpointId, sessionId, slotId, sessionName, createdAt, pinnedAt } = row;
  const workspace = row.slot?.workspace;
  const previous = prior?.pairedAt === pairedAt && (!row.projectId || prior?.projectId === row.projectId) ? prior : undefined;
  const projectId = row.projectId ?? previous?.projectId;
  const projectName = row.projectName ?? knownProject ?? previous?.projectName;
  const projectTitle = !sessionName && !row.history?.firstUserPreview && !!projectId && (!row.slot ? !!previous?.projectTitle : row.title === row.fallbackTitle);
  const title = projectTitle && projectName ? projectName : !row.slot && previous?.slotId ? previous.title : row.title;
  return {
    key, deviceId, pairedAt, endpointId, slotId, sessionId, projectId, projectName, title, projectTitle,
    sessionName: row.slot ? sessionName : previous?.sessionName ?? sessionName,
    navigationWorkspace: workspace?.kind === "worktree" ? { name: workspace.name, removed: !!workspace.removed }
      : !row.slot ? previous?.navigationWorkspace : undefined,
    createdAt: createdAt ?? previous?.createdAt, pinnedAt,
  };
}

export function renderFace(face: SessionFace, actual?: UnifiedSession): UnifiedSession {
  const { key, deviceId, endpointId, sessionId, projectId, projectName, navigationWorkspace, title, createdAt, pinnedAt } = face;
  if (actual) {
    // 已发布的纯历史行初次打开后可能才补齐首条消息。冻结排序，不冻结短 ID 占位标题。
    const fillTitle = !face.slotId && !face.sessionName && title === actual.fallbackTitle && actual.history?.firstUserPreview;
    return { ...actual, title: fillTitle ? actual.title : title, projectName, navigationWorkspace, createdAt, pinnedAt };
  }
  return { key, deviceId, endpointId, sessionId, projectId, projectName, navigationWorkspace, title, createdAt, pinnedAt,
    liveness: "device_offline", hasLocalHistory: false, canResume: false, liveReady: false, working: false, completedUnseen: false };
}

/** 全站失联只允许主动沿末行向后读；中间缺口留待重新核实。 */
export function localTail(prefix: readonly SessionFace[], local: readonly SessionFace[]) {
  const last = prefix.at(-1);
  if (!last) return local;
  const seen = new Set(prefix.map(row => row.key));
  return local.filter(row => !seen.has(row.key) && compareSessions(row, last) > 0);
}

export function pinDifferences(before: readonly SessionFace[], after: readonly SessionFace[], devices: ReadonlySet<string>) {
  const keys = new Set<string>();
  const previous = new Map(before.map(row => [row.key, row.pinnedAt]));
  for (const row of after) {
    if (devices.has(row.deviceId) && previous.get(row.key) !== row.pinnedAt) keys.add(row.key);
    previous.delete(row.key);
  }
  for (const row of before) if (devices.has(row.deviceId) && previous.get(row.key) !== undefined) keys.add(row.key);
  return keys;
}
