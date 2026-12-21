import {providerSelectionSchema,providerBindingSchema} from "../control/providers.js";
import { z } from "zod";
import { displayNameSchema } from "../outer/fields.js";
import {
  actionNameSchema,
  byeReasonSchema,
  channelIdSchema,
  compactInstructionsSchema,
  leafIdSchema,
  headSequenceSchema,
  idSchema,
  MAX_ARRAY_ITEMS,
  MAX_COMMANDS,
  MAX_FRAGMENT_BYTES,
  MAX_TOOL_DETAILS_BYTES,
  LEGACY_SESSION_SYNC_LIMIT,
  MAX_SESSION_SYNC_LIMIT,
  TOOL_DETAILS_CAPABILITY,
  positiveIntSchema,
  toolRefSchema,
  imageMimeSchema,
  protocolVersionSchema,
  eventSequenceSchema,
  sequencedTimelineEventSchema,
  timelineEventFragmentSchema,
  timelinePartialSchema,
  thinkingLevelSchema,
  MAX_QUEUED_MESSAGES,
  timestampSchema,
  userBlockSchema,
  wireCommandSchema,
  wireImageSchema,
  wireModelSchema,
  CLIENT_FRAME_TYPES,
  SERVER_FRAME_TYPES,
  strictObject,
  textSchema,
} from "./schema.js";
import {
  ATTACHMENT_CHUNK_BYTES,
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_IN_FLIGHT,
  ATTACHMENT_MAX_MESSAGE_BYTES,
  attachmentByteLengthSchema,
  attachmentChunkDataSchema,
  attachmentDescriptorSchema,
  attachmentFileNameSchema,
  attachmentIdsSchema,
  attachmentPreviewSchema,
  attachmentSha256Schema,
} from "./attachments.js";
import {
  FILE_MAX_BYTES,
  canonicalBase64ByteLength,
  fileByteLengthSchema,
  fileChunkDataSchema,
  fileErrorCodeSchema,
  fileFileNameSchema,
  fileMimeSchema,
  fileOffsetSchema,
  filePreviewSchema,
  fileReferenceSchema,
  fileSha256Schema,
} from "./files.js";
import type { TimelineEvent, TimelinePartial } from "./schema.js";
import { sessionStatusSchema } from "./session-status.js";
import { messageWithdrawDraftSchema } from "./message-withdraw.js";

const wireTimelineEventSchema: z.ZodType<TimelineEvent> = sequencedTimelineEventSchema;
const protocol = { protocol_version: protocolVersionSchema };
const channelRequest = { ...protocol, channel_id: channelIdSchema, session_id: idSchema, leaf_id: leafIdSchema };
const directResponse = { ...protocol, target_channel_id: channelIdSchema };
const ownerBroadcast = { ...protocol, session_id: idSchema, leaf_id: leafIdSchema };
const attachmentUploadRequest = { ...protocol, channel_id: channelIdSchema, session_id: idSchema, upload_scope: idSchema };
const attachmentUploadResponse = { ...directResponse, in_reply_to: idSchema, session_id: idSchema, upload_scope: idSchema };
// Published-file reads are scoped to channel/session only: they never carry leaf or upload_scope.
const fileChannelRequest = { ...protocol, channel_id: channelIdSchema, session_id: idSchema };
const fileResponse = { ...directResponse, in_reply_to: idSchema, session_id: idSchema };
const safeOffsetSchema = z.number().int().nonnegative().finite().max(Number.MAX_SAFE_INTEGER);

export const MODEL_THINKING_LEVELS_CAPABILITY = 1;
const modelThinkingLevelsCapability = { model_thinking_levels: z.literal(MODEL_THINKING_LEVELS_CAPABILITY).optional() };
const availableThinkingLevels = { available_thinking_levels: z.array(thinkingLevelSchema).max(thinkingLevelSchema.options.length)
  .refine((levels) => levels.length === new Set(levels).size, "Thinking levels must be unique").optional() };

