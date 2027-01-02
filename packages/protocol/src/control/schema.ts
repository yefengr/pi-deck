import { WIRE_VERSIONS } from "../wire-versions.js";
import { SESSION_STATUS_BRANCH_CHARS } from '../session/session-status.js';
import { projectModelChoiceSchema, providerBindingSchema, providerSelectionSchema, providerOperationSchema, providerResultSchema } from "./providers.js";
import { providerQuotaSchema } from "./provider-quota.js";
import {
  completionListFields, completionPageSchema, completionReadFields, notificationBindingOperationSchema,
  notificationBindingSchema, pageActivityFields, pageActivityResultSchema,
} from "./notifications.js";
import { sessionResourceEventFrameSchema, sessionResourceReplyFrameSchema, sessionResourceRequestFrameSchema } from "./session-resource.js";
import { z } from "zod";
import {
  commandDescriptionSchema,
  commandNameSchema,
  eventSequenceSchema,
  idSchema,
  leafIdSchema,
  MAX_ARRAY_ITEMS,
  MAX_WINDOW_DECODE_BYTES,
  MAX_ID_CHARS,
  sequencedTimelineEventSchema,
  thinkingLevelSchema,
  timelineEventFragmentSchema,
  type TimelineEvent,
  wireModelSchema,
} from "../session/schema.js";
import {
  canonicalBase64ByteLength,
  displayNameSchema,
  identitySchema,
  pairingCodeSchema,
  safeIntegerSchema,
  tokenSchema,
  uuidSchema,
} from "../outer/fields.js";
import {
  gitBranchSchema,
  gitObjectIdSchema,
  worktreeCreateSchema,
  worktreeIdSchema,
  worktreeRemovalSchema,
  worktreeSummarySchema,
} from "./worktrees.js";

export const CONTROL_VERSION = WIRE_VERSIONS.control;
/** Host list pages are capped; clients cannot ask for a different page size. */
export const MAX_CONTROL_PAGE_ITEMS = 32;
export const MAX_LAUNCH_COMMANDS = 256;

const MAX_LAUNCH_PROVIDER_CHARS = 128;
const launchTextForbidden = /[\x00-\x1f\x7f-\x9f]/;
const launchAbsolutePath = /(?:^|[\s"'=:(\[{])(?:[\\/]|[a-z]:[\\/])/i;

// 保留 provider/model 身份里的相对斜线；限制按 UTF-16 码元而非 UTF-8 字节计算。
function launchTextSchema(max: number) {
  return z.string().refine(
    (value) => value.length <= max,
    `launch text must be at most ${max} UTF-16 code units`,
  ).refine(
    (value) => !launchTextForbidden.test(value) && !launchAbsolutePath.test(value),
    "launch text must not contain control characters or absolute paths",
  );
}

export const launchWireModelSchema = z.strictObject({
  id: launchTextSchema(MAX_ID_CHARS).min(1),
  name: launchTextSchema(MAX_ID_CHARS),
  provider: launchTextSchema(MAX_LAUNCH_PROVIDER_CHARS).min(1),
  // 只随已请求的模型返回该模型的配置渠道，不传路由表或实际绑定。
  channel: z.strictObject({
    kind: z.enum(['api_key', 'codex']),
    name: providerBindingSchema.shape.channel.unwrap(),
  }).optional(),
  reasoning: wireModelSchema.shape.reasoning,
  context_window: wireModelSchema.shape.context_window,
  vision: wireModelSchema.shape.vision,
  available_thinking_levels: z.array(thinkingLevelSchema).min(1).max(thinkingLevelSchema.options.length)
    .refine((levels) => new Set(levels).size === levels.length, "thinking levels must be unique"),
  thinking_level: thinkingLevelSchema,
}).refine(
  (model) => model.available_thinking_levels.includes(model.thinking_level),
  { path: ["thinking_level"], message: "thinking_level must be available" },
);
export type LaunchWireModel = z.infer<typeof launchWireModelSchema>;

export const launchWireCommandSchema = z.strictObject({
  name: commandNameSchema.refine((name) => !name.includes('\\') && !launchAbsolutePath.test(name),
    "launch command must not contain local paths"),
  source: z.enum(["skill", "prompt"]),
  description: commandDescriptionSchema.optional(),
});
export type LaunchWireCommand = z.infer<typeof launchWireCommandSchema>;

const controlVersionSchema = z.literal(CONTROL_VERSION);
const MAX_QUOTA_MEMBERS = 256;

export const providerQuotaEventSchema = z.strictObject({
  type: z.literal("provider_quota"),
  control_version: controlVersionSchema,
  target_channel_id: tokenSchema,
  subscription_id: uuidSchema,
  project_id: uuidSchema,
  group_id: providerSelectionSchema.shape.groupId,
  sequence: safeIntegerSchema.min(1),
  update: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("reset"),
      ids: z.array(providerQuotaSchema.shape.id).max(MAX_QUOTA_MEMBERS)
        .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, "quota members must be unique"),
    }),
    z.strictObject({ kind: z.literal("item"), entry: providerQuotaSchema, refreshing: z.boolean() }),
    z.strictObject({ kind: z.literal("closed") }),
  ]),
});
export type ProviderQuotaEvent = z.infer<typeof providerQuotaEventSchema>;
export const sessionResourceEventSchema = z.strictObject({
  type: z.literal("session_resource_event"),
  control_version: controlVersionSchema,
  target_channel_id: tokenSchema,
  slot_id: uuidSchema,
  session_id: uuidSchema,
  frame: sessionResourceEventFrameSchema,
}).refine(({ target_channel_id, session_id, frame }) => (
  frame.target_channel_id === target_channel_id && frame.session_id === session_id
), { path: ["frame"], message: "resource event scope must match its envelope" });
export type SessionResourceEvent = z.infer<typeof sessionResourceEventSchema>;
// 同一 Owner 的所有页面共用失效提示；只有发起页已由定向回执触发刷新。
export const sessionPinsChangedSchema = z.strictObject({
  type: z.literal("session_pins_changed"),
  control_version: controlVersionSchema,
  except_channel_id: tokenSchema.optional(),
});
export const completionsChangedSchema = z.strictObject({
  type: z.literal("completions_changed"), control_version: controlVersionSchema, revision: safeIntegerSchema,
});
export const controlEventSchema = z.discriminatedUnion("type", [
  providerQuotaEventSchema, sessionResourceEventSchema, sessionPinsChangedSchema, completionsChangedSchema,
]);
export type ControlEvent = z.infer<typeof controlEventSchema>;

