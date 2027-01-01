import { z } from "zod";
import { hasLoneSurrogate } from "../json-scanner.js";
import { fileErrorCodeSchema, fileSha256Schema } from "../session/files.js";
import { boundedJsonByteLength } from "../session/json-budget.js";
import { channelIdSchema, idSchema } from "../session/schema.js";
import { WIRE_VERSIONS } from "../wire-versions.js";
import { identitySchema, safeIntegerSchema, tokenSchema, uuidSchema } from "./fields.js";
import { FILE_BLOCK_BYTES, FILE_BUSINESS_HEADER_BYTES, FILE_TRANSFER_MAX_BYTES } from "./file-limits.js";
import { controlTargetSchema, sessionTargetSchema, type Direction } from "./schema.js";

const routeShape = {
  type: z.literal("route"),
  device_id: identitySchema,
  route_id: tokenSchema,
  traffic_class: z.literal("bulk"),
};
const uploadRouteShape = {
  ...routeShape,
  op: z.literal("upload"),
  purpose: z.literal("session"),
  target: sessionTargetSchema,
};
const controlRouteShape = {
  ...routeShape,
  purpose: z.literal("control"),
  target: controlTargetSchema,
};
const readRouteShape = { ...controlRouteShape, op: z.literal("read") };
const replyRouteShape = {
  ...controlRouteShape,
  op: z.enum(["data", "read_error"]),
  target_owner_id: identitySchema,
};
const relayToHostShape = { source_owner_id: identitySchema, delivery_id: tokenSchema };

export const fileRouteSchemas = {
  ownerToRelay: z.discriminatedUnion("op", [z.strictObject(uploadRouteShape), z.strictObject(readRouteShape)]),
  relayToHost: z.discriminatedUnion("op", [
    z.strictObject({ ...uploadRouteShape, ...relayToHostShape }),
    z.strictObject({ ...readRouteShape, ...relayToHostShape, return_id: uuidSchema }),
  ]),
  hostToRelay: z.strictObject({ ...replyRouteShape, return_id: uuidSchema }),
  relayToOwner: z.strictObject({ ...replyRouteShape, delivery_id: tokenSchema }),
} as const;

export type FileRoute<D extends Direction> = z.infer<(typeof fileRouteSchemas)[D]>;

type FileOp = FileRoute<Direction>["op"];
const fileIdSchema = idSchema.refine((value) => !hasLoneSurrogate(value), "isolated Unicode surrogate");
const fileChannelIdSchema = channelIdSchema.refine((value) => !hasLoneSurrogate(value), "isolated Unicode surrogate");
const offsetSchema = safeIntegerSchema.max(FILE_TRANSFER_MAX_BYTES - 1)
  .refine((value) => !Object.is(value, -0), "negative zero is not a wire integer");
const lengthSchema = safeIntegerSchema.min(1).max(FILE_BLOCK_BYTES);

function fitsTransfer({ offset, length }: { offset: number; length: number }): boolean {
  return offset + length <= FILE_TRANSFER_MAX_BYTES;
}
const rangeError = { path: ["length"], message: "block exceeds the file transfer limit" };

/** Worker IPC 可复用头部约束；原始块还须独立检查实际长度。 */
export const uploadHeaderSchema = z.strictObject({
  type: z.literal("upload"),
  protocol_version: z.literal(WIRE_VERSIONS.session),
  id: fileIdSchema,
  channel_id: fileChannelIdSchema,
  session_id: fileIdSchema,
  upload_scope: fileIdSchema,
  upload_id: fileIdSchema,
  offset: offsetSchema,
  length: lengthSchema,
}).refine(fitsTransfer, rangeError).refine(
  (header) => boundedJsonByteLength(header, FILE_BUSINESS_HEADER_BYTES) !== null,
  "upload header exceeds the byte budget",
);

const readScopeShape = {
  protocol_version: z.literal(WIRE_VERSIONS.control),
  slot_id: uuidSchema,
  session_id: fileIdSchema,
  transfer_id: fileIdSchema,
  offset: offsetSchema,
};
/** 仅用于定向拒绝，刻意不返回 length、原始数据或可交给 Worker 的业务头。 */
const correlation = { id: fileIdSchema, channel_id: fileChannelIdSchema, session_id: fileIdSchema };
export const rejectionSchemas = {
  read: z.object({ ...correlation, slot_id: uuidSchema, transfer_id: fileIdSchema, offset: offsetSchema }),
  upload: z.object({ ...correlation, upload_scope: fileIdSchema, upload_id: fileIdSchema }),
};

const readReplyShape = {
  ...readScopeShape,
  in_reply_to: fileIdSchema,
  target_channel_id: fileChannelIdSchema,
};
export const fileHeaderSchemas = {
  upload: uploadHeaderSchema,
  read: z.strictObject({
    ...readScopeShape,
    type: z.literal("read"),
    id: fileIdSchema,
    channel_id: fileChannelIdSchema,
    length: lengthSchema,
  }).refine(fitsTransfer, rangeError),
  data: z.strictObject({
    ...readReplyShape,
    type: z.literal("data"),
    length: lengthSchema,
    sha256: fileSha256Schema,
  }).refine(fitsTransfer, rangeError),
  read_error: z.strictObject({
    ...readReplyShape,
    type: z.literal("read_error"),
    code: fileErrorCodeSchema,
  }),
} satisfies Record<FileOp, z.ZodType>;

/** Relay 的业务头保持字节视图；端点才解释、核对内容。 */
export type FileRouteFrame<D extends Direction> = {
  route: FileRoute<D>;
  header: Uint8Array;
  bytes: Uint8Array;
};
export type FileFrame<D extends Direction> = {
  route: FileRoute<D>;
  header: z.infer<(typeof fileHeaderSchemas)[FileRoute<D>["op"]]>;
  bytes: Uint8Array;
};
