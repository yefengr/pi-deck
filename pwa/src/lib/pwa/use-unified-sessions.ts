import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { controlErrorCodeSchema, MAX_CONTROL_PAGE_ITEMS, type ControlErrorCode, type ProjectSummary, type SlotSummary } from "@pi-deck/protocol/control";
import { ControlClient, ControlClientError, ControlResponseError, type ControlTransport } from "../control/control-client";
import type { DiscoveredDevice } from "../pi-deck/device-discovery";
import { saveTimelineSessionOrder, type TimelineSessionSummary } from "./timeline-store";
import { getPwaDatabase, type PwaSlotRecord } from "./db";
import {
  buildUnifiedSessions,
  type PairedSessionDevice,
  type UnifiedSessionCompletions,
  type UnifiedSessionDeviceRead,
  type UnifiedSessionList,
  type UnifiedSession,
} from "./unified-sessions";

export type UseUnifiedSessionsOptions = {
  relay: ControlTransport | null;
  devices: readonly PairedSessionDevice[];
  onlineDevices: ReadonlyMap<string, DiscoveredDevice>;
  histories: readonly TimelineSessionSummary[];
  onHistoryOrderSaved?: () => Promise<void>;
  offlineSlots?: readonly PwaSlotRecord[];
  completedEndpoints?: UnifiedSessionCompletions;
  selectedKey?: string | null;
};

export type UnifiedSessionReadError = ControlErrorCode | "transport" | "local" | "unknown";

export type UnifiedSessionDeviceState = UnifiedSessionDeviceRead & {
  readonly loading: boolean;
  readonly error: UnifiedSessionReadError | null;
  readonly slotsLoading: boolean;
  readonly projectsLoading: boolean;
  readonly slotCursor?: string;
  readonly pinsComplete: boolean;
  readonly projectCursor?: string;
  readonly slotError: UnifiedSessionReadError | null;
  readonly projectError: UnifiedSessionReadError | null;
};

export type UnifiedSessions = UnifiedSessionList & {
  /** 按 wire deviceId；离线、撤销配对或控制代次切换后不再提供旧分页。 */
  deviceReads: ReadonlyMap<string, UnifiedSessionDeviceState>;
  /** 操作结算后调用；只重新读列表，不读取操作台账或触发写入。 */
  refresh: (deviceId?: string) => Promise<void>;
  loadMoreSlots: (deviceId: string) => Promise<void>;
  loadMoreProjects: (deviceId: string) => Promise<void>;
  setSessionPin: (row: UnifiedSession, pinned: boolean, onUnknown?: () => void) => Promise<void>;
  /** 写操作复用当前读通道；换代、离线或撤销配对后不得借旧通道操作。 */
  getControlClient: (deviceId: string) => ControlClient | null;
};

type Page<T> = { items: T[]; next_cursor?: string };
type ReadTask = { first: boolean; sent: boolean; promise: Promise<void> };
type Pager<T> = {
  read: (cursor?: string) => Promise<Page<T>>;
  itemId: (item: T) => string;
  mergeItem?: (item: T, previous?: T) => T;
  onPage?: (items: T[], hasMore: boolean, append: boolean) => void;
  supplementFirst?: (items: T[], isCurrent: () => boolean, hasMore: boolean) => Promise<void>;
  pages: number;
  revision: number;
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
  selectedKey?: string;
  selectedLookup?: symbol;
  pinsComplete?: boolean;
  readonly pinChecks: Set<() => void>;
  closed: boolean;
};

type ReaderSnapshot = { relay: ControlTransport; state: UnifiedSessionDeviceState };
type DiscoveryTargets = Pick<UseUnifiedSessionsOptions, "relay" | "devices" | "onlineDevices" | "selectedKey">;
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
  return { read, itemId, items: [], pages: 0, revision: 0, loaded: false, error: null };
}

function finishPinChecks(reader: DeviceReader): void {
  for (const finish of reader.pinChecks) finish();
  reader.pinChecks.clear();
}

