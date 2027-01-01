// Worker 私有 IPC 的唯一编解码入口。
// 双向消息都用严格 schema 校验：未知字段、未知版本或错误类型一律视为协议违规，
// 由监督器按保守路径断开对应子进程。会话正文（ct）不写入任何日志或 stdout。

import type { ChildProcess } from 'node:child_process';
import { displayNameSchema, identitySchema, uploadHeaderSchema, type FileFrame } from '@pi-air/protocol/outer';
import { gitBranchSchema, gitObjectIdSchema, worktreeIdSchema, worktreeSummarySchema } from '@pi-air/protocol/control';
import {
  boundedJsonByteLength, idSchema, leafIdSchema, MAX_TOOL_PREVIEW_BYTES, nonEmptyTextSchema,
  toolDetailsContentSchema, toolRefSchema,
} from '@pi-air/protocol/session';
import type { ManagedWorktreeRequest } from '@yefengr/pi-worktree/managed';
import { z } from 'zod';
import { isNotification, type Notification } from '../notification-text.js';
import { environmentResult, type EnvironmentQuery } from '../environment-ipc.js';

export type TrafficClass = 'normal' | 'bulk';

/** 会话每向 4 MiB；父队列与 Worker 消息共用同一上限。 */
export const SESSION_BYTES = 4 * 1024 * 1024;
/** 每个 traffic class 的在途 + 排队任务数上限。 */
export const SESSION_TASKS = 32;
/** Worker 单帧流式输出上限。 */
export const OUTPUT_BYTES = 1024 * 1024;
/** Worker 主动推送的会话帧上限；与 task 输出独立计量。 */
export const PUSH_BYTES = 1024 * 1024;

const MAX_PATH_CHARS = 4096;
const MAX_CT_CHARS = Math.ceil((SESSION_BYTES * 4) / 3) + 4;
const MAX_OUTPUT_CT_CHARS = Math.ceil((OUTPUT_BYTES * 4) / 3) + 4;
const MAX_PUSH_CT_CHARS = Math.ceil((PUSH_BYTES * 4) / 3) + 4;

const tokenSchema = z.string().min(1).max(96);
const seqSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const sessionPathSchema = z.string().min(1).max(MAX_PATH_CHARS);
const ctSchema = z.string().min(1).max(MAX_CT_CHARS);
const outputCtSchema = z.string().min(1).max(MAX_OUTPUT_CT_CHARS);
const pushCtSchema = z.string().min(1).max(MAX_PUSH_CT_CHARS);

export type UploadHeader = Extract<FileFrame<'relayToHost'>['header'], { type: 'upload' }>;
export type UploadChunk = { header: UploadHeader; bytes: Uint8Array };
const taskFields = { type: z.literal('task'), id: tokenSchema };
export const uploadTaskSchema = z.strictObject({
  ...taskFields,
  ownerId: identitySchema,
  trafficClass: z.literal('bulk'),
  upload: z.strictObject({
    header: uploadHeaderSchema,
    bytes: z.custom<Uint8Array>(value => value instanceof Uint8Array &&
      Object.getPrototypeOf(value) === Uint8Array.prototype && value.buffer instanceof ArrayBuffer),
  }).refine(({ header, bytes }) => bytes.byteLength === header.length),
});
export const parentTaskSchema = z.union([
  z.strictObject({ ...taskFields, ownerId: z.string().length(44), ct: z.string().min(1).max(SESSION_BYTES), trafficClass: z.enum(['normal', 'bulk']) }),
  uploadTaskSchema,
]);
export type ParentTask = z.infer<typeof parentTaskSchema>;

export function ownsUploadBytes(bytes: Uint8Array): boolean {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
}

const planSchema = z.strictObject({
  type: z.literal('plan'),
  sessionPath: sessionPathSchema,
  created: z.strictObject({ sessionId: z.uuid(), milliseconds: seqSchema }).optional(),
});

const readySchema = z.strictObject({
  type: z.literal('ready'),
  sessionId: tokenSchema.optional(),
  sessionPath: sessionPathSchema.optional(),
  sessionName: displayNameSchema.optional(),
});

const sessionNameSchema = z.strictObject({
  type: z.literal('session_name'),
  sessionId: tokenSchema,
  sessionName: displayNameSchema.optional(),
});

const failedSchema = z.strictObject({
  type: z.literal('failed'),
  code: z.enum(['missing_credentials', 'runtime_error', 'shell_init_failed', 'shell_init_timeout']),
});

const resultSchema = z.strictObject({
  type: z.literal('result'),
  id: tokenSchema,
  ct: ctSchema.optional(),
});

const outputSchema = z.strictObject({
  type: z.literal('output'),
  id: tokenSchema,
  seq: seqSchema,
  ct: outputCtSchema,
});

const pushSchema = z.strictObject({
  type: z.literal('push'),
  id: tokenSchema,
  ownerId: identitySchema,
  ct: pushCtSchema,
});

const noticeSchema = z.strictObject({
  type: z.literal('notice'),
  code: z.literal('unsupported_ui'),
});

