import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { controlErrorCodeSchema, MAX_CONTROL_PAGE_ITEMS, type ControlErrorCode, type ProjectSummary, type SlotSummary } from "@pi-deck/protocol/control";
import { ControlClient, ControlClientError, ControlResponseError, type ControlTransport } from "../control/control-client";
import type { DiscoveredDevice } from "../pi-deck/device-discovery";
import { backfillTimelineSessionCreation, type TimelineSessionSummary } from "./timeline-store";
import type { PwaSlotRecord } from "./db";
import { SessionStopProjection, matchesStopTarget, type StopTarget } from "./session-stop-projection";
import {
  buildUnifiedSessions,
  workspaceReadOnly,
  type PairedSessionDevice,
  type UnifiedSessionCompletions,
  type UnifiedSessionDeviceRead,
  type UnifiedSessionGroups,
} from "./unified-sessions";

export type UseUnifiedSessionsOptions = {
  relay: ControlTransport | null;
  devices: readonly PairedSessionDevice[];
  onlineDevices: ReadonlyMap<string, DiscoveredDevice>;
  histories: readonly TimelineSessionSummary[];
  onHistoryCreatedAtSaved?: () => Promise<void>;
  offlineSlots?: readonly PwaSlotRecord[];
  completedEndpoints?: UnifiedSessionCompletions;
};

export type UnifiedSessionReadError = ControlErrorCode | "transport" | "local" | "unknown";

export type UnifiedSessionDeviceState = UnifiedSessionDeviceRead & {
  readonly loading: boolean;
  readonly error: UnifiedSessionReadError | null;
  readonly slotsLoading: boolean;
  readonly projectsLoading: boolean;
  readonly slotCursor?: string;
  readonly projectCursor?: string;
  readonly slotError: UnifiedSessionReadError | null;
  readonly projectError: UnifiedSessionReadError | null;
};

export type UnifiedSessions = UnifiedSessionGroups & {
  /** 按 wire deviceId；离线、撤销配对或控制代次切换后不再提供旧分页。 */
  deviceReads: ReadonlyMap<string, UnifiedSessionDeviceState>;
  /** 操作结算后调用；只重新读列表，不读取操作台账或触发写入。 */
  refresh: (deviceId?: string) => Promise<void>;
  loadMoreSlots: (deviceId: string) => Promise<void>;
  loadMoreProjects: (deviceId: string) => Promise<void>;
  /** 写操作复用当前读通道；换代、离线或撤销配对后不得借旧通道操作。 */
  getControlClient: (deviceId: string) => ControlClient | null;
  beginStop: (deviceId: string, client: ControlClient, slot: SlotSummary) => ((result: SlotSummary | null) => void) | null;
  blocksSessionWrites: (target: StopTarget) => boolean;
};

type Page<T> = { items: T[]; next_cursor?: string };
type ReadTask = { first: boolean; sent: boolean; promise: Promise<void> };
type Pager<T> = {
  read: (cursor?: string) => Promise<Page<T>>;
  itemId: (item: T) => string;
  beginPage?: () => (page: T[], append: boolean) => T[];
  supplementFirst?: (items: T[], isCurrent: () => boolean) => Promise<void>;
  items: T[];
  cursor?: string;
  error: UnifiedSessionReadError | null;
  loaded: boolean;
  task?: ReadTask;
  queuedRefresh?: Promise<void>;
};

type DeviceReader = {
  readonly relay: ControlTransport;
  readonly client: ControlClient;
  readonly runtimeId: string;
  readonly slots: Pager<SlotSummary>;
  readonly projects: Pager<ProjectSummary>;
  readonly stops: SessionStopProjection;
  endpointSet: string;
  closed: boolean;
};

type ReaderSnapshot = { relay: ControlTransport; state: UnifiedSessionDeviceState };
type DiscoveryTargets = Pick<UseUnifiedSessionsOptions, "relay" | "devices" | "onlineDevices">;
const NO_ONLINE_DEVICES: ReadonlyMap<string, DiscoveredDevice> = new Map();
const LIVE_SLOT_STATES: ReadonlySet<SlotSummary["state"]> = new Set(["starting", "ready", "running", "stopping"]);

function readError(reason: unknown): UnifiedSessionReadError {
  if (reason instanceof ControlResponseError) return controlErrorCodeSchema.safeParse(reason.code).data ?? "unknown";
  return reason instanceof ControlClientError ? "transport" : "local";
}

async function readPage<T>(read: Pager<T>["read"], cursor?: string): Promise<{ page: Page<T>; append: boolean }> {
  try {
    return { page: await read(cursor), append: cursor !== undefined };
  } catch (reason) {
    if (cursor === undefined || !(reason instanceof ControlResponseError) || reason.code !== "invalid_cursor") throw reason;
    return { page: await read(), append: false };
  }
}

