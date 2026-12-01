import { z } from "zod";
import { decodeBase64, encodeBase64, encodeUtf8 } from "../encoding.js";
import { LIMITS } from "./limits.js";

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const LOWERCASE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ROUTE_TOKEN_PATTERN = /^[A-Za-z0-9_:-]{1,96}$/;
const PAIRING_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{8}$/;

export const MAX_DISPLAY_NAME_BYTES = 96;
export const MAX_DISPLAY_NAME_CHARS = MAX_DISPLAY_NAME_BYTES;
export const MAX_ROUTE_TOKEN_CHARS = 96;

/** Canonical standard Base64, or null when any byte or padding bit would re-encode differently. */
export function canonicalBase64Bytes(value: string): Uint8Array | null {
  if (!BASE64_PATTERN.test(value)) return null;
  try {
    const bytes = decodeBase64(value, "standard");
    return encodeBase64(bytes, "standard") === value ? bytes : null;
  } catch {
    return null;
  }
}

export function canonicalBase64ByteLength(value: string): number | null {
  return canonicalBase64Bytes(value)?.byteLength ?? null;
}

function exactBase64Schema(byteLength: number): z.ZodString {
  const chars = 4 * Math.ceil(byteLength / 3);
  return z
    .string()
    .length(chars)
    .regex(BASE64_PATTERN)
    .superRefine((value, ctx) => {
      const bytes = canonicalBase64Bytes(value);
      if (bytes === null) {
        ctx.addIssue({ code: "custom", message: "value must be canonical standard Base64" });
        return;
      }
      if (bytes.byteLength !== byteLength) {
        ctx.addIssue({ code: "custom", message: `decoded value must be ${byteLength} bytes` });
      }
    });
}

/** Authentication identities are canonical standard Base64 Ed25519 public keys. */
export const identitySchema = exactBase64Schema(32);
/** Ed25519 signatures over the relay challenge. */
export const signatureSchema = exactBase64Schema(64);
export const nonceSchema = exactBase64Schema(32);

/** 同一外层也能承载未来的密文；Base64 和内层版本只在目标端校验。 */
export const ctSchema = z.string().min(1).max(LIMITS.sessionBytes);

/** Stable lowercase RFC 4122 identifier assigned by the host or relay. */
export const uuidSchema = z.string().regex(LOWERCASE_UUID_PATTERN);

/** Per-hop routing token: ASCII, 1..96 characters. */
export const tokenSchema = z.string().regex(ROUTE_TOKEN_PATTERN);

/** Human-facing name: no absolute paths and no terminal control characters. */
export const displayNameSchema = z
  .string()
  .min(1)
  .superRefine((value, ctx) => {
    if (encodeUtf8(value).byteLength > MAX_DISPLAY_NAME_BYTES) {
      ctx.addIssue({ code: "custom", message: `name must be at most ${MAX_DISPLAY_NAME_BYTES} UTF-8 bytes` });
    }
    for (const character of value) {
      const code = character.codePointAt(0) ?? 0;
      if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
        ctx.addIssue({ code: "custom", message: "name must not contain control characters" });
        return;
      }
      if (character === "/" || character === "\\") {
        ctx.addIssue({ code: "custom", message: "name must not contain path separators" });
        return;
      }
    }
  });

/** Pairing codes stay in the current human-transcribable alphabet. */
export const pairingCodeSchema = z.string().regex(PAIRING_CODE_PATTERN);

/** Milliseconds since the Unix epoch, exactly representable as a JSON number. */
export const safeIntegerSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const endpointMetadataSchema = z.strictObject({
  name: displayNameSchema,
  started_at: safeIntegerSchema.optional(),
  working: z.boolean().optional(),
});
export type EndpointMetadata = z.infer<typeof endpointMetadataSchema>;

export const endpointSchema = z.strictObject({
  endpoint_id: uuidSchema,
  runtime_instance_id: uuidSchema,
  metadata: endpointMetadataSchema,
});
export type Endpoint = z.infer<typeof endpointSchema>;