export const slotStateSchema = z.enum([
  "starting",
  "ready",
  "running",
  "stopping",
  "stopped",
  "failed",
  "crashed",
  "unknown",
]);
export type SlotState = z.infer<typeof slotStateSchema>;

export const projectSummarySchema = z.strictObject({
  project_id: uuidSchema,
  name: displayNameSchema,
});
export type ProjectSummary = z.infer<typeof projectSummarySchema>;

const RUNTIME_STATES: readonly SlotState[] = ["starting", "ready", "running", "stopping"];

export const workspaceKindSchema = z.enum(["main", "worktree"]);
export type WorkspaceKind = z.infer<typeof workspaceKindSchema>;

const workspaceSummarySchema = z.strictObject({
  kind: workspaceKindSchema,
  name: displayNameSchema,
  available: z.boolean(),
  worktree_id: worktreeIdSchema.optional(),
  removed: z.boolean().optional(),
  busy: z.boolean().optional(),
  branch_status: worktreeRemovalSchema.shape.branch_status.optional(),
  cleanup_error: z.boolean().optional(),
}).refine((workspace) => !workspace.removed || !workspace.available, "removed worktrees cannot be available")
  .refine((workspace) => workspace.branch_status === undefined || workspace.removed === true,
    "branch status requires a removed worktree");

export const slotSummarySchema = z
  .strictObject({
    slot_id: uuidSchema,
    project_id: uuidSchema,
    session_id: uuidSchema,
    state: slotStateSchema,
    runtime_instance_id: uuidSchema.optional(),
    session_name: displayNameSchema.optional(),
    workspace: workspaceSummarySchema.optional(),
    source_session_id: uuidSchema.optional(),
    created_at: safeIntegerSchema.optional(),
    pinned_at: safeIntegerSchema.optional(),
  })
  .superRefine((slot, ctx) => {
    if (slot.source_session_id === slot.session_id) {
      ctx.addIssue({ code: "custom", path: ["source_session_id"], message: "source and target sessions must differ" });
    }
    if (slot.runtime_instance_id !== undefined && !RUNTIME_STATES.includes(slot.state)) {
      ctx.addIssue({
        code: "custom",
        path: ["runtime_instance_id"],
        message: "runtime_instance_id is only present for online, starting or stopping slots",
      });
    }
  });
