import { expect, test } from "vitest";
import { CONTROL_VERSION } from "@pi-air/protocol/control";
import type { Endpoint } from "@pi-air/protocol/outer";
import { isIncompatibleHost, lastDeviceProtocol, reduceDeviceDiscovery, type DiscoveredDevice, type DiscoveryFrame } from "./device-discovery";

const deviceId = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const otherDeviceId = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";
const generationA = "11111111-1111-4111-8111-111111111111";
const generationB = "22222222-2222-4222-8222-222222222222";
const endpointOne = "33333333-3333-4333-8333-333333333333";
const endpointTwo = "44444444-4444-4444-8444-444444444444";
const runtimeOne = "55555555-5555-4555-8555-555555555555";
const runtimeTwo = "66666666-6666-4666-8666-666666666666";

function endpoint(endpointId: string, runtimeInstanceId: string, name = "worker"): Endpoint {
  return { endpoint_id: endpointId, runtime_instance_id: runtimeInstanceId, metadata: { name } };
}

function online(controlRuntimeId: string, endpoints: Endpoint[], id = deviceId): Extract<DiscoveryFrame, { type: "device_state"; online: true }> {
  return { type: "device_state", device_id: id, online: true, control_runtime_id: controlRuntimeId, control_version: CONTROL_VERSION, session_version: 2, host_build: 0, endpoints };
}

function offline(id = deviceId, controlRuntimeId = generationA): DiscoveryFrame {
  return { type: "device_offline", device_id: id, control_runtime_id: controlRuntimeId };
}

function upsert(controlRuntimeId: string, value: Endpoint): DiscoveryFrame {
  return { type: "endpoint_upserted", device_id: deviceId, control_runtime_id: controlRuntimeId, endpoint: value };
}

function removed(controlRuntimeId: string, endpointId: string, runtimeInstanceId: string): DiscoveryFrame {
  return { type: "endpoint_removed", device_id: deviceId, control_runtime_id: controlRuntimeId, endpoint_id: endpointId, runtime_instance_id: runtimeInstanceId };
}

function snapshot(entries: DiscoveredDevice[]): Map<string, DiscoveredDevice> {
  return new Map(entries.map((entry) => [entry.deviceId, entry]));
}

test("online snapshots replace the device completely and keep zero-endpoint devices", () => {
  let devices = reduceDeviceDiscovery(new Map(), online(generationA, [endpoint(endpointOne, runtimeOne, "old"), endpoint(endpointTwo, runtimeTwo)]));
  expect(devices.get(deviceId)).toEqual({
    deviceId,
    controlRuntimeId: generationA,
    endpoints: [endpoint(endpointOne, runtimeOne, "old"), endpoint(endpointTwo, runtimeTwo)],
  });

  devices = reduceDeviceDiscovery(devices, online(generationA, [endpoint(endpointTwo, runtimeTwo)]));
  expect(devices.get(deviceId)?.endpoints).toEqual([endpoint(endpointTwo, runtimeTwo)]);

  devices = reduceDeviceDiscovery(devices, online(generationA, []));
  expect(devices.get(deviceId)).toEqual({ deviceId, controlRuntimeId: generationA, endpoints: [] });
});

test("endpoint increments apply only to the current control generation", () => {
  const initial = snapshot([{ deviceId, controlRuntimeId: generationB, endpoints: [endpoint(endpointOne, runtimeOne)] }]);
  expect(reduceDeviceDiscovery(initial, upsert(generationA, endpoint(endpointTwo, runtimeTwo)))).toEqual(initial);

  const added = reduceDeviceDiscovery(initial, upsert(generationB, endpoint(endpointTwo, runtimeTwo)));
  expect(added.get(deviceId)?.endpoints).toEqual([endpoint(endpointOne, runtimeOne), endpoint(endpointTwo, runtimeTwo)]);

  const updated = reduceDeviceDiscovery(added, upsert(generationB, endpoint(endpointOne, runtimeOne, "renamed")));
  expect(updated.get(deviceId)?.endpoints).toEqual([endpoint(endpointOne, runtimeOne, "renamed"), endpoint(endpointTwo, runtimeTwo)]);

  expect(reduceDeviceDiscovery(updated, removed(generationA, endpointTwo, runtimeTwo))).toEqual(updated);
  expect(reduceDeviceDiscovery(updated, removed(generationB, endpointTwo, runtimeOne))).toEqual(updated);
  const removedDevices = reduceDeviceDiscovery(updated, removed(generationB, endpointTwo, runtimeTwo));
  expect(removedDevices.get(deviceId)?.endpoints).toEqual([endpoint(endpointOne, runtimeOne, "renamed")]);
});

