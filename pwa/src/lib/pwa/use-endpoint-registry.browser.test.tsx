import { useEffect, useState } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderPwa } from "@/test/browser/render";
import { getPwaDatabase, makePwaDeviceId, makePwaEndpointId, openPwaDatabase, type PwaDeviceRecord } from "./db";
import { useEndpointRegistry, type EndpointRegistry } from "./use-endpoint-registry";

const device: PwaDeviceRecord = { id: makePwaDeviceId("device"), deviceId: "device", relayUrl: "ws://127.0.0.1:3000", pairedAt: "2026-12-01" };
const endpointId = "123e4567-e89b-42d3-a456-426614174001";
const runtime = "123e4567-e89b-42d3-a456-426614174002";
const generation = "123e4567-e89b-42d3-a456-426614174003";
const nextGeneration = "123e4567-e89b-42d3-a456-426614174004";
const endpoint = { endpoint_id: endpointId, runtime_instance_id: runtime, metadata: { name: "受管会话", working: false } };
function Harness({ expose }: { expose: (value: EndpointRegistry) => void }) {
  const [renderCount, setRenderCount] = useState(0);
  const registry = useEndpointRegistry({ devices: [device], activeDevice: device, onError: () => {} });
  useEffect(() => { expose(registry); }, [expose, registry]);
  useEffect(() => { const timer = setTimeout(() => setRenderCount(1), 0); return () => clearTimeout(timer); }, []);
  return <output>{renderCount}</output>;
}
async function setup() {
  let current: EndpointRegistry | undefined;
  const view = await renderPwa(<Harness expose={(value) => { current = value; }} />);
  await vi.waitFor(() => expect(current).toBeDefined());
  return { view, registry: () => current! };
}
beforeEach(async () => {
  const db = await openPwaDatabase(); await db.devices.clear(); await db.endpoints.clear(); await db.devices.put(device);
});

test("cache is never online proof and recreated devices arrays do not loop", async () => {
  await getPwaDatabase().endpoints.put({ id: makePwaEndpointId(device.deviceId, endpointId), deviceId: device.deviceId, endpointId, runtimeInstanceId: runtime, name: "cached", online: true, updatedAt: 1 });
  const { view, registry } = await setup();
  expect(registry().endpoints).toEqual([]); expect(registry().onlineDevices.size).toBe(0);
  await view.unmount();
});

test("zero worker device stays control-online; offline keeps pairing and cache", async () => {
  const { view, registry } = await setup();
  registry().applyControl({ type: "device_state", device_id: device.deviceId, online: true, control_runtime_id: generation, endpoints: [] });
  await vi.waitFor(() => expect(registry().onlineDevices.has(device.deviceId)).toBe(true));
  expect(registry().endpoints).toEqual([]);
  registry().applyControl({ type: "endpoint_upserted", device_id: device.deviceId, control_runtime_id: generation, endpoint });
  await vi.waitFor(() => expect(registry().endpoints).toHaveLength(1));
  await vi.waitFor(async () => expect(await getPwaDatabase().endpoints.count()).toBe(1));
  const cached = await getPwaDatabase().endpoints.toArray(); expect(cached).toHaveLength(1); expect(cached[0]).not.toHaveProperty("online"); expect(cached[0]).not.toHaveProperty("kind");
  registry().applyControl({ type: "device_offline", device_id: device.deviceId, control_runtime_id: generation });
  await vi.waitFor(() => expect(registry().onlineDevices.size).toBe(0));
  expect(registry().endpoints).toEqual([]); expect(await getPwaDatabase().devices.count()).toBe(1); expect(await getPwaDatabase().endpoints.count()).toBe(1);
  await view.unmount();
});

test("old control generations and endpoint removals cannot overwrite a new snapshot", async () => {
  const { view, registry } = await setup();
  registry().applyControl({ type: "device_state", device_id: device.deviceId, online: true, control_runtime_id: generation, endpoints: [endpoint] });
  registry().applyControl({ type: "device_state", device_id: device.deviceId, online: true, control_runtime_id: nextGeneration, endpoints: [{ ...endpoint, metadata: { name: "new" } }] });
  registry().applyControl({ type: "endpoint_upserted", device_id: device.deviceId, control_runtime_id: generation, endpoint });
  registry().applyControl({ type: "device_offline", device_id: device.deviceId, control_runtime_id: generation });
  registry().applyControl({ type: "endpoint_removed", device_id: device.deviceId, control_runtime_id: nextGeneration, endpoint_id: endpointId, runtime_instance_id: generation });
  await vi.waitFor(() => expect(registry().endpoints[0]?.name).toBe("new"));
  registry().applyControl({ type: "device_state", device_id: device.deviceId, online: true, control_runtime_id: generation, endpoints: [] });
  await vi.waitFor(() => expect(registry().onlineDevices.get(device.deviceId)?.controlRuntimeId).toBe(nextGeneration));
  registry().applyControl({ type: "endpoint_removed", device_id: device.deviceId, control_runtime_id: nextGeneration, endpoint_id: endpointId, runtime_instance_id: runtime });
  await vi.waitFor(() => expect(registry().endpoints).toEqual([])); expect(registry().onlineDevices.size).toBe(1);
  await view.unmount();
});

test("disconnect clears all live state without deleting local data", async () => {
  const { view, registry } = await setup();
  registry().applyControl({ type: "device_state", device_id: device.deviceId, online: true, control_runtime_id: generation, endpoints: [endpoint] });
  await vi.waitFor(async () => expect(await getPwaDatabase().endpoints.count()).toBe(1)); registry().markAllOffline();
  await vi.waitFor(() => expect(registry().endpoints).toEqual([])); expect(registry().snapshotDeviceIds).toEqual([]);
  expect(await getPwaDatabase().devices.count()).toBe(1); expect(await getPwaDatabase().endpoints.count()).toBe(1);
  await view.unmount();
});