export type SlotSummary = z.infer<typeof slotSummarySchema>;

export const operationSchema = z.enum(["start_slot", "resume_slot"]);
export type Operation = z.infer<typeof operationSchema>;

export const operationResultSchema = z.strictObject({
  operation: operationSchema,
  slot: slotSummarySchema,
});
export type OperationResult = z.infer<typeof operationResultSchema>;

export const controlErrorCodeSchema = z.enum([
  "not_found",
  "request_conflict",
  "unauthorized",
  "invalid_cursor",
  "stale",
  "slot_unknown",
  "slot_active",
  "project_unavailable",
  "worktree_dirty",
  "worktree_locked",
  "worktree_unsafe",
  "worktree_setup_required",
  "worktree_setup_failed",
  "worktree_unavailable",
  "worktree_conflict",
  "capacity",
  "runtime_error",
  "missing_credentials",
  "shell_init_failed",
  "shell_init_timeout",
  "notification_storage",
  "notification_unconfigured",
  "shutting_down",
]);
export type ControlErrorCode = z.infer<typeof controlErrorCodeSchema>;

const controlErrorSchema = z.strictObject({ code: controlErrorCodeSchema });

const requestBaseShape = {
  control_version: controlVersionSchema,
  request_id: tokenSchema,
  channel_id: tokenSchema,
} as const;

export const listProjectsRequestSchema = z.strictObject({
  type: z.literal("list_projects"),
  ...requestBaseShape,
  cursor: uuidSchema.optional(),
});
export const listSlotsRequestSchema = z.strictObject({
  type: z.literal("list_slots"),
  ...requestBaseShape,
  cursor: tokenSchema.optional(),
  slot_ids: z.array(uuidSchema).min(1).max(MAX_CONTROL_PAGE_ITEMS)
    .refine((ids) => new Set(ids).size === ids.length, "slot_ids must be unique").optional(),
}).refine((request) => request.cursor === undefined || request.slot_ids === undefined, "cursor and slot_ids cannot be combined");
export const inspectProjectLaunchRequestSchema = z.strictObject({
  type: z.literal("inspect_project_launch"),
  worktree_id: worktreeIdSchema.optional(),
  skip_branch: z.literal(true).optional(),
  provider_selection: providerSelectionSchema.optional(),
  ...requestBaseShape,
  project_id: uuidSchema,
});
export const listProjectModelsRequestSchema = z.strictObject({
  type: z.literal("list_project_models"),
  provider_selection:providerSelectionSchema.optional(),
  ...requestBaseShape,
  project_id: uuidSchema,
  cursor: tokenSchema.optional(),
});
export const listProjectCommandsRequestSchema = z.strictObject({
  type: z.literal("list_project_commands"),
  ...requestBaseShape,
  project_id: uuidSchema,
  cursor: tokenSchema.optional(),
});
export const listWorktreesRequestSchema = z.strictObject({
  type: z.literal("list_worktrees"),
  ...requestBaseShape,
  project_id: uuidSchema,
  cursor: tokenSchema.optional(),
});
export const createWorktreeRequestSchema = z.strictObject({
  type: z.literal("create_worktree"),
  ...requestBaseShape,
  project_id: uuidSchema,
  worktree: worktreeCreateSchema,
});
export const removeWorktreeRequestSchema = z.strictObject({
  type: z.literal("remove_worktree"),
  ...requestBaseShape,
  project_id: uuidSchema,
  worktree_id: worktreeIdSchema,
  head: gitObjectIdSchema,
  branch: gitBranchSchema.optional(),
  confirmed: z.literal(true),
  delete_branch: z.boolean().optional(),
});
export const historyCheckpointSchema = z.strictObject({ event_seq: eventSequenceSchema, event_id: idSchema });
export type HistoryCheckpoint = z.infer<typeof historyCheckpointSchema>;
const historyTarget = { slot_id: uuidSchema, session_id: uuidSchema };
export const setSessionPinRequestSchema = z.strictObject({
  type: z.literal("set_session_pin"),
  ...requestBaseShape,
  ...historyTarget,
  pinned: z.boolean(),
});
export const sessionResourceRequestSchema = z.strictObject({
  type: z.literal("session_resource"),
  ...requestBaseShape,
  ...historyTarget,
  frame: sessionResourceRequestFrameSchema,
}).refine(({ channel_id, session_id, request_id, frame }) => (
  frame.channel_id === channel_id && frame.session_id === session_id && frame.id !== request_id
), { path: ["frame"], message: "resource request must match its scope and have an independent frame id" });
export const readSessionHistoryRequestSchema = z.strictObject({
  type: z.literal("read_session_history"),
  ...requestBaseShape,
  ...historyTarget,
  anchor_seq: eventSequenceSchema.optional(),
  checkpoint: historyCheckpointSchema.optional(),
  cursor: tokenSchema.optional(),
}).refine(({ anchor_seq, cursor }) => anchor_seq === undefined || cursor === undefined, "choose an anchor or a cursor");
export const verifySessionHistoryRequestSchema = z.strictObject({
  type: z.literal("verify_session_history"),
  ...requestBaseShape,
  ...historyTarget,
  checkpoint: historyCheckpointSchema,
  snapshot_id: tokenSchema.optional(),
});
export const startSlotRequestSchema = z.strictObject({
  type: z.literal("start_slot"),
  provider_selection: providerSelectionSchema.optional(),
  model_choice: projectModelChoiceSchema.optional(),
  expected_default: projectModelChoiceSchema.optional(),
  ...requestBaseShape,
  project_id: uuidSchema,
  worktree_id: worktreeIdSchema.optional(),
}).refine(({ model_choice, expected_default, provider_selection }) => {
  if (model_choice && expected_default) return false;
  const choice = model_choice ?? expected_default;
  return !choice || choice.groupId === (provider_selection?.groupId ?? null);
}, "launch must contain one choice matching the selected group");
export type StartModelOptions = Pick<z.infer<typeof startSlotRequestSchema>, 'provider_selection' | 'model_choice' | 'expected_default'>;
export const resumeSlotRequestSchema = z.strictObject({
  type: z.literal("resume_slot"),
  ...requestBaseShape,
  slot_id: uuidSchema,
  session_id: uuidSchema,
});
export const stopSlotRequestSchema = z.strictObject({
  type: z.literal("stop_slot"),
  ...requestBaseShape,
  slot_id: uuidSchema,
  runtime_instance_id: uuidSchema,
});
export const getOperationResultRequestSchema = z.strictObject({
  type: z.literal("get_operation_result"),
  ...requestBaseShape,
  target_request_id: tokenSchema,
});

