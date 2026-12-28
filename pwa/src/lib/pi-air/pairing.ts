import { CONTROL_VERSION, type PairRequest } from "@pi-air/protocol/control";
import { normalizeDeviceId } from "./encoding";

const PAIR_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{8}$/;

/** Removes display separators and returns the canonical Crockford Base32 code. */
export function normalizePairCode(raw: string): string | undefined {
  const normalized = raw.replace(/[\s-]/g, "").toUpperCase();
  return PAIR_CODE_PATTERN.test(normalized) ? normalized : undefined;
}

/** Builds the control-domain request carried inside a pairing route. */
export function createPairRequest(code: string, requestId: string): PairRequest {
  if (!code || !requestId) throw new Error("Pair request requires code and request id");
  return { type: "pair_request", control_version: CONTROL_VERSION, request_id: requestId, code };
}

export function normalizePairDeviceId(deviceId: string): string {
  return normalizeDeviceId(deviceId);
}
