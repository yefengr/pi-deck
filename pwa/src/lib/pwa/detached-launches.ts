import type { SlotSummary } from '@pi-air/protocol/control';
import type { ServerFrame } from '@pi-air/protocol/session';
import type { PeerChannel } from '../pi-air/peer-channel';
import { attachmentTargetKey, type AttachmentComposer } from './attachment-composer';
import type { BackgroundSessions, RetainedSession } from './background-sessions';
import { coldLaunchNavigation, type ColdLaunch } from './cold-launch';
import { confirmedLaunchConfig, launchConfigFrame, type LaunchConfigReply, type LaunchConfigStep } from './launch-configuration';
import { handoffScopeMatches, launchScopeMatches, prepareLaunchAttachments, type LaunchHandoff } from './launch-handoff';
import { sessionDraftKey } from './session-draft-key';
import type { TimelineScope } from './timeline-runtime';
import type { UnifiedSession } from './unified-sessions';
import type { SessionControlErrorCode } from './use-session-launcher';

export type LaunchConfigExchange = {
  step: LaunchConfigStep | null;
  confirmed?: LaunchConfigReply;
  binding?: { channel: PeerChannel; scope: TimelineScope };
  requestId?: string;
  recheck?: boolean;
};
export function launchExpectedGroupId(cold: ColdLaunch): string | null | undefined {
  const choice = cold.selection?.expected_default ?? cold.selection?.model_choice;
  return choice ? choice.groupId : cold.selection?.provider_selection?.groupId;
}

type Intent = {
  deviceId: string; files: readonly File[]; draftVersion: number; cold?: ColdLaunch; slot?: SlotSummary;
  handoff?: LaunchHandoff; configExchange?: LaunchConfigExchange; settleSource?: () => void;
};
type Job<T> = { attempt: T; preparing?: boolean; entry?: RetainedSession; timer?: ReturnType<typeof setTimeout> };
type Environment<T> = {
  background: BackgroundSessions; composer: AttachmentComposer;
  prepare(attempt: T): Promise<RetainedSession | null> | null;
  valid(attempt: T): boolean;
  blocked(scope: TimelineScope): boolean;
  text(attempt: T): string;
  timeout: number;
};