export const notificationBindingRequestSchema = z.strictObject({
  type: z.literal("notification_binding"), ...requestBaseShape, operation: notificationBindingOperationSchema,
});
export const pageActivityRequestSchema = z.strictObject({
  type: z.literal("page_activity"), ...requestBaseShape, ...pageActivityFields,
}).refine(({ active, pairing_id }) => !active || pairing_id !== undefined, "activity probes cannot become active");
export const completionListRequestSchema = z.strictObject({
  type: z.literal("completion_list"), ...requestBaseShape, ...completionListFields,
}).refine(({ cursor, slot_ids }) => cursor === undefined || slot_ids === undefined, "cursor and slot_ids cannot be combined");
export const completionReadRequestSchema = z.strictObject({
  type: z.literal("completion_read"), ...requestBaseShape, ...completionReadFields,
});

export const controlRequestSchema = z.union([
  notificationBindingRequestSchema,
  pageActivityRequestSchema,
  completionListRequestSchema,
  completionReadRequestSchema,
  z.strictObject({...requestBaseShape,type:z.literal("provider_manage"),project_id:uuidSchema,operation:providerOperationSchema}),
  listProjectsRequestSchema,
  listSlotsRequestSchema,
  setSessionPinRequestSchema,
  inspectProjectLaunchRequestSchema,
  listProjectModelsRequestSchema,
  listProjectCommandsRequestSchema,
  listWorktreesRequestSchema,
  createWorktreeRequestSchema,
  removeWorktreeRequestSchema,
  readSessionHistoryRequestSchema,
  verifySessionHistoryRequestSchema,
  sessionResourceRequestSchema,
  startSlotRequestSchema,
  resumeSlotRequestSchema,
  stopSlotRequestSchema,
  getOperationResultRequestSchema,
]);
export type ControlRequest = z.infer<typeof controlRequestSchema>;
export type ControlRequestType = ControlRequest["type"];

function pageSchema<T extends z.ZodTypeAny>(item: T, cursor: typeof tokenSchema) {
  return z.strictObject({
    items: z.array(item).max(MAX_CONTROL_PAGE_ITEMS),
    next_cursor: cursor.optional(),
  });
}

