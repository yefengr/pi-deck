import type { PeerChannel } from '../pi-air/peer-channel';
import { workspaceSessionKey } from './active-selection-keys';
import { attachmentTargetKey, type AttachmentComposer, type AttachmentSendContext } from './attachment-composer';
import type { BackgroundSessions } from './background-sessions';
import type { SubmitOutcome } from './message-submission';
import { OPERATION_CONFIRMATION_TIMEOUT_MS } from './operation-feedback';
import type { LocalCommand } from './pending-command';
import { sessionDraftKey } from './session-draft-key';
import type { TimelinePending, TimelineScope } from './timeline-runtime';
import { workspaceReadOnly, type UnifiedSession } from './unified-sessions';
import { submitInBackground, type ResumeSend } from './use-resume-sends';

type Content = Pick<ResumeSend, 'id' | 'text' | 'createdAt' | 'localCommand'> & {
  scope: TimelineScope; key: string; attachmentCount: number; project?: string; worktree?: string;
};
type Waiting = Content & {
  channel: PeerChannel; handshake: string; context: AttachmentSendContext;
  phase: 'configuration' | 'checking' | 'handoff'; timer?: ReturnType<typeof setTimeout>;
};
type Options = {
  owner: string | null; paired: ReadonlyMap<string, string>; rows: readonly UnifiedSession[];
  blocked(scope: TimelineScope): boolean;
  foreground(channel: PeerChannel): TimelineScope | null;
  submit(send: Waiting): SubmitOutcome;
  onUploaded?: AttachmentSendContext['onUploaded'];
};
const address = (s: TimelineScope) => sessionDraftKey(s.deviceId, s.endpointId, s.sessionId);

