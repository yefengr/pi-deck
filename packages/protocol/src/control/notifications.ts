import { z } from "zod";
import { decodeBase64, encodeBase64, encodeUtf8 } from "../encoding.js";
import { identitySchema, safeIntegerSchema, uuidSchema } from "../outer/fields.js";
import { idSchema } from "../session/schema.js";

const MAX_PUSH_ENDPOINT_CHARS = 2048;
const MAX_PAGE_IDLE_MS = 300_000;
const MAX_COMPLETION_PAGE_ITEMS = 32;
export const MAX_NOTIFICATION_PAYLOAD_BYTES = 3072;

function canonicalBase64urlSchema(byteLength: number) {
  return z.string().length(Math.ceil(byteLength * 8 / 6)).regex(/^[A-Za-z0-9_-]+$/).refine((value) => {
    try {
      const bytes = decodeBase64(value, "url");
      return bytes.length === byteLength && encodeBase64(bytes, "url") === value;
    } catch {
      return false;
    }
  }, `value must be ${byteLength} bytes of canonical unpadded base64url`);
}

const pushPublicKeySchema = canonicalBase64urlSchema(65);
const pushEndpointSchema = z.string().max(MAX_PUSH_ENDPOINT_CHARS).refine((value) => {
  // URL 解析会忽略空用户信息、空片段和部分空白，必须检查原串。
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@") || /[\x00-\x20\x7f\s\\#]/.test(value)) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}, "endpoint must be an absolute HTTPS URL without credentials or a fragment");

export const pushSubscriptionDataSchema = z.strictObject({
  endpoint: pushEndpointSchema,
  p256dh: pushPublicKeySchema,
  auth: canonicalBase64urlSchema(16),
});
export type PushSubscriptionData = z.infer<typeof pushSubscriptionDataSchema>;

const bindingMutationFields = {
  pairing_id: uuidSchema,
  expected_version: safeIntegerSchema,
  mutation_id: uuidSchema,
};
export const notificationBindingOperationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("get") }),
  z.strictObject({
    kind: z.literal("put"),
    ...bindingMutationFields,
    key_id: uuidSchema,
    binding_id: uuidSchema,
    subscription: pushSubscriptionDataSchema,
  }),
  z.strictObject({ kind: z.literal("delete"), ...bindingMutationFields }),
]);
export type NotificationBindingOperation = z.infer<typeof notificationBindingOperationSchema>;

export const notificationBindingSchema = z.strictObject({
  pairing_id: uuidSchema,
  version: safeIntegerSchema,
  key_id: uuidSchema,
  public_key: pushPublicKeySchema,
  binding_id: uuidSchema.optional(),
  configured: z.boolean(),
});
export type NotificationBinding = z.infer<typeof notificationBindingSchema>;

export const pageActivityFields = {
  sequence: safeIntegerSchema.min(1),
  active: z.boolean(),
  idle_ms: safeIntegerSchema.max(MAX_PAGE_IDLE_MS),
  pairing_id: uuidSchema.optional(),
};
export const pageActivityResultSchema = z.strictObject({ revision: safeIntegerSchema, pairing_id: uuidSchema });
export type PageActivityResult = z.infer<typeof pageActivityResultSchema>;

const completionIdentity = { project_id: uuidSchema, slot_id: uuidSchema, session_id: uuidSchema };
const completionRecordFields = {
  ...completionIdentity,
  revision: safeIntegerSchema.min(1),
  completed_at: safeIntegerSchema,
  unread: z.boolean(),
  result_id: idSchema,
};
export const completionRecordSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...completionRecordFields,
    kind: z.literal("run"),
    group_id: idSchema,
    status: z.enum(["complete", "interrupted", "error"]),
    empty: z.boolean(),
  }),
  z.strictObject({ ...completionRecordFields, kind: z.literal("fault"), reason: z.enum(["startup", "blocked"]) }),
]);
export type CompletionRecord = z.infer<typeof completionRecordSchema>;

export const completionListFields = {
  cursor: uuidSchema.optional(),
  slot_ids: z.array(uuidSchema).min(1).max(MAX_COMPLETION_PAGE_ITEMS)
    .refine((ids) => new Set(ids).size === ids.length, "slot_ids must be unique").optional(),
};
export const completionReadFields = {
  slot_id: uuidSchema,
  session_id: uuidSchema,
  result_id: idSchema,
  revision: safeIntegerSchema,
};
export const completionPageSchema = z.strictObject({
  revision: safeIntegerSchema,
  items: z.array(completionRecordSchema).max(MAX_COMPLETION_PAGE_ITEMS),
  next_cursor: uuidSchema.optional(),
}).refine(({ items, next_cursor }) => next_cursor === undefined || next_cursor === items.at(-1)?.slot_id,
  { path: ["next_cursor"], message: "cursor must match the last slot" });
export type CompletionPage = z.infer<typeof completionPageSchema>;

export const notificationPayloadSchema = z.strictObject({
  v: z.literal(1),
  device_id: identitySchema,
  ...completionIdentity,
  pairing_id: uuidSchema,
  binding_id: uuidSchema,
  result_id: idSchema,
  title: z.string().min(1).max(240),
  body: z.string().min(1).max(1400),
}).refine((value) => encodeUtf8(JSON.stringify(value)).byteLength <= MAX_NOTIFICATION_PAYLOAD_BYTES,
  `notification payload must fit ${MAX_NOTIFICATION_PAYLOAD_BYTES} UTF-8 bytes`);
export type NotificationPayload = z.infer<typeof notificationPayloadSchema>;