export const projectPageSchema = pageSchema(projectSummarySchema, uuidSchema);
export const slotPageSchema = pageSchema(slotSummarySchema, tokenSchema);
export type ProjectPage = z.infer<typeof projectPageSchema>;
export type SlotPage = z.infer<typeof slotPageSchema>;

export const worktreePageSchema = pageSchema(worktreeSummarySchema, tokenSchema).extend({
  setup_hook_blob_id: gitObjectIdSchema.optional(),
});
export type WorktreePage = z.infer<typeof worktreePageSchema>;

// 与 Session v2 一样，内存中的 TimelineEvent 允许缺序号，线上事件必须有序号。
const historyEventSchema: z.ZodType<TimelineEvent> = sequencedTimelineEventSchema;
// Control 分片要为片内 Base64 和 Relay 外层 ct 两次编码留出空间。
export const CONTROL_HISTORY_FRAGMENT_BYTES = 32 * 1024;
export const HISTORY_SNAPSHOT_TTL_MS = 60_000;
const historyFragmentSchema = timelineEventFragmentSchema.refine(({ data_base64, index, final }) => {
  const bytes = canonicalBase64ByteLength(data_base64);
  if (!bytes || bytes > CONTROL_HISTORY_FRAGMENT_BYTES || (!final && bytes !== CONTROL_HISTORY_FRAGMENT_BYTES)) return false;
  const total = index * CONTROL_HISTORY_FRAGMENT_BYTES + bytes;
  return final ? total <= MAX_WINDOW_DECODE_BYTES : total < MAX_WINDOW_DECODE_BYTES;
}, "invalid history fragment bytes");
const historySnapshot = { ...historyTarget, snapshot_id: tokenSchema };
export const sessionHistoryVerificationSchema = z.strictObject({
  ...historySnapshot,
  head_seq: eventSequenceSchema,
  valid_for_ms: safeIntegerSchema.min(1).max(HISTORY_SNAPSHOT_TTL_MS),
});
export type SessionHistoryVerification = z.infer<typeof sessionHistoryVerificationSchema>;
export const sessionHistoryPageSchema = z.strictObject({
  ...historySnapshot,
  leaf_id: leafIdSchema,
  head_seq: safeIntegerSchema,
  start_seq: safeIntegerSchema,
  end_seq: safeIntegerSchema,
  checkpoint_match: z.boolean().optional(),
  events: z.array(historyEventSchema).max(MAX_CONTROL_PAGE_ITEMS),
  fragments: z.array(historyFragmentSchema).max(1),
  earlier_cursor: tokenSchema.optional(),
  later_cursor: tokenSchema.optional(),
  fragment_cursor: tokenSchema.optional(),
}).superRefine((page, ctx) => {
  const { start_seq: start, end_seq: end, head_seq: head, events, fragments } = page;
  const fragment = fragments[0];
  const validRange = head === 0 ? start === 0 && end === 0 && !events.length && !fragment
    : start > 0 && start <= end && end <= head && (fragment ? start === end && !events.length : events.length === end - start + 1);
  if (!validRange || Boolean(page.earlier_cursor) !== (start > 1) || Boolean(page.later_cursor) !== (end < head)
      || Boolean(page.fragment_cursor) !== (fragment?.final === false)) {
    ctx.addIssue({ code: "custom", message: "history range, cursors and payload must agree" });
  }
  const ids = new Set<string>();
  for (const [index, event] of events.entries()) {
    if (event.session_id !== page.session_id || event.leaf_id !== page.leaf_id
        || ids.has(event.event_id) || event.event_seq !== start + index) {
      ctx.addIssue({ code: "custom", path: ["events", index], message: "history events must be in scope, unique and contiguous" });
      return;
    }
    ids.add(event.event_id);
  }
});
export type SessionHistoryPage = z.infer<typeof sessionHistoryPageSchema>;