/** 这里不保存模型，也不接管投递失败。只保留当前握手上、尚未交给 Timeline 的本地消息。 */
export class ConfigurationSends {
  private pending = new Map<PeerChannel, Waiting>();
  private failed = new Map<string, Content>();
  private options?: Options;
  private view = { pending: [] as Waiting[], failed: [] as Content[] };
  private listeners = new Set<() => void>();
  constructor(private attachments: AttachmentComposer, private background: BackgroundSessions) {}
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  snapshot = () => this.view;
  private publish() {
    this.view = { pending: [...this.pending.values()], failed: [...this.failed.values()] };
    for (const fn of this.listeners) fn();
  }
  has(channel: PeerChannel | null) { return !!channel && this.pending.has(channel); }
  private row(scope: TimelineScope) {
    const key = workspaceSessionKey(scope.deviceId, scope.endpointId, scope.sessionId);
    return this.options?.rows.find(row => row.key === key);
  }
  private matchesTarget(send: Content, target: TimelineScope) {
    const slot = this.row(send.scope)?.slot;
    return !!this.options?.paired.has(send.scope.deviceId) && attachmentTargetKey(target) === attachmentTargetKey(send.scope)
      && !this.options.blocked(target) && !workspaceReadOnly(slot?.workspace)
      && (!slot?.runtime_instance_id || slot.runtime_instance_id === target.runtimeInstanceId)
      && (!slot || !send.project || slot.project_id === send.project && slot.workspace?.worktree_id === send.worktree);
  }
  update(options: Options) {
    const old = this.options;
    this.options = options;
    if (old) for (const [device, paired] of old.paired) {
      if (old.owner !== options.owner || options.paired.get(device) !== paired) this.forget(device);
    }
    for (const send of this.pending.values()) {
      if (!options.paired.has(send.scope.deviceId)) this.drop(send);
      else if (!this.matchesTarget(send, send.scope)) this.fail(send);
      else if (send.phase === 'checking') this.deliver(send);
    }
  }
  forget = (device?: string) => {
    for (const send of this.pending.values()) if (!device || send.scope.deviceId === device) this.drop(send);
    for (const item of this.failed.values()) if (!device || item.scope.deviceId === device) {
      this.failed.delete(item.id);
      if (item.attachmentCount) this.attachments.discardIsolated(item.scope, item.id);
      this.publish();
    }
  };
  private drop(send: Waiting) {
    if (!this.remove(send)) return;
    if (send.attachmentCount) {
      this.attachments.isolate(send.scope, send.id);
      this.attachments.discardIsolated(send.scope, send.id);
    }
    send.context.settleText?.(); this.publish();
  }
  start(scope: TimelineScope, channel: PeerChannel, text: string, queued: boolean, take: () => AttachmentSendContext, localCommand?: LocalCommand) {
    const key = address(scope);
    const handshake = this.background.handshakeFor(channel);
    if (!handshake || !this.options?.paired.has(scope.deviceId) || this.has(channel) || this.view.pending.some(s => s.key === key)) return false;
    const snapshot = this.attachments.snapshot();
    if (snapshot.active || (snapshot.items.length && snapshot.target !== attachmentTargetKey(scope))) return false;
    const row = this.row(scope);
    const id = crypto.randomUUID();
    const send: Waiting = { id, key, text, localCommand, scope, handshake, channel, phase: 'configuration', createdAt: Date.now(),
      context: { draftKey: key, draftVersion: 0, queueExpected: queued }, attachmentCount: snapshot.items.length,
      project: row?.projectId, worktree: row?.slot?.workspace?.worktree_id };
    return this.begin(send, take);
  }
  isFailed(id: string) { return this.failed.has(id); }
  retry(id: string, channel: PeerChannel, queued: boolean) {
    const item = this.failed.get(id);
    const scope = this.options?.foreground(channel);
    const handshake = this.background.handshakeFor(channel);
    if (!item || !scope || !handshake || channel.closed || scope.channelId !== channel.channelId || !this.matchesTarget(item, scope)
      || this.has(channel) || this.view.pending.some(s => s.key === item.key) || this.attachments.snapshot().active) return false;
    return this.begin({ ...item, scope, channel, handshake, phase: 'configuration',
      context: { draftKey: item.key, draftVersion: 0, queueExpected: queued, onUploaded: this.options?.onUploaded } });
  }
  private begin(send: Waiting, take?: () => AttachmentSendContext) {
    const { channel, id, scope, text } = send;
    this.pending.set(channel, send);
    const context = { ...send.context, clientRequestId: id, localCommand: send.localCommand,
      onUnsubmitted: () => this.fail(send), onDiscard: () => this.complete(send), settleText: () => this.complete(send) };
    if (send.attachmentCount && !(take ? this.attachments.holdForConfiguration(scope, text.trim(), context)
      : this.attachments.retryConfiguration(scope, text.trim(), context))) {
      this.pending.delete(channel); return false;
    }
    if (take) {
      Object.assign(send.context, take());
      Object.assign(context, { draftVersion: send.context.draftVersion, onUploaded: send.context.onUploaded });
    } else this.failed.delete(id);
    this.publish(); return true;
  }
  private remove(send: Waiting) {
    if (this.pending.get(send.channel) !== send) return false;
    clearTimeout(send.timer); this.pending.delete(send.channel); return true;
  }
  private complete(send: Waiting) {
    if (!this.remove(send)) return;
    send.context.settleText?.(); this.publish();
  }
  settle = (channel: PeerChannel, verified: boolean) => {
    const send = this.pending.get(channel);
    if (!send) return;
    if (!verified) {
      // 旧通道关闭通知不能冲掉已经通过读回、随后因网络挂起的上传。
      if (send.phase !== 'handoff' || !send.attachmentCount || !this.attachments.isInterrupted(send.scope)) this.fail(send);
      return;
    }
    if (send.phase === 'configuration') this.deliver(send);
  };
  private deliver(send: Waiting) {
    const { channel, scope, id, attachmentCount } = send;
    const options = this.options!;
    const entry = this.background.findReadyUpload(attachmentTargetKey(scope));
    const target = entry?.runtime.currentScope ?? options.foreground(channel);
    if (!target || entry && entry.context.channel !== channel || channel.closed || this.background.handshakeFor(channel) !== send.handshake
      || target.channelId !== scope.channelId || !this.matchesTarget(send, target)) {
      this.fail(send); return;
    }
    send.phase = 'handoff';
    if (attachmentCount) {
      const result = this.attachments.releaseConfiguration(scope, id);
      if (result === 'failed') this.fail(send);
      else if (result === 'checking') {
        send.phase = 'checking';
        send.timer ??= setTimeout(() => this.fail(send), OPERATION_CONFIRMATION_TIMEOUT_MS);
      } else clearTimeout(send.timer);
      return;
    }
    const outcome = entry ? submitInBackground(this.background, entry, { text: send.text.trim(), clientRequestId: id, localCommand: send.localCommand,
      queueExpected: !!entry.execution?.group_id }) : options.submit(send);
    if (outcome === 'handled') this.complete(send);
    else this.fail(send);
  }
  private fail(send: Waiting) {
    if (!this.remove(send)) return;
    const { id, key, text, localCommand, scope, attachmentCount, project, worktree, createdAt } = send;
    if (attachmentCount) this.attachments.isolate(scope, id);
    send.context.settleText?.();
    // 用户可能已在上传期间移除了部分文件，以实际剩余原件为准。
    const count = this.attachments.isolatedFiles(scope, id)?.length ?? attachmentCount;
    this.failed.set(id, { id, key, text, localCommand, scope, attachmentCount: count, project, worktree, createdAt });
    this.publish();
  }
  bubble(item: Content, target?: TimelineScope): TimelinePending {
    const { id, text, localCommand, createdAt, attachmentCount } = item;
    const localFiles = attachmentCount ? this.attachments.isolatedFiles(item.scope, id) : undefined;
    const invalid = !!target && !this.matchesTarget(item, target);
    const retryable = !!target && !invalid && (!attachmentCount || this.attachments.canRestoreIsolated(target, id)
      && this.attachments.snapshot().capability.status === 'supported');
    return { kind: 'pending', id: `pending:${id}`, clientRequestId: id, requestId: id, createdAt, text: text.trim(), localCommand, localFiles,
      delivery: 'failed', deliveryFailure: { code: invalid ? 'invalid_target' : 'unavailable', retryable } };
  }
}