export const sessionHelloFrameSchema = strictObject({ ...protocol, type: z.literal("session_hello"), id: idSchema, channel_id: channelIdSchema, tool_details: z.literal(TOOL_DETAILS_CAPABILITY).optional() });
export const extensionInfoRequestFrameSchema = strictObject({ ...protocol, type: z.literal("extension_info_request"), id: idSchema, ...channelRequest });
export const sessionStatusSubscribeFrameSchema = strictObject({ ...channelRequest, type: z.literal("session_status_subscribe"), id: idSchema });
export const retrySubscribeFrameSchema = strictObject({ ...channelRequest, type: z.literal("retry_subscribe"), id: idSchema });
export const retryCancelFrameSchema = strictObject({ ...channelRequest, type: z.literal("retry_cancel"), id: idSchema, subscription_id: idSchema, retry_id: idSchema });
export const userMessageFrameSchema = strictObject({ ...protocol, type: z.literal("user_message"), id: idSchema, ...channelRequest, client_request_id: idSchema, text: textSchema, images: z.array(wireImageSchema).max(1).optional(), attachment_ids: attachmentIdsSchema.optional(), streaming_behavior: z.literal("steer").optional(), group_id: idSchema.optional() }).superRefine((frame, ctx) => {
  if ((frame.streaming_behavior === "steer") !== (frame.group_id !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["group_id"], message: "steering requires the observed group" });
  }
  if (frame.images !== undefined && frame.attachment_ids !== undefined) {
    ctx.addIssue({ code: "custom", path: ["attachment_ids"], message: "attachment_ids and images are mutually exclusive" });
  }
});
export const userMessageStatusRequestFrameSchema = strictObject({ ...protocol, type: z.literal("user_message_status_request"), id: idSchema, ...channelRequest, client_request_id: idSchema });
export const userMessageObservedFrameSchema = strictObject({ ...protocol, type: z.literal("user_message_observed"), id: idSchema, ...channelRequest, client_request_id: idSchema, message_id: idSchema, status: z.literal("committed") });
export const sessionSyncFrameSchema = strictObject({ ...protocol, type: z.literal("session_sync"), id: idSchema, ...channelRequest, before: eventSequenceSchema.nullable(), limit: z.number().int().min(1).finite().max(MAX_SESSION_SYNC_LIMIT).default(LEGACY_SESSION_SYNC_LIMIT) });
export const pingFrameSchema = strictObject({ ...protocol, type: z.literal("ping"), id: idSchema, ...channelRequest, ...modelThinkingLevelsCapability });
export const cancelFrameSchema = strictObject({ ...protocol, type: z.literal("cancel"), id: idSchema, ...channelRequest, group_id: idSchema.optional() });
export const sessionCompactFrameSchema = strictObject({ ...protocol, type: z.literal("session_compact"), id: idSchema, ...channelRequest, instructions: compactInstructionsSchema.optional() });
export const sessionNameSetFrameSchema = strictObject({ ...channelRequest, type: z.literal("session_name_set"), id: idSchema,
  session_name: displayNameSchema.refine((name) => name.trim().length > 0, "session name must not be blank") });
export const sessionReloadFrameSchema = strictObject({ ...channelRequest, type: z.literal("session_reload"), id: idSchema });
export const sessionMessageWithdrawFrameSchema = strictObject({ ...channelRequest, type: z.literal("session_message_withdraw"), id: idSchema, message_id: idSchema });
export const SESSION_RELOAD_BUSY = "session_reload_busy";
export const SESSION_RELOAD_FAILED = "session_reload_failed";
export const modelSetFrameSchema = strictObject({ ...protocol, type: z.literal("model_set"), id: idSchema, ...channelRequest, provider: idSchema, model_id: idSchema, ...modelThinkingLevelsCapability });
export const thinkingSetFrameSchema = strictObject({ ...protocol, type: z.literal("thinking_set"), id: idSchema, ...channelRequest, level: thinkingLevelSchema });
export const listModelsFrameSchema = strictObject({ ...protocol, type: z.literal("list_models"), id: idSchema, ...channelRequest, ...modelThinkingLevelsCapability });
export const listCommandsFrameSchema = strictObject({ ...channelRequest, type: z.literal("list_commands"), id: idSchema });
export const queuedMessageSetFrameSchema = strictObject({ ...protocol, type: z.literal("queued_message_set"), id: idSchema, ...channelRequest, text: textSchema, images: z.array(wireImageSchema).max(1).optional() });
export const queuedMessageClearFrameSchema = strictObject({ ...protocol, type: z.literal("queued_message_clear"), id: idSchema, ...channelRequest, target_id: idSchema });
export const queuedMessageSteerFrameSchema = strictObject({ ...protocol, type: z.literal("queued_message_steer"), id: idSchema, ...channelRequest, target_id: idSchema, group_id: idSchema });
export const approveToolFrameSchema = strictObject({ ...protocol, type: z.literal("approve_tool"), id: idSchema, ...channelRequest, tool_call_id: idSchema, decision: z.enum(["allow", "deny"]) });

