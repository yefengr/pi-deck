import { useCallback, useEffect, useRef, useState } from "react";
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
  applyControl: (frame: ControlFrame) => void;
  markAllOffline: () => void;
  invalidatePersistence: () => Promise<void>;
};

export function useEndpointRegistry({ devices, onError }: UseEndpointRegistryOptions): EndpointRegistry {
  const [onlineDevices, setOnlineDevices] = useState<ReadonlyMap<string, DiscoveredDevice>>(new Map());
  const [endpoints, setEndpoints] = useState<PwaEndpointRecord[]>([]);
  const [snapshotDeviceIds, setSnapshotDeviceIds] = useState<string[]>([]);
  const current = useRef<ReadonlyMap<string, DiscoveredDevice>>(new Map());
  const devicesRef = useRef(devices);
  const errorRef = useRef(onError);
  const epoch = useRef(0);
  const persistence = useRef(Promise.resolve());
  useEffect(() => { devicesRef.current = devices; errorRef.current = onError; }, [devices, onError]);

  const publish = useCallback((next: ReadonlyMap<string, DiscoveredDevice>) => {
    current.current = next;
    setOnlineDevices(next);
    const records: PwaEndpointRecord[] = [];
    for (const device of next.values()) for (const endpoint of device.endpoints) records.push({
      id: makePwaEndpointId(device.deviceId, endpoint.endpoint_id), deviceId: device.deviceId,
      endpointId: endpoint.endpoint_id, runtimeInstanceId: endpoint.runtime_instance_id,
      name: endpoint.metadata.name, startedAt: endpoint.metadata.started_at,
      working: endpoint.metadata.working, online: true, updatedAt: Date.now(),
    });
    setEndpoints(records);
    return records;
  }, []);

  const applyControl = useCallback((frame: ControlFrame) => {
    if (frame.type !== "device_state" && frame.type !== "device_offline" && frame.type !== "endpoint_upserted" && frame.type !== "endpoint_removed") return;
    if (!devicesRef.current.some((device) => device.deviceId === frame.device_id)) return;
    const next = reduceDeviceDiscovery(current.current, frame);
    if (frame.type === "device_state") setSnapshotDeviceIds((all) => all.includes(frame.device_id) ? all : [...all, frame.device_id]);
    if (next === current.current) return;
    const records = publish(next).filter((record) => record.deviceId === frame.device_id);
    if (records.length === 0) return;
    const expectedEpoch = epoch.current;
    persistence.current = persistence.current.then(async () => {
      if (expectedEpoch !== epoch.current) return;
      const db = getPwaDatabase();
      if (!await db.devices.get(makePwaDeviceId(frame.device_id))) return;
      // 离线和撤销只清实时 presence，不删除配对、槽位缓存或只读历史。
      await db.endpoints.bulkPut(records.map(({ online, ...record }) => { void online; return record; }));
    }).catch(() => errorRef.current("Could not update local Pi details."));
  }, [publish]);

  const markAllOffline = useCallback(() => {
    publish(new Map());
    setSnapshotDeviceIds([]);
  }, [publish]);
  const invalidatePersistence = useCallback(async () => { epoch.current += 1; await persistence.current; }, []);

  useEffect(() => {
    const ids = new Set(devices.map((device) => device.deviceId));
    const next = new Map([...current.current].filter(([id]) => ids.has(id)));
    if (next.size !== current.current.size) publish(next);
    setSnapshotDeviceIds((all) => all.every((id) => ids.has(id)) ? all : all.filter((id) => ids.has(id)));
  }, [devices, publish]);
  return { endpoints, onlineDevices, snapshotDeviceIds, applyControl, markAllOffline, invalidatePersistence };
}
