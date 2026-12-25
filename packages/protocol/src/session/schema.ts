import { z } from "zod";
import { PROTOCOL_VERSION } from "../constants.js";
import { boundedJsonByteLength } from "./json-budget.js";

export { PROTOCOL_VERSION } from "../constants.js";
export const PROTOCOL_VERSION_V2 = PROTOCOL_VERSION;
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const MAX_HISTORY_CHUNK_BYTES = 512 * 1024;
export const MAX_SESSION_HISTORY_CHUNK_BYTES = MAX_HISTORY_CHUNK_BYTES;
export const MAX_WINDOW_BYTES = 32 * 1024 * 1024;
export const MAX_WINDOW_DECODE_BYTES = MAX_WINDOW_BYTES;
export const MAX_FRAGMENT_BYTES = 50 * 1024;
export const MAX_FRAGMENT_DECODE_BYTES = MAX_FRAGMENT_BYTES;
export const MAX_ID_CHARS = 256;
export const MAX_STRING_CHARS = 1024 * 1024;
export const MAX_TEXT_CHARS = MAX_STRING_CHARS;
export const MAX_ARRAY_ITEMS = 4096;
export const TOOL_DETAILS_CAPABILITY = 1;
/** `session_sync.limit` 的上限；旧 Extension 只接受 80，超出时以 `protocol_upgrade_required` 拒绝。 */
export const MAX_SESSION_SYNC_LIMIT = 160;
/** 旧 Extension 接受的 `session_sync.limit` 上限，也是省略 `limit` 时的默认值。 */
export const LEGACY_SESSION_SYNC_LIMIT = 80;
export const MAX_TOOL_SUMMARY_BYTES = 4096;
export const MAX_TOOL_PREVIEW_BYTES = 64 * 1024;
export const MAX_TOOL_PREVIEWS_BYTES = 512 * 1024;
export const MAX_TOOL_PREVIEWS = 8;
export const MAX_TOOL_DETAIL_SUBSCRIPTIONS = 16;
export const TOOL_DETAIL_LEASE_MS = 30_000;
export const TOOL_DETAIL_KEEPALIVE_MS = 10_000;
export const MAX_TOOL_DETAILS_BYTES = 8 * 1024 * 1024;
export const MAX_TOOL_DETAILS_QUEUE_BYTES = 16 * 1024 * 1024;
export const MAX_TOOL_DETAILS_CACHE_BYTES = 16 * 1024 * 1024;
export const MAX_TOOL_DETAILS_CACHE_ENTRIES = 64;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export const strictObject = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

const finiteNumber = z.number().finite();
export const idSchema = z.string().min(1).max(MAX_ID_CHARS);
export const textSchema = z.string().max(MAX_STRING_CHARS);
export const nonEmptyTextSchema = textSchema.min(1);
export const timestampSchema = finiteNumber.nonnegative();
export const positiveIntSchema = z.number().int().nonnegative().finite();
/** Dense history ordinals are positive and exactly representable in JavaScript. */
export const eventSequenceSchema = z.number().int().positive().finite().max(Number.MAX_SAFE_INTEGER);
export const headSequenceSchema = z.number().int().nonnegative().finite().max(Number.MAX_SAFE_INTEGER - 1);
export const protocolVersionSchema = z.literal(PROTOCOL_VERSION);
export const channelIdSchema = idSchema;
export const leafIdSchema = idSchema.nullable();

export const MODEL_LIST_LIMIT = 1024;
export const MAX_COMMANDS = 256;
export const MAX_COMMAND_NAME_CHARS = 128;
export const MAX_COMMAND_DESCRIPTION_CHARS = 1024;
export const MAX_COMPACT_INSTRUCTIONS_CHARS = 4096;
// Wire limits use JavaScript string length (UTF-16 code units).
const commandNameForbidden = /[\/\s\x00-\x1f\x7f-\x9f]/;
const compactInstructionsForbidden = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
export const commandNameSchema = z.string()
  .refine((name) => name.length >= 1 && name.length <= MAX_COMMAND_NAME_CHARS && !commandNameForbidden.test(name), "invalid command name");