export const attachmentCapabilitiesRequestFrameSchema = strictObject({ ...protocol, type: z.literal("attachment_capabilities_request"), id: idSchema, ...channelRequest });
export const attachmentBeginFrameSchema = strictObject({ ...protocol, type: z.literal("attachment_begin"), id: idSchema, ...attachmentUploadRequest, upload_id: idSchema, file_name: attachmentFileNameSchema, mime_type: imageMimeSchema, byte_length: attachmentByteLengthSchema, sha256: attachmentSha256Schema, preview: attachmentPreviewSchema.optional() });
export const attachmentChunkFrameSchema = strictObject({ ...protocol, type: z.literal("attachment_chunk"), id: idSchema, ...attachmentUploadRequest, upload_id: idSchema, offset: safeOffsetSchema, data_base64: attachmentChunkDataSchema });
export const attachmentFinishFrameSchema = strictObject({ ...protocol, type: z.literal("attachment_finish"), id: idSchema, ...attachmentUploadRequest, upload_id: idSchema });
export const attachmentStatusRequestFrameSchema = strictObject({ ...protocol, type: z.literal("attachment_status_request"), id: idSchema, ...attachmentUploadRequest, upload_id: idSchema });
export const attachmentCancelFrameSchema = strictObject({ ...protocol, type: z.literal("attachment_cancel"), id: idSchema, ...attachmentUploadRequest, upload_id: idSchema });

export const attachmentDiscardFrameSchema = strictObject({ ...protocol, type: z.literal("attachment_discard"), id: idSchema, ...attachmentUploadRequest, attachment_id: idSchema });

export const fileOpenFrameSchema = strictObject({ ...fileChannelRequest, type: z.literal("file_open"), id: idSchema, publication_id: idSchema });
/** Opens a sent attachment original; the id is only a lookup key, never a path component. */
export const fileAttachmentOpenFrameSchema = strictObject({ ...fileChannelRequest, type: z.literal("file_attachment_open"), id: idSchema, attachment_id: idSchema });
export const fileReferenceOpenFrameSchema = strictObject({ ...fileChannelRequest, type: z.literal("file_reference_open"), id: idSchema, reference: fileReferenceSchema });
export const fileReadFrameSchema = strictObject({ ...fileChannelRequest, type: z.literal("file_read"), id: idSchema, transfer_id: idSchema, offset: fileOffsetSchema });
export const fileCloseFrameSchema = strictObject({ ...fileChannelRequest, type: z.literal("file_close"), id: idSchema, transfer_id: idSchema });

const executionState = { group_id: idSchema.optional(), background_active: z.boolean() };
export const executionStateFrameSchema = strictObject({ ...ownerBroadcast, type: z.literal("execution_state"), ...executionState });
export const sessionReadyFrameSchema = strictObject({ ...directResponse, type: z.literal("session_ready"), in_reply_to: idSchema, session_id: idSchema, leaf_id: leafIdSchema, head_seq: headSequenceSchema, self_sender_ref: idSchema, ...executionState, background_active: executionState.background_active.optional(), tool_details: z.literal(TOOL_DETAILS_CAPABILITY).optional(), session_name: displayNameSchema.optional() });
export const sessionNameChangedFrameSchema = strictObject({ ...ownerBroadcast, type: z.literal("session_name_changed"), session_name: displayNameSchema.optional() });
export const sessionReloadedFrameSchema = strictObject({ ...ownerBroadcast, type: z.literal("session_reloaded") });

// session_id 始终指向来源；续跑结果不得把已完成的切换改报为失败。
const workspaceSwitch = {
  ...ownerBroadcast, type: z.literal("workspace_switch"), operation_id: idSchema,
  workspace_name: displayNameSchema, created: z.boolean(),
};
export const workspaceSwitchFrameSchema = z.discriminatedUnion("status", [
  strictObject({ ...workspaceSwitch, status: z.literal("started") }),
  strictObject({ ...workspaceSwitch, status: z.literal("failed"),
    code: z.enum(["busy", "unavailable", "occupied", "denied", "source_unsaved", "cancelled", "fork_failed", "switch_failed", "fork_retained"]) }),
  strictObject({ ...workspaceSwitch, status: z.literal("completed"), target_session_id: idSchema,
    continuation: z.enum(["started", "failed"]).optional() }),
]).refine((frame) => frame.status !== "completed" || frame.target_session_id !== frame.session_id);
export type WorkspaceSwitchFrame = z.infer<typeof workspaceSwitchFrameSchema>;
export const extensionInfoFrameSchema = strictObject({ ...directResponse, type: z.literal("extension_info"), in_reply_to: idSchema, version: idSchema });

