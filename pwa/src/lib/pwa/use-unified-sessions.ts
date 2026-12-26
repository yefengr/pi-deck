import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ControlErrorCode, SlotSummary } from "@pi-deck/protocol/control";
import { ControlClientError, type ControlClient, type ControlTransport } from "../control/control-client";
import type { DiscoveredDevice } from "../pi-deck/device-discovery";
import { saveTimelineSessionOrder, type TimelineSessionSummary } from "./timeline-store";
import type { PwaSlotRecord } from "./db";
import { DeviceReader, endpointSetKey, type ReaderPairing } from "./session-reader";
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
  readonly readerId: symbol;
  readonly endpointSet: string;
  readonly loading: boolean;
  readonly error: UnifiedSessionReadError | null;
  readonly slotsLoading: boolean;
  readonly slotsLoaded: boolean;
  readonly slotAppending: boolean;
  readonly slotAppendError: UnifiedSessionReadError | null;
  /** 仅正常页来源，按槽位记录本轮 1-based 页码，补查不推进边界。 */
  readonly slotPages: ReadonlyMap<string, number>;
  readonly slotBoundary?: SlotSummary;
  readonly projectsLoading: boolean;
  readonly slotCursor?: string;
  readonly pinsComplete: boolean;
  readonly pinNotice?: symbol;
  readonly projectCursor?: string;
  readonly slotError: UnifiedSessionReadError | null;
  readonly projectError: UnifiedSessionReadError | null;
};

export type UnifiedSessions = UnifiedSessionList & {
  /** 按 wire deviceId；离线、撤销配对或控制代次切换后不再提供旧分页。 */
  deviceReads: ReadonlyMap<string, UnifiedSessionDeviceState>;
  /** 操作结算后调用；只重新读列表，不读取操作台账或触发写入。 */
  refresh: (deviceId?: string) => Promise<void>;
  manualRefresh: () => Promise<void>;
  setNavigationDepth: (depth: ReadonlyMap<string, number>) => void;
  retrySlots: (deviceId: string) => Promise<void>;
  loadMoreSlots: (deviceId: string) => Promise<void>;
  loadMoreProjects: (deviceId: string) => Promise<void>;
  setSessionPin: (row: UnifiedSession, pinned: boolean, onUnknown?: () => void) => Promise<void>;
  /** 写操作复用当前读通道；换代、离线或撤销配对后不得借旧通道操作。 */
  getControlClient: (deviceId: string) => ControlClient | null;
};

type ReaderSnapshot = { relay: ControlTransport; ownerId: string; pairedAt?: string; state: UnifiedSessionDeviceState };
type DiscoveryTargets = Pick<UseUnifiedSessionsOptions, "relay" | "devices" | "onlineDevices" | "selectedKey">;
const NO_ONLINE_DEVICES: ReadonlyMap<string, DiscoveredDevice> = new Map();

function selectedSlot(targets: DiscoveryTargets, id: string) {
  return targets.selectedKey?.startsWith(`${id}\0`) ? targets.selectedKey : undefined;
}