export const commandSourceSchema = z.enum(["skill", "prompt", "extension"]);
// 保留说明原文中的 LF、Tab 和合法代理对；不允许改变视觉顺序的控制字符。
const descriptionForbidden = /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Surrogate}\p{Bidi_Control}]/u;
export const commandDescriptionSchema = z.string()
  .refine((text) => text.length <= MAX_COMMAND_DESCRIPTION_CHARS && text.trim().length > 0
    && !descriptionForbidden.test(text), "invalid command description");
export const wireCommandSchema = strictObject({
  name: commandNameSchema, source: commandSourceSchema, description: commandDescriptionSchema.optional(),
});
export type WireCommand = z.infer<typeof wireCommandSchema>;
export const compactInstructionsSchema = z.string()
  .refine((instructions) => instructions.length <= MAX_COMPACT_INSTRUCTIONS_CHARS
    && instructions.trim().length > 0 && !compactInstructionsForbidden.test(instructions), "invalid compact instructions");

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    finiteNumber,
    textSchema,
    z.array(jsonValueSchema).max(MAX_ARRAY_ITEMS),
    z.record(z.string().max(MAX_ID_CHARS), jsonValueSchema),
  ]),
);
export const JsonValueSchema = jsonValueSchema;

const truncatedSchema = z.literal(true);
const textBlockShape = {
  type: z.literal("text"),
  text: textSchema,
  truncated: truncatedSchema.optional(),
};
export const textBlockSchema = strictObject(textBlockShape);

const thinkingBlockShape = {
  type: z.literal("thinking"),
  text: textSchema,
  truncated: truncatedSchema.optional(),
};
export const thinkingBlockSchema = strictObject(thinkingBlockShape);

export const imageMimeSchema = z.string().min(1).max(128).regex(/^[\w.+-]+\/[\w.+-]+$/);
const imageByteLengthSchema = positiveIntSchema.max(MAX_WINDOW_BYTES);
const completeImageSchema = strictObject({
  type: z.literal("image"),
  mime_type: imageMimeSchema,
  data: z.string().min(1).max(MAX_WINDOW_BYTES),
  byte_length: imageByteLengthSchema,
});
const omittedImageSchema = strictObject({
  type: z.literal("image"),
  mime_type: imageMimeSchema,
  byte_length: imageByteLengthSchema,
  omitted: z.literal(true),
});
export const imageBlockSchema = z.union([completeImageSchema, omittedImageSchema]);
export const userBlockSchema = z.union([textBlockSchema, imageBlockSchema]);
export const assistantBlockSchema = z.union([textBlockSchema, thinkingBlockSchema]);

const timelineBaseShape = {
  event_id: idSchema,
  // Legacy IndexedDB records predate dense history ordinals.
  event_seq: eventSequenceSchema.optional(),
  session_id: idSchema,
  leaf_id: leafIdSchema,
  timestamp: timestampSchema,
};
const groupedTimelineBaseShape = {
  ...timelineBaseShape,
  group_id: idSchema,
};

const userEventShape = {
  ...groupedTimelineBaseShape,
  kind: z.literal("user"),
  message_id: idSchema,
  blocks: z.array(userBlockSchema).max(MAX_ARRAY_ITEMS),
  origin: z.enum(["pwa", "extension", "unknown"]),
  sender_ref: idSchema.optional(),
  skill_ref: z.literal(true).optional(),
  delivery: z.enum(["normal", "queued", "unknown"]),
  status: z.literal("committed"),
};
export const timelineUserEventSchema = strictObject(userEventShape).superRefine((event, ctx) => {
  if (event.event_id !== event.message_id) {
    ctx.addIssue({ code: "custom", path: ["message_id"], message: "event_id must equal message_id" });
  }
  if (event.origin === "pwa" && event.sender_ref === undefined) {
    ctx.addIssue({ code: "custom", path: ["sender_ref"], message: "pwa user events require sender_ref" });
  }
  if (event.origin !== "pwa" && event.skill_ref !== undefined) {
    ctx.addIssue({ code: "custom", path: ["skill_ref"], message: "only pwa user events can reference skills" });
  }
  if (event.origin !== "pwa" && event.sender_ref !== undefined) {
    ctx.addIssue({ code: "custom", path: ["sender_ref"], message: "non-pwa user events must not include sender_ref" });
  }
});

const assistantEventShape = {
  ...groupedTimelineBaseShape,
  kind: z.literal("assistant"),
  blocks: z.array(assistantBlockSchema).max(MAX_ARRAY_ITEMS),
  status: z.enum(["complete", "interrupted"]),
};
export const timelineAssistantEventSchema = strictObject(assistantEventShape);