const startedMessageSchema = strictObject({ id: idSchema, group_id: idSchema, blocks: z.array(userBlockSchema).max(MAX_ARRAY_ITEMS), origin: z.enum(["pwa", "extension", "unknown"]), sender_ref: idSchema.optional(), delivery: z.enum(["normal", "queued", "unknown"]) }).superRefine((message, ctx) => {
  if (message.origin === "pwa" && message.sender_ref === undefined) ctx.addIssue({ code: "custom", path: ["sender_ref"], message: "pwa user messages require sender_ref" });
  if (message.origin !== "pwa" && message.sender_ref !== undefined) ctx.addIssue({ code: "custom", path: ["sender_ref"], message: "non-pwa user messages must not include sender_ref" });
});
export const userMessageStartedFrameSchema = strictObject({ ...directResponse, type: z.literal("user_message_started"), in_reply_to: idSchema, session_id: idSchema, leaf_id: leafIdSchema, message: startedMessageSchema });

const userMessageStatusBase = { ...directResponse, type: z.literal("user_message_status"), in_reply_to: idSchema, session_id: idSchema, leaf_id: leafIdSchema, client_request_id: idSchema };
export const userMessageStatusFrameSchema = z.union([
  strictObject({ ...userMessageStatusBase, status: z.literal("received") }),
  strictObject({ ...userMessageStatusBase, status: z.literal("accepted"), message_id: idSchema.optional(), group_id: idSchema.optional() }),
  strictObject({ ...userMessageStatusBase, status: z.literal("committed"), message_id: idSchema, group_id: idSchema.optional() }),
  strictObject({ ...userMessageStatusBase, status: z.literal("handled") }),
  strictObject({ ...userMessageStatusBase, status: z.literal("unknown_delivery") }),
  strictObject({ ...userMessageStatusBase, status: z.literal("rejected"), code: z.enum(["queue_full", "invalid_target", "unavailable"]), retryable: z.boolean() }),
  strictObject({ ...userMessageStatusBase, status: z.literal("cancelled") }),
  strictObject({ ...userMessageStatusBase, status: z.literal("not_found") }),
]);

export const timelineEventFrameSchema = strictObject({ ...ownerBroadcast, type: z.literal("timeline_event"), target_channel_id: channelIdSchema.optional(), event: wireTimelineEventSchema });
export const timelinePartialFrameSchema = timelinePartialSchema;
export const timelineEventFragmentFrameSchema = strictObject({ ...ownerBroadcast, type: z.literal("timeline_event_fragment"), event_id: idSchema, index: z.number().int().nonnegative().finite(), data_base64: timelineEventFragmentSchema.shape.data_base64, final: z.boolean() });

const historyChunkBase = { ...directResponse, type: z.literal("session_history_chunk"), in_reply_to: idSchema, session_id: idSchema, leaf_id: leafIdSchema, chunk_index: z.number().int().nonnegative().finite(), events: z.array(wireTimelineEventSchema).max(MAX_ARRAY_ITEMS), fragments: z.array(timelineEventFragmentSchema).max(MAX_ARRAY_ITEMS) };
const historyChunkTail = { final_chunk: z.literal(false), next_before: z.never().optional(), eos: z.never().optional() };
const historyChunkEos = { final_chunk: z.literal(true), eos: z.literal(true), next_before: z.never().optional() };
const historyChunkNext = { final_chunk: z.literal(true), eos: z.literal(false), next_before: eventSequenceSchema };
function validateHistoryChunk(value: { events: Array<{ event_id: string }>; fragments: Array<{ event_id: string }> }, ctx: z.RefinementCtx): void {
  const eventIds = new Set(value.events.map((event) => event.event_id));
  const fragmentIds = new Set(value.fragments.map((fragment) => fragment.event_id));
  for (const eventId of eventIds) if (fragmentIds.has(eventId)) ctx.addIssue({ code: "custom", path: ["fragments"], message: "an event cannot be both complete and fragmented" });
  if (fragmentIds.size !== value.fragments.length) ctx.addIssue({ code: "custom", path: ["fragments"], message: "fragment event ids must be unique per chunk" });
}
export const sessionHistoryChunkFrameSchema = z.union([
  strictObject({ ...historyChunkBase, ...historyChunkTail }),
  strictObject({ ...historyChunkBase, ...historyChunkEos }),
  strictObject({ ...historyChunkBase, ...historyChunkNext }),
]).superRefine(validateHistoryChunk);

