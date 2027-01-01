import { PROTOCOL_VERSION as WIRE_SESSION_VERSION, type FileErrorCode } from '@pi-air/protocol/session';
import type { ControlRequest, SessionResourceEvent, SessionResourceFrame } from '@pi-air/protocol/control';
import type { FileFrame } from '@pi-air/protocol/outer';
import type { FileScope } from '../worker/files/reader.js';
import type { ControlContext } from './control.js';
import type { QuotaPush } from './provider-quota-subscriptions.js';
import { fileAccess } from './file-access.js';
import { captureScope, checkResourceScope, resourceScope } from './resource-authorization.js';
import { AirError } from './store-types.js';

type Direct = Exclude<SessionResourceFrame, SessionResourceEvent['frame']>;
type Pending = { scope: FileScope; invalid: boolean };
export type RangeRequest = Extract<FileFrame<'relayToHost'>['header'], { type: 'read' }>;
type RangeResult = { bytes: Uint8Array; sha256: string; current: () => boolean } | { code: FileErrorCode };

/** 没有在线 Worker 也可按原 Control 作用域取数。等待写入 socket 时仍需检查原授权和句柄。 */
export async function readSessionRange(ctx: ControlContext, owner: string, request: RangeRequest, signal: AbortSignal): Promise<RangeResult> {
  const scope = captureScope(ctx, owner, request, signal, true);
  const current = fileAccess(ctx).generation(signal);
  const files = current.files;
  if (!files) return { code: 'invalid_transfer' };
  const pending: Pending = { scope, invalid: false };
  current.pending.add(pending);
  try {
    const result = await files.readRange(request, scope);
    checkResourceScope(ctx, scope, signal);
    if (pending.invalid) return { code: 'invalid_transfer' };
    if ('code' in result) return result;
    return { ...result, current: () => files.current(request.transfer_id, scope) };
  } finally { current.pending.delete(pending); }
}

/** 控制代必须由已认证的 Relay 连接提供；不把客户端的 channel_id 当成控制代。 */
export async function readSessionResource(ctx: ControlContext, owner: string,
  request: Extract<ControlRequest, { type: 'session_resource' }>, signal?: AbortSignal, push?: QuotaPush) {
  if (!signal) throw new AirError('stale');
  const scope = resourceScope(ctx, owner, request, signal);
  const current = fileAccess(ctx).generation(signal);
  const { slot_id, session_id, frame } = request;
  // 覆盖动态导入前尚未注册的资源，及底层已读完、句柄已归还但响应尚未返回的窗口。
  const pending: Pending = { scope, invalid: false };
  current.pending.add(pending);
  try {
    let reply: Direct | undefined;
    if (frame.type === 'tool_details_open' || frame.type === 'tool_details_close' || frame.type === 'ping') {
      const { ResourceDetails } = await import('./resource-details.js');
      checkResourceScope(ctx, scope, signal);
      if (pending.invalid) throw new AirError('stale');
      current.details ??= new ResourceDetails(ctx, signal);
      reply = current.details.handle(scope, frame, push);
    } else {
      const { resourceFiles } = await import('./resource-files.js');
      checkResourceScope(ctx, scope, signal);
      if (!pending.invalid) {
        current.files ??= resourceFiles(ctx, signal);
        reply = await current.files.handle(frame, scope);
      }
      if (pending.invalid) reply = { type: 'file_error', protocol_version: WIRE_SESSION_VERSION, code: 'invalid_transfer',
        in_reply_to: frame.id, target_channel_id: scope.channelId, session_id,
        ...('transfer_id' in frame ? { transfer_id: frame.transfer_id } : {}) };
    }
    checkResourceScope(ctx, scope, signal);
    if (pending.invalid && reply?.type !== 'file_error') throw new AirError('stale');
    if (reply && (reply.in_reply_to !== frame.id || reply.target_channel_id !== scope.channelId ||
        ('session_id' in reply && reply.session_id !== session_id))) throw new AirError('stale');
    return { slot_id, session_id, ...(reply && { frame: reply }) };
  } finally { current.pending.delete(pending); }
}
