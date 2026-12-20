import { z } from "zod";
import { idSchema, strictObject } from "./schema.js";
import {
  ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_MESSAGE_BYTES, attachmentDescriptorSchema,
} from "./attachments.js";

export const SESSION_WITHDRAW_BUSY = "session_withdraw_busy";
export const SESSION_WITHDRAW_QUEUE_NOT_EMPTY = "session_withdraw_queue_not_empty";
export const SESSION_WITHDRAW_INVALID_TARGET = "session_withdraw_invalid_target";
export const SESSION_WITHDRAW_FAILED = "session_withdraw_failed";

const reusableAttachmentsSchema = strictObject({
  upload_scope: idSchema,
  items: z.array(attachmentDescriptorSchema.omit({ preview: true })).min(1).max(ATTACHMENT_MAX_COUNT),
}).superRefine(({ items }, ctx) => {
  if (new Set(items.map((item) => item.attachment_id)).size !== items.length) {
    ctx.addIssue({ code: "custom", path: ["items"], message: "attachment ids must be unique" });
  }
  if (items.reduce((sum, item) => sum + item.byte_length, 0) > ATTACHMENT_MAX_MESSAGE_BYTES) {
    ctx.addIssue({ code: "custom", path: ["items"], message: "attachment total exceeds message budget" });
  }
});

/** 正文复用发起页面已加载的正式安全投影；仅返回当前上传租约内可复用的轻量引用。 */
export const messageWithdrawDraftSchema = strictObject({
  attachments: reusableAttachmentsSchema.optional(),
  attachments_unavailable: z.boolean(),
});
export type MessageWithdrawDraft = z.infer<typeof messageWithdrawDraftSchema>;