const protocolErrorBase = { ...protocol, type: z.literal("protocol_error"), message: textSchema.min(1) };
const protocolErrorFields = { ...protocolErrorBase, in_reply_to: idSchema.optional(), code: z.enum(["protocol_upgrade_required", "invalid_message", "unsupported_type", "invalid_channel", "invalid_leaf", "invalid_cursor", "reset_required", "too_large", "internal_error"]) };
export const protocolErrorFrameSchema = z.union([
  strictObject({ ...protocolErrorFields, target_channel_id: channelIdSchema }),
  strictObject(protocolErrorFields),
]);
export const resetFrameSchema = strictObject({ ...directResponse, type: z.literal("reset"), session_id: idSchema, leaf_id: leafIdSchema, reason: z.enum(["branch_changed", "session_replaced", "conflict", "invalid_cursor"]) });
export const pongFrameSchema = strictObject({ ...directResponse, type: z.literal("pong"), in_reply_to: idSchema, ...modelThinkingLevelsCapability });
export const cancelledFrameSchema = strictObject({ ...directResponse, type: z.literal("cancelled"), in_reply_to: idSchema });
const actionOkBase = { ...directResponse, type: z.literal("action_ok"), in_reply_to: idSchema };
const messageWithdrawOkBase = { ...actionOkBase, action: z.literal("session_message_withdraw"), session_id: idSchema, message_id: idSchema };
export const sessionMessageWithdrawOkFrameSchema = z.discriminatedUnion("phase", [
  strictObject({ ...messageWithdrawOkBase, phase: z.literal("accepted") }),
  strictObject({ ...messageWithdrawOkBase, phase: z.literal("cancelled") }),
  strictObject({ ...messageWithdrawOkBase, phase: z.literal("completed"), draft: messageWithdrawDraftSchema }),
]);
export const actionOkFrameSchema = z.discriminatedUnion("action", [
  strictObject({...actionOkBase, action:z.literal("provider_select"),provider_binding:providerBindingSchema}),
  strictObject({ ...actionOkBase, action: z.literal("model_set"), provider_binding:providerBindingSchema.optional(), model: wireModelSchema, thinking_level: thinkingLevelSchema, ...availableThinkingLevels }),
  strictObject({ ...actionOkBase, action: z.literal("thinking_set"), thinking_level: thinkingLevelSchema }),
  strictObject({ ...actionOkBase, action: z.literal("session_compact"), phase: z.enum(["accepted", "completed", "cancelled"]) }),
  strictObject({ ...actionOkBase, action: z.literal("session_name_set"), session_id: idSchema, session_name: displayNameSchema }),
  strictObject({ ...actionOkBase, action: z.literal("session_reload"), session_id: idSchema, phase: z.enum(["accepted", "completed"]) }),
  sessionMessageWithdrawOkFrameSchema,
]);
const retryResponse = { ...directResponse, session_id: idSchema, subscription_id: idSchema };
const retryState = { ...retryResponse, type: z.literal("retry_state"), revision: safeOffsetSchema };
// 与 Node 和浏览器支持的单次延时上限一致。
export const MAX_RETRY_WAIT_MS = 2_147_483_647;
const retryCount = safeOffsetSchema.min(1);
export const retryStateFrameSchema = z.discriminatedUnion("status", [
  strictObject({ ...retryState, status: z.literal("idle") }),
  strictObject({ ...retryState, status: z.literal("waiting"), retry_id: idSchema, attempt: retryCount,
    max_attempts: retryCount, remaining_ms: retryCount.max(MAX_RETRY_WAIT_MS), can_cancel: z.boolean() })
    .refine((frame) => frame.attempt <= frame.max_attempts, { path: ["attempt"], message: "Attempt exceeds retry budget" }),
]);
export const retryCancelResultFrameSchema = strictObject({ ...retryResponse, type: z.literal("retry_cancel_result"), in_reply_to: idSchema,
  retry_id: idSchema, result: z.enum(["accepted", "not_waiting", "forbidden"]) });