/** 仅持有已点击发送后离开前台的首发。取回交还同一对象，旧准备回调不再有提交权。 */
export class DetachedLaunches<T extends Intent> {
  private jobs = new Map<string, Job<T>>();
  private listeners = new Set<() => void>();
  private items: readonly T[] = [];
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.items;
  private publish() {
    this.items = [...this.jobs.values()].map(job => job.attempt);
    for (const listener of this.listeners) listener();
  }
  get(key: string) { return this.jobs.get(key)?.attempt; }
  take(key: string) {
    const job = this.jobs.get(key);
    if (!job) return;
    clearTimeout(job.timer);
    this.jobs.delete(key);
    this.publish();
    return job.attempt;
  }
  forget = (deviceId?: string) => {
    for (const [key, { attempt }] of this.jobs) if (!deviceId || deviceId === attempt.deviceId) this.take(key);
  };
  put(attempt: T) {
    const cold = attempt.cold;
    if (!cold || !attempt.files.length) return;
    const old = this.jobs.get(cold.key);
    clearTimeout(old?.timer);
    this.jobs.set(cold.key, { attempt });
    this.publish();
  }
  fail(attempt: T, error?: SessionControlErrorCode, settled = false) {
    const cold = attempt.cold;
    if (!cold || this.get(cold.key) !== attempt) return;
    const unsettledRequest = settled ? undefined : cold.unsettledRequest;
    const failure = error === 'shell_init_failed' || error === 'shell_init_timeout' || error === 'slot_unknown' ? error : undefined;
    this.put({ ...attempt, handoff: undefined, configExchange: undefined,
      cold: { ...cold, failure, unsettledRequest, phase: unsettledRequest?.id ? 'unconfirmed' : 'failed' } });
  }
  navigation(rows: UnifiedSession[]) {
    const targets = new Map<string, string>();
    for (const attempt of this.items) {
      const cold = attempt.cold!;
      const result = coldLaunchNavigation(rows, attempt.deviceId, cold, attempt.slot);
      targets.set(result.selectedKey, cold.key);
      rows = result.sessions;
    }
    return { rows, targets };
  }
  receive(scope: TimelineScope, channel: PeerChannel, frame: ServerFrame) {
    if (!('in_reply_to' in frame)) return false;
    for (const attempt of this.items) {
      const exchange = attempt.configExchange;
      if (!exchange?.requestId || exchange.requestId !== frame.in_reply_to || exchange.binding?.channel !== channel) continue;
      const cold = attempt.cold!;
      const confirmed = confirmedLaunchConfig(cold.configuration, frame, cold.thinking, launchExpectedGroupId(cold));
      if (attachmentTargetKey(scope) !== attachmentTargetKey(exchange.binding.scope) || !confirmed) this.fail(attempt);
      else {
        exchange.confirmed = confirmed;
        exchange.step = null;
        exchange.requestId = undefined;
        this.publish();
      }
      return true;
    }
    return false;
  }
  advance(env: Environment<T>) {
    for (const [key, job] of this.jobs) {
      const { attempt } = job;
      const { slot, cold, handoff } = attempt;
      if (!slot || cold?.phase !== 'launching') continue;
      const fail = () => {
        if (this.jobs.get(key) !== job) return;
        if (handoff?.receipt) env.composer.rollbackImport(handoff.receipt);
        this.fail(attempt);
      };
      if (!env.valid(attempt)) { fail(); continue; }
      if (handoff) {
        if (!env.composer.hasBoundWork(handoff.scope)) fail();
        continue;
      }
      if (!job.entry) {
        if (job.preparing) continue;
        const pending = env.prepare(attempt);
        if (!pending) { job.timer ??= setTimeout(fail, env.timeout); continue; }
        // 握手、同步与首次中断后的恢复时限由同一个 preparation 管理。
        clearTimeout(job.timer);
        job.timer = undefined;
        job.preparing = true;
        void pending.then(entry => {
          if (this.jobs.get(key) !== job) return;
          if (!entry) { fail(); return; }
          job.entry = entry;
          this.publish();
        }, fail);
        continue;
      }
      job.timer ??= setTimeout(fail, env.timeout);
      const { runtime, context: { channel } } = job.entry;
      const scope = runtime.currentScope;
      if (!launchScopeMatches(scope, attempt.deviceId, slot) || scope.channelId !== channel.channelId || env.blocked(scope)) { fail(); continue; }
      if (runtime.replacing || !env.background.handshakeFor(channel)
        || env.background.findReadyUpload(attachmentTargetKey(scope))?.context.channel !== channel) continue;
      if (!env.composer.snapshotFor(scope)) env.composer.connectBackground(scope, frame => channel.send(frame), channel.sendUpload, true);
      const exchange = attempt.configExchange;
      if (exchange && (exchange.step || exchange.binding?.channel !== channel)) {
        if (exchange.binding?.channel === channel && exchange.requestId) continue;
        const requestId = crypto.randomUUID();
        attempt.configExchange = { step: 'list_models', binding: { scope, channel }, requestId };
        if (!channel.send(launchConfigFrame(scope, requestId))) fail();
        continue;
      }
      const result = prepareLaunchAttachments(env.composer, scope, attempt.files);
      if (result.state === 'waiting') continue;
      if (result.state !== 'imported') { fail(); continue; }
      const draftKey = sessionDraftKey(scope.deviceId, scope.endpointId, scope.sessionId);
      attempt.handoff = { scope: { ...scope }, draftKey, receipt: result.receipt };
      clearTimeout(job.timer);
      if (!env.composer.startImported(scope, result.receipt, env.text(attempt), { draftKey, draftVersion: attempt.draftVersion,
        clientRequestId: key, localCommand: cold.localCommand })) {
        env.composer.rollbackImport(result.receipt);
        this.fail(attempt);
      }
    }
  }
  canSubmit(key: string, scope: TimelineScope, uploadScope: string) {
    const attempt = this.get(key);
    return !attempt || !!attempt.handoff?.receipt && attempt.handoff.receipt.uploadScope === uploadScope && handoffScopeMatches(attempt.handoff, scope);
  }
}