const workingSchema = z.strictObject({
  type: z.literal('working'),
  value: z.boolean(),
});

const disposedSchema = z.strictObject({ type: z.literal('disposed') });

// token 只在同一子进程的一段连续空闲期内有效；id 区分该期间可撤销的多次锁定。
export const idleLockSchema = z.strictObject({ type: z.literal('idle_lock'), id: z.uuid(), token: z.uuid(), sessionId: z.uuid() });
export const idleReleaseSchema = z.strictObject({ type: z.literal('idle_release'), id: z.uuid() });
export type IdleProof = { token: string; version: string | null };
export function nativeVersion(stat: import('node:fs').BigIntStats): string {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

export const resourceToolSchema = z.strictObject({ groupId: idSchema, ref: toolRefSchema });
export type ResourceTool = z.infer<typeof resourceToolSchema>;
export const resourceSnapshotRequestSchema = z.strictObject({
  type: z.literal('resource_snapshot'), id: z.uuid(), sessionId: z.uuid(), tool: resourceToolSchema.optional(),
});
const livePreview = z.unknown().refine(value => boundedJsonByteLength(value, MAX_TOOL_PREVIEW_BYTES) !== null)
  .pipe(toolDetailsContentSchema.refine(content => content.source === 'preview' && content.limited));
const resourceSnapshotSchema = z.strictObject({
  leafId: leafIdSchema,
  detail: z.union([
    z.strictObject({ content: livePreview }),
    z.strictObject({ code: z.literal('unavailable'), terminal: z.literal(false) }),
  ]).optional(),
});
export type WorkerResourceSnapshot = z.infer<typeof resourceSnapshotSchema>;
export const resourceSnapshotResultSchema = z.strictObject({
  type: z.literal('resource_snapshot_result'), id: z.uuid(), sessionId: z.uuid(), snapshot: resourceSnapshotSchema.optional(),
});

const revokeFields = { ownerId: identitySchema, serial: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) };
export const revokeSchema = z.strictObject({ type: z.literal('revoke'), ...revokeFields });
const revokeAckSchema = z.strictObject({ type: z.literal('revoke_ack'), ...revokeFields });

const admitSchema = z.strictObject({ type: z.literal('admit'), id: tokenSchema });

// detached turn：Worker 在没有在途请求任务时仍要执行一轮，必须先拿到父进程的显式有界授权。
const turnStartSchema = z.strictObject({
  type: z.literal('turn_start'),
  id: tokenSchema,
  ownerId: identitySchema,
});

const turnDoneSchema = z.strictObject({
  type: z.literal('turn_done'),
  id: tokenSchema,
});

const workspaceRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('reserve'), cwd: sessionPathSchema, sessionId: z.string().uuid(), sessionDir: sessionPathSchema }),
  z.strictObject({ action: z.literal('open'), sessionPath: sessionPathSchema }),
  z.strictObject({ action: z.literal('verify'), sessionPath: sessionPathSchema }),
  z.strictObject({ action: z.literal('activate'), sessionPath: sessionPathSchema, sessionId: z.string().uuid(), cwd: sessionPathSchema }),
  z.strictObject({ action: z.literal('remove'), cwd: sessionPathSchema }),
  z.strictObject({ action: z.literal('release') }),
]);
export type WorkspaceRequest = z.infer<typeof workspaceRequest>;

export const delegationSchema = z.strictObject({ provider: idSchema, model: idSchema, thinking: idSchema });
export type Delegation = z.infer<typeof delegationSchema>;
export const worktreeTaskSchema = nonEmptyTextSchema.regex(/\S/);
export const managedWorktreeRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('create'), name: worktreeSummarySchema.shape.name,
    mode: z.enum(['new-branch', 'existing-branch', 'detached']), branch: gitBranchSchema.optional(),
    baseRef: z.union([z.literal('HEAD'), gitBranchSchema]).optional(), task: worktreeTaskSchema.optional(),
    moveFiles: z.array(z.string().min(1).max(1024).refine(path => Buffer.byteLength(path) <= 1024 &&
      !/[\p{Cc}\p{Cf}\p{Cs}\\:]/u.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..'))).min(1).max(32).optional(),
    sessionName: displayNameSchema.optional(), ...delegationSchema.partial().shape, setupHookBlobId: gitObjectIdSchema.optional() })
    .refine(req => !req.moveFiles || (req.task && req.mode === 'new-branch' && (req.baseRef ?? 'HEAD') === 'HEAD')),
  z.strictObject({ action: z.literal('remove'), worktreeId: worktreeIdSchema, confirmed: z.literal(true), deleteBranch: z.boolean().optional() }),
]) satisfies z.ZodType<ManagedWorktreeRequest>;

