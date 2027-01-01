import { randomUUID } from 'node:crypto';
import type { TimelineEvent } from '@pi-air/protocol/session';
import type { CompletionBatch } from '../daemon/supervisor-ipc.js';
import { isNotification, type Notification } from '../notification-text.js';
import { turnNotification } from './notify-tool.js';

type RunEnd = Extract<TimelineEvent, { kind: 'run_end' }>;
type Candidate = NonNullable<CompletionBatch['candidate']>;
type State = {
  batchId: string;
  executionId: string;
  active: boolean;
  cancelled: boolean;
  uncertain: boolean;
  retrying?: boolean;
  groupId?: string;
  marker?: string;
  candidate?: Candidate;
  notification?: Notification;
};

// 每个 Worker 一个 IPC 流，工作区切换重建 Conversation 时也不回退。
let sequence = 0;

function candidate(end: RunEnd, published: readonly TimelineEvent[]): Candidate | undefined {
  let empty = true;
  for (const event of published) {
    if (event.event_id === end.event_id) break;
    if (!('group_id' in event) || event.group_id !== end.group_id) continue;
    if (event.kind === 'assistant') {
      if (event.blocks.some(block => block.type === 'thinking' || block.text.trim())) empty = false;
    } else if (event.kind === 'tool' || event.kind === 'provider_error') {
      empty = false;
    }
  }
  if (end.status === 'interrupted' && empty) return;
  return { kind: 'run', resultId: end.event_id, groupId: end.group_id, status: end.status, empty };
}

/** 只保留本批末项的证据。预约、队列、插队、SDK 调用和 run 归原调度器所有。 */
export class CompletionTracker {
  private state?: State;
  private frozen = false;

  constructor(private readonly sessionId: string,
    private readonly scheduler: () => { pending: boolean; busy: boolean },
    private readonly send: (snapshot: CompletionBatch) => void) {}

  get cancelled(): boolean { return this.state?.cancelled === true; }
  get preparing(): boolean { return !!this.state?.active && !this.state.groupId; }

  private fresh(batchId: string = randomUUID()): State {
    return { batchId, executionId: randomUUID(), active: false, cancelled: false, uncertain: false };
  }

  accept(): void {
    this.state ??= this.fresh();
    this.changed();
  }

  /** started 回调早于 agent_start；重试再入可能另开时间线分组，但不另开逻辑执行。 */
  start(groupId?: string, cancelled = false): void {
    const previous = this.state;
    const resume = previous?.active && (previous.retrying || !previous.groupId);
    const state = this.state = resume ? previous : this.fresh(previous?.batchId);
    state.groupId = groupId;
    state.marker = undefined;
    state.candidate = undefined;
    state.active = true;
    state.retrying = false;
    state.cancelled ||= cancelled;
    if (state.cancelled) state.notification = undefined;
    this.changed();
  }

  userStarted(groupId: string | null): void {
    const state = this.state;
    if (state?.active && groupId && state.groupId === groupId) state.notification = undefined;
  }

  turnEnded(groupId: string | null, ...turn: Parameters<typeof turnNotification>): void {
    const state = this.state;
    if (!state?.active || state.cancelled || state.uncertain || !groupId || groupId !== state.groupId) return;
    state.notification = turnNotification(...turn) ?? state.notification;
  }

  retry(): void {
    if (!this.state?.active) return;
    this.state.retrying = true;
    this.changed();
  }

  cancel(): void {
    if (!this.state?.active) return;
    this.state.cancelled = true;
    this.state.notification = undefined;
    this.changed();
  }

  startupFailed(): void {
    const state = this.state = this.fresh(this.state?.batchId);
    state.candidate = { kind: 'fault', resultId: randomUUID(), reason: 'startup' };
    this.changed();
  }

  unknown(): void {
    const state = this.state;
    if (!state) return;
    state.uncertain = true;
    state.notification = undefined;
    state.candidate = undefined;
    if (!state.groupId) state.active = false;
    this.changed();
  }

  ending(groupId: string, marker: string): void {
    if (this.state?.groupId === groupId) this.state.marker = marker;
  }

  get awaitingPublication(): boolean { return !!this.state?.marker; }

  discarded(marker: string): void {
    if (this.state?.marker !== marker) return;
    this.state.marker = undefined;
    this.unknown();
  }

  published(end: RunEnd, events: readonly TimelineEvent[]): void {
    const state = this.state;
    if (!state || state.marker !== end.event_id || state.groupId !== end.group_id || end.session_id !== this.sessionId) return;
    state.marker = undefined;
    if (!state.uncertain && (!state.cancelled || end.status === 'interrupted')) state.candidate = candidate(end, events);
    this.changed();
  }

  settled(): void {
    if (!this.state) return;
    this.state.active = false;
    this.state.retrying = false;
    this.changed();
  }

  invalidate(retainedResultIds?: string[]): void {
    const state = this.state ?? this.fresh();
    this.state = undefined;
    state.candidate = undefined;
    this.emit(state, 'invalidated', false, retainedResultIds);
  }

  freeze(): void { this.frozen = true; this.state = undefined; }

  changed(): void {
    const state = this.state;
    if (this.frozen || !state) return;
    const { pending, busy } = this.scheduler();
    if (!state.active && !state.marker && !pending && !busy) {
      // 同步关批，避免 IPC 回调或其后的新投递把两批合在一起。
      this.state = undefined;
      this.emit(state, 'settled', false);
      return;
    }
    const phase = state.active && !state.candidate ? 'running' : pending ? 'waiting' : 'settling';
    this.emit(state, phase, pending);
  }

  private emit(state: State, phase: CompletionBatch['phase'], pending: boolean, retainedResultIds?: string[]): void {
    if (this.frozen) return;
    const { batchId, executionId, cancelled, notification } = state;
    // 结算与正式发布都可能先到，旧组发布后也可能压缩续跑；申请随执行释放，不在发布时消费。
    let candidate = state.candidate;
    if (candidate?.kind === 'run' && candidate.status === 'complete' && notification && isNotification(notification)) {
      candidate = { ...candidate, notification };
    }
    this.send({ type: 'completion_batch', seq: ++sequence, sessionId: this.sessionId, batchId, executionId,
      phase, pending, cancelled, ...(candidate && { candidate }), ...(retainedResultIds && { retainedResultIds }) });
  }
}
