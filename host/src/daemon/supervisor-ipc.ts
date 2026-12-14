// Worker 私有 IPC 的唯一编解码入口。
// 双向消息都用严格 schema 校验：未知字段、未知版本或错误类型一律视为协议违规，
// 由监督器按保守路径断开对应子进程。会话正文（ct）不写入任何日志或 stdout。

import type { ChildProcess } from 'node:child_process';
import { displayNameSchema, identitySchema } from '@pi-deck/protocol/outer';
import { gitBranchSchema, gitObjectIdSchema, worktreeIdSchema, worktreeSummarySchema } from '@pi-deck/protocol/control';
import { idSchema, nonEmptyTextSchema } from '@pi-deck/protocol/session';
import type { ManagedWorktreeRequest } from '@yefengr/pi-worktree/managed';
import { z } from 'zod';

export type TrafficClass = 'normal' | 'bulk';

/** 会话每向 4 MiB；父队列与 Worker 消息共用同一上限。 */
export const SESSION_BYTES = 4 * 1024 * 1024;
/** 每个 traffic class 的在途 + 排队任务数上限。 */
export const SESSION_TASKS = 32;
/** Worker 单帧输出上限；足够容纳 512 KiB v2 chunk 的 Base64 编码。 */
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

const planSchema = z.strictObject({
  type: z.literal('plan'),
  sessionPath: sessionPathSchema,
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
  code: z.enum(['missing_credentials', 'runtime_error']),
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

const admitSchema = z.strictObject({ type: z.literal('admit'), id: tokenSchema });

// 会话换代计划只来自 SDK 唯一 private 子会话的计划，不接受客户端路径。
const replacePlanSchema = z.strictObject({
  type: z.literal('replace_plan'),
  id: tokenSchema,
  previousSessionId: tokenSchema,
  sessionId: tokenSchema,
  sessionPath: sessionPathSchema,
});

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
    sessionName: displayNameSchema.optional(), ...delegationSchema.partial().shape, setupHookBlobId: gitObjectIdSchema.optional() }),
  z.strictObject({ action: z.literal('remove'), worktreeId: worktreeIdSchema, confirmed: z.literal(true), deleteBranch: z.boolean().optional() }),
]) satisfies z.ZodType<ManagedWorktreeRequest>;

const workerMessageSchema = z.union([
  z.strictObject({ type: z.literal('worktree_request'), id: z.uuid(), turnId: tokenSchema, sessionId: z.uuid(),
    request: managedWorktreeRequestSchema, model: delegationSchema }),
  z.strictObject({ type: z.literal('worktree_cancel'), id: z.uuid() }),
  z.strictObject({ type: z.literal('worktree_accepted'), id: z.uuid(), accepted: z.boolean() }),
  z.strictObject({ type: z.literal('workspace'), id: tokenSchema, turnId: tokenSchema, operationId: z.string().uuid(),
    previousSessionId: z.string().uuid(), request: workspaceRequest }),
  z.strictObject({ type: z.literal('workspace_fault') }),
  planSchema,
  readySchema,
  sessionNameSchema,
  failedSchema,
  resultSchema,
  outputSchema,
  pushSchema,
  noticeSchema,
  workingSchema,
  z.strictObject({type:z.literal('provider_state'),groupId:z.uuid().nullable(),modelId:z.string()}),
  disposedSchema,
  admitSchema,
  replacePlanSchema,
  turnStartSchema,
  turnDoneSchema,
]);

export type WorkerMessage = z.infer<typeof workerMessageSchema>;
export type WorkerFailureCode = 'missing_credentials' | 'runtime_error';

/** 严格解析 Worker 入站消息；任何不合法输入返回 null。 */
export function parseWorkerMessage(value: unknown): WorkerMessage | null {
  const parsed = workerMessageSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export type ParentMessage =
  | { type: 'init'; providerSelection?: import('@pi-deck/protocol/control').ProviderSelection; cwd: string; agentDir: string; sessionId: string; sessionPath?: string; delegation?: Delegation }
  | { type: 'worktree_reply'; id: string; text: string; details?: Record<string, unknown> }
  | { type: 'worktree_prompt'; id: string; ownerId: string; sessionId: string; task: string; sessionName?: string }
  | { type: 'grant'; sessionPath: string }
  | { type: 'task'; id: string; ownerId: string; ct: string; trafficClass: TrafficClass }
  | { type: 'revoke'; ownerId: string }
  | { type: 'permit'; id: string; allowed: boolean }
  | { type: 'replace_grant'; id: string; allowed: boolean }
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