export const toolRefSchema = strictObject({ call_entry_id: idSchema, tool_call_id: idSchema });
export type ToolRef = z.infer<typeof toolRefSchema>;

export const toolSummarySchema = strictObject({
  action: z.enum(["read", "write", "edit", "execute", "search", "other"]),
  command: z.string().max(512).optional(),
  path: z.string().max(512).optional(),
  query: z.string().max(512).optional(),
  offset: positiveIntSchema.optional(),
  limit: positiveIntSchema.optional(),
}).refine((value) => boundedJsonByteLength(value, MAX_TOOL_SUMMARY_BYTES) !== null, "tool summary exceeds byte budget");
export type ToolSummary = z.infer<typeof toolSummarySchema>;

const summaryToolFields = {
  tool_call_id: idSchema,
  tool: idSchema,
  representation: z.literal("summary"),
  summary: toolSummarySchema,
  tool_ref: toolRefSchema,
};
function matchingToolRef(value: { tool_call_id: string; tool_ref: ToolRef }, ctx: z.RefinementCtx): void {
  if (value.tool_call_id !== value.tool_ref.tool_call_id) {
    ctx.addIssue({ code: "custom", path: ["tool_ref", "tool_call_id"], message: "tool reference must match the call" });
  }
}
export const timelineSummaryToolEventSchema = strictObject({
  ...groupedTimelineBaseShape,
  kind: z.literal("tool"),
  ...summaryToolFields,
  worktree_session_id: z.uuid().optional(),
  status: z.enum(["complete", "error", "interrupted"]),
}).superRefine(matchingToolRef).refine((event) => event.worktree_session_id === undefined ||
  (event.tool === "worktree_create" && event.status === "complete" && event.session_id !== event.worktree_session_id),
"worktree link requires a completed create result for another session");

// 详情允许保存的较长字符串；整个文档先过预算门禁，再进入递归 schema。
const toolDetailsJsonSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.null(), z.boolean(), finiteNumber, z.string().max(MAX_TOOL_DETAILS_BYTES),
  z.array(toolDetailsJsonSchema).max(MAX_ARRAY_ITEMS),
  z.record(z.string().max(MAX_ID_CHARS), toolDetailsJsonSchema),
]));
export const toolDetailsContentSchema = z.unknown().superRefine((value, ctx) => {
  if (boundedJsonByteLength(value, MAX_TOOL_DETAILS_BYTES) === null) {
    ctx.addIssue({ code: "custom", message: "tool details exceed JSON budget" });
  }
}).pipe(strictObject({
  tool_ref: toolRefSchema,
  tool: idSchema,
  source: z.enum(["preview", "session"]),
  status: z.enum(["preparing", "running", "complete", "error", "interrupted"]),
  args: toolDetailsJsonSchema,
  result: toolDetailsJsonSchema.optional(),
  error: z.string().max(MAX_TOOL_DETAILS_BYTES).optional(),
  limited: z.boolean(),
}).superRefine((value, ctx) => {
  const active = value.status === "preparing" || value.status === "running";
  if ((value.source === "preview") !== active) ctx.addIssue({ code: "custom", path: ["source"], message: "source must match lifecycle phase" });
  if (value.source === "session" && value.limited) ctx.addIssue({ code: "custom", path: ["limited"], message: "limited content is a preview, not a final result" });
  if (value.source === "session" && value.status === "complete" && value.result === undefined) {
    ctx.addIssue({ code: "custom", path: ["result"], message: "complete details require the saved result" });
  }
}));
export type ToolDetailsContent = z.infer<typeof toolDetailsContentSchema>;

