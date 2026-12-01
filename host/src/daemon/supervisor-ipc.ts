// Worker 私有 IPC 的唯一编解码入口。
// 双向消息都用严格 schema 校验：未知字段、未知版本或错误类型一律视为协议违规，
// 由监督器按保守路径断开对应子进程。会话正文（ct）不写入任何日志或 stdout。

import type { ChildProcess } from 'node:child_process';
import { z } from 'zod';

export type TrafficClass = 'normal' | 'bulk';

/** 会话每向 4 MiB；父队列与 Worker 消息共用同一上限。 */
export const SESSION_BYTES = 4 * 1024 * 1024;
/** 每个 traffic class 的在途 + 排队任务数上限。 */
export const SESSION_TASKS = 32;

const MAX_PATH_CHARS = 4096;
const MAX_CT_CHARS = Math.ceil((SESSION_BYTES * 4) / 3) + 4;

const tokenSchema = z.string().min(1).max(96);
const sessionPathSchema = z.string().min(1).max(MAX_PATH_CHARS);
const ctSchema = z.string().min(1).max(MAX_CT_CHARS);

const planSchema = z.strictObject({
  type: z.literal('plan'),
  sessionPath: sessionPathSchema,
});

const readySchema = z.strictObject({
  type: z.literal('ready'),
  sessionId: tokenSchema.optional(),
  sessionPath: sessionPathSchema.optional(),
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

const workerMessageSchema = z.union([
  planSchema,
  readySchema,
  failedSchema,
  resultSchema,
  noticeSchema,
  workingSchema,
  disposedSchema,
  admitSchema,
]);

export type WorkerMessage = z.infer<typeof workerMessageSchema>;
export type WorkerFailureCode = 'missing_credentials' | 'runtime_error';

/** 严格解析 Worker 入站消息；任何不合法输入返回 null。 */
export function parseWorkerMessage(value: unknown): WorkerMessage | null {
  const parsed = workerMessageSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export type ParentMessage =
  | { type: 'init'; cwd: string; agentDir: string; sessionId: string; sessionPath?: string }
  | { type: 'grant'; sessionPath: string }
  | { type: 'task'; id: string; ownerId: string; ct: string; trafficClass: TrafficClass }
  | { type: 'revoke'; ownerId: string }
  | { type: 'permit'; id: string; allowed: boolean }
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
