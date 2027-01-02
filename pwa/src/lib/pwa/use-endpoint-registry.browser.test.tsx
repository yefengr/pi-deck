import { act as reactAct, useEffect, useState } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import { getPwaDatabase, makePwaDeviceId, makePwaEndpointId, openPwaDatabase, type PwaDeviceRecord } from "./db";
import { useEndpointRegistry, type EndpointRegistry } from "./use-endpoint-registry";

const device: PwaDeviceRecord = { id: makePwaDeviceId("device"), deviceId: "device", relayUrl: "ws://127.0.0.1:3000", pairedAt: "2026-12-01" };
const endpointId = "123e4567-e89b-42d3-a456-426614174001";
const runtime = "123e4567-e89b-42d3-a456-426614174002";
const generation = "123e4567-e89b-42d3-a456-426614174003";
const nextGeneration = "123e4567-e89b-42d3-a456-426614174004";
const protocolFields = { control_version: 3, session_version: 3, host_build: 0 };
const endpoint = { endpoint_id: endpointId, runtime_instance_id: runtime, metadata: { name: "受管会话", working: false } };
const second = { ...device, id: makePwaDeviceId("second"), deviceId: "second" };
const third = { ...device, id: makePwaDeviceId("third"), deviceId: "third" };
function Harness({ expose, pairingList }: { expose: (value: EndpointRegistry) => void; pairingList?: readonly PwaDeviceRecord[] }) {
  const [renderCount, setRenderCount] = useState(0);
  const registry = useEndpointRegistry({ devices: pairingList ?? [device], activeDevice: device, onError: () => {} });
  useEffect(() => { expose(registry); }, [expose, registry]);
  useEffect(() => { const timer = setTimeout(() => setRenderCount(1), 0); return () => clearTimeout(timer); }, []);
  return <output>{renderCount}</output>;
}
async function act(change: () => Promise<void>) {
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  try { await reactAct(change); }
  finally { env.IS_REACT_ACT_ENVIRONMENT = previous; }
}
async function setup(devices?: readonly PwaDeviceRecord[]) {
  let current: EndpointRegistry | undefined;
  const expose = (value: EndpointRegistry) => { current = value; };
  const tree = (pairingList?: readonly PwaDeviceRecord[]) => <Harness pairingList={pairingList} expose={expose} />;
  const view = await render(tree(devices));
  await vi.waitFor(() => expect(current).toBeDefined());
  return { view, registry: () => current!, update: (next: readonly PwaDeviceRecord[]) => view.rerender(tree(next)) };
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
  registry().applyControl({ type: "device_state", device_id: device.deviceId, online: true, ...protocolFields, control_runtime_id: generation, endpoints: [] });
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
  registry().applyControl({ type: "device_state", device_id: device.deviceId, online: true, ...protocolFields, control_runtime_id: generation, endpoints: [endpoint] });
  registry().applyControl({ type: "device_state", device_id: device.deviceId, online: true, ...protocolFields, control_runtime_id: nextGeneration, endpoints: [{ ...endpoint, metadata: { name: "new" } }] });
  registry().applyControl({ type: "endpoint_upserted", device_id: device.deviceId, control_runtime_id: generation, endpoint });
  registry().applyControl({ type: "device_offline", device_id: device.deviceId, control_runtime_id: generation });
  registry().applyControl({ type: "endpoint_removed", device_id: device.deviceId, control_runtime_id: nextGeneration, endpoint_id: endpointId, runtime_instance_id: generation });
  await vi.waitFor(() => expect(registry().endpoints[0]?.name).toBe("new"));
  registry().applyControl({ type: "device_state", device_id: device.deviceId, online: true, ...protocolFields, control_runtime_id: generation, endpoints: [] });
  await vi.waitFor(() => expect(registry().onlineDevices.get(device.deviceId)?.controlRuntimeId).toBe(nextGeneration));
  registry().applyControl({ type: "endpoint_removed", device_id: device.deviceId, control_runtime_id: nextGeneration, endpoint_id: endpointId, runtime_instance_id: runtime });
  await vi.waitFor(() => expect(registry().endpoints).toEqual([])); expect(registry().onlineDevices.size).toBe(1);
  await view.unmount();
});