function makePager<T>(read: Pager<T>["read"], itemId: Pager<T>["itemId"]): Pager<T> {
  return { read, itemId, items: [], loaded: false, error: null };
}

function closeReader(reader: DeviceReader): void {
  reader.closed = true;
  reader.client.close();
}

function snapshot({ relay, runtimeId, slots, projects, stops }: DeviceReader): ReaderSnapshot {
  const slotsLoading = Boolean(slots.task || slots.queuedRefresh);
  const projectsLoading = Boolean(projects.task || projects.queuedRefresh);
  const loading = slotsLoading || projectsLoading;
  const error = slots.error ?? projects.error;
  return { relay, state: {
    controlRuntimeId: runtimeId, controlReady: slots.loaded && projects.loaded && error === null,
    slots: slots.items, projects: projects.items, pendingStops: stops.pendingSlots, stoppedRuntimes: stops.residualRuntimes,
    loading, error, slotsLoading, projectsLoading,
    slotCursor: slots.cursor, projectCursor: projects.cursor, slotError: slots.error, projectError: projects.error,
  } };
}

function loadPage<T>(reader: DeviceReader, pager: Pager<T>, more: boolean, publish: () => void): Promise<void> {
  const isCurrent = () => !reader.closed && reader.relay.state === "open";
  if (!isCurrent()) return Promise.resolve();
  if (pager.queuedRefresh) return more
    ? pager.queuedRefresh.then(() => loadPage(reader, pager, true, publish))
    : pager.queuedRefresh;
  if (pager.task) {
    if (more) return pager.task.first
      ? pager.task.promise.then(() => loadPage(reader, pager, true, publish))
      : pager.task.promise;
    if (pager.task.first && !pager.task.sent) return pager.task.promise;
    // 翻页或已发出首屏读取之后的刷新最多合并一轮，不能被旧请求吞掉。
    pager.queuedRefresh = pager.task.promise.then(() => {
      pager.queuedRefresh = undefined;
      return loadPage(reader, pager, false, publish);
    });
    return pager.queuedRefresh;
  }
  const cursor = more ? pager.cursor : undefined;
  if (more && cursor === undefined) return Promise.resolve();
  const task: ReadTask = {
    first: !more,
    sent: false,
    promise: Promise.resolve().then(async () => {
      if (!isCurrent()) return;
      task.sent = true;
      try {
        // 首屏及精确补查合用任务和请求起始 epoch，补查不推进历史游标。
        const merge = pager.beginPage?.();
        const { page, append } = await readPage(pager.read, cursor);
        if (!isCurrent()) return;
        const items = [...page.items];
        if (!append && pager.supplementFirst) {
          try {
            await pager.supplementFirst(items, isCurrent);
          } catch {
            // 补查失败只让缺失端点保持未核对；首屏和已核对槽位仍然有效。
          }
        }
        if (!isCurrent()) return;
        pager.items = merge ? merge(items, append) : [...new Map([...(append ? pager.items : []), ...items].map((item) => [pager.itemId(item), item])).values()];
        pager.cursor = page.next_cursor;
        pager.loaded = true;
        pager.error = null;
      } catch (reason) {
        if (isCurrent()) pager.error = readError(reason);
      }
    }).finally(() => {
      pager.task = undefined;
      if (isCurrent()) publish();
    }),
  };
  pager.task = task;
  publish();
  return task.promise;
}

function refreshReader(reader: DeviceReader, publish: () => void): Promise<void> {
  return Promise.all([loadPage(reader, reader.slots, false, publish), loadPage(reader, reader.projects, false, publish)]).then(() => undefined);
}

function liveEndpointRuntimes(reader: DeviceReader, discovery: DiscoveredDevice | undefined): Map<string, string> {
  if (discovery?.controlRuntimeId !== reader.runtimeId) return new Map();
  const stopped = reader.stops.residualRuntimes;
  return new Map(discovery.endpoints.filter(({ endpoint_id, runtime_instance_id }) => stopped.get(endpoint_id) !== runtime_instance_id)
    .map(({ endpoint_id, runtime_instance_id }) => [endpoint_id, runtime_instance_id]));
}

