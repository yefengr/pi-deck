import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from '@pi-air/protocol/session';
import { randomUUID } from 'node:crypto';
import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { MAX_RETRY_WAIT_MS, type ClientFrame, type ServerFrame } from '@pi-air/protocol/session';

type Subscribe = Extract<ClientFrame, { type: 'retry_subscribe' }>;
type Cancel = Extract<ClientFrame, { type: 'retry_cancel' }>;
type State = Extract<ServerFrame, { type: 'retry_state' }>;
type CancelResult = Extract<ServerFrame, { type: 'retry_cancel_result' }>;
type RetryStart = Extract<AgentSessionEvent, { type: 'auto_retry_start' }>;
type Subscription = { id: string; owner: string };
type Waiting = { id: string; attempt: number; maxAttempts: number; deadline: number; cancelRequested: boolean };

/** 仅发布 SDK 当前的普通对话重试等待，不管理请求或消息队列。 */
export class AgentRetry {
  private readonly subscriptions = new Map<string, Subscription>();
  private revision = 0;
  private pending?: Waiting;
  private waiting?: Waiting;

  constructor(private readonly session: Pick<AgentSession, 'sessionId' | 'isRetrying' | 'abortRetry'>,
    private readonly send: (owner: string, state: State) => boolean) {}

  subscribe(frame: Subscribe, owner: string): State {
    const subscription = { id: frame.id, owner };
    this.subscriptions.set(frame.channel_id, subscription);
    return this.snapshot(frame.channel_id, subscription);
  }

  close(channelId: string): void { this.subscriptions.delete(channelId); }

  dispose(): void { this.subscriptions.clear(); this.clear(); }

  start({ attempt, maxAttempts, delayMs }: RetryStart): void {
    if (!Number.isSafeInteger(attempt) || !Number.isSafeInteger(maxAttempts) || attempt < 1 || attempt > maxAttempts ||
        !Number.isFinite(delayMs) || delayMs <= 0) return;
    const deadline = performance.now() + Math.min(delayMs, MAX_RETRY_WAIT_MS);
    const waiting: Waiting = { id: randomUUID(), attempt, maxAttempts, deadline, cancelRequested: false };
    this.pending = waiting;
    // SDK 先同步 emit，再登记可取消的睡眠；不会发布已退场或不可证明的等待。
    queueMicrotask(() => {
      if (this.pending !== waiting) return;
      this.pending = undefined;
      if (!this.session.isRetrying) return;
      this.waiting = waiting;
      this.changed();
    });
  }

  clear(): void {
    this.pending = undefined;
    if (!this.waiting) return;
    this.waiting = undefined;
    this.changed();
  }

  cancel(frame: Cancel, owner: string, beforeAbort?: () => void): CancelResult {
    const result: CancelResult = { ...this.scope(frame.channel_id, frame.subscription_id), type: 'retry_cancel_result',
      in_reply_to: frame.id, retry_id: frame.retry_id, result: 'forbidden' };
    const subscription = this.subscriptions.get(frame.channel_id);
    if (subscription?.id !== frame.subscription_id || subscription.owner !== owner) return result;
    const waiting = this.waiting;
    if (!waiting || waiting.id !== frame.retry_id || !this.session.isRetrying) return { ...result, result: 'not_waiting' };
    if (waiting.cancelRequested) return { ...result, result: 'not_waiting' };
    waiting.cancelRequested = true;
    beforeAbort?.();
    this.session.abortRetry();
    return { ...result, result: 'accepted' };
  }

  private scope(channelId: string, subscriptionId: string) {
    return { protocol_version: WIRE_SESSION_VERSION, target_channel_id: channelId, subscription_id: subscriptionId, session_id: this.session.sessionId };
  }

  private snapshot(channelId: string, subscription: Subscription): State {
    const base = { ...this.scope(channelId, subscription.id), type: 'retry_state' as const, revision: this.revision };
    const waiting = this.session.isRetrying && this.waiting;
    if (!waiting) return { ...base, status: 'idle' };
    return { ...base, status: 'waiting', retry_id: waiting.id, attempt: waiting.attempt, max_attempts: waiting.maxAttempts,
      remaining_ms: Math.max(1, Math.ceil(waiting.deadline - performance.now())),
      can_cancel: !waiting.cancelRequested };
  }

  private changed(): void {
    if (this.revision < Number.MAX_SAFE_INTEGER) this.revision++;
    for (const [channelId, subscription] of this.subscriptions) {
      if (!this.send(subscription.owner, this.snapshot(channelId, subscription))) this.close(channelId);
    }
  }
}