test("live compatibility supersedes remembered data and mismatched endpoints are never published or stored", async () => {
  const db = getPwaDatabase();
  const remembered = { ...device, nickname: "保留昵称", lastProtocol: { control: 1, session: 3, build: 41 } };
  await db.devices.put(remembered);
  const { view, registry } = await setup([remembered]);
  const online = { type: "device_state", device_id: device.deviceId, online: true, ...protocolFields, control_runtime_id: generation, endpoints: [] } as const;
  try {
    expect(registry().protocolIssues.get(device.deviceId)).toBe("last");
    expect(registry().hostBuilds.get(device.deviceId)).toBe(41);
    await act(async () => { registry().applyControl({ ...online, endpoints: [], host_build: 42 }); });
    expect(registry().onlineDevices.has(device.deviceId)).toBe(true);
    expect(registry().protocolIssues.has(device.deviceId)).toBe(false);
    expect(registry().hostBuilds.get(device.deviceId)).toBe(42);
    await act(async () => {
      expect(registry().applyControl({ ...online, control_runtime_id: nextGeneration, control_version: 1, host_build: 43, endpoints: [endpoint] })).toBe(device.deviceId);
      expect(registry().applyControl({ type: 'device_offline', device_id: device.deviceId, control_runtime_id: generation })).toBeUndefined();
      registry().applyControl({ type: "endpoint_upserted", device_id: device.deviceId, control_runtime_id: nextGeneration, endpoint });
      registry().applyControl({ ...online, endpoints: [endpoint] });
    });
    expect(registry().protocolIssues.get(device.deviceId)).toBe("current");
    expect(registry().onlineDevices.has(device.deviceId)).toBe(false);
    expect(registry().endpoints).toEqual([]);
    expect(registry().pendingDeviceIds).toEqual([]);
    await vi.waitFor(async () => expect(await db.devices.get(device.id)).toEqual({ ...remembered, lastProtocol: { control: 1, session: protocolFields.session_version, build: 43 } }));
    expect(await db.endpoints.count()).toBe(0);
    await act(async () => { registry().applyControl({ type: "device_offline", device_id: device.deviceId, control_runtime_id: nextGeneration }); });
    expect(registry().protocolIssues.get(device.deviceId)).toBe("last");
    expect(registry().hostBuilds.get(device.deviceId)).toBe(43);
  } finally { await view.unmount(); }
});

test("protocol persistence cannot overwrite a replacement pairing", async () => {
  const db = getPwaDatabase();
  const { view, registry, update } = await setup();
  const replacement = { ...device, pairedAt: "2026-12-21", nickname: "replacement" };
  try {
    await db.devices.put(replacement);
    await act(async () => {
      registry().applyControl({ type: "device_state", device_id: device.deviceId, online: true, ...protocolFields,
        control_runtime_id: generation, host_build: 91, control_version: 1, endpoints: [endpoint] });
    });
    await registry().invalidatePersistence();
    await update([replacement]);
    expect(await db.devices.get(device.id)).toEqual(replacement);
    expect(await db.endpoints.count()).toBe(0);
    expect(registry().hostBuilds.size).toBe(0);
    expect(registry().protocolIssues.size).toBe(0);
  } finally { await view.unmount(); }
});

test("disconnect clears all live state without deleting local data", async () => {
  const { view, registry } = await setup();
  registry().applyControl({ type: "device_state", device_id: device.deviceId, online: true, ...protocolFields, control_runtime_id: generation, endpoints: [endpoint] });
  await vi.waitFor(async () => expect(await getPwaDatabase().endpoints.count()).toBe(1)); registry().markAllOffline();
  await vi.waitFor(() => expect(registry().endpoints).toEqual([])); expect(registry().snapshotDeviceIds).toEqual([]);
  expect(await getPwaDatabase().devices.count()).toBe(1); expect(await getPwaDatabase().endpoints.count()).toBe(1);
  expect(registry().pendingDeviceIds).toEqual([device.deviceId]);
  await view.unmount();
});

