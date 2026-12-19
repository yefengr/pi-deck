import { encodeBase64, encodeUtf8 } from "../encoding.js";
import { encodeOuter } from "../outer/codec.js";
import { MAX_ROUTE_TOKEN_CHARS } from "../outer/fields.js";
import { LIMITS } from "../outer/limits.js";
import { encodeControlEvent, encodeControlResponse } from "./codec.js";
import type { ControlEvent, ControlResponse } from "./schema.js";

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
    target_owner_id: BUDGET_IDENTITY,
  } as const;
}

function ownerProjectionFitsRelayFrame(route: ReturnType<typeof controlRouteForBudget>): boolean {
  const frame = encodeOuter("relayToOwner", { ...route, delivery_id: BUDGET_ROUTE_TOKEN });
  return encodeUtf8(frame).byteLength < LIMITS.controlDownBytes;
}

/** 为完整 Relay → Owner 投影预留最大合法路由字段，不以明文或 Base64 长度估算。 */
export function controlResponseFitsRelayFrame(response: ControlResponse): boolean {
  try {
    return ownerProjectionFitsRelayFrame(controlRouteForBudget(encodeControlResponse(response)));
  } catch {
    return false;
  }
}

/** 同时校验 Host 上行与包含 delivery_id 的 Relay → Owner 投影。 */
export function controlEventFitsRelayFrame(event: ControlEvent): boolean {
  try {
    const route = controlRouteForBudget(encodeControlEvent(event));
    encodeOuter("hostToRelay", route);
    return ownerProjectionFitsRelayFrame(route);
  } catch {
    return false;
  }
}