export const compactionActivityFrameSchema = strictObject({ ...ownerBroadcast, type: z.literal("compaction_activity"), status: z.enum(["running", "completed", "failed", "cancelled"]), reason: z.enum(["manual", "threshold", "overflow"]) });
export const actionErrorFrameSchema = strictObject({ ...directResponse, type: z.literal("action_error"), in_reply_to: idSchema, action: actionNameSchema, error: textSchema.min(1) });
export const modelsListFrameSchema = strictObject({ ...directResponse, type: z.literal("models_list"), in_reply_to: idSchema, models: z.array(wireModelSchema).max(MAX_ARRAY_ITEMS), current: wireModelSchema.optional(), provider_binding:providerBindingSchema.optional(), thinking_level: thinkingLevelSchema, ...availableThinkingLevels });
export const commandsListFrameSchema = strictObject({ ...directResponse, type: z.literal("commands_list"), in_reply_to: idSchema, commands: z.array(wireCommandSchema).max(MAX_COMMANDS), truncated: z.boolean() });
export const queuedMessageItemSchema = strictObject({
  id: idSchema, sender_ref: idSchema, client_request_id: idSchema.optional(), created_at: timestampSchema,
  text: textSchema, more: z.literal(true).optional(), attachment_count: positiveIntSchema.max(ATTACHMENT_MAX_COUNT),
  editable: z.boolean(), insertable: z.boolean(),
}).refine(item => !item.insertable || !item.attachment_count);
export const queuedMessageStateFrameSchema = strictObject({
  ...ownerBroadcast, type: z.literal("queued_message_state"), snapshot_id: idSchema.regex(/^[1-9]\d*$/).refine(id => Number.isSafeInteger(Number(id))),
  chunk_index: positiveIntSchema, final: z.boolean(), items: z.array(queuedMessageItemSchema).max(MAX_QUEUED_MESSAGES),
});
const queueResult = { ...ownerBroadcast, ...directResponse, type: z.literal("queued_message_result"), in_reply_to: idSchema, target_id: idSchema };
export const queuedMessageResultFrameSchema = z.union([
  strictObject({ ...queueResult, status: z.literal("cancelled"), attachments: messageWithdrawDraftSchema.shape.attachments }),
  strictObject({ ...queueResult, status: z.enum(["accepted", "not_applied", "unknown_delivery"]) }),
]);
export const byeFrameSchema = strictObject({ ...ownerBroadcast, type: z.literal("bye"), reason: byeReasonSchema });

export const attachmentCapabilitiesFrameSchema = strictObject({ ...attachmentUploadResponse, type: z.literal("attachment_capabilities"), max_file_bytes: z.literal(ATTACHMENT_MAX_FILE_BYTES), max_message_bytes: z.literal(ATTACHMENT_MAX_MESSAGE_BYTES), max_attachments: z.literal(ATTACHMENT_MAX_COUNT), chunk_bytes: z.literal(ATTACHMENT_CHUNK_BYTES), max_in_flight: z.literal(ATTACHMENT_MAX_IN_FLIGHT) });

const attachmentStateBase = { ...attachmentUploadResponse, type: z.literal("attachment_state"), upload_id: idSchema, received_bytes: z.number().int().nonnegative().finite().max(ATTACHMENT_MAX_FILE_BYTES) };
export const attachmentStateFrameSchema = z.union([
  strictObject({ ...attachmentStateBase, status: z.literal("receiving") }),
  strictObject({ ...attachmentStateBase, status: z.literal("cancelled") }),
  strictObject({ ...attachmentStateBase, status: z.literal("complete"), attachment: attachmentDescriptorSchema }).superRefine((state, ctx) => {
    if (state.received_bytes !== state.attachment.byte_length) {
      ctx.addIssue({ code: "custom", path: ["received_bytes"], message: "received_bytes must equal attachment.byte_length" });
    }
  }),
]);

export const attachmentErrorCodeSchema = z.enum(["invalid_scope", "not_found", "invalid_upload", "too_large", "busy", "no_space", "io_error", "integrity_mismatch", "offset_mismatch", "cancelled"]);
export const attachmentDiscardedFrameSchema = strictObject({ ...attachmentUploadResponse, type: z.literal("attachment_discarded"), attachment_id: idSchema, status: z.enum(["cancelled", "retained"]) });
export const attachmentErrorFrameSchema = strictObject({ ...attachmentUploadResponse, type: z.literal("attachment_error"), upload_id: idSchema.optional(), attachment_id: idSchema.optional(), code: attachmentErrorCodeSchema, retryable: z.boolean() }).superRefine((frame, ctx) => {
  if (frame.upload_id !== undefined && frame.attachment_id !== undefined) {
    ctx.addIssue({ code: "custom", path: ["attachment_id"], message: "upload_id and attachment_id are mutually exclusive" });
  }
});

