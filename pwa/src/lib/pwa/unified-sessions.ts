import type { ProjectSummary, SlotSummary } from "@pi-deck/protocol/control";
import type { Endpoint } from "@pi-deck/protocol/outer";
import type { DiscoveredDevice } from "../pi-deck/device-discovery";
import type { TimelineSessionSummary } from "./timeline-store";
import type { PwaSlotRecord } from "./db";
import { workspaceSessionKey } from "./active-selection-keys";

export type SessionLiveness = "online" | "stopped" | "unknown" | "device_offline" | "history_only" | "unverified";

export type UnifiedSession = {
  key: string;
  deviceId: string;
  endpointId?: string;
  projectId?: string;
  projectName?: string;
  slotId?: string;
  sessionId?: string;
  title: string;
  sessionName?: string;
  fallbackTitle?: string;
  liveness: SessionLiveness;
  canResume: boolean;
  liveReady: boolean;
  working: boolean;
  completedUnseen: boolean;
  createdAt?: number;
  pinnedAt?: number;
  hasLocalHistory: boolean;
  slot?: SlotSummary;
  /** 启动回包到达前只显示用户选择的名称，不构造槽位。 */
  launchWorktreeName?: string;
  /** 仅导航保留的工作树外观，不是可用于操作的槽位。 */
  navigationWorkspace?: { name: string; removed: boolean };
  history?: TimelineSessionSummary;
  /** 没有 slot 时只提供发现身份，打开后仍需握手确认会话。 */
  endpoint?: Endpoint;
};

export type UnifiedSessionList = { sessions: UnifiedSession[]; online: UnifiedSession[]; offline: UnifiedSession[] };
export type PairedSessionDevice = { readonly deviceId: string; readonly pairedAt?: string };

export type UnifiedSessionDeviceRead = {
  readonly controlRuntimeId: string;
  readonly controlReady: boolean;
  readonly slots: readonly SlotSummary[];
  readonly projects: readonly ProjectSummary[];
};

/** 外层键必须是 wire deviceId；现有仅含 endpointId 的完成信号不能直接传入。 */
export type UnifiedSessionCompletions = ReadonlyMap<string, ReadonlySet<string>>;

export type BuildUnifiedSessionsOptions = {
  devices: readonly PairedSessionDevice[];
  reads: ReadonlyMap<string, UnifiedSessionDeviceRead>;
  onlineDevices: ReadonlyMap<string, DiscoveredDevice>;
  histories: readonly TimelineSessionSummary[];
  offlineSlots?: readonly PwaSlotRecord[];
  completedEndpoints?: UnifiedSessionCompletions;
};

export function workspaceReadOnly(workspace: SlotSummary["workspace"]): boolean {
  return workspace?.available === false || !!workspace?.removed;
}

const SHORT_ID_LENGTH = 8;

function fallbackTitle(id: string, name?: string): string {
  return name?.trim() || id.slice(0, SHORT_ID_LENGTH);
}

export type SessionOrder = Pick<UnifiedSession, "key" | "endpointId" | "createdAt" | "pinnedAt">;

function compareIdentity(a: SessionOrder, b: SessionOrder): number {
  const left = a.endpointId ?? "", right = b.endpointId ?? "";
  if (left !== right) return left < right ? -1 : 1;
  return a.key < b.key ? -1 : Number(a.key > b.key);
}

export function compareSessionCreation(a: SessionOrder, b: SessionOrder): number {
  return (b.createdAt ?? -1) - (a.createdAt ?? -1) || compareIdentity(a, b);
}

export function compareSessions(a: SessionOrder, b: SessionOrder): number {
  if (a.pinnedAt !== b.pinnedAt) return (b.pinnedAt ?? -1) - (a.pinnedAt ?? -1);
  return a.pinnedAt === undefined ? compareSessionCreation(a, b) : compareIdentity(a, b);
}