function closeReader(reader: DeviceReader): void {
  reader.closed = true;
  reader.client.close();
  finishPinChecks(reader);
}

function snapshot({ relay, runtimeId, slots, projects, pinsComplete }: DeviceReader): ReaderSnapshot {
  const slotsLoading = Boolean(slots.task || slots.queuedRefresh);
  const projectsLoading = Boolean(projects.task || projects.queuedRefresh);
  const loading = slotsLoading || projectsLoading;
  const error = slots.error ?? projects.error;
  return { relay, state: {
    controlRuntimeId: runtimeId, controlReady: slots.loaded && projects.loaded && error === null,
    slots: slots.items, projects: projects.items, pinsComplete: pinsComplete === true && !slotsLoading && !slots.error,
    loading, error, slotsLoading, projectsLoading,
    slotCursor: slots.cursor, projectCursor: projects.cursor, slotError: slots.error, projectError: projects.error,
  } };
}

function withKnownCreation(slot: SlotSummary, previous?: SlotSummary): SlotSummary {
  if (slot.created_at !== undefined || previous?.created_at === undefined || previous.slot_id !== slot.slot_id
    || previous.session_id !== slot.session_id || previous.project_id !== slot.project_id) return slot;
  return { ...slot, created_at: previous.created_at };
}

