import type { ProjectSummary, SlotSummary } from "@pi-deck/protocol/control";
import type { Endpoint } from "@pi-deck/protocol/outer";
import type { DiscoveredDevice } from "../pi-deck/device-discovery";
import type { TimelineSessionSummary } from "./timeline-store";
import type { PwaSlotRecord } from "./db";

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
  canStop: boolean;
  stopPending?: boolean;
  stopRuntimeId?: string;
  working: boolean;
  completedUnseen: boolean;
  updatedAt?: number;
  hasLocalHistory: boolean;
  slot?: SlotSummary;
  /** 启动回包到达前只显示用户选择的名称，不构造槽位。 */
  launchWorktreeName?: string;
  history?: TimelineSessionSummary;
  /** 没有 slot 时只提供发现身份，打开后仍需握手确认会话。 */
  endpoint?: Endpoint;
};

export type UnifiedSessionGroups = { online: UnifiedSession[]; offline: UnifiedSession[] };
export type PairedSessionDevice = { readonly deviceId: string };

export type UnifiedSessionDeviceRead = {
  readonly controlRuntimeId: string;
  readonly controlReady: boolean;
  readonly slots: readonly SlotSummary[];
  readonly projects: readonly ProjectSummary[];
  readonly pendingStops?: readonly SlotSummary[];
  readonly stoppedRuntimes?: ReadonlyMap<string, string>;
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
  return workspace?.available === false || !!workspace?.removed || !!workspace?.busy;
}

const SHORT_ID_LENGTH = 8;

function sessionKey(deviceId: string, endpointId: string, sessionId = ""): string {
  return `${deviceId}\0${endpointId}\0${sessionId}`;
}

function fallbackTitle(id: string, name?: string): string {
  return name?.trim() || id.slice(0, SHORT_ID_LENGTH);
}

function compareByTimeAndKey(a: UnifiedSession, b: UnifiedSession): number {
  if (a.updatedAt !== b.updatedAt) {
    if (a.updatedAt === undefined) return 1;
    if (b.updatedAt === undefined) return -1;
    return b.updatedAt - a.updatedAt;
  }
  return a.key < b.key ? -1 : Number(a.key > b.key);
}

function onlineRank(row: UnifiedSession): number {
  return row.completedUnseen ? 0 : row.working ? 1 : 2;
}

