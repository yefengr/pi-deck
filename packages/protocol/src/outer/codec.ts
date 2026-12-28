import type { z } from "zod";
import { DIRECTIONS, outerSchemas } from "./schema.js";
import type { Direction, OuterFrame } from "./schema.js";
import { LIMITS, PROTOCOL_VERSION } from "./limits.js";

export const OUTER_ERROR_CODES = {
  invalid: "invalid",
  unsupported: "unsupported",
  version: "version",
  schema: "schema",
  direction: "direction",
  size: "size",
} as const;
export type OuterErrorCode = (typeof OUTER_ERROR_CODES)[keyof typeof OUTER_ERROR_CODES];

export class OuterError extends Error {
  public readonly name = "OuterError";

  constructor(
    public readonly code: OuterErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encodeJson(value: unknown): Uint8Array {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch (error) {
    throw new OuterError("invalid", "frame is not JSON serializable", { cause: error });
  }
  if (text === undefined) throw new OuterError("invalid", "frame is not JSON serializable");
  return textEncoder.encode(text);
}

function issuesMessage(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ");
}

/**
 * Frame types are registered per direction. `hello` is the one type shared by
 * both client directions because the role literal distinguishes them.
 */
const FRAME_TYPE_DIRECTIONS: Readonly<Record<string, readonly Direction[]>> = {
  hello: ["ownerToRelay", "hostToRelay"],
  challenge: ["relayToOwner", "relayToHost"],
  auth: ["ownerToRelay", "hostToRelay"],
  device_snapshot: ["hostToRelay"],
  device_snapshot_ack: ["relayToHost"],
  endpoint_upsert: ["hostToRelay"],
  endpoint_remove: ["hostToRelay"],
  acl_update: ["hostToRelay"],
  acl_ack: ["relayToHost"],
  relay_info: ["relayToOwner"],
  subscribe_devices: ["ownerToRelay"],
  device_state: ["relayToOwner"],
  device_offline: ["relayToOwner"],
  endpoint_upserted: ["relayToOwner"],
  endpoint_removed: ["relayToOwner"],
  pairing_target: ["relayToOwner"],
  resolve_pairing_code: ["ownerToRelay"],
  pairing_offer: ["hostToRelay"],
  route: ["ownerToRelay", "relayToOwner", "hostToRelay", "relayToHost"],
  route_ack: ["relayToOwner", "relayToHost"],
  route_credit: ["ownerToRelay", "hostToRelay"],
};

function isDirection(value: unknown): value is Direction {
  return typeof value === "string" && (DIRECTIONS as readonly string[]).includes(value);
}

function frameByteLimit(direction: Direction, frame: { type: string; purpose?: string }): number {
  if (frame.type !== "route") return LIMITS.envelopeBytes;
  if (frame.purpose === "pairing") return LIMITS.pairingBytes;
  if (frame.purpose === "control") {
    // Up is owner request / relay projection to host; down is host reply / relay projection to owner.
    return direction === "ownerToRelay" || direction === "relayToHost"
      ? LIMITS.controlUpBytes
      : LIMITS.controlDownBytes;
  }
  if (frame.purpose === "session") return LIMITS.sessionBytes;
  return LIMITS.envelopeBytes;
}

/**
 * Parses an already JSON-decoded frame. The relay must use a lossless JSON
 * preprocessor (number tokens, duplicate keys) before calling this function.
 *
 * `bytes`, when supplied, is the actual wire byte length of the frame. JSON
 * allows a different field order, whitespace and legal escapes, so this is not
 * required to equal the canonical re-encoding. Both the actual wire length and
 * the canonical re-encoding must fit the direction budget: the actual length
 * protects the wire, while the canonical length protects frames the relay
 * re-encodes for the next hop. Callers that only have a JS object may omit it.
 */
export function parseOuter<D extends Direction>(
  direction: D,
  value: unknown,
  bytes?: number,
): OuterFrame<D> {
  if (!isDirection(direction)) throw new OuterError("invalid", "unknown outer direction");
  if (!isRecord(value)) throw new OuterError("invalid", "frame must be a JSON object");
  const type = value.type;
  if (typeof type !== "string") throw new OuterError("invalid", "frame must contain a string type");

  const allowed = Object.hasOwn(FRAME_TYPE_DIRECTIONS, type) ? FRAME_TYPE_DIRECTIONS[type] : undefined;
  if (allowed === undefined) throw new OuterError("unsupported", `unsupported frame type: ${type}`);
  if (!allowed.includes(direction)) {
    throw new OuterError("direction", `${type} is not a ${direction} frame`);
  }
  if (type === "hello" && value.protocol_version !== PROTOCOL_VERSION) {
    throw new OuterError("version", `protocol_version must be ${PROTOCOL_VERSION}`);
  }

  const inputBytes = encodeJson(value).byteLength;
  if (inputBytes > LIMITS.sessionBytes) {
    throw new OuterError("size", `frame exceeds ${LIMITS.sessionBytes} encoded bytes`);
  }

  const schema = outerSchemas[direction];
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new OuterError("schema", issuesMessage(result.error), { cause: result.error });
  }
  const frame = result.data as OuterFrame<D>;
  const canonicalBytes = encodeJson(frame).byteLength;

  let wireBytes = canonicalBytes;
  if (bytes !== undefined) {
    if (!Number.isSafeInteger(bytes) || bytes < 1) {
      throw new OuterError("invalid", "bytes must be a positive safe integer");
    }
    wireBytes = Math.max(bytes, canonicalBytes);
  }

  const limit = frameByteLimit(direction, frame as { type: string; purpose?: string });
  if (wireBytes > limit) {
    throw new OuterError("size", `${String(type)} exceeds ${limit} encoded bytes`);
  }
  return frame;
}

/** Encodes a validated frame as canonical JSON. */
export function encodeOuter<D extends Direction>(direction: D, frame: OuterFrame<D>): string {
  const parsed = parseOuter(direction, frame);
  return JSON.stringify(parsed);
}

/** Decodes UTF-8 JSON bytes or text, then applies the same strict validation as parseOuter. */
export function decodeOuter<D extends Direction>(direction: D, raw: string | Uint8Array): OuterFrame<D> {
  let text: string;
  let bytes: number;
  if (typeof raw === "string") {
    bytes = textEncoder.encode(raw).byteLength;
    if (bytes > LIMITS.sessionBytes) {
      throw new OuterError("size", `frame exceeds ${LIMITS.sessionBytes} encoded bytes`);
    }
    text = raw;
  } else if (raw instanceof Uint8Array) {
    bytes = raw.byteLength;
    if (bytes > LIMITS.sessionBytes) {
      throw new OuterError("size", `frame exceeds ${LIMITS.sessionBytes} encoded bytes`);
    }
    try {
      text = textDecoder.decode(raw);
    } catch (error) {
      throw new OuterError("invalid", "frame is not valid UTF-8", { cause: error });
    }
  } else {
    throw new OuterError("invalid", "raw frame must be text or bytes");
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new OuterError("invalid", "frame is not valid JSON", { cause: error });
  }
  return parseOuter(direction, value, bytes);
}
