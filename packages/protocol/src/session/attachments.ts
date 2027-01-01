import { z } from "zod";
import { canonicalBase64ByteLength } from "./base64.js";
import {
  idSchema,
  imageMimeSchema,
  strictObject,
  textSchema,
} from "./schema.js";

/** Hard per-file upload ceiling; also the maximum decoded original size. */
export const ATTACHMENT_MAX_FILE_BYTES = 200 * 1024 * 1024;
/** Hard per-message ceiling across every descriptor in one metadata record. */
export const ATTACHMENT_MAX_MESSAGE_BYTES = 400 * 1024 * 1024;
export const ATTACHMENT_MAX_COUNT = 20;
export { FILE_BLOCK_BYTES as ATTACHMENT_CHUNK_BYTES } from "../outer/file-limits.js";
export const ATTACHMENT_MAX_IN_FLIGHT = 4;
export const ATTACHMENT_PREVIEW_MAX_BYTES = 32 * 1024;
export const ATTACHMENT_PREVIEW_MAX_DIMENSION = 320;

/** custom_type used by the display-only attachment metadata custom event payload. */
export const ATTACHMENT_METADATA_TYPE = "pi-air:attachments-v1" as const;
/** custom_type used by the branch-anchored metadata/message binding custom event payload. */
export const ATTACHMENT_MESSAGE_TYPE = "pi-air:attachment-message-v1" as const;

const MAX_PREVIEW_CHARS = 4 * Math.ceil(ATTACHMENT_PREVIEW_MAX_BYTES / 3);

/** Display-only file name; never used to derive a path. Rejects NUL and control characters. */
export const attachmentFileNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\p{Cc}]+$/u);

export const attachmentSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/** 0 is a valid original size (empty files still upload). */
export const attachmentByteLengthSchema = z
  .number()
  .int()
  .nonnegative()
  .finite()
  .max(ATTACHMENT_MAX_FILE_BYTES);

export const attachmentPreviewSchema = strictObject({
  mime_type: z.literal("image/jpeg"),
  duration_ms: z.int().positive().optional(),
  data: z.string().min(4).max(MAX_PREVIEW_CHARS),
  byte_length: z.number().int().min(1).finite().max(ATTACHMENT_PREVIEW_MAX_BYTES),
  width: z.number().int().min(1).finite().max(ATTACHMENT_PREVIEW_MAX_DIMENSION),
  height: z.number().int().min(1).finite().max(ATTACHMENT_PREVIEW_MAX_DIMENSION),
}).superRefine((preview, ctx) => {
  if (preview.data.length > MAX_PREVIEW_CHARS) return;
  const length = canonicalBase64ByteLength(preview.data);
  if (length === null || length < 1 || length > ATTACHMENT_PREVIEW_MAX_BYTES) {
    ctx.addIssue({ code: "custom", path: ["data"], message: "expected canonical Base64 within the preview byte limit" });
    return;
  }
  if (length !== preview.byte_length) {
    ctx.addIssue({
      code: "custom",
      path: ["byte_length"],
      message: "byte_length must equal the decoded preview byte length",
    });
  }
});
export type AttachmentPreview = z.infer<typeof attachmentPreviewSchema>;

export const attachmentDescriptorSchema = strictObject({
  attachment_id: idSchema,
  file_name: attachmentFileNameSchema,
  mime_type: imageMimeSchema,
  byte_length: attachmentByteLengthSchema,
  sha256: attachmentSha256Schema,
  preview: attachmentPreviewSchema.optional(),
});
export type AttachmentDescriptor = z.infer<typeof attachmentDescriptorSchema>;

export const attachmentIdsSchema = z
  .array(idSchema)
  .min(1)
  .max(ATTACHMENT_MAX_COUNT)
  .superRefine((ids, ctx) => {
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: "custom", message: "attachment ids must be unique" });
    }
  });

/** Display metadata carried in a `custom` timeline payload; never enters model input. */
export const attachmentMetadataSchema = strictObject({
  version: z.literal(1),
  client_request_id: idSchema,
  sender_ref: idSchema,
  text: textSchema,
  attachments: z
    .array(attachmentDescriptorSchema)
    .min(1)
    .max(ATTACHMENT_MAX_COUNT),
}).superRefine((metadata, ctx) => {
  const ids = metadata.attachments.map((attachment) => attachment.attachment_id);
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({ code: "custom", path: ["attachments"], message: "attachment ids must be unique" });
  }
  const totalBytes = metadata.attachments.reduce((sum, attachment) => sum + attachment.byte_length, 0);
  if (totalBytes > ATTACHMENT_MAX_MESSAGE_BYTES) {
    ctx.addIssue({
      code: "custom",
      path: ["attachments"],
      message: `attachment total must not exceed ${ATTACHMENT_MAX_MESSAGE_BYTES} bytes`,
    });
  }
});
export type AttachmentMetadata = z.infer<typeof attachmentMetadataSchema>;

/** Binds a metadata record to the committed message id so branches keep their attachment ancestor. */
export const attachmentMessageBindingSchema = strictObject({
  version: z.literal(1),
  client_request_id: idSchema,
  sender_ref: idSchema,
  message_id: idSchema,
});
export type AttachmentMessageBinding = z.infer<typeof attachmentMessageBindingSchema>;