async function supplementLiveSlots(
  reader: DeviceReader, getDiscovery: () => DiscoveredDevice | undefined, items: SlotSummary[], isCurrent: () => boolean,
): Promise<void> {
  const runtimes = () => liveEndpointRuntimes(reader, getDiscovery());
  const listed = new Map(items.filter((slot) => LIVE_SLOT_STATES.has(slot.state)).map((slot) => [slot.slot_id, slot.runtime_instance_id]));
  const missing = [...runtimes()].filter(([id, runtime]) => listed.get(id) !== runtime);
  if (!missing.length) return;
  const found = new Map<string, SlotSummary>();
  try {
    for (let index = 0; index < missing.length; index += MAX_CONTROL_PAGE_ITEMS) {
      if (!isCurrent()) return;
      const current = runtimes();
      const requested = new Map(missing.slice(index, index + MAX_CONTROL_PAGE_ITEMS).filter(([id, runtime]) => current.get(id) === runtime));
      if (!requested.size) continue;
      const page = await reader.client.listSlotsById([...requested.keys()]);
      if (!isCurrent()) return;
      const latest = runtimes();
      for (const slot of page.items) {
        const runtime = slot.runtime_instance_id;
        if (runtime && requested.get(slot.slot_id) === runtime && latest.get(slot.slot_id) === runtime && LIVE_SLOT_STATES.has(slot.state)) {
          found.set(slot.slot_id, slot);
        }
      }
    }
  } finally {
    if (isCurrent() && found.size) {
      const latest = runtimes();
      const verified = new Map(items.map((slot) => [slot.slot_id, slot]));
      for (const [id, slot] of found) if (latest.get(id) === slot.runtime_instance_id) verified.set(id, slot);
      items.splice(0, items.length, ...verified.values());
    }
  }
}

function endpointSetKey(device: DiscoveredDevice): string {
  // working、显示名称等元数据变化不算成员变化。
  return device.endpoints.map(({ endpoint_id, runtime_instance_id }) => `${endpoint_id}:${runtime_instance_id}`).sort().join(",");
}