function mergePage<T>(pager: Pager<T>, items: T[], append: boolean): T[] {
  const known = new Map(pager.items.map((item) => [pager.itemId(item), item]));
  const merged = append ? new Map(known) : new Map<string, T>();
  for (const item of items) {
    const id = pager.itemId(item);
    merged.set(id, pager.mergeItem?.(item, known.get(id)) ?? item);
  }
  return [...merged.values()];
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
  let checkedRevision: number | undefined;
  const task: ReadTask = {
    first: !more,
    sent: false,
    promise: Promise.resolve().then(async () => {
      if (!isCurrent()) return;
      task.sent = true;
      const revision = pager.revision;
      // 置顶确认会改变分页边界，旧页不能覆盖新值，也不能因旧边界把刚确认的项挤掉。
      const canCommit = () => isCurrent() && revision === pager.revision;
      try {
        const { page, append } = await readPage(pager.read, cursor);
        if (!canCommit()) return;
        const items = [...page.items];
        let pages = append ? pager.pages + 1 : 1;
        let next = page.next_cursor;
        if (!append && pager.supplementFirst) {
          // 刷新只重读用户已经翻开的页数。补查返回的端点不计页数，也不改变续页位置。
          while (next && pages < pager.pages) {
            const continuation = await readPage(pager.read, next);
            if (!canCommit()) return;
            next = continuation.page.next_cursor;
            if (!continuation.append) {
              // 翻页锚点刚被移除时，只接受重新读到的首页，不能拼接两次快照。
              items.splice(0, items.length, ...continuation.page.items);
              pages = 1;
              break;
            }
            items.push(...continuation.page.items);
            pages++;
          }
        }
        const pagedItems = pager.onPage ? [...items] : items;
        if (!append && pager.supplementFirst) {
          try {
            await pager.supplementFirst(items, canCommit, next !== undefined);
          } catch {
            // 补查失败只让缺失端点保持未核对；首屏和已核对槽位仍然有效。
          }
        }
        if (!canCommit()) return;
        pager.onPage?.(pagedItems, next !== undefined, append);
        pager.items = mergePage(pager, items, append);
        pager.pages = pages;
        pager.cursor = next;
        pager.loaded = true;
        pager.error = null;
        if (Object.is(pager, reader.slots) && !append) checkedRevision = revision;
      } catch (reason) {
        if (canCommit()) pager.error = readError(reason);
      }
    }).finally(() => {
      pager.task = undefined;
      if (isCurrent()) publish();
      if (checkedRevision === pager.revision) finishPinChecks(reader);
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
  return new Map(discovery.endpoints.map(({ endpoint_id, runtime_instance_id }) => [endpoint_id, runtime_instance_id]));
}

/** 实例退出后可能不再出现在发现清单中。仅为当前目标查询，不从缓存推断恢复资格。 */
async function readSelectedSlot(reader: DeviceReader, items: SlotSummary[], device: DiscoveredDevice | undefined) {
  const selected = reader.selectedKey;
  const [, slotId, sessionId] = selected?.split("\0") ?? [];
  if (!slotId || !sessionId || items.some(slot => slot.slot_id === slotId) || device?.endpoints.some(e => e.endpoint_id === slotId)) return;
  // 刷新可能已核实同一槽位换了会话。只有最新一次补查有权更新当前目标。
  const lookup = Symbol();
  reader.selectedLookup = lookup;
  const page = await reader.client.listSlotsById([slotId]).catch(() => null);
  if (reader.closed || reader.selectedLookup !== lookup) return;
  return page?.items.find(item => item.slot_id === slotId && item.session_id === sessionId);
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

/** 仅更新已回收正文的现有离线入口，不能因置顶新增入口或恢复权限。 */
async function syncOfflinePins(deviceId: string, slots: readonly SlotSummary[], complete: boolean) {
  const db = getPwaDatabase();
  const listed = new Map(slots.map(slot => [slot.slot_id, slot]));
  await db.slots.where("deviceId").equals(deviceId).modify(cached => {
    const slot = listed.get(cached.slot_id);
    if (!slot && !complete) return false;
    const pinnedAt = slot?.session_id === cached.session_id ? slot.pinned_at : undefined;
    if (cached.pinned_at === pinnedAt) return false;
    if (pinnedAt === undefined) delete cached.pinned_at;
    else cached.pinned_at = pinnedAt;
  });
}

/** 聚合控制清单和本地历史，仅为匹配的现有历史保存顺序。 */
export function useUnifiedSessions({ relay, devices, onlineDevices, histories, onHistoryOrderSaved, offlineSlots, completedEndpoints, selectedKey }: UseUnifiedSessionsOptions): UnifiedSessions {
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
      const selected = targets.current.selectedKey?.startsWith(`${id}\0`) ? targets.current.selectedKey : undefined;
      const reader = readers.current.get(id);
      if (reader) {
        const changed = reader.selectedKey !== selected;
        if (changed) {
          reader.selectedKey = selected;
          reader.selectedLookup = undefined;
        }
        if (reader.endpointSet !== endpointSet) {
          reader.endpointSet = endpointSet;
          void refreshReader(reader, publish);
        } else if (changed && selected) {
          // 选择已缓存的旧历史时只查这一条；正在翻页则等清单落定，避免回包互相覆盖。
          const { slots } = reader;
          void (slots.queuedRefresh ?? slots.task?.promise ?? Promise.resolve()).then(async () => {
            if (reader.closed || selected !== reader.selectedKey || !slots.cursor) return;
            const revision = slots.revision;
            const slot = await readSelectedSlot(reader, slots.items, targets.current.onlineDevices.get(id));
            // 查询在途仍可翻页或确认置顶；较旧的补查既不能覆盖，也不能重新追加。
            if (!slot || revision !== slots.revision || !slots.cursor || slots.items.some(item => item.slot_id === slot.slot_id)) return;
            slots.items = [...slots.items, slot];
            publish();
          });
        }
        continue;
      }
      const client = new ControlClient({
        relay: transport, deviceId: id, controlRuntimeId: device.controlRuntimeId,
        onPinsChanged: () => {
          const current = readers.current.get(id);
          if (current?.client === client) void loadPage(current, current.slots, false, publish);
        },
      });
      const next: DeviceReader = {
        relay: transport, client, runtimeId: device.controlRuntimeId, endpointSet, selectedKey: selected, closed: false, pinChecks: new Set(),
        slots: makePager((cursor) => client.listSlots(cursor), (item) => item.slot_id),
        projects: makePager((cursor) => client.listProjects(cursor), (item) => item.project_id),
      };
      next.slots.mergeItem = withKnownCreation;
      next.slots.onPage = (items, hasMore, append) => {
        // 只有正常分页读到普通项或末尾，才能判断未出现的旧置顶已取消；不能用补查项推断。
        next.pinsComplete = (append && !!next.pinsComplete) || !hasMore || items.some(slot => slot.pinned_at === undefined);
        const listed = append ? [...next.slots.items, ...items] : items;
        void syncOfflinePins(id, listed, next.pinsComplete).catch(() => { /* 离线缓存不阻塞清单。 */ });
      };
      next.slots.supplementFirst = async (items, isCurrent, hasMore) => {
        const discovery = () => targets.current.onlineDevices.get(id);
        if (hasMore) {
          const slot = await readSelectedSlot(next, items, discovery());
          if (slot) items.push(slot);
        }
        await supplementLiveSlots(next, discovery, items, isCurrent);
      };
      readers.current.set(id, next);
      void refreshReader(next, publish);
    }
  }, [publish]);

  useLayoutEffect(() => {
    targets.current = { relay, devices, onlineDevices, selectedKey };
    reconcile(relay);
  }, [devices, onlineDevices, reconcile, relay, selectedKey]);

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
  const setSessionPin = useCallback(async (row: UnifiedSession, pinned: boolean, onUnknown?: () => void) => {
    const { deviceId, slotId, sessionId } = row;
    const reader = readers.current.get(deviceId);
    const matches = (slot: SlotSummary) => slot.slot_id === slotId && slot.session_id === sessionId;
    const isCurrent = () => !!reader && reader.client === getControlClient(deviceId);
    const current = reader?.slots.items.find(matches);
    if (!reader || !slotId || !sessionId || !isCurrent() || !current || (pinned && current.state === "unknown")) {
      throw new ControlClientError("stale", "session changed");
    }
    const { slots } = reader;
    const refreshPins = () => { if (isCurrent()) void loadPage(reader, slots, false, publish); };
    const checkUnknown = async () => {
      onUnknown?.();
      if (!isCurrent()) return; // 重新连上时由新 reader 正常读取，不借用旧通道。
      slots.revision++;
      const checked = new Promise<void>((resolve) => reader.pinChecks.add(resolve));
      refreshPins();
      // 只主动读一次；若失败，后续正常刷新或读通道关闭才结束这次核对。
      await checked;
    };
    let result;
    try {
      result = await reader.client.setSessionPin(slotId, sessionId, pinned);
    } catch (reason) {
      if (reason instanceof ControlResponseError) {
        refreshPins();
        throw reason;
      }
      await checkUnknown();
      return;
    }
    if (result.slot_id !== slotId || result.session_id !== sessionId) {
      await checkUnknown();
      return;
    }
    if (!isCurrent()) return;
    slots.revision++;
    const listed = slots.items.find(matches);
    if (listed) {
      const confirmed = { ...listed };
      if (result.pinned_at === undefined) delete confirmed.pinned_at;
      else confirmed.pinned_at = result.pinned_at;
      slots.items = slots.items.map(slot => matches(slot) ? confirmed : slot);
      void syncOfflinePins(deviceId, [confirmed], false).catch(() => { /* 不阻塞确认。 */ });
      publish();
    }
    refreshPins();
  }, [getControlClient, publish]);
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
    const entries = groups.sessions.flatMap(({ history, slot, deviceId }) => {
      if (!history) return [];
      if (!slot && !(history.pinnedAt !== undefined && deviceReads.get(deviceId)?.pinsComplete)) return [];
      if ((history.createdAt !== undefined || slot?.created_at === undefined) && history.pinnedAt === slot?.pinned_at) return [];
      return [{ history, createdAt: slot?.created_at, pinnedAt: slot?.pinned_at }];
    });
    if (entries.length === 0) return;
    void saveTimelineSessionOrder(entries).then(changed => {
      if (changed) return onHistoryOrderSaved?.();
    }).catch(() => { /* 本地摘要补存失败不影响当前清单。 */ });
  }, [deviceReads, groups, onHistoryOrderSaved]);
  return { ...groups, deviceReads, refresh, loadMoreSlots, loadMoreProjects, getControlClient, setSessionPin };
}
