import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { controlErrorCodeSchema, type ControlErrorCode, type ProjectSummary, type SlotSummary } from "@pi-deck/protocol/control";
import { ControlClient, ControlClientError, ControlResponseError, type ControlTransport } from "../control/control-client";
import type { DiscoveredDevice } from "../pi-deck/device-discovery";
import type { TimelineSessionSummary } from "./timeline-store";
import {
  buildUnifiedSessions,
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
};

type Page<T> = { items: T[]; next_cursor?: string };
type ReadTask = { first: boolean; sent: boolean; promise: Promise<void> };
type Pager<T> = {
  read: (cursor?: string) => Promise<Page<T>>;
  itemId: (item: T) => string;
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
  endpointSet: string;
  closed: boolean;
};

type ReaderSnapshot = { relay: ControlTransport; state: UnifiedSessionDeviceState };
type DiscoveryTargets = Pick<UseUnifiedSessionsOptions, "relay" | "devices" | "onlineDevices">;
const NO_ONLINE_DEVICES: ReadonlyMap<string, DiscoveredDevice> = new Map();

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

function snapshot({ relay, runtimeId, slots, projects }: DeviceReader): ReaderSnapshot {
  const slotsLoading = Boolean(slots.task || slots.queuedRefresh);
  const projectsLoading = Boolean(projects.task || projects.queuedRefresh);
  const loading = slotsLoading || projectsLoading;
  const error = slots.error ?? projects.error;
  return { relay, state: {
    controlRuntimeId: runtimeId, controlReady: slots.loaded && projects.loaded && !loading && error === null,
    slots: slots.items, projects: projects.items, loading, error, slotsLoading, projectsLoading,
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
        const { page, append } = await readPage(pager.read, cursor);
        if (!isCurrent()) return;
        pager.items = [...new Map([...(append ? pager.items : []), ...page.items].map((item) => [pager.itemId(item), item])).values()];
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

function endpointSetKey(device: DiscoveredDevice): string {
  // working、显示名称等元数据变化不算成员变化。
  return device.endpoints.map(({ endpoint_id, runtime_instance_id }) => `${endpoint_id}:${runtime_instance_id}`).sort().join(",");
}

/** 只读聚合。历史由调用方从现有 timeline-store 提供，本 hook 不碰持久化。 */
export function useUnifiedSessions({ relay, devices, onlineDevices, histories, completedEndpoints }: UseUnifiedSessionsOptions): UnifiedSessions {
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
        if (reader.endpointSet === endpointSet) continue;
        reader.endpointSet = endpointSet;
        void refreshReader(reader, publish);
        continue;
      }
      const client = new ControlClient({ relay: transport, deviceId: id, controlRuntimeId: device.controlRuntimeId });
      const next: DeviceReader = {
        relay: transport, client, runtimeId: device.controlRuntimeId, endpointSet, closed: false,
        slots: makePager((cursor) => client.listSlots(cursor), (item) => item.slot_id),
        projects: makePager((cursor) => client.listProjects(cursor), (item) => item.project_id),
      };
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
  const groups = useMemo(() => buildUnifiedSessions({ devices, reads: deviceReads, onlineDevices: discovery, histories, completedEndpoints }),
    [devices, deviceReads, discovery, histories, completedEndpoints]);
  return { ...groups, deviceReads, refresh, loadMoreSlots, loadMoreProjects, getControlClient };
}