export const projectLaunchSchema = z.strictObject({
  branch: launchTextSchema(SESSION_STATUS_BRANCH_CHARS).min(1).optional(),
  provider_preview: z.strictObject({
    groupName: providerBindingSchema.shape.groupName.unwrap(),
    imageAccount: providerBindingSchema.shape.imageAccount,
  }).optional(),
  project_default: projectModelChoiceSchema.optional(),
  default_unavailable: z.literal(true).optional(),
  provider_selection: providerSelectionSchema.optional(),
  default_model: launchWireModelSchema.optional(),
  thinking_level: thinkingLevelSchema.optional(),
  has_commands: z.boolean(),
});
export const projectModelsPageSchema = z.strictObject({
  provider_selection: providerSelectionSchema.optional(),
  items: z.array(launchWireModelSchema).max(MAX_ARRAY_ITEMS),
  next_cursor: tokenSchema.optional(),
});
export const projectCommandsSchema = z.strictObject({
  commands: z.array(launchWireCommandSchema).max(MAX_LAUNCH_COMMANDS),
  next_cursor: tokenSchema.optional(),
  truncated: z.boolean(),
});

const responseHeadShape = {
  control_version: controlVersionSchema,
  in_reply_to: tokenSchema,
  target_channel_id: tokenSchema,
} as const;

function okResponse<T extends string, R extends z.ZodTypeAny>(type: T, result: R) {
  return z.strictObject({
    type: z.literal(type),
    ...responseHeadShape,
    status: z.literal("ok"),
    result,
  });
}

function errorResponse<T extends string>(type: T) {
  return z.strictObject({
    type: z.literal(type),
    ...responseHeadShape,
    status: z.literal("error"),
    error: controlErrorSchema,
  });
}

export const listProjectsOkResponseSchema = okResponse("list_projects_result", projectPageSchema);
export const listProjectsErrorResponseSchema = errorResponse("list_projects_result");
export const listSlotsOkResponseSchema = okResponse("list_slots_result", slotPageSchema);
export const listSlotsErrorResponseSchema = errorResponse("list_slots_result");
export const setSessionPinOkResponseSchema = okResponse("set_session_pin_result", z.strictObject({
  ...historyTarget,
  pinned_at: safeIntegerSchema.optional(),
}));
export const setSessionPinErrorResponseSchema = errorResponse("set_session_pin_result");
export const inspectProjectLaunchOkResponseSchema = okResponse("inspect_project_launch_result", projectLaunchSchema);
export const inspectProjectLaunchErrorResponseSchema = errorResponse("inspect_project_launch_result");
export const listProjectModelsOkResponseSchema = okResponse("list_project_models_result", projectModelsPageSchema);
export const listProjectModelsErrorResponseSchema = errorResponse("list_project_models_result");
export const listProjectCommandsOkResponseSchema = okResponse("list_project_commands_result", projectCommandsSchema);
export const listProjectCommandsErrorResponseSchema = errorResponse("list_project_commands_result");
export const listWorktreesOkResponseSchema = okResponse("list_worktrees_result", worktreePageSchema);
export const listWorktreesErrorResponseSchema = errorResponse("list_worktrees_result");
export const createWorktreeOkResponseSchema = okResponse("create_worktree_result", worktreeSummarySchema);
export const createWorktreeErrorResponseSchema = errorResponse("create_worktree_result");
export const removeWorktreeOkResponseSchema = okResponse("remove_worktree_result", worktreeRemovalSchema);
export const removeWorktreeErrorResponseSchema = errorResponse("remove_worktree_result");
export const readSessionHistoryOkResponseSchema = okResponse("read_session_history_result", sessionHistoryPageSchema);
export const readSessionHistoryErrorResponseSchema = errorResponse("read_session_history_result");
export const verifySessionHistoryOkResponseSchema = okResponse("verify_session_history_result", sessionHistoryVerificationSchema);
export const verifySessionHistoryErrorResponseSchema = errorResponse("verify_session_history_result");
export const sessionResourceOkResponseSchema = okResponse("session_resource_result", z.strictObject({
  ...historyTarget,
  frame: sessionResourceReplyFrameSchema.optional(),
})).refine(({ target_channel_id, result: { session_id, frame } }) => (
  !frame || (frame.target_channel_id === target_channel_id && (!("session_id" in frame) || frame.session_id === session_id))
), { path: ["result", "frame"], message: "resource reply scope must match its envelope" });
export const sessionResourceErrorResponseSchema = errorResponse("session_resource_result");
export const startSlotOkResponseSchema = okResponse("start_slot_result", operationResultSchema.extend({ operation: z.literal('start_slot') }));
export const startSlotErrorResponseSchema = errorResponse("start_slot_result");
export const resumeSlotOkResponseSchema = okResponse("resume_slot_result", operationResultSchema.extend({ operation: z.literal('resume_slot') }));
export const resumeSlotErrorResponseSchema = errorResponse("resume_slot_result");
export const stopSlotOkResponseSchema = okResponse("stop_slot_result", slotSummarySchema);
export const stopSlotErrorResponseSchema = errorResponse("stop_slot_result");
export const getOperationResultOkResponseSchema = okResponse("get_operation_result_result", operationResultSchema);
export const getOperationResultErrorResponseSchema = errorResponse("get_operation_result_result");

