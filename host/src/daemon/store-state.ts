import * as path from "node:path";
import { z } from "zod";
import { LIMITS } from '@pi-air/protocol/outer';
import { projectModelChoiceSchema, workspaceKindSchema, worktreeRemovalSchema, worktreeSummarySchema, controlErrorCodeSchema } from '@pi-air/protocol/control';
import {
  AirError,
  MAX_OPERATIONS,
  STATE_FORMAT,
  STATE_MAX_BYTES,
  VOLUME_UUID_PATTERN,
  type Operation,
  type Owner,
  type Project,
  type Slot,
  type State,
} from "./store-types.js";

export const strictObject = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

const MAX_PROJECT_NAME_BYTES = 96;
const MAX_PATH_CHARS = 16 * 1024;
const MAX_FILE_IDENTITY_CHARS = 1024;
const controlChars = /[\u0000-\u001f\u007f]/;

const identifierSchema = z.string().uuid().refine((value) => value === value.toLowerCase());
const tokenSchema = z.string().regex(/^[A-Za-z0-9_:-]{1,96}$/);

const projectNameSchema = z
  .string()
  .min(1)
  .refine((value) => Buffer.byteLength(value) <= MAX_PROJECT_NAME_BYTES && !/[\p{Cc}/\\]/u.test(value), "project_name");

const canonicalPathSchema = z
  .string()
  .min(1)
  .max(MAX_PATH_CHARS)
  .refine((value) => path.isAbsolute(value) && path.resolve(value) === value, "canonical_path")
  .refine((value) => !controlChars.test(value), "canonical_path");

const fileIdentitySchema = z
  .string()
  .min(1)
  .max(MAX_FILE_IDENTITY_CHARS)
  .refine((value) => !controlChars.test(value), "file_identity");

const devInoSchema = z.string().regex(/^(?:0|[1-9][0-9]{0,39})$/, "dev_ino");

const persistentIdentitySchema = strictObject({
  volumeUuid: z.string().regex(VOLUME_UUID_PATTERN, "volume_uuid"),
  ino: devInoSchema,
  birthtimeNs: z.string().regex(/^[1-9][0-9]{0,39}$/, "birthtime_ns"),
});

export function canonicalBase64Bytes(value: string): Buffer | undefined {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) return undefined;
  return bytes;
}

export const publicKeySchema = z.string().refine((value) => canonicalBase64Bytes(value)?.length === 32, "public_key");

const slotStateSchema = z.enum([
  "starting",
  "ready",
  "running",
  "stopping",
  "stopped",
  "failed",
  "crashed",
  "unknown",
]);

const ownerSchema = strictObject({
  publicKey: publicKeySchema,
  permissions: z.object({}).strict(),
});