const fileOpenedFields = {
  ...fileResponse,
  type: z.literal("file_opened"),
  transfer_id: idSchema,
  file_name: fileFileNameSchema,
  mime_type: fileMimeSchema,
  byte_length: fileByteLengthSchema,
  preview: filePreviewSchema,
};
/** Exactly one source echoes the open request. */
export const fileOpenedFrameSchema = z.union([
  strictObject({ ...fileOpenedFields, publication_id: idSchema }),
  strictObject({ ...fileOpenedFields, attachment_id: idSchema }),
  strictObject({ ...fileOpenedFields, reference: fileReferenceSchema, file_version: z.string().regex(/^[0-9a-f]{64}$/) }),
]);

const fileChunkFields = {
  ...fileResponse,
  type: z.literal("file_chunk"),
  transfer_id: idSchema,
  offset: fileOffsetSchema,
};
/** Final chunks carry the transfer digest; only a zero-length file has an empty final chunk. */
export const fileChunkFrameSchema = z.union([
  strictObject({ ...fileChunkFields, data_base64: fileChunkDataSchema, final: z.literal(false) }),
  strictObject({ ...fileChunkFields, data_base64: fileChunkDataSchema, final: z.literal(true), total_bytes: fileByteLengthSchema, sha256: fileSha256Schema }),
]).superRefine((frame, ctx) => {
  const decoded = canonicalBase64ByteLength(frame.data_base64);
  if (decoded === null) {
    ctx.addIssue({ code: "custom", path: ["data_base64"], message: "data_base64 must be canonical Base64" });
    return;
  }
  if (frame.final) {
    if (decoded === 0 && (frame.offset !== 0 || frame.total_bytes !== 0)) {
      ctx.addIssue({ code: "custom", path: ["data_base64"], message: "empty final chunk requires offset 0 and total_bytes 0" });
    }
    if (frame.offset + decoded !== frame.total_bytes) {
      ctx.addIssue({ code: "custom", path: ["total_bytes"], message: "final chunk must end at total_bytes" });
    }
  } else if (decoded < 1) {
    ctx.addIssue({ code: "custom", path: ["data_base64"], message: "non-final chunk data must be at least 1 byte" });
  }
  if (frame.offset + decoded > FILE_MAX_BYTES) {
    ctx.addIssue({ code: "custom", path: ["offset"], message: `chunk must not exceed ${FILE_MAX_BYTES} bytes` });
  }
});

export const fileClosedFrameSchema = strictObject({ ...fileResponse, type: z.literal("file_closed"), transfer_id: idSchema });
export const fileErrorFrameSchema = strictObject({ ...fileResponse, type: z.literal("file_error"), transfer_id: idSchema.optional(), code: fileErrorCodeSchema });

export const toolDetailsOpenFrameSchema = strictObject({ ...channelRequest, type: z.literal("tool_details_open"), id: idSchema, group_id: idSchema, tool_ref: toolRefSchema });
export const toolDetailsCloseFrameSchema = strictObject({ ...channelRequest, type: z.literal("tool_details_close"), id: idSchema, subscription_id: idSchema });
const toolDetailsResponse = { ...directResponse, in_reply_to: idSchema, session_id: idSchema, leaf_id: leafIdSchema, group_id: idSchema, tool_ref: toolRefSchema, revision: positiveIntSchema.min(1) };
const toolDetailsChunk = { ...toolDetailsResponse, type: z.literal("tool_details_chunk"), index: positiveIntSchema, data_base64: timelineEventFragmentSchema.shape.data_base64 };
export const toolDetailsChunkFrameSchema = z.union([
  strictObject({ ...toolDetailsChunk, final: z.literal(false) }),
  strictObject({ ...toolDetailsChunk, final: z.literal(true), total_bytes: positiveIntSchema.min(1).max(MAX_TOOL_DETAILS_BYTES), sha256: fileSha256Schema }),
]).superRefine((frame, ctx) => {
  const length = canonicalBase64ByteLength(frame.data_base64);
  if (length === null || length > MAX_FRAGMENT_BYTES) {
    ctx.addIssue({ code: "custom", path: ["data_base64"], message: "invalid tool details fragment" });
  }
});
export const toolDetailsErrorFrameSchema = strictObject({ ...toolDetailsResponse, type: z.literal("tool_details_error"), code: z.enum(["not_found", "unavailable", "too_large", "busy", "cancelled"]), terminal: z.boolean(), retryable: z.boolean() });

