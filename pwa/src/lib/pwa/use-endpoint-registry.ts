import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { reduceDeviceDiscovery, type DiscoveredDevice } from "@/lib/pi-deck/device-discovery";
import { getPwaDatabase, makePwaDeviceId, makePwaEndpointId, type PwaDeviceRecord, type PwaEndpointRecord } from "./db";
import type { OuterFrame } from "@pi-deck/protocol/outer";

type ControlFrame = Exclude<OuterFrame<"relayToOwner">, { type: "route" | "challenge" }>;
export type UseEndpointRegistryOptions = {
  devices: readonly PwaDeviceRecord[];
  activeDevice: PwaDeviceRecord | null;
  onError: (message: string) => void;
};
export type EndpointRegistry = {
  endpoints: PwaEndpointRecord[];
  onlineDevices: ReadonlyMap<string, DiscoveredDevice>;
  snapshotDeviceIds: readonly string[];
  pendingDeviceIds: readonly string[];
  beginRecovery: () => void;
  applyControl: (frame: ControlFrame) => void;
  markAllOffline: () => void;
  invalidatePersistence: () => Promise<void>;
};

type PairStamp = Pick<PwaDeviceRecord, "pairedAt">;
type PairDiscovery = PairStamp & { state: ReadonlyMap<string, DiscoveredDevice> };
type LiveDevice = PairStamp & { device: DiscoveredDevice; endpoints: PwaEndpointRecord[] };

function prunePairings<T extends PairStamp>(records: ReadonlyMap<string, T>, pairings: ReadonlyMap<string, PairStamp>): ReadonlyMap<string, T> {
  let next: Map<string, T> | undefined;
  for (const [id, record] of records) {
    if (pairings.get(id)?.pairedAt !== record.pairedAt) (next ??= new Map(records)).delete(id);
  }
  return next ?? records;
}

function confirmPairing(records: ReadonlyMap<string, PairStamp>, id: string, pairing: PairStamp): ReadonlyMap<string, PairStamp> {
  return records.get(id)?.pairedAt === pairing.pairedAt ? records : new Map(records).set(id, pairing);
}

export function useEndpointRegistry({ devices, onError }: UseEndpointRegistryOptions): EndpointRegistry {
  const pairings = useMemo(() => new Map(devices.map((device) => [device.deviceId, device])), [devices]);
  const [live, setLive] = useState<ReadonlyMap<string, LiveDevice>>(new Map());
  const [snapshots, setSnapshots] = useState<ReadonlyMap<string, PairStamp>>(new Map());
  const [confirmed, setConfirmed] = useState<ReadonlyMap<string, PairStamp>>(new Map());
  // 按配对保留 discovery 自带的代次记录，其他设备增删不丢失本机的退役代次。
  const current = useRef<ReadonlyMap<string, PairDiscovery>>(new Map());
  const pairingsRef = useRef(pairings);
  const errorRef = useRef(onError);
  const epoch = useRef(0);
  const persistence = useRef(Promise.resolve());
  useLayoutEffect(() => { errorRef.current = onError; }, [onError]);
  useLayoutEffect(() => {
    pairingsRef.current = pairings;
    current.current = prunePairings(current.current, pairings);
  }, [pairings]);

  // 换配对时在本次提交前废弃旧证据；同配对更名不改变已确认状态。
  const validLive = prunePairings(live, pairings);
  const validSnapshots = prunePairings(snapshots, pairings);
  const validConfirmed = prunePairings(confirmed, pairings);
  if (validLive !== live) setLive(validLive);
  if (validSnapshots !== snapshots) setSnapshots(validSnapshots);
  if (validConfirmed !== confirmed) setConfirmed(validConfirmed);
  const { onlineDevices, endpoints } = useMemo(() => {
    const records = [...validLive.values()];
    return { onlineDevices: new Map(records.map(({ device }) => [device.deviceId, device])), endpoints: records.flatMap((record) => record.endpoints) };
  }, [validLive]);
  const snapshotDeviceIds = useMemo(() => [...validSnapshots.keys()], [validSnapshots]);
  const pendingDeviceIds = useMemo(() => [...pairings].filter(([id, pair]) => validConfirmed.get(id)?.pairedAt !== pair.pairedAt).map(([id]) => id), [pairings, validConfirmed]);

  const applyControl = useCallback((frame: ControlFrame) => {
    if (frame.type !== "device_state" && frame.type !== "device_offline" && frame.type !== "endpoint_upserted" && frame.type !== "endpoint_removed") return;
    const id = frame.device_id;
    const pairing = pairingsRef.current.get(id);
    if (!pairing) return;
    const previous = current.current.get(id)?.state ?? new Map<string, DiscoveredDevice>();
    const before = previous.get(id);
    const next = reduceDeviceDiscovery(previous, frame);
    const after = next.get(id);
    current.current = new Map(current.current).set(id, { pairedAt: pairing.pairedAt, state: next });
    // 同态快照照样确认；被 reducer 拒绝的旧在线代次和不匹配的离线事件不确认。
    const hasSnapshot = frame.type === "device_state" && (!frame.online || after !== before);
    if (hasSnapshot) setSnapshots((all) => confirmPairing(all, id, pairing));
    if (hasSnapshot || (frame.type === "device_offline" && before?.controlRuntimeId === frame.control_runtime_id)) {
      setConfirmed((all) => confirmPairing(all, id, pairing));
    }
    if (after === before) return;
    const records: PwaEndpointRecord[] = after?.endpoints.map((endpoint) => ({
      id: makePwaEndpointId(id, endpoint.endpoint_id), deviceId: id,
      endpointId: endpoint.endpoint_id, runtimeInstanceId: endpoint.runtime_instance_id,
      name: endpoint.metadata.name, startedAt: endpoint.metadata.started_at,
      working: endpoint.metadata.working, online: true, updatedAt: Date.now(),
    })) ?? [];
    setLive((all) => {
      const next = new Map(all);
      if (after) next.set(id, { pairedAt: pairing.pairedAt, device: after, endpoints: records });
      else next.delete(id);
      return next;
    });
    if (records.length === 0) return;
    const expectedEpoch = epoch.current;
    persistence.current = persistence.current.then(async () => {
      if (expectedEpoch !== epoch.current) return;
      const db = getPwaDatabase();
      if ((await db.devices.get(makePwaDeviceId(id)))?.pairedAt !== pairing.pairedAt) return;
      // 离线和撤销只清实时 presence，不删除配对、槽位缓存或只读历史。
      await db.endpoints.bulkPut(records.map(({ online, ...record }) => { void online; return record; }));
    }).catch(() => errorRef.current("Could not update local Pi details."));
  }, []);

  const beginRecovery = useCallback(() => setConfirmed(new Map()), []);
  const markAllOffline = useCallback(() => {
    current.current = new Map();
    setLive(new Map());
    setSnapshots(new Map());
    beginRecovery();
  }, [beginRecovery]);
  const invalidatePersistence = useCallback(async () => { epoch.current += 1; await persistence.current; }, []);
  return { endpoints, onlineDevices, snapshotDeviceIds, pendingDeviceIds, beginRecovery, applyControl, markAllOffline, invalidatePersistence };
}