const projectSchema = strictObject({
  project_id: identifierSchema,
  modelDefault: strictObject({ choice: projectModelChoiceSchema, route: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
  name: projectNameSchema,
  cwd: canonicalPathSchema,
  dev: devInoSchema,
  ino: devInoSchema,
  persistentIdentity: persistentIdentitySchema.optional(),
});

const workspaceSchema = strictObject({
  kind: workspaceKindSchema, root: canonicalPathSchema, cwd: canonicalPathSchema, dev: devInoSchema, ino: devInoSchema,
  birthtimeNs: devInoSchema, persistentIdentity: persistentIdentitySchema.optional(),
  worktreeId: z.string().regex(/^[0-9a-f]{64}$/).optional(), removed: z.boolean().optional(),
  branchStatus: z.enum(['preserved', 'deleted', 'not-applicable', 'failed']).optional(), cleanupError: z.boolean().optional(),
});
const lease = { operationId: identifierSchema, workspace: workspaceSchema };
const workspaceLeaseSchema = z.discriminatedUnion('action', [
  strictObject({ ...lease, action: z.literal('remove') }),
  strictObject({ ...lease, action: z.literal('reserve'), sessionId: identifierSchema, sessionDir: canonicalPathSchema }),
  strictObject({ ...lease, action: z.literal('open'), sessionId: identifierSchema, sessionPath: canonicalPathSchema,
    fileIdentity: fileIdentitySchema, birthtimeNs: devInoSchema }),
]);

const slotSchema = strictObject({
  slot_id: identifierSchema,
  project_id: identifierSchema,
  session_id: identifierSchema,
  sourceSessionId: identifierSchema.optional(),
  pinnedAt: z.int().nonnegative().optional(),
  runtime_instance_id: identifierSchema.optional(),
  state: slotStateSchema,
  stopRequested: z.literal(true).optional(),
  lastOwnerId: publicKeySchema.optional(),
  workerGroup: strictObject({ bootId: z.uuid(), pgid: z.int().min(2).max(2_147_483_647), runtimeId: identifierSchema }).optional(),
  workspace: workspaceSchema.optional(),
  workspaceLease: workspaceLeaseSchema.optional(),
  sessionPath: canonicalPathSchema.optional(),
  fileIdentity: fileIdentitySchema.optional(),
  persistentFileIdentity: persistentIdentitySchema.optional(),
});

const operationSchema = strictObject({
  ownerId: publicKeySchema,
  requestId: tokenSchema,
  operation: z.enum(["start_slot", "resume_slot"]),
  params: z.string().max(STATE_MAX_BYTES),
  slotId: identifierSchema,
  status: z.enum(["intent", "started", "failed"]),
  error: z.enum(["shell_init_failed", "shell_init_timeout", "missing_credentials", "runtime_error", "slot_unknown"]).optional(),
});

const stateSchema = strictObject({
  format: z.union([z.literal(1), z.literal(STATE_FORMAT)]),
  deviceId: publicKeySchema,
  aclRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  owners: z.array(ownerSchema).max(LIMITS.maxOwners),
  projects: z.array(projectSchema),
  slots: z.array(slotSchema),
  operations: z.array(z.union([operationSchema, strictObject({
    ownerId: publicKeySchema, requestId: tokenSchema, operation: z.enum(['create_worktree', 'remove_worktree']),
    params: z.string().max(STATE_MAX_BYTES), result: z.union([worktreeSummarySchema, worktreeRemovalSchema]).optional(),
    error: controlErrorCodeSchema.optional(),
  })])),
});

function assertUnique(values: string[], code: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new AirError(code);
    seen.add(value);
  }
}

function checkStateSemantics(state: State, code: string): void {
  assertUnique(
    state.owners.map((owner) => owner.publicKey),
    code,
  );
  assertUnique(
    state.projects.map((project) => project.project_id),
    code,
  );
  assertUnique(
    state.slots.map((slot) => slot.slot_id),
    code,
  );
  assertUnique(
    state.operations.map((operation) => `${operation.ownerId}\u0000${operation.requestId}`),
    code,
  );
}

export function parseState(value: unknown, code: "state_corrupt" | "invalid_state"): State {
  const parsed = stateSchema.safeParse(value);
  if (!parsed.success) throw new AirError(code);
  const state = parsed.data as unknown as State;
  if (state.operations.length > MAX_OPERATIONS) {
    throw new AirError(code === "invalid_state" ? "operations_full" : "state_corrupt");
  }
  checkStateSemantics(state, code);
  return state;
}

export function serializeState(state: State): Buffer {
  let text: string;
  try {
    text = JSON.stringify(state);
  } catch {
    throw new AirError("invalid_state");
  }
  if (typeof text !== "string") throw new AirError("invalid_state");
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > STATE_MAX_BYTES) throw new AirError("state_too_large");
  return bytes;
}

export function parseStateBytes(bytes: Buffer): State {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new AirError("state_corrupt");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AirError("state_corrupt");
  }
  const state = parseState(value, "state_corrupt");
  serializeState(state);
  return state;
}

export function emptyState(deviceId: string): State {
  return {
    format: STATE_FORMAT,
    deviceId,
    aclRevision: 0,
    owners: [],
    projects: [],
    slots: [],
    operations: [],
  };
}

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

export type { Operation, Owner, Project, Slot };
