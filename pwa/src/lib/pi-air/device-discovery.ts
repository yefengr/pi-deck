import type { Endpoint, OuterFrame } from "@pi-air/protocol/outer";
import { matchesHostProtocol } from "./protocol";

export type DiscoveryFrame = Extract<
  OuterFrame<"relayToOwner">,
  { type: "device_state" | "device_offline" | "endpoint_upserted" | "endpoint_removed" }
>;

export type DiscoveredDevice = {
  deviceId: string;
  controlRuntimeId: string;
  endpoints: Endpoint[];
};

export type HostProtocol = { control: number; session: number; build: number };
type GenerationState = { retired: Set<string>; runtimeId?: string; protocol?: HostProtocol };

const MAX_RETIRED_GENERATIONS_PER_DEVICE = 8;
/**
 * The reducer signature is a pure Map transform, so retired control
 * generations live beside the input map with weak lifetime. This only blocks
 * replays of generations that were already replaced by a newer snapshot.
 */
const generationStates = new WeakMap<ReadonlyMap<string, DiscoveredDevice>, Map<string, GenerationState>>();

export function lastDeviceProtocol(current: ReadonlyMap<string, DiscoveredDevice>, deviceId: string): HostProtocol | undefined {
  return generationStates.get(current)?.get(deviceId)?.protocol;
}

export function isIncompatibleHost(protocol: HostProtocol | undefined): boolean {
  return protocol !== undefined && !matchesHostProtocol(protocol.control, protocol.session);
}

function cloneEndpoint(endpoint: Endpoint): Endpoint {
  return { ...endpoint, metadata: { ...endpoint.metadata } };
}

function cloneGenerationStates(current: ReadonlyMap<string, DiscoveredDevice>): Map<string, GenerationState> {
  const previous = generationStates.get(current);
  const next = new Map<string, GenerationState>();
  if (previous === undefined) return next;
  for (const [deviceId, state] of previous) next.set(deviceId, { ...state, retired: new Set(state.retired) });
  return next;
}

function retireGeneration(state: GenerationState, controlRuntimeId: string): void {
  state.retired.add(controlRuntimeId);
  while (state.retired.size > MAX_RETIRED_GENERATIONS_PER_DEVICE) {
    const oldest = state.retired.values().next().value;
    if (oldest === undefined) return;
    state.retired.delete(oldest);
  }
}

/**
 * Applies one Relay discovery frame. Online snapshots replace the device
 * completely; generations guard later endpoint increments and offline events;
 * removals also match the endpoint runtime. A device with zero endpoints stays.
 */
export function reduceDeviceDiscovery(
  current: ReadonlyMap<string, DiscoveredDevice>,
  frame: DiscoveryFrame,
): Map<string, DiscoveredDevice> {
  const next = new Map(current);
  const states = cloneGenerationStates(current);
  const device = next.get(frame.device_id);
  const state = states.get(frame.device_id) ?? { retired: new Set<string>(), runtimeId: device?.controlRuntimeId };

  switch (frame.type) {
    case "device_state": {
      if (!frame.online) {
        next.delete(frame.device_id);
        break;
      }
      if (state.retired.has(frame.control_runtime_id)) break;
      if (state.runtimeId !== undefined && state.runtimeId !== frame.control_runtime_id) {
        retireGeneration(state, state.runtimeId);
      }
      state.runtimeId = frame.control_runtime_id;
      state.protocol = { control: frame.control_version, session: frame.session_version, build: frame.host_build };
      next.set(frame.device_id, {
        deviceId: frame.device_id,
        controlRuntimeId: frame.control_runtime_id,
        endpoints: isIncompatibleHost(state.protocol) ? [] : frame.endpoints.map(cloneEndpoint),
      });
      break;
    }
    case "device_offline": {
      if (device === undefined || device.controlRuntimeId !== frame.control_runtime_id) break;
      next.delete(frame.device_id);
      break;
    }
    case "endpoint_upserted": {
      if (device === undefined || device.controlRuntimeId !== frame.control_runtime_id || isIncompatibleHost(state.protocol)) break;
      const endpoints = device.endpoints.slice();
      const index = endpoints.findIndex((endpoint) => endpoint.endpoint_id === frame.endpoint.endpoint_id);
      if (index >= 0) endpoints[index] = cloneEndpoint(frame.endpoint);
      else endpoints.push(cloneEndpoint(frame.endpoint));
      next.set(frame.device_id, { ...device, endpoints });
      break;
    }
    case "endpoint_removed": {
      if (device === undefined || device.controlRuntimeId !== frame.control_runtime_id) break;
      const index = device.endpoints.findIndex(
        (endpoint) => endpoint.endpoint_id === frame.endpoint_id && endpoint.runtime_instance_id === frame.runtime_instance_id,
      );
      if (index < 0) break;
      const endpoints = device.endpoints.slice();
      endpoints.splice(index, 1);
      next.set(frame.device_id, { ...device, endpoints });
      break;
    }
  }

  states.set(frame.device_id, state);
  generationStates.set(next, states);
  return next;
}
