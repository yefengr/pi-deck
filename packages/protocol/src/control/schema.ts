import { z } from "zod";
import {
  displayNameSchema,
  identitySchema,
  pairingCodeSchema,
  safeIntegerSchema,
  tokenSchema,
  uuidSchema,
} from "../outer/fields.js";

export const CONTROL_VERSION = 1 as const;
/** Host list pages are capped; clients cannot ask for a different page size. */
export const MAX_CONTROL_PAGE_ITEMS = 32;

const controlVersionSchema = z.literal(CONTROL_VERSION);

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

export const slotSummarySchema = z
  .strictObject({
    slot_id: uuidSchema,
    project_id: uuidSchema,
    session_id: uuidSchema,
    state: slotStateSchema,
    runtime_instance_id: uuidSchema.optional(),
  })
  .superRefine((slot, ctx) => {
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
  "capacity",
  "runtime_error",
  "missing_credentials",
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
  cursor: uuidSchema.optional(),
});
export const startSlotRequestSchema = z.strictObject({
  type: z.literal("start_slot"),
  ...requestBaseShape,
  project_id: uuidSchema,
});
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

export const controlRequestSchema = z.union([
  listProjectsRequestSchema,
  listSlotsRequestSchema,
  startSlotRequestSchema,
  resumeSlotRequestSchema,
  stopSlotRequestSchema,
  getOperationResultRequestSchema,
]);
export type ControlRequest = z.infer<typeof controlRequestSchema>;
export type ControlRequestType = ControlRequest["type"];

function pageSchema<T extends z.ZodTypeAny>(item: T) {
  return z.strictObject({
    items: z.array(item).max(MAX_CONTROL_PAGE_ITEMS),
    next_cursor: uuidSchema.optional(),
  });
}

export const projectPageSchema = pageSchema(projectSummarySchema);
export const slotPageSchema = pageSchema(slotSummarySchema);
export type ProjectPage = z.infer<typeof projectPageSchema>;
export type SlotPage = z.infer<typeof slotPageSchema>;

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
export const startSlotOkResponseSchema = okResponse("start_slot_result", operationResultSchema.extend({ operation: z.literal('start_slot') }));
export const startSlotErrorResponseSchema = errorResponse("start_slot_result");
export const resumeSlotOkResponseSchema = okResponse("resume_slot_result", operationResultSchema.extend({ operation: z.literal('resume_slot') }));
export const resumeSlotErrorResponseSchema = errorResponse("resume_slot_result");
export const stopSlotOkResponseSchema = okResponse("stop_slot_result", slotSummarySchema);
export const stopSlotErrorResponseSchema = errorResponse("stop_slot_result");
export const getOperationResultOkResponseSchema = okResponse("get_operation_result_result", operationResultSchema);
export const getOperationResultErrorResponseSchema = errorResponse("get_operation_result_result");

export const controlResponseSchema = z.union([
  listProjectsOkResponseSchema,
  listProjectsErrorResponseSchema,
  listSlotsOkResponseSchema,
  listSlotsErrorResponseSchema,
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

/** Pairing offers are host-local; this keeps the epoch value schema in one place. */
export const pairingExpiresAtSchema = safeIntegerSchema;
