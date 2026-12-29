import type { z } from "zod";
import { encodeBase64, encodeUtf8 } from "../encoding.js";
import { canonicalBase64Bytes } from "../outer/fields.js";
import { LIMITS } from "../outer/limits.js";
import {
  controlEventSchema,
  controlRequestSchema,
  controlResponseSchema,
  pairOkSchema,
  pairReplySchema,
  pairRequestSchema,
} from "./schema.js";
import type { ControlEvent, ControlRequest, ControlResponse, PairOk, PairReply, PairRequest } from "./schema.js";

export const CONTROL_CODEC_ERROR_CODES = {
  invalid: "invalid",
  schema: "schema",
  size: "size",
} as const;
export type ControlCodecErrorCode =
  (typeof CONTROL_CODEC_ERROR_CODES)[keyof typeof CONTROL_CODEC_ERROR_CODES];

export class ControlCodecError extends Error {
  public readonly name = "ControlCodecError";

  constructor(
    public readonly code: ControlCodecErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

const textDecoder = new TextDecoder("utf-8", { fatal: true });

function issuesMessage(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ");
}

function encodePayload(value: unknown, limit: number): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch (error) {
    throw new ControlCodecError("invalid", "control payload is not JSON serializable", { cause: error });
  }
  if (text === undefined) throw new ControlCodecError("invalid", "control payload is not JSON serializable");
  const bytes = encodeUtf8(text);
  if (bytes.byteLength > limit) {
    throw new ControlCodecError("size", `control payload exceeds ${limit} UTF-8 bytes`);
  }
  return encodeBase64(bytes, "standard");
}

function decodePayload(ct: string, limit: number): unknown {
  const bytes = canonicalBase64Bytes(ct);
  if (bytes === null) {
    throw new ControlCodecError("invalid", "ct must be canonical standard Base64");
  }
  if (bytes.byteLength > limit) {
    throw new ControlCodecError("size", `control payload exceeds ${limit} decoded bytes`);
  }
  let text: string;
  try {
    text = textDecoder.decode(bytes);
  } catch (error) {
    throw new ControlCodecError("invalid", "control payload is not valid UTF-8", { cause: error });
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ControlCodecError("invalid", "control payload is not valid JSON", { cause: error });
  }
}

function decodeWith<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ControlCodecError("schema", issuesMessage(result.error), { cause: result.error });
  }
  return result.data;
}

export function encodeControlRequest(request: ControlRequest): string {
  return encodePayload(decodeWith(controlRequestSchema, request), LIMITS.controlUpBytes);
}

export function decodeControlRequest(ct: string): ControlRequest {
  return decodeWith(controlRequestSchema, decodePayload(ct, LIMITS.controlUpBytes));
}

export function encodeControlResponse(response: ControlResponse): string {
  return encodePayload(decodeWith(controlResponseSchema, response), LIMITS.controlDownBytes);
}

export function decodeControlResponse(ct: string): ControlResponse {
  return decodeWith(controlResponseSchema, decodePayload(ct, LIMITS.controlDownBytes));
}

export function encodeControlEvent(event: ControlEvent): string {
  return encodePayload(decodeWith(controlEventSchema, event), LIMITS.controlDownBytes);
}

export function decodeControlEvent(ct: string): ControlEvent {
  return decodeWith(controlEventSchema, decodePayload(ct, LIMITS.controlDownBytes));
}

export function encodePairRequest(request: PairRequest): string {
  return encodePayload(decodeWith(pairRequestSchema, request), LIMITS.pairingBytes);
}

export function decodePairRequest(ct: string): PairRequest {
  return decodeWith(pairRequestSchema, decodePayload(ct, LIMITS.pairingBytes));
}

export function encodePairOk(ok: PairOk): string {
  return encodePayload(decodeWith(pairOkSchema, ok), LIMITS.pairingBytes);
}

export function decodePairOk(ct: string): PairOk {
  return decodeWith(pairOkSchema, decodePayload(ct, LIMITS.pairingBytes));
}

export function encodePairReply(reply: PairReply): string {
  return encodePayload(decodeWith(pairReplySchema, reply), LIMITS.pairingBytes);
}

export function decodePairReply(ct: string): PairReply {
  return decodeWith(pairReplySchema, decodePayload(ct, LIMITS.pairingBytes));
}