export const MAX_RETAINED_RESULTS = 128;
const completionCandidate = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('run'), resultId: idSchema, groupId: idSchema,
    status: z.enum(['complete', 'interrupted', 'error']), empty: z.boolean(),
    notification: z.custom<Notification>(isNotification).optional() })
    .refine(run => run.status === 'complete' || run.notification === undefined),
  z.strictObject({ kind: z.literal('fault'), resultId: z.uuid(), reason: z.literal('startup') }),
]);
export const completionBatchSchema = z.strictObject({
  type: z.literal('completion_batch'), sessionId: z.uuid(), seq: seqSchema.positive(),
  batchId: z.uuid(), executionId: z.uuid(), phase: z.enum(['waiting', 'running', 'settling', 'settled', 'invalidated']),
  cancelled: z.boolean(), pending: z.boolean(), candidate: completionCandidate.optional(),
  retainedResultIds: z.array(idSchema).max(MAX_RETAINED_RESULTS).optional(),
}).refine(batch => (batch.phase !== 'settled' || !batch.pending) &&
  (batch.phase === 'invalidated' || batch.retainedResultIds === undefined));
export type CompletionBatch = z.infer<typeof completionBatchSchema>;

const workerMessageSchema = z.union([
  completionBatchSchema,
  z.strictObject({ type: z.literal('idle_state'), sessionId: z.uuid(),
    idle: z.strictObject({ token: z.uuid(), version: z.string().max(160).regex(/^\d+(?::\d+){5}$/).nullable() }).nullable() }),
  z.strictObject({ type: z.literal('idle_locked'), id: z.uuid(), allowed: z.boolean() }),
  z.strictObject({ type: z.literal('worktree_request'), id: z.uuid(), turnId: tokenSchema, sessionId: z.uuid(),
    request: managedWorktreeRequestSchema, model: delegationSchema }),
  z.strictObject({ type: z.literal('worktree_cancel'), id: z.uuid() }),
  z.strictObject({ type: z.literal('worktree_accepted'), id: z.uuid(), accepted: z.boolean() }),
  z.strictObject({ type: z.literal('workspace'), id: tokenSchema, turnId: tokenSchema, operationId: z.string().uuid(),
    previousSessionId: z.string().uuid(), request: workspaceRequest }),
  z.strictObject({ type: z.literal('workspace_fault') }),
  resourceSnapshotResultSchema,
  environmentResult,
  z.strictObject({ type: z.literal('resource_branch_changed'), sessionId: z.uuid() }),
  z.strictObject({ type: z.literal('environment_ready') }),
  planSchema,
  readySchema,
  sessionNameSchema,
  z.strictObject({ type: z.literal('session_created'), sessionId: z.uuid() }),
  failedSchema,
  resultSchema,
  outputSchema,
  pushSchema,
  noticeSchema,
  workingSchema,
  z.strictObject({type:z.literal('provider_state'),groupId:z.uuid().nullable(),modelId:z.string()}),
  disposedSchema,
  admitSchema,
  revokeAckSchema,
  turnStartSchema,
  turnDoneSchema,
]);

export type WorkerMessage = z.infer<typeof workerMessageSchema>;
export type WorkerFailureCode = z.infer<typeof failedSchema>['code'];

/** 严格解析 Worker 入站消息；任何不合法输入返回 null。 */
export function parseWorkerMessage(value: unknown): WorkerMessage | null {
  const parsed = workerMessageSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export type ParentMessage =
  | EnvironmentQuery
  | z.infer<typeof idleLockSchema>
  | z.infer<typeof idleReleaseSchema>
  | z.infer<typeof resourceSnapshotRequestSchema>
  | { type: 'init'; dev: string; ino: string; modelChoice?: import('@pi-air/protocol/control').ProjectModelChoice; providerSelection?: import('@pi-air/protocol/control').ProviderSelection; cwd: string; agentDir: string; sessionId: string; sessionPath?: string; delegation?: Delegation }
  | { type: 'worktree_reply'; id: string; text: string; details?: Record<string, unknown> }
  | { type: 'worktree_prompt'; id: string; ownerId: string; sessionId: string; task: string; sessionName?: string }
  | { type: 'grant'; sessionPath: string }
  | ParentTask
  | z.infer<typeof revokeSchema>
  | { type: 'permit'; id: string; allowed: boolean }
  | { type: 'turn_permit'; id: string; allowed: boolean }
  | { type: 'workspace_grant'; id: string; allowed: boolean; sessionId?: string; cwd?: string; workspaceName?: string; code?: 'unavailable' | 'occupied' | 'denied' }
  | { type: 'output_ack'; id: string; seq: number; accepted: boolean }
  | { type: 'push_ack'; id: string; accepted: boolean }
  | { type: 'stop' };

/**
 * 向 Worker 发送父进程消息。返回 false 表示 IPC 通道已关闭且消息未入队；
 * 回调错误用于观察已入队但发送失败的场景（此时调用方负责归还 credit）。
 */
export function sendToWorker(
  child: ChildProcess,
  message: ParentMessage,
  onError?: () => void,
): boolean {
  if (!child.connected) return false;
  try {
    child.send(message, (error) => {
      if (error !== undefined && error !== null) onError?.();
    });
    return true;
  } catch {
    return false;
  }
}