test("offline events respect the control generation and online-offline state deletes the device", () => {
  const initial = snapshot([{ deviceId, controlRuntimeId: generationB, endpoints: [endpoint(endpointOne, runtimeOne)] }]);
  expect(reduceDeviceDiscovery(initial, offline(deviceId, generationA)).has(deviceId)).toBe(true);
  expect(reduceDeviceDiscovery(initial, offline(deviceId, generationB)).has(deviceId)).toBe(false);

  const stateOffline: DiscoveryFrame = { type: "device_state", device_id: deviceId, online: false };
  expect(reduceDeviceDiscovery(initial, stateOffline).has(deviceId)).toBe(false);
});

test("retains at most a bounded retired-generation history and blocks late snapshots", () => {
  const generations = Array.from({ length: 10 }, (_, index) => `0000000${index}-0000-4000-8000-000000000000`);
  let devices = reduceDeviceDiscovery(new Map(), online(generations[0]!, []));
  for (const generation of generations.slice(1)) devices = reduceDeviceDiscovery(devices, online(generation, []));
  expect(devices.get(deviceId)?.controlRuntimeId).toBe(generations.at(-1));

  const before = devices;
  devices = reduceDeviceDiscovery(devices, online(generations[1]!, [endpoint(endpointOne, runtimeOne)]));
  expect(devices).toEqual(before);

  devices = reduceDeviceDiscovery(devices, online(generations.at(-2)!, [endpoint(endpointOne, runtimeOne)]));
  expect(devices).toEqual(before);

  devices = reduceDeviceDiscovery(devices, online(generations[8]!, []));
  expect(devices).toEqual(before);
});

test("incompatible observations suppress endpoints and stale generations never overwrite newer protocol evidence", () => {
  const worker = endpoint(endpointOne, runtimeOne);
  let devices = reduceDeviceDiscovery(new Map(), online(generationA, [worker]));
  devices = reduceDeviceDiscovery(devices, { ...online(generationB, [worker]), session_version: 3, host_build: 56 });
  expect(devices.get(deviceId)?.endpoints).toEqual([]);
  expect(lastDeviceProtocol(devices, deviceId)).toEqual({ control: CONTROL_VERSION, session: 3, build: 56 });
  expect(isIncompatibleHost(lastDeviceProtocol(devices, deviceId))).toBe(true);
  devices = reduceDeviceDiscovery(devices, upsert(generationB, worker));
  expect(devices.get(deviceId)?.endpoints).toEqual([]);
  devices = reduceDeviceDiscovery(devices, offline(deviceId, generationB));
  devices = reduceDeviceDiscovery(devices, online(generationA, [worker]));
  expect(devices.get(deviceId)).toBeUndefined();
  expect(lastDeviceProtocol(devices, deviceId)?.build).toBe(56);
  devices = reduceDeviceDiscovery(devices, { ...online(generationB, [worker]), host_build: 57 });
  expect(devices.get(deviceId)?.endpoints).toEqual([worker]);
  expect(isIncompatibleHost(lastDeviceProtocol(devices, deviceId))).toBe(false);
});

test("keeps independent devices and never mutates the input map or endpoints", () => {
  const firstEndpoint = endpoint(endpointOne, runtimeOne);
  const initial = snapshot([
    { deviceId, controlRuntimeId: generationA, endpoints: [firstEndpoint] },
    { deviceId: otherDeviceId, controlRuntimeId: generationB, endpoints: [] },
  ]);
  const updated = reduceDeviceDiscovery(initial, upsert(generationA, endpoint(endpointTwo, runtimeTwo)));
  expect(initial.get(deviceId)?.endpoints).toEqual([firstEndpoint]);
  expect(initial.get(deviceId)?.endpoints[0]).toBe(firstEndpoint);
  expect(updated.get(otherDeviceId)).toEqual(initial.get(otherDeviceId));
  expect(updated.get(deviceId)?.endpoints).toHaveLength(2);

  const replacement = online(generationB, [endpoint(endpointOne, runtimeOne, "replacement")]);
  const replaced = reduceDeviceDiscovery(updated, replacement);
  expect(replaced.get(deviceId)?.controlRuntimeId).toBe(generationB);
  expect(replaced.get(deviceId)?.endpoints[0]?.metadata.name).toBe("replacement");
  expect(updated.get(deviceId)?.endpoints[0]?.metadata.name).toBe("worker");
});