function addDeviceSessions(
  groups: UnifiedSessionGroups,
  deviceId: string,
  discovery: DiscoveredDevice | undefined,
  read: UnifiedSessionDeviceRead | undefined,
  histories: Map<string, TimelineSessionSummary>,
  completed: ReadonlySet<string> | undefined,
): void {
  const endpoints = new Map(discovery?.endpoints.filter((endpoint) => read?.stoppedRuntimes?.get(endpoint.endpoint_id) !== endpoint.runtime_instance_id)
    .map((endpoint) => [endpoint.endpoint_id, endpoint]));
  const projects = new Map(read?.projects.map((project) => [project.project_id, project.name]));
  const controlReady = Boolean(discovery && read?.controlReady);
  const pending = new Map(read?.pendingStops?.map((slot) => [slot.slot_id, slot]));
  const slots = new Map([...pending, ...(read?.slots ?? []).map((slot) => [slot.slot_id, slot] as const)]);
  for (const slot of slots.values()) {
    const key = sessionKey(deviceId, slot.slot_id, slot.session_id);
    const history = histories.get(key);
    histories.delete(key);
    const discovered = endpoints.get(slot.slot_id);
    const attempt = pending.get(slot.slot_id);
    const stopPending = Boolean(attempt && discovery && slot.session_id === attempt.session_id && slot.project_id === attempt.project_id
      && (slot.runtime_instance_id === undefined || slot.runtime_instance_id === attempt.runtime_instance_id)
      && (!discovered || discovered.runtime_instance_id === attempt.runtime_instance_id));
    const endpoint = !stopPending && discovered && discovered.runtime_instance_id === slot.runtime_instance_id ? discovered : undefined;
    if (endpoint || stopPending) endpoints.delete(slot.slot_id);
    const live = slot.state === "ready" || slot.state === "running";
    const transition = slot.state === "starting" || slot.state === "stopping";
    const resumable = slot.state === "stopped" || slot.state === "failed" || slot.state === "crashed";
    const working = Boolean(!stopPending && discovery && (transition || endpoint?.metadata.working));
    const projectName = projects.get(slot.project_id);
    const liveness: SessionLiveness = stopPending ? "stopped" : !discovery ? "device_offline"
      : slot.state === "unknown" ? "unknown"
      : transition || live && endpoint ? "online"
      : resumable && !discovered ? "stopped" : "unverified";
    const group = !stopPending && discovery && (live || transition) ? groups.online : groups.offline;
    const sessionName = (discovery ? slot.session_name : history?.name ?? slot.session_name)?.trim() || undefined;
    const defaultTitle = fallbackTitle(slot.session_id, projectName?.trim() || endpoint?.metadata.name);
    group.push({
      key, deviceId, slotId: slot.slot_id, endpointId: slot.slot_id, projectId: slot.project_id, projectName,
      sessionId: slot.session_id, sessionName, title: sessionName || history?.firstUserPreview || defaultTitle, fallbackTitle: defaultTitle,
      liveness, working, completedUnseen: Boolean(endpoint && !working && completed?.has(endpoint.endpoint_id)),
      canResume: !stopPending && controlReady && resumable && !discovered && !workspaceReadOnly(slot.workspace),
      canStop: !stopPending && controlReady && live && endpoint !== undefined,
      ...(stopPending && { stopPending, stopRuntimeId: attempt?.runtime_instance_id }),
      updatedAt: slot.last_activity_at ?? history?.updatedAt, hasLocalHistory: history !== undefined, slot, history, endpoint,
    });
  }
  // 没有匹配运行代的发现端点不能借用槽位的会话身份，即使 endpointId 相同。
  for (const endpoint of endpoints.values()) {
    const endpointId = endpoint.endpoint_id;
    const working = endpoint.metadata.working === true;
    const defaultTitle = fallbackTitle(endpointId, endpoint.metadata.name);
    groups.online.push({
      key: sessionKey(deviceId, endpointId), deviceId, endpointId, endpoint,
      title: defaultTitle, fallbackTitle: defaultTitle, liveness: "unverified", working,
      completedUnseen: !working && (completed?.has(endpointId) ?? false),
      canResume: false, canStop: false, hasLocalHistory: false,
    });
  }
  for (const [key, history] of histories) {
    const sessionName = history.name?.trim() || undefined;
    const defaultTitle = fallbackTitle(history.sessionId);
    groups.offline.push({
      key, deviceId, endpointId: history.endpointId, sessionId: history.sessionId, history,
      sessionName, title: sessionName || history.firstUserPreview || defaultTitle, fallbackTitle: defaultTitle,
      liveness: discovery ? "history_only" : "device_offline", working: false, completedUnseen: false,
      canResume: false, canStop: false, updatedAt: history.updatedAt, hasLocalHistory: true,
    });
  }
}

export function buildUnifiedSessions({ devices, reads, onlineDevices, histories, offlineSlots, completedEndpoints }: BuildUnifiedSessionsOptions): UnifiedSessionGroups {
  const paired = new Set(devices.map((device) => device.deviceId));
  const historiesByDevice = new Map<string, Map<string, TimelineSessionSummary>>();
  for (const history of histories) {
    if (!paired.has(history.deviceId)) continue;
    const byKey = historiesByDevice.get(history.deviceId) ?? new Map<string, TimelineSessionSummary>();
    byKey.set(sessionKey(history.deviceId, history.endpointId, history.sessionId), history);
    historiesByDevice.set(history.deviceId, byKey);
  }
  const groups: UnifiedSessionGroups = { online: [], offline: [] };
  for (const deviceId of paired) {
    const discovery = onlineDevices.get(deviceId);
    const read = reads.get(deviceId);
    const currentRead = discovery && read?.controlRuntimeId !== discovery.controlRuntimeId ? undefined : read;
    addDeviceSessions(groups, deviceId, discovery, currentRead, historiesByDevice.get(deviceId) ?? new Map(), completedEndpoints?.get(deviceId));
  }
  // 电脑重新上线后只认新清单。离线留一个无正文入口，绝不把旧 slot 交给恢复或回查路径。
  const listed = new Set(groups.offline.map(row => row.key));
  for (const slot of offlineSlots ?? []) {
    const { deviceId, slot_id: endpointId, session_id: sessionId } = slot;
    const key = sessionKey(deviceId, endpointId, sessionId);
    if (!paired.has(deviceId) || onlineDevices.has(deviceId) || listed.has(key)) continue;
    listed.add(key);
    groups.offline.push({ key, deviceId, endpointId, sessionId, title: fallbackTitle(sessionId, slot.session_name),
      liveness: "device_offline", canResume: false, canStop: false, working: false, completedUnseen: false,
      updatedAt: slot.last_activity_at, hasLocalHistory: false });
  }
  groups.online.sort((a, b) => onlineRank(a) - onlineRank(b) || compareByTimeAndKey(a, b));
  groups.offline.sort(compareByTimeAndKey);
  return groups;
}