export const sessionStatusFrameSchema = strictObject({
  ...directResponse, type: z.literal("session_status"), session_id: idSchema, leaf_id: leafIdSchema,
  subscription_id: idSchema, in_reply_to: idSchema.optional(), status: sessionStatusSchema,
}).refine((frame) => frame.in_reply_to === undefined || frame.in_reply_to === frame.subscription_id, { path: ["in_reply_to"], message: "must match subscription_id" });

export const clientFrameSchema = z.union([sessionHelloFrameSchema, extensionInfoRequestFrameSchema, userMessageFrameSchema, userMessageStatusRequestFrameSchema, userMessageObservedFrameSchema, sessionSyncFrameSchema, pingFrameSchema, cancelFrameSchema, sessionCompactFrameSchema, sessionNameSetFrameSchema, sessionReloadFrameSchema, sessionMessageWithdrawFrameSchema, modelSetFrameSchema, strictObject({...protocol,type:z.literal("provider_select"),id:idSchema,...channelRequest,provider_selection:providerSelectionSchema}), thinkingSetFrameSchema, listModelsFrameSchema, listCommandsFrameSchema, queuedMessageSetFrameSchema, queuedMessageClearFrameSchema, queuedMessageSteerFrameSchema, approveToolFrameSchema, attachmentCapabilitiesRequestFrameSchema, attachmentBeginFrameSchema, attachmentChunkFrameSchema, attachmentFinishFrameSchema, attachmentStatusRequestFrameSchema, attachmentCancelFrameSchema, attachmentDiscardFrameSchema, fileOpenFrameSchema, fileAttachmentOpenFrameSchema, fileReferenceOpenFrameSchema, fileReadFrameSchema, fileCloseFrameSchema, toolDetailsOpenFrameSchema, toolDetailsCloseFrameSchema, sessionStatusSubscribeFrameSchema, retrySubscribeFrameSchema, retryCancelFrameSchema]);
export const serverFrameSchema = z.union([sessionReadyFrameSchema, executionStateFrameSchema, sessionNameChangedFrameSchema, sessionReloadedFrameSchema, workspaceSwitchFrameSchema, extensionInfoFrameSchema, userMessageStartedFrameSchema, userMessageStatusFrameSchema, timelineEventFrameSchema, timelinePartialFrameSchema, timelineEventFragmentFrameSchema, sessionHistoryChunkFrameSchema, protocolErrorFrameSchema, resetFrameSchema, pongFrameSchema, cancelledFrameSchema, actionOkFrameSchema, actionErrorFrameSchema, compactionActivityFrameSchema, modelsListFrameSchema, commandsListFrameSchema, queuedMessageStateFrameSchema, queuedMessageResultFrameSchema, byeFrameSchema, attachmentCapabilitiesFrameSchema, attachmentStateFrameSchema, attachmentErrorFrameSchema, attachmentDiscardedFrameSchema, fileOpenedFrameSchema, fileChunkFrameSchema, fileClosedFrameSchema, fileErrorFrameSchema, toolDetailsChunkFrameSchema, toolDetailsErrorFrameSchema, sessionStatusFrameSchema, retryStateFrameSchema, retryCancelResultFrameSchema]);

export const ClientFrameSchema = clientFrameSchema;
export const ServerFrameSchema = serverFrameSchema;
export const SessionHistoryChunkSchema = sessionHistoryChunkFrameSchema;
export type ClientFrame = z.input<typeof clientFrameSchema>;
export type ServerFrame = z.infer<typeof serverFrameSchema>;
export type DirectClientFrame = Exclude<ClientFrame, { type: "ping" }>;
export type OwnerBroadcastServerFrame = Extract<ServerFrame, { type: "timeline_event" | "timeline_partial" | "timeline_event_fragment" | "queued_message_state" | "compaction_activity" | "execution_state" | "session_name_changed" | "session_reloaded" | "workspace_switch" | "bye" }>;
export const clientFrameTypes = new Set<string>(CLIENT_FRAME_TYPES);
export const serverFrameTypes = new Set<string>(SERVER_FRAME_TYPES);
export const ClientFrameTypes = clientFrameTypes;
export const ServerFrameTypes = serverFrameTypes;
export type { TimelineEvent, TimelinePartial };