const completeToolEventSchema = strictObject({
  ...groupedTimelineBaseShape,
  kind: z.literal("tool"),
  tool_call_id: idSchema,
  tool: nonEmptyTextSchema,
  args: jsonValueSchema,
  truncated: z.boolean(),
  status: z.literal("complete"),
  result: jsonValueSchema,
  error: z.never().optional(),
});
const errorToolEventSchema = strictObject({
  ...groupedTimelineBaseShape,
  kind: z.literal("tool"),
  tool_call_id: idSchema,
  tool: nonEmptyTextSchema,
  args: jsonValueSchema,
  truncated: z.boolean(),
  status: z.literal("error"),
  result: jsonValueSchema.optional(),
  error: nonEmptyTextSchema,
});
const interruptedToolEventSchema = strictObject({
  ...groupedTimelineBaseShape,
  kind: z.literal("tool"),
  tool_call_id: idSchema,
  tool: nonEmptyTextSchema,
  args: jsonValueSchema,
  truncated: z.boolean(),
  status: z.literal("interrupted"),
  result: z.never().optional(),
  error: z.never().optional(),
});
export const timelineToolEventSchema = z.union([
  timelineSummaryToolEventSchema,
  completeToolEventSchema,
  errorToolEventSchema,
  interruptedToolEventSchema,
]);

const groupedSystemShape = {
  ...timelineBaseShape,
  kind: z.enum(["compaction", "branch_summary", "custom"]),
  group_id: idSchema.optional(),
  payload: jsonValueSchema,
  truncated: z.boolean(),
};
export const timelineSystemEventSchema = strictObject(groupedSystemShape);
// 只接收 Host 筛选后的单行详情；旧 message 可能包含整个响应体，不能作为新字段的别名。
const diagnosticId = idSchema.regex(/^[a-z0-9][a-z0-9._+-]*(?:\/[a-z0-9][a-z0-9._+-]*)*$/i)
  .refine(value => !/^(?:pm-line-|sk-|key-|bearer\b)|^[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]{20,}$/i.test(value));
export const timelineProviderErrorEventSchema = strictObject({
  ...groupedTimelineBaseShape,
  kind: z.literal("provider_error"),
  description: z.string().min(1).max(512).refine(value => value.trim() === value && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)).optional(),
  provider: diagnosticId.optional(),
  model: diagnosticId.optional(),
  retry_count: z.number().int().positive().optional(),
});

/** One Pi run (agent_start → agent_end) has finished; the group it closes is `group_id`. */
export const timelineRunEndEventSchema = strictObject({
  ...groupedTimelineBaseShape,
  kind: z.literal("run_end"),
  status: z.enum(["complete", "interrupted", "error"]),
});

export const timelineEventSchema = z.union([
  timelineUserEventSchema,
  timelineAssistantEventSchema,
  timelineToolEventSchema,
  timelineSystemEventSchema,
  timelineProviderErrorEventSchema,
  timelineRunEndEventSchema,
]);
export const TimelineEventSchema = timelineEventSchema;
export type TimelineEvent = z.infer<typeof timelineEventSchema>;
// 基础事件已校验序号取值。不要与只声明 event_seq 的对象取交集：Zod 会吞掉未知字段错误。
export const sequencedTimelineEventSchema = timelineEventSchema.refine(
  (event): event is TimelineEvent & { event_seq: number } => event.event_seq !== undefined,
  { path: ["event_seq"], message: "wire event requires event_seq" },
);
export type SequencedTimelineEvent = z.infer<typeof sequencedTimelineEventSchema>;
export type TimelineUserEvent = z.infer<typeof timelineUserEventSchema>;
export type TimelineRunEndEvent = z.infer<typeof timelineRunEndEventSchema>;

const partialBaseShape = {
  protocol_version: protocolVersionSchema,
  type: z.literal("timeline_partial"),
  session_id: idSchema,
  leaf_id: leafIdSchema,
  group_id: idSchema,
  partial_id: idSchema,
  status: z.enum(["running", "delta"]),
};
const partialTextShape = { delta: textSchema.optional() };
export const timelinePartialSchema = z.union([
  strictObject({
    ...partialBaseShape,
    kind: z.literal("assistant"),
    blocks: z.array(assistantBlockSchema).max(MAX_ARRAY_ITEMS).optional(),
    ...partialTextShape,
  }),
  strictObject({
    ...partialBaseShape,
    kind: z.literal("thinking"),
    blocks: z.array(thinkingBlockSchema).max(MAX_ARRAY_ITEMS).optional(),
    ...partialTextShape,
  }),
  strictObject({
    ...partialBaseShape,
    ...summaryToolFields,
    target_channel_id: channelIdSchema.optional(),
    status: z.enum(["preparing", "running", "delta"]),
    kind: z.literal("tool"),
  }).superRefine(matchingToolRef),
  strictObject({
    ...partialBaseShape,
    // preparing：模型仍在生成该调用（参数可能不完整），尚未开始执行；只有工具 partial 使用。
    status: z.enum(["preparing", "running", "delta"]),
    kind: z.literal("tool"),
    tool_call_id: idSchema,
    tool: nonEmptyTextSchema,
    args: jsonValueSchema.optional(),
    blocks: z.array(assistantBlockSchema).max(MAX_ARRAY_ITEMS).optional(),
    ...partialTextShape,
  }),
]);
export const TimelinePartialSchema = timelinePartialSchema;
export type TimelinePartial = z.infer<typeof timelinePartialSchema>;