/** 聚合控制清单和本地历史，仅为匹配的现有历史补存创建时间。 */
export function useUnifiedSessions({ relay, devices, onlineDevices, histories, onHistoryCreatedAtSaved, offlineSlots, completedEndpoints }: UseUnifiedSessionsOptions): UnifiedSessions {
  const readers = useRef(new Map<string, DeviceReader>());
  const targets = useRef<DiscoveryTargets>({ relay, devices, onlineDevices });
  const [snapshots, setSnapshots] = useState<ReadonlyMap<string, ReaderSnapshot>>(() => new Map());
  const publish = useCallback(() => {
    setSnapshots(new Map([...readers.current].map(([id, reader]) => [id, snapshot(reader)])));
  }, []);
  const reconcile = useCallback((transport: ControlTransport | null) => {
    const paired = new Set(targets.current.devices.map((device) => device.deviceId));
    const discovered = transport?.state === "open" ? targets.current.onlineDevices : NO_ONLINE_DEVICES;
    let removed = false;
    for (const [id, reader] of readers.current) {
      if (reader.relay === transport && paired.has(id) && reader.runtimeId === discovered.get(id)?.controlRuntimeId) continue;
      readers.current.delete(id);
      closeReader(reader);
      removed = true;
    }
    if (removed) publish();
    if (!transport) return;
    for (const id of paired) {
      const device = discovered.get(id);
      if (!device) continue;
      const endpointSet = endpointSetKey(device);
      const reader = readers.current.get(id);
      if (reader) {
        if (reader.stops.observeDiscovery(device)) publish();
        if (reader.endpointSet === endpointSet) continue;
        reader.endpointSet = endpointSet;
        void refreshReader(reader, publish);
        continue;
      }
      const client = new ControlClient({ relay: transport, deviceId: id, controlRuntimeId: device.controlRuntimeId });
      const next: DeviceReader = {
        relay: transport, client, runtimeId: device.controlRuntimeId, endpointSet, closed: false, stops: new SessionStopProjection(),
        slots: makePager((cursor) => client.listSlots(cursor), (item) => item.slot_id),
        projects: makePager((cursor) => client.listProjects(cursor), (item) => item.project_id),
      };
      next.slots.beginPage = () => {
        const before = next.stops.epoch;
        return (items, append) => next.stops.mergePage(before, next.slots.items, items, append);
      };
      next.slots.supplementFirst = (items, isCurrent) => supplementLiveSlots(next, () => targets.current.onlineDevices.get(id), items, isCurrent);
      readers.current.set(id, next);
      void refreshReader(next, publish);
    }
  }, [publish]);

  useLayoutEffect(() => {
    targets.current = { relay, devices, onlineDevices };
    reconcile(relay);
  }, [devices, onlineDevices, reconcile, relay]);

  useLayoutEffect(() => {
    const active = readers.current;
    const unsubscribe = relay?.on("state", () => { reconcile(relay); publish(); });
    return () => {
      unsubscribe?.();
      for (const reader of active.values()) closeReader(reader);
      active.clear();
    };
  }, [publish, reconcile, relay]);

  const getControlClient = useCallback((deviceId: string): ControlClient | null => {
    const current = targets.current;
    const reader = readers.current.get(deviceId);
    if (!reader || reader.closed || reader.relay !== current.relay || reader.relay.state !== "open") return null;
    const discovered = current.onlineDevices.get(deviceId);
    if (discovered?.deviceId !== deviceId || discovered.controlRuntimeId !== reader.runtimeId) return null;
    return current.devices.some((device) => device.deviceId === deviceId) ? reader.client : null;
  }, []);
  const beginStop: UnifiedSessions["beginStop"] = useCallback((deviceId, client, slot) => {
    const reader = readers.current.get(deviceId);
    if (!reader || getControlClient(deviceId) !== client || reader.client !== client) return null;
    if (!reader.slots.loaded || !reader.projects.loaded || reader.slots.error || reader.projects.error) return null;
    const current = reader.slots.items.find((item) => item.slot_id === slot.slot_id);
    if (!current || current.session_id !== slot.session_id || current.project_id !== slot.project_id || current.runtime_instance_id !== slot.runtime_instance_id
      || (current.state !== "running" && current.state !== "ready")) return null;
    const token = reader.stops.begin(current);
    if (!token) return null;
    publish();
    return (result) => {
      if (reader.closed || readers.current.get(deviceId) !== reader) return;
      const discovery = targets.current.onlineDevices.get(deviceId);
      reader.slots.items = reader.stops.finish(current, token, result, reader.slots.items, discovery);
      publish();
    };
  }, [getControlClient, publish]);
  const blocksSessionWrites = useCallback((target: StopTarget) => {
    const reader = readers.current.get(target.deviceId);
    if (!reader || reader.closed) return false;
    const current = reader.slots.items.find((slot) => slot.slot_id === target.endpointId && slot.runtime_instance_id === target.runtimeInstanceId);
    if (current?.workspace?.kind === "worktree" && workspaceReadOnly(current.workspace)) return true;
    return reader.stops.residualRuntimes.get(target.endpointId) === target.runtimeInstanceId || reader.stops.pendingSlots.some((slot) =>
      slot.runtime_instance_id && matchesStopTarget({ deviceId: target.deviceId, endpointId: slot.slot_id,
        runtimeInstanceId: slot.runtime_instance_id, sessionId: slot.session_id }, target));
  }, []);
  const refresh = useCallback(async (deviceId?: string) => {
    if (deviceId === undefined) {
      await Promise.all([...readers.current.values()].map((reader) => refreshReader(reader, publish)));
      return;
    }
    const reader = readers.current.get(deviceId);
    if (reader) await refreshReader(reader, publish);
  }, [publish]);
  const loadMoreSlots = useCallback(async (deviceId: string) => {
    const reader = readers.current.get(deviceId);
    if (reader) await loadPage(reader, reader.slots, true, publish);
  }, [publish]);
  const loadMoreProjects = useCallback(async (deviceId: string) => {
    const reader = readers.current.get(deviceId);
    if (reader) await loadPage(reader, reader.projects, true, publish);
  }, [publish]);

  useEffect(() => {
    const onVisibilityChange = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [refresh]);

  const discovery = relay?.state === "open" ? onlineDevices : NO_ONLINE_DEVICES;
  const deviceReads = useMemo(() => {
    const reads = new Map<string, UnifiedSessionDeviceState>();
    for (const { deviceId } of devices) {
      const entry = snapshots.get(deviceId);
      if (entry?.relay === relay && entry.state.controlRuntimeId === discovery.get(deviceId)?.controlRuntimeId) reads.set(deviceId, entry.state);
    }
    return reads;
  }, [devices, discovery, relay, snapshots]);
  const groups = useMemo(() => buildUnifiedSessions({ devices, reads: deviceReads, onlineDevices: discovery, histories, offlineSlots, completedEndpoints }),
    [devices, deviceReads, discovery, histories, offlineSlots, completedEndpoints]);
  useEffect(() => {
    const entries = [...groups.online, ...groups.offline].flatMap(({ history, slot }) =>
      history && history.createdAt === undefined && slot?.created_at !== undefined ? [{ history, createdAt: slot.created_at }] : []);
    if (entries.length === 0) return;
    void backfillTimelineSessionCreation(entries).then(changed => {
      if (changed) return onHistoryCreatedAtSaved?.();
    }).catch(() => { /* 本地摘要补存失败不影响当前清单。 */ });
  }, [groups, onHistoryCreatedAtSaved]);
  return { ...groups, deviceReads, refresh, loadMoreSlots, loadMoreProjects, getControlClient, beginStop, blocksSessionWrites };
}
