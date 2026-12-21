import { addAbortListener } from 'node:events';
import type { ControlRequest, SessionResourceEvent, SessionResourceFrame } from '@pi-deck/protocol/control';
import type { FileReaderRuntime, FileScope } from '../worker/files/reader.js';
import type { ControlContext } from './control.js';
import type { QuotaPush } from './provider-quota-subscriptions.js';
import { checkResourceScope, resourceScope } from './resource-authorization.js';
import type { ResourceDetails } from './resource-details.js';
import { DeckError } from './store-types.js';

type Direct = Exclude<SessionResourceFrame, SessionResourceEvent['frame']>;
type Pending = { scope: FileScope; invalid: boolean };
type Generation = { pending: Set<Pending>; files?: FileReaderRuntime; details?: ResourceDetails };
const generations = new WeakMap<ControlContext, WeakMap<AbortSignal, Generation>>();

function generation(ctx: ControlContext, signal: AbortSignal): Generation {
  let entries = generations.get(ctx);
  if (!entries) { entries = new WeakMap(); generations.set(ctx, entries); }
  const previous = entries.get(signal);
  if (previous) return previous;
  const current: Generation = { pending: new Set() };
  entries.set(signal, current);
  const detach = ctx.supervisor.onResourceBranchChanged((slotId, sessionId) => {
    const matches = (scope: FileScope) => scope.slotId === slotId && scope.sessionId === sessionId;
    for (const pending of current.pending) if (matches(pending.scope)) pending.invalid = true;
    // closeWhere 先同步作废全部匹配的句柄，再等待底层 I/O 归还实际额度。
    void current.files?.closeWhere(matches);
    current.details?.closeWhere(matches);
  });
  addAbortListener(signal, () => {
    detach();
    entries.delete(signal);
    current.details?.dispose();
    void current.files?.dispose();
  });
  return current;
}

/** 控制代必须由已认证的 Relay 连接提供；不把客户端的 channel_id 当成控制代。 */
export async function readSessionResource(ctx: ControlContext, owner: string,
  request: Extract<ControlRequest, { type: 'session_resource' }>, signal?: AbortSignal, push?: QuotaPush) {
  if (!signal) throw new DeckError('stale');
  const scope = resourceScope(ctx, owner, request, signal);
  const current = generation(ctx, signal);
  const { slot_id, session_id, frame } = request;
  // 覆盖动态导入前尚未注册的资源，及底层已读完、句柄已归还但响应尚未返回的窗口。
  const pending: Pending = { scope, invalid: false };
  current.pending.add(pending);
  try {
    let reply: Direct | undefined;
    if (frame.type === 'tool_details_open' || frame.type === 'tool_details_close' || frame.type === 'ping') {
      const { ResourceDetails } = await import('./resource-details.js');
      checkResourceScope(ctx, scope, signal);
      if (pending.invalid) throw new DeckError('stale');
      current.details ??= new ResourceDetails(ctx, signal);
      reply = current.details.handle(scope, frame, push);
    } else {
      // 保持 Daemon 空闲启动路径不加载 Pi SDK。
      const { resourceFiles } = await import('./resource-files.js');
      checkResourceScope(ctx, scope, signal);
      if (!pending.invalid) {
        current.files ??= resourceFiles(ctx, signal);
        reply = await current.files.handle(frame, scope);
      }
      if (pending.invalid) reply = { type: 'file_error', protocol_version: 2, code: 'invalid_transfer',
        in_reply_to: frame.id, target_channel_id: scope.channelId, session_id,
        ...('transfer_id' in frame ? { transfer_id: frame.transfer_id } : {}) };
    }
    checkResourceScope(ctx, scope, signal);
    if (pending.invalid && reply?.type !== 'file_error') throw new DeckError('stale');
    if (reply && (reply.in_reply_to !== frame.id || reply.target_channel_id !== scope.channelId ||
        ('session_id' in reply && reply.session_id !== session_id))) throw new DeckError('stale');
    return { slot_id, session_id, ...(reply && { frame: reply }) };
  } finally { current.pending.delete(pending); }
}
