import { encodeBase64, encodeUtf8 } from "../encoding.js";
import { encodeOuter } from "../outer/codec.js";
import { MAX_ROUTE_TOKEN_CHARS } from "../outer/fields.js";
import { LIMITS } from "../outer/limits.js";
import { encodeControlEvent, encodeControlRequest, encodeControlResponse } from "./codec.js";
import type { ControlEvent, ControlRequest, ControlResponse } from "./schema.js";

const BUDGET_IDENTITY = encodeBase64(new Uint8Array(32), "standard");
const BUDGET_RUNTIME_ID = "ffffffff-ffff-4fff-bfff-ffffffffffff";
const BUDGET_ROUTE_TOKEN = "r".repeat(MAX_ROUTE_TOKEN_CHARS);

function controlRouteForBudget(ct: string) {
  return {
    type: "route",
    device_id: BUDGET_IDENTITY,
    purpose: "control",
    target: { kind: "control", control_runtime_id: BUDGET_RUNTIME_ID },
    route_id: BUDGET_ROUTE_TOKEN,
    traffic_class: "control",
    ct,
  } as const;
}

function ownerProjectionFitsRelayFrame(ct: string): boolean {
  const route = { ...controlRouteForBudget(ct), target_owner_id: BUDGET_IDENTITY };
  encodeOuter("hostToRelay", route);
  const frame = encodeOuter("relayToOwner", { ...route, delivery_id: BUDGET_ROUTE_TOKEN });
  return encodeUtf8(frame).byteLength < LIMITS.controlDownBytes;
}

/** 校验完整两跳，给 Relay 添加的 Owner 和 delivery_id 字段留出空间。 */
export function controlRequestFitsRelayFrame(request: ControlRequest): boolean {
  try {
    const route = controlRouteForBudget(encodeControlRequest(request));
    encodeOuter("ownerToRelay", route);
    encodeOuter("relayToHost", { ...route, source_owner_id: BUDGET_IDENTITY, delivery_id: BUDGET_ROUTE_TOKEN });
    return true;
  } catch {
    return false;
  }
}

export function controlResponseFitsRelayFrame(response: ControlResponse): boolean {
  try {
    return ownerProjectionFitsRelayFrame(encodeControlResponse(response));
  } catch {
    return false;
  }
}

export function controlEventFitsRelayFrame(event: ControlEvent): boolean {
  try {
    return ownerProjectionFitsRelayFrame(encodeControlEvent(event));
  } catch {
    return false;
  }
}