function addDeviceSessions(
  sessions: UnifiedSession[],
  deviceId: string,
  discovery: DiscoveredDevice | undefined,
  read: UnifiedSessionDeviceRead | undefined,
  histories: Map<string, TimelineSessionSummary>,
  completed: ReadonlySet<string> | undefined,
): void {
  const endpoints = new Map(discovery?.endpoints.map((endpoint) => [endpoint.endpoint_id, endpoint]));
  const projects = new Map(read?.projects.map((project) => [project.project_id, project.name]));
  const controlReady = Boolean(discovery && read?.controlReady);
  for (const slot of read?.slots ?? []) {
    const key = workspaceSessionKey(deviceId, slot.slot_id, slot.session_id);
    const history = histories.get(key);
    histories.delete(key);
    const discovered = endpoints.get(slot.slot_id);
    const endpoint = discovered && discovered.runtime_instance_id === slot.runtime_instance_id ? discovered : undefined;
    if (endpoint) endpoints.delete(slot.slot_id);
    const live = slot.state === "ready" || slot.state === "running";
    const transition = slot.state === "starting" || slot.state === "stopping";
    const resumable = slot.state === "stopped" || slot.state === "failed" || slot.state === "crashed";
    const working = Boolean(discovery && (transition || endpoint?.metadata.working));
    const projectName = projects.get(slot.project_id);
    const liveness: SessionLiveness = !discovery ? "device_offline"
      : slot.state === "unknown" ? "unknown"
      : transition || live && endpoint ? "online"
      : resumable && !discovered ? "stopped" : "unverified";
    const sessionName = (discovery ? slot.session_name : history?.name ?? slot.session_name)?.trim() || undefined;
    const defaultTitle = fallbackTitle(slot.session_id, projectName?.trim() || endpoint?.metadata.name);
    sessions.push({
      key, deviceId, slotId: slot.slot_id, endpointId: slot.slot_id, projectId: slot.project_id, projectName,
      sessionId: slot.session_id, sessionName, title: sessionName || history?.firstUserPreview || defaultTitle, fallbackTitle: defaultTitle,
      liveness, working, completedUnseen: Boolean(endpoint && !working && completed?.has(endpoint.endpoint_id)),
      canResume: controlReady && resumable && !discovered && !workspaceReadOnly(slot.workspace),
      liveReady: controlReady && live && endpoint !== undefined,
      createdAt: slot.created_at ?? history?.createdAt, pinnedAt: slot.pinned_at, hasLocalHistory: history !== undefined, slot, history, endpoint,
    });
  }
  // 没有匹配运行代的发现端点不能借用槽位的会话身份，即使 endpointId 相同。
  for (const endpoint of endpoints.values()) {
    const endpointId = endpoint.endpoint_id;
    const working = endpoint.metadata.working === true;
    const defaultTitle = fallbackTitle(endpointId, endpoint.metadata.name);
    sessions.push({
      key: workspaceSessionKey(deviceId, endpointId), deviceId, endpointId, endpoint,
      title: defaultTitle, fallbackTitle: defaultTitle, liveness: "unverified", working,
      completedUnseen: !working && (completed?.has(endpointId) ?? false),
      canResume: false, liveReady: false, hasLocalHistory: false,
    });
  }
  for (const [key, history] of histories) {
    const sessionName = history.name?.trim() || undefined;
    const defaultTitle = fallbackTitle(history.sessionId);
    sessions.push({
      key, deviceId, endpointId: history.endpointId, sessionId: history.sessionId, history,
      sessionName, title: sessionName || history.firstUserPreview || defaultTitle, fallbackTitle: defaultTitle,
      liveness: discovery ? "history_only" : "device_offline", working: false, completedUnseen: false,
      canResume: false, liveReady: false, createdAt: history.createdAt, pinnedAt: discovery ? undefined : history.pinnedAt, hasLocalHistory: true,
    });
  }
}

export function buildUnifiedSessions({ devices, reads, onlineDevices, histories, offlineSlots, completedEndpoints }: BuildUnifiedSessionsOptions): UnifiedSessionList {
  const paired = new Set(devices.map((device) => device.deviceId));
  const historiesByDevice = new Map<string, Map<string, TimelineSessionSummary>>();
  for (const history of histories) {
    if (!paired.has(history.deviceId)) continue;
    const byKey = historiesByDevice.get(history.deviceId) ?? new Map<string, TimelineSessionSummary>();
    byKey.set(workspaceSessionKey(history.deviceId, history.endpointId, history.sessionId), history);
    historiesByDevice.set(history.deviceId, byKey);
  }
  const sessions: UnifiedSession[] = [];
  for (const deviceId of paired) {
    const discovery = onlineDevices.get(deviceId);
    const read = reads.get(deviceId);
    const currentRead = discovery && read?.controlRuntimeId !== discovery.controlRuntimeId ? undefined : read;
    addDeviceSessions(sessions, deviceId, discovery, currentRead, historiesByDevice.get(deviceId) ?? new Map(), completedEndpoints?.get(deviceId));
  }
  // 电脑重新上线后只认新清单。离线留一个无正文入口，绝不把旧 slot 交给恢复或回查路径。
  const listed = new Map(sessions.map(row => [row.key, row]));
  for (const slot of offlineSlots ?? []) {
    const { deviceId, slot_id: endpointId, session_id: sessionId } = slot;
    if (!paired.has(deviceId) || onlineDevices.has(deviceId)) continue;
    const key = workspaceSessionKey(deviceId, endpointId, sessionId);
    const existing = listed.get(key);
    if (existing) {
      existing.createdAt ??= slot.created_at;
      // 清单先于历史摘要更新；同一离线入口没有时间也表示已取消置顶。
      if (!existing.slot) existing.pinnedAt = slot.pinned_at;
      continue;
    }
    const row: UnifiedSession = { key, deviceId, endpointId, sessionId, title: fallbackTitle(sessionId, slot.session_name),
      liveness: "device_offline", canResume: false, liveReady: false, working: false, completedUnseen: false,
      createdAt: slot.created_at, pinnedAt: slot.pinned_at, hasLocalHistory: false };
    listed.set(key, row);
    sessions.push(row);
  }
  sessions.sort(compareSessions);
  // 实时连接和历史操作仍有不同的准入条件，不参与导航排序。
  const online: UnifiedSession[] = [], offline: UnifiedSession[] = [];
  for (const row of sessions) {
    const live = row.liveness === "online" || row.liveness === "unverified" &&
      (!row.slot || row.slot.state === "ready" || row.slot.state === "running");
    (live ? online : offline).push(row);
  }
  return { sessions, online, offline };
}