export const notificationBindingOkResponseSchema = okResponse("notification_binding_result", notificationBindingSchema);
export const notificationBindingErrorResponseSchema = errorResponse("notification_binding_result");
export const pageActivityOkResponseSchema = okResponse("page_activity_result", pageActivityResultSchema);
export const pageActivityErrorResponseSchema = errorResponse("page_activity_result");
export const completionListOkResponseSchema = okResponse("completion_list_result", completionPageSchema);
export const completionListErrorResponseSchema = errorResponse("completion_list_result");
export const completionReadOkResponseSchema = okResponse("completion_read_result", completionPageSchema.refine(
  ({ items, next_cursor }) => items.length <= 1 && next_cursor === undefined,
  "a completion read returns at most one record without a cursor",
));
export const completionReadErrorResponseSchema = errorResponse("completion_read_result");

export const controlResponseSchema = z.union([
  notificationBindingOkResponseSchema, notificationBindingErrorResponseSchema,
  pageActivityOkResponseSchema, pageActivityErrorResponseSchema,
  completionListOkResponseSchema, completionListErrorResponseSchema,
  completionReadOkResponseSchema, completionReadErrorResponseSchema,
  okResponse("provider_manage_result",providerResultSchema),errorResponse("provider_manage_result"),
  listProjectsOkResponseSchema,
  listProjectsErrorResponseSchema,
  listSlotsOkResponseSchema,
  listSlotsErrorResponseSchema,
  setSessionPinOkResponseSchema,
  setSessionPinErrorResponseSchema,
  inspectProjectLaunchOkResponseSchema,
  inspectProjectLaunchErrorResponseSchema,
  listProjectModelsOkResponseSchema,
  listProjectModelsErrorResponseSchema,
  listProjectCommandsOkResponseSchema,
  listProjectCommandsErrorResponseSchema,
  listWorktreesOkResponseSchema,
  listWorktreesErrorResponseSchema,
  createWorktreeOkResponseSchema,
  createWorktreeErrorResponseSchema,
  removeWorktreeOkResponseSchema,
  removeWorktreeErrorResponseSchema,
  readSessionHistoryOkResponseSchema,
  readSessionHistoryErrorResponseSchema,
  verifySessionHistoryOkResponseSchema,
  verifySessionHistoryErrorResponseSchema,
  sessionResourceOkResponseSchema,
  sessionResourceErrorResponseSchema,
  startSlotOkResponseSchema,
  startSlotErrorResponseSchema,
  resumeSlotOkResponseSchema,
  resumeSlotErrorResponseSchema,
  stopSlotOkResponseSchema,
  stopSlotErrorResponseSchema,
  getOperationResultOkResponseSchema,
  getOperationResultErrorResponseSchema,
]);
export type ControlResponse = z.infer<typeof controlResponseSchema>;

export const pairRequestSchema = z.strictObject({
  type: z.literal("pair_request"),
  control_version: controlVersionSchema,
  request_id: tokenSchema,
  code: pairingCodeSchema,
});
export type PairRequest = z.infer<typeof pairRequestSchema>;

export const pairOkSchema = z.strictObject({
  type: z.literal("pair_ok"),
  control_version: controlVersionSchema,
  in_reply_to: tokenSchema,
  device_id: identitySchema,
  hostname: displayNameSchema.optional(),
});
export type PairOk = z.infer<typeof pairOkSchema>;

export const pairErrorSchema = z.strictObject({
  type: z.literal("pair_error"),
  control_version: controlVersionSchema,
  in_reply_to: tokenSchema,
  device_id: identitySchema,
  code: z.literal("notification_storage"),
});
export type PairError = z.infer<typeof pairErrorSchema>;
export const pairReplySchema = z.discriminatedUnion("type", [pairOkSchema, pairErrorSchema]);
export type PairReply = z.infer<typeof pairReplySchema>;

/** Pairing offers are host-local; this keeps the epoch value schema in one place. */
export const pairingExpiresAtSchema = safeIntegerSchema;