/** 聚合控制清单和本地历史，仅为匹配的现有历史保存顺序。 */
export function useUnifiedSessions({ relay, devices, onlineDevices, histories, onHistoryOrderSaved, offlineSlots, completedEndpoints, selectedKey }: UseUnifiedSessionsOptions): UnifiedSessions {
  const readers = useRef(new Map<string, DeviceReader>());
  const pairings = useRef(new Map<string, ReaderPairing>());
  const targets = useRef<DiscoveryTargets>({ relay, devices, onlineDevices, selectedKey });
  const navigationDepth = useRef<ReadonlyMap<string, number> | undefined>(undefined);
  const setNavigationDepth = useCallback((depth: ReadonlyMap<string, number>) => { navigationDepth.current = new Map(depth); }, []);
  const [snapshots, setSnapshots] = useState<ReadonlyMap<string, ReaderSnapshot>>(() => new Map());
  const publish = useCallback(() => {
    setSnapshots(new Map([...readers.current].map(([id, reader]) => [id, {
      relay: reader.relay, ownerId: reader.pairing.ownerId, pairedAt: reader.pairing.pairedAt, state: reader.snapshot(),
    }])));
  }, []);
  const startReader = useCallback((transport: ControlTransport, pairing: ReaderPairing, device: DiscoveredDevice) => {
    const id = device.deviceId;
    const reader = new DeviceReader({ relay: transport, pairing, device, publish, selectedKey: selectedSlot(targets.current, id),
      depth: () => navigationDepth.current ? navigationDepth.current.get(id) ?? 1 : undefined,
      discovery: () => {
        const latest = targets.current.onlineDevices.get(id);
        return latest?.controlRuntimeId === device.controlRuntimeId ? latest : undefined;
      },
    });
    readers.current.set(id, reader);
    return reader.start();
  }, [publish]);
  const reconcile = useCallback((transport: ControlTransport | null) => {
    const paired = new Map(targets.current.devices.map(device => [device.deviceId, device.pairedAt]));
    const discovered = transport?.state === "open" ? targets.current.onlineDevices : NO_ONLINE_DEVICES;
    for (const [id, pairing] of pairings.current) {
      if (paired.has(id) && paired.get(id) === pairing.pairedAt && (!transport || pairing.ownerId === transport.ownerId)) continue;
      pairings.current.delete(id);
    }
    let removed = false;
    for (const [id, reader] of readers.current) {
      if (reader.relay === transport && pairings.current.get(id) === reader.pairing && reader.runtimeId === discovered.get(id)?.controlRuntimeId) continue;
      readers.current.delete(id);
      reader.close();
      removed = true;
    }
    if (removed) publish();
    if (!transport) return;
    for (const [id, pairedAt] of paired) {
      const device = discovered.get(id);
      if (device?.deviceId !== id) continue;
      const reader = readers.current.get(id);
      if (reader) {
        reader.update(device, selectedSlot(targets.current, id));
        continue;
      }
      const pairing = pairings.current.get(id) ?? { ownerId: transport.ownerId, pairedAt, knownCreation: new Map(), denied: false };
      pairings.current.set(id, pairing);
      void startReader(transport, pairing, device);
    }
  }, [publish, startReader]);

  useLayoutEffect(() => {
    targets.current = { relay, devices, onlineDevices, selectedKey };
    reconcile(relay);
  }, [devices, onlineDevices, reconcile, relay, selectedKey]);

  useLayoutEffect(() => {
    const active = readers.current;
    const unsubscribe = relay?.on("state", () => { reconcile(relay); publish(); });
    return () => {
      unsubscribe?.();
      for (const reader of active.values()) reader.close();
      active.clear();
    };
  }, [publish, reconcile, relay]);

  const getControlClient = useCallback((deviceId: string): ControlClient | null => {
    const current = targets.current;
    const reader = readers.current.get(deviceId);
    if (!reader?.available || reader.relay !== current.relay) return null;
    const discovered = current.onlineDevices.get(deviceId);
    if (discovered?.deviceId !== deviceId || discovered.controlRuntimeId !== reader.runtimeId) return null;
    return current.devices.some(device => device.deviceId === deviceId && device.pairedAt === reader.pairing.pairedAt) ? reader.client : null;
  }, []);
  const refresh = useCallback(async (deviceId?: string) => {
    if (deviceId === undefined) {
      await Promise.all([...readers.current.values()].map(reader => reader.refresh()));
      return;
    }
    await readers.current.get(deviceId)?.refresh();
  }, []);
  const manualRefresh = useCallback(async () => {
    await Promise.all([...readers.current.values()].map(reader => {
      if (!reader.pairing.denied) return reader.refresh();
      if (reader.rechecking) return reader.rechecking;
      const discovery = reader.discovery();
      if (reader.relay.state === "open" && discovery) return startReader(reader.relay, reader.pairing, discovery);
    }));
  }, [startReader]);
  const setSessionPin = useCallback(async (row: UnifiedSession, pinned: boolean, onUnknown?: () => void) => {
    const reader = readers.current.get(row.deviceId);
    if (!reader || reader.client !== getControlClient(row.deviceId)) throw new ControlClientError("stale", "session changed");
    await reader.setSessionPin(row, pinned, onUnknown);
  }, [getControlClient]);
  const retrySlots = useCallback(async (deviceId: string) => { await readers.current.get(deviceId)?.retrySlots(); }, []);
  const loadMoreSlots = useCallback(async (deviceId: string) => { await readers.current.get(deviceId)?.more("slots"); }, []);
  const loadMoreProjects = useCallback(async (deviceId: string) => { await readers.current.get(deviceId)?.more("projects"); }, []);

  const discovery = relay?.state === "open" ? onlineDevices : NO_ONLINE_DEVICES;
  const deviceReads = useMemo(() => {
    const reads = new Map<string, UnifiedSessionDeviceState>();
    for (const { deviceId, pairedAt } of devices) {
      const entry = snapshots.get(deviceId);
      const device = discovery.get(deviceId);
      if (!entry || entry.relay !== relay || entry.ownerId !== relay.ownerId || entry.pairedAt !== pairedAt
        || !device || entry.state.controlRuntimeId !== device.controlRuntimeId) continue;
      // discovery 的提交早于 reconcile 启动读取；这次渲染也不能用旧证明发布同槽的临时端点。
      const stale = entry.state.error !== "unauthorized" && entry.state.endpointSet !== endpointSetKey(device);
      reads.set(deviceId, stale ? { ...entry.state, loading: true, slotsLoading: true, pinsComplete: false } : entry.state);
    }
    return reads;
  }, [devices, discovery, relay, snapshots]);
  const groups = useMemo(() => {
    const authorized = new Map(discovery);
    for (const [id, read] of deviceReads) if (read.slotError === "unauthorized" || read.projectError === "unauthorized") authorized.delete(id);
    return buildUnifiedSessions({ devices, reads: deviceReads, onlineDevices: authorized, histories, offlineSlots, completedEndpoints });
  }, [devices, deviceReads, discovery, histories, offlineSlots, completedEndpoints]);
  useLayoutEffect(() => {
    for (const [id, state] of deviceReads) readers.current.get(id)?.finishPinChecks(state);
  }, [deviceReads]);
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
  return { ...groups, deviceReads, refresh, manualRefresh, retrySlots, setNavigationDepth, loadMoreSlots, loadMoreProjects, getControlClient, setSessionPin };
}