test("recovery waits per device without clearing discovery, and counts only valid confirmations", async () => {
  const { view, registry } = await setup([device, second]);
  try {
    const online = { type: "device_state", device_id: device.deviceId, online: true, ...protocolFields, control_runtime_id: nextGeneration, endpoints: [] } as const;
    const offline = { type: "device_state", device_id: second.deviceId, online: false } as const;
    expect(registry().pendingDeviceIds).toEqual([device.deviceId, second.deviceId]);
    await act(async () => {
      registry().applyControl({ ...online, endpoints: [], control_runtime_id: generation });
      registry().applyControl({ ...online, endpoints: [] });
      registry().applyControl(offline);
    });
    expect(registry().pendingDeviceIds).toEqual([]);
    const previous = registry().onlineDevices;
    await act(async () => { registry().beginRecovery(); });
    expect(registry().pendingDeviceIds).toEqual([device.deviceId, second.deviceId]);
    expect(registry().onlineDevices).toBe(previous);
    expect(registry().snapshotDeviceIds).toEqual([device.deviceId, second.deviceId]);
    await act(async () => {
      registry().applyControl({ ...online, endpoints: [], control_runtime_id: generation });
      registry().applyControl({ type: "device_offline", device_id: device.deviceId, control_runtime_id: generation });
      registry().applyControl({ type: "endpoint_upserted", device_id: device.deviceId, control_runtime_id: nextGeneration, endpoint });
    });
    expect(registry().pendingDeviceIds).toEqual([device.deviceId, second.deviceId]);
    await act(async () => { registry().applyControl({ type: "device_offline", device_id: device.deviceId, control_runtime_id: nextGeneration }); });
    expect(registry().pendingDeviceIds).toEqual([second.deviceId]);
    await act(async () => { registry().applyControl(offline); });
    expect(registry().pendingDeviceIds).toEqual([]);
    expect(registry().onlineDevices.size).toBe(0);
  } finally { await view.unmount(); }
});

test("pairing edits retain unrelated confirmations and discard same-ID re-pairing evidence", async () => {
  const { view, registry, update } = await setup([device, second, third]);
  try {
    const state = { type: "device_state", device_id: device.deviceId, online: true, ...protocolFields, control_runtime_id: generation, endpoints: [] } as const;
    await act(async () => {
      registry().applyControl({ ...state, endpoints: [] });
      registry().applyControl({ ...state, endpoints: [], device_id: second.deviceId });
      registry().applyControl({ ...state, endpoints: [], device_id: third.deviceId });
      registry().beginRecovery();
      registry().applyControl({ ...state, endpoints: [] });
      registry().applyControl({ ...state, endpoints: [], device_id: second.deviceId });
    });
    expect(registry().pendingDeviceIds).toEqual([third.deviceId]);
    await update([{ ...device, nickname: "renamed" }, second, third]);
    expect(registry().pendingDeviceIds).toEqual([third.deviceId]);
    const added = { ...device, id: makePwaDeviceId("added"), deviceId: "added" };
    await update([device, { ...second, pairedAt: "2026-12-21" }, third, added]);
    expect(registry().pendingDeviceIds).toEqual([second.deviceId, third.deviceId, added.deviceId]);
    expect(registry().onlineDevices.has(second.deviceId)).toBe(false);
    expect(registry().snapshotDeviceIds).not.toContain(second.deviceId);
    await act(async () => { registry().applyControl({ type: "device_offline", device_id: second.deviceId, control_runtime_id: generation }); });
    expect(registry().pendingDeviceIds).toContain(second.deviceId);
    await update([device, { ...second, pairedAt: "2026-12-21" }, added]);
    expect(registry().pendingDeviceIds).toEqual([second.deviceId, added.deviceId]);
    await act(async () => { registry().applyControl({ ...state, endpoints: [], device_id: second.deviceId }); });
    expect(registry().pendingDeviceIds).toEqual([added.deviceId]);
  } finally { await view.unmount(); }
});
