export {
  LIMITS,
  OUTER_ERROR_CODES,
  OuterError,
  PROTOCOL_VERSION,
  canonicalBase64ByteLength,
  canonicalBase64Bytes,
  decodeOuter,
  encodeOuter,
  parseOuter,
} from "@pi-deck/protocol/outer";
export { decodeBase64, encodeBase64 } from "./encoding";
import { decodeOuter, encodeOuter, parseOuter } from "@pi-deck/protocol/outer";
import type { OuterFrame } from "@pi-deck/protocol/outer";

export type OwnerToRelayFrame = OuterFrame<"ownerToRelay">;
export type RelayToOwnerFrame = OuterFrame<"relayToOwner">;

/** Encodes an already validated Owner uplink frame as canonical JSON. */
export function encodeOwnerFrame(frame: OwnerToRelayFrame): string {
  return encodeOuter("ownerToRelay", frame);
}

/** Strictly decodes a full Relay downlink wire frame. */
export function decodeRelayFrame(raw: string | Uint8Array): RelayToOwnerFrame {
  return decodeOuter("relayToOwner", raw);
}

/** Strictly parses an already JSON-decoded Relay downlink frame. */
export function parseRelayFrame(value: unknown): RelayToOwnerFrame {
  return parseOuter("relayToOwner", value);
}