export const base64Schema = z.string()
  .min(4)
  .max(Math.ceil((MAX_FRAGMENT_BYTES * 4) / 3) + 4)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
export const timelineEventFragmentSchema = strictObject({
  event_id: idSchema,
  index: positiveIntSchema,
  data_base64: base64Schema,
  final: z.boolean(),
});
export type TimelineEventFragment = z.infer<typeof timelineEventFragmentSchema>;
export const historyFragmentSchema = timelineEventFragmentSchema;
export const TimelineEventFragmentSchema = timelineEventFragmentSchema;
export const HistoryFragmentSchema = historyFragmentSchema;


export const thinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export type ThinkingLevel = z.infer<typeof thinkingLevelSchema>;
export const thinkingLevelsSchema = z.array(thinkingLevelSchema).max(thinkingLevelSchema.options.length)
  .refine((levels) => levels.length === new Set(levels).size, "Thinking levels must be unique");
export const actionNameSchema = z.enum(["session_compact", "session_name_set", "session_reload", "session_message_withdraw", "model_set", "provider_select", "thinking_set"]);
export const byeReasonSchema = z.enum(["peer_stop", "session_replaced", "shutdown"]);
export const wireImageSchema = strictObject({
  data: z.string().min(1).max(MAX_WINDOW_BYTES),
  mime: imageMimeSchema,
});
export type WireImage = z.infer<typeof wireImageSchema>;
export const MAX_QUEUED_MESSAGES = 24;
export const MAX_QUEUED_BYTES = 512 * 1024;
export const wireModelSchema = strictObject({
  id: idSchema,
  name: textSchema,
  provider: idSchema,
  reasoning: z.boolean(),
  context_window: positiveIntSchema,
  vision: z.boolean(),
});
export type WireModel = z.infer<typeof wireModelSchema>;
export const listedModelSchema = wireModelSchema.extend({ available_thinking_levels: thinkingLevelsSchema });
export const harnessSchema = strictObject({ name: idSchema, version: idSchema });

export const CLIENT_FRAME_TYPES = [
  "session_hello", "user_message", "user_message_status_request", "user_message_observed", "session_sync", "ping", "cancel",
  "session_compact", "session_name_set", "session_reload", "session_message_withdraw", "model_set", "provider_select", "thinking_set", "list_models", "list_commands", "queued_message_set",
  "queued_message_clear", "queued_message_steer", "approve_tool", "extension_info_request",
  "attachment_capabilities_request", "attachment_begin", "attachment_chunk", "attachment_finish", "attachment_status_request", "attachment_cancel", "attachment_discard",
  "file_open", "file_attachment_open", "file_reference_open", "file_read", "file_close",
  "tool_details_open", "tool_details_close", "session_status_subscribe", "retry_subscribe", "retry_cancel",
] as const;
export const SERVER_FRAME_TYPES = [
  "session_ready", "execution_state", "user_message_started", "user_message_status", "timeline_event",
  "timeline_partial", "timeline_event_fragment", "session_history_chunk", "protocol_error", "reset", "pong",
  "cancelled", "action_ok", "action_error", "compaction_activity", "session_name_changed", "session_reloaded", "workspace_switch", "models_list", "commands_list", "queued_message_state", "queued_message_result", "bye",
  "extension_info",
  "attachment_capabilities", "attachment_state", "attachment_error", "attachment_discarded",
  "file_opened", "file_chunk", "file_closed", "file_error",
  "tool_details_chunk", "tool_details_error", "session_status", "retry_state", "retry_cancel_result",
] as const;
export type ClientFrameType = (typeof CLIENT_FRAME_TYPES)[number];
export type ServerFrameType = (typeof SERVER_FRAME_TYPES)[number];
