import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from '@pi-air/protocol/session';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import {
  SESSION_WITHDRAW_BUSY, SESSION_WITHDRAW_FAILED, SESSION_WITHDRAW_INVALID_TARGET, SESSION_WITHDRAW_QUEUE_NOT_EMPTY,
  messageWithdrawDraftSchema, type ClientFrame, type MessageWithdrawDraft, type ServerFrame,
} from '@pi-air/protocol/session';
import type { SessionResources } from './session-resources.js';
import type { TimelineUserTarget } from './timeline/runtime.js';

export type WithdrawRequest = Extract<ClientFrame, { type: 'session_message_withdraw' }>;
type WithdrawError = typeof SESSION_WITHDRAW_BUSY | typeof SESSION_WITHDRAW_FAILED
  | typeof SESSION_WITHDRAW_INVALID_TARGET | typeof SESSION_WITHDRAW_QUEUE_NOT_EMPTY;
export type WithdrawOutcome = WithdrawError | 'cancelled' | MessageWithdrawDraft;

export class SessionWithdrawTask {
  private readonly cancellation = new AbortController();
  started = false;
  private navigating = false;
  changed = false;

  constructor(readonly request: WithdrawRequest, readonly owner: string) {}

  get signal(): AbortSignal { return this.cancellation.signal; }
  get cancelled(): boolean { return this.signal.aborted; }

  cancel(session: AgentSession): void {
    this.cancellation.abort();
    if (this.navigating) session.abortBranchSummary();
  }

  async navigate(session: AgentSession, target: TimelineUserTarget, draft: MessageWithdrawDraft): Promise<WithdrawOutcome> {
    const manager = session.sessionManager;
    const before = manager.getLeafId();
    this.started = true;
    this.navigating = true;
    try {
      const result = await session.navigateTree(target.nativeId, { summarize: false });
      if (result.cancelled) return 'cancelled';
      // 选中 user 一定会离开当前叶；即使原生 session_tree 钩子又走回去，也要重同步。
      this.changed = true;
    } catch {
      // 分支可能在 SDK 的后置回调抛错之前就已经切换。以实际落下的分支为准。
      if (session.sessionManager === manager && manager.getLeafId() === before) return SESSION_WITHDRAW_FAILED;
    } finally {
      this.navigating = false;
      const managerNow = session.sessionManager;
      this.changed ||= managerNow !== manager || (before !== null && !managerNow.getBranch().some(({ id }) => id === before));
    }
    // session_tree 可启动未 await 的轮次；以原生操作（包括该轮次）结束时的实际分支为准。
    if (this.changed) await session.waitForIdle();
    if (session.sessionManager !== manager || session.sessionId !== this.request.session_id) return SESSION_WITHDRAW_FAILED;
    const branch = manager.getBranch();
    // 不把已被原生扩展导航到其他位置的分支误报为回填成功。
    if (!this.changed || branch.some(({ id }) => id === target.nativeId)
      || (target.parentId !== null && !branch.some(({ id }) => id === target.parentId))) return SESSION_WITHDRAW_FAILED;
    return draft;
  }

  reply(outcome: 'accepted' | WithdrawOutcome): ServerFrame {
    const base = { protocol_version: WIRE_SESSION_VERSION, target_channel_id: this.request.channel_id,
      in_reply_to: this.request.id, action: 'session_message_withdraw' as const };
    const ok = { ...base, type: 'action_ok' as const, session_id: this.request.session_id, message_id: this.request.message_id };
    if (outcome === 'accepted' || outcome === 'cancelled') return { ...ok, phase: outcome };
    return typeof outcome === 'string' ? { ...base, type: 'action_error', error: outcome }
      : { ...ok, phase: 'completed', draft: outcome };
  }
}

export function prepareWithdrawDraft(target: TimelineUserTarget, owner: string, sender: string, sessionId: string,
  resources: SessionResources): MessageWithdrawDraft | undefined {
  const metadata = target.attachment;
  const attachments = metadata && sender === target.senderRef && metadata.sender_ref === sender
    ? resources.reusableAttachments(owner, sessionId, metadata) : undefined;
  const parsed = messageWithdrawDraftSchema.safeParse({
    ...(attachments ? { attachments } : {}),
    attachments_unavailable: target.hasInlineImages || (metadata?.attachments.length ?? 0) > (attachments?.items.length ?? 0),
  });
  return parsed.success ? parsed.data : undefined;
}
