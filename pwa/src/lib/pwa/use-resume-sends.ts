import { useLayoutEffect, useState } from 'react';
import type { SlotSummary } from '@pi-air/protocol/control';
import { DEFAULT_CONTROL_TIMEOUT_MS, type ControlClient } from '../control/control-client';
import type { PeerChannel } from '../pi-air/peer-channel';
import type { RelayClient } from '../pi-air/relay-client';
import { attachmentTargetKey, type AttachmentComposer, type AttachmentSendContext } from './attachment-composer';
import type { BackgroundSessions, RetainedSession } from './background-sessions';
import { launchScopeMatches } from './launch-handoff';
import { submitMessage, type SubmitOutcome } from './message-submission';
import type { LocalCommand } from './pending-command';
import type { TimelineRuntime, TimelineScope } from './timeline-runtime';
import type { TimelineHistoryLoader } from './timeline-history-loader';
import { workspaceReadOnly, type UnifiedSession } from './unified-sessions';
import type { SessionControlErrorCode, SessionLauncher } from './use-session-launcher';

export type ResumeSend = {
  id: string;
  row: UnifiedSession;
  deviceId: string;
  slot: SlotSummary;
  text: string;
  localCommand?: LocalCommand;
  anchor?: { seq: number; id: string };
  createdAt: number;
  context: AttachmentSendContext;
  files: readonly string[];
  phase: 'restoring' | 'discovering' | 'connecting' | 'ready' | 'unknown' | 'failed';
  requestId?: string;
  channel?: PeerChannel;
  handshake?: string;
  error?: SessionControlErrorCode;
  client: ControlClient;
};

type Inputs = {
  owner: string | null;
  devices: readonly string[];
  launcher: SessionLauncher;
  background: BackgroundSessions;
  attachments: AttachmentComposer;
  relay: RelayClient | null;
  generation: number;
  channelId: string;
  selected: string | null;
  rows: readonly UnifiedSession[];
  getClient: (deviceId: string) => ControlClient | null;
  refresh: (deviceId: string) => void;
  blocked: (target: TimelineScope) => boolean;
  foreground: () => { runtime: TimelineRuntime; channel: PeerChannel; loader: TimelineHistoryLoader | null } | null;
  submit: (send: ResumeSend) => SubmitOutcome;
};

export function submitInBackground(background: BackgroundSessions, entry: RetainedSession, payload: Pick<Parameters<typeof submitMessage>[0], 'text' | 'clientRequestId' | 'attachments' | 'queueExpected' | 'localCommand'>) {
  const { runtime, context: { channel } } = entry;
  return submitMessage({ ...payload, runtime, channel, scope: runtime.currentScope, online: !channel.closed,
    historyOpen: false, reloadPending: false, capture: () => null, follow: () => {}, following: () => false,
    apply: change => background.applySubmission(entry, change) });
}

/** 只持有已点击、尚未交给上传批次或正式投递的消息。选中页只决定谁显示和接管通道。 */
class ResumeSends {
  private readonly pending = new Map<string, ResumeSend>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private current?: Inputs;
  constructor(private publish: (list: ReadonlyMap<string, ResumeSend>) => void) {}

  private replace(old: ResumeSend, patch?: Partial<ResumeSend>) {
    if (this.pending.get(old.row.key) !== old) return;
    const next = patch && { ...old, ...patch };
    if (next) this.pending.set(old.row.key, next);
    else this.pending.delete(old.row.key);
    if (!next || next.phase === 'failed' || next.phase === 'unknown') this.clearTimer(old);
    this.publish(new Map(this.pending));
    return next;
  }

  private clearTimer(send: ResumeSend) {
    clearTimeout(this.timers.get(send.id));
    this.timers.delete(send.id);
  }

  private arm(send: ResumeSend) {
    this.clearTimer(send);
    this.timers.set(send.id, setTimeout(() => {
      const current = this.pending.get(send.row.key);
      if (current?.id === send.id) this.replace(current, { phase: 'failed' });
    }, DEFAULT_CONTROL_TIMEOUT_MS));
  }

  has = (key: string) => this.pending.has(key);
  remove = (send: ResumeSend) => this.replace(send);

  start = (send: ResumeSend) => {
    const options = this.current;
    if (!options || this.has(send.row.key)) return false;
    this.pending.set(send.row.key, send);
    this.publish(new Map(this.pending));
    void this.resume(send, options);
    return true;
  };

  private async resume(send: ResumeSend, { launcher }: Inputs) {
    let direct = true;
    let reason: SessionControlErrorCode | undefined;
    let pendingId: string | undefined;
    const slot = await launcher.resume(send.deviceId, send.slot, (requestId, state, error) => {
      pendingId = state === 'settled' ? undefined : requestId;
      reason = error;
      if (direct || state !== 'settled') return;
      // 查账只能证明恢复操作已结算，不能替用户发送。
      const current = this.pending.get(send.row.key);
      if (current?.id === send.id && current.requestId === requestId) this.replace(current, { phase: 'failed', error, requestId: undefined });
    });
    direct = false;
    if (!slot) {
      this.replace(send, { phase: pendingId ? 'unknown' : 'failed', requestId: pendingId, error: reason });
      if (reason === 'slot_active' && this.current?.getClient(send.deviceId) === send.client) {
        // 另一端可能已恢复同一个槽位，精查只更新清单，不接管投递。
        const page = await send.client.listSlotsById([send.slot.slot_id]).catch(() => null);
        if (page?.items.some(item => item.slot_id === send.slot.slot_id && item.session_id === send.slot.session_id && item.runtime_instance_id)
          && this.current?.getClient(send.deviceId) === send.client) this.current.refresh(send.deviceId);
      }
      return;
    }
    const next = this.replace(send, { slot, phase: 'discovering' });
    if (next) this.arm(next);
  }

  retry = (send: ResumeSend) => {
    const options = this.current;
    if (!options || send.phase !== 'failed' || send.error === 'slot_unknown') return;
    const row = options.rows.find(row => row.key === send.row.key);
    const slot = row?.slot;
    const client = options.getClient(send.deviceId);
    if (!client || !row || !slot || slot.project_id !== send.slot.project_id || slot.workspace?.worktree_id !== send.slot.workspace?.worktree_id
      || workspaceReadOnly(slot.workspace) || (!row.canResume && !row.liveReady)) return;
    const next = this.replace(send, { slot, client, phase: row.canResume ? 'restoring' : 'connecting', requestId: undefined, error: undefined });
    if (!next) return;
    if (row.canResume) { void this.resume(next, options); return; }
    this.arm(next);
    const live = options.foreground();
    if (!live || !launchScopeMatches(live.runtime.currentScope, next.deviceId, slot)) {
      this.replace(next, { phase: 'discovering' });
      return;
    }
    const handshake = options.background.handshakeFor(live.channel);
    const { anchor } = next;
    const event = anchor && live.runtime.formalEvents().find(item => item.event_seq === anchor.seq);
    void Promise.resolve(anchor && !event ? live.loader?.fetchEventId(anchor.seq) : event?.event_id).then(id => {
      this.replace(next, { phase: !live.channel.closed && (!anchor || anchor.id === id) ? 'ready' : 'failed', channel: live.channel, handshake });
    }, () => this.replace(next, { phase: 'failed' }));
  };

  private connect(send: ResumeSend, options: Inputs) {
    const { relay, background, channelId, generation } = options;
    const { deviceId, slot, anchor } = send;
    if (!relay || !slot.runtime_instance_id) return;
    const next = this.replace(send, { phase: 'connecting' });
    if (!next) return;
    void background.prepare({ deviceId, relay, generation, endpointId: slot.slot_id, sessionId: slot.session_id,
      runtimeInstanceId: slot.runtime_instance_id }, channelId, anchor).then(entry => {
      const channel = entry?.context.channel;
      const handshake = channel && background.handshakeFor(channel);
      this.replace(next, { phase: handshake ? 'ready' : 'failed', channel, handshake });
    }, () => this.replace(next, { phase: 'failed' }));
  }

  private handoff(send: ResumeSend, options: Inputs) {
    const { background, attachments } = options;
    if (!send.channel || !send.handshake || background.handshakeFor(send.channel) !== send.handshake) {
      this.replace(send, { phase: 'failed' }); return;
    }
    const selected = options.selected === send.row.key;
    const entry = selected ? undefined : background.getReady(send.row.key);
    const live = selected ? options.foreground() : undefined;
    const channel = entry?.context.channel ?? live?.channel;
    const scope = (entry ?? live)?.runtime.currentScope;
    if (!channel || !scope || !launchScopeMatches(scope, send.deviceId, send.slot)) return;
    if (channel !== send.channel || channel.closed || scope.channelId !== channel.channelId || options.blocked(scope)) {
      this.replace(send, { phase: 'failed' }); return;
    }
    if (send.files.length) {
      if (entry && !attachments.snapshotFor(scope)) attachments.connectBackground(scope, frame => channel.send(frame));
      const snapshot = attachments.snapshotFor(scope);
      if (!snapshot || snapshot.capability.status === 'checking' || snapshot.capability.status === 'unknown') return;
      if (snapshot.capability.status !== 'supported' || snapshot.target !== attachmentTargetKey(scope)) {
        this.replace(send, { phase: 'failed' }); return;
      }
    }
    // 在提交前消费意图；同步回执和切页不再有第二次提交机会。
    this.pending.delete(send.row.key);
    this.clearTimer(send);
    const queueExpected = !!entry?.execution?.group_id;
    const handled = send.files.length
      ? attachments.startFor(scope, send.text.trim(), { ...send.context, localCommand: send.localCommand,
        queueExpected: entry ? queueExpected : send.context.queueExpected }, send.files)
      : (entry ? submitInBackground(background, entry, { text: send.text.trim(), clientRequestId: send.id,
        queueExpected, localCommand: send.localCommand }) : options.submit(send)) === 'handled';
    if (!handled) this.pending.set(send.row.key, { ...send, phase: 'failed' });
    else if (!send.files.length) send.context.settleText?.();
    this.publish(new Map(this.pending));
  }

  update(options: Inputs) {
    if (this.current && options.owner !== this.current.owner) {
      this.clear();
      this.publish(new Map());
    }
    this.current = options;
    for (const send of [...this.pending.values()]) {
      if (!options.devices.includes(send.deviceId)) { this.remove(send); continue; }
      if (send.phase === 'restoring' || send.phase === 'failed' || send.phase === 'unknown') continue;
      const { slot, deviceId } = send;
      const row = options.rows.find(row => row.key === send.row.key);
      const runtime = row?.endpoint?.runtime_instance_id;
      if (options.getClient(deviceId) !== send.client || !options.relay || (runtime && runtime !== slot.runtime_instance_id)
        || row?.slot && (row.slot.project_id !== slot.project_id || row.slot.workspace?.worktree_id !== slot.workspace?.worktree_id || workspaceReadOnly(row.slot.workspace))) {
        this.replace(send, { phase: 'failed' });
      } else if (send.phase === 'discovering' && runtime === slot.runtime_instance_id) this.connect(send, options);
      else if (send.phase === 'ready' && runtime === slot.runtime_instance_id) this.handoff(send, options);
    }
  }

  clear() {
    this.current = undefined;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pending.clear();
  }
}

export function useResumeSends(options: Inputs) {
  const [list, publish] = useState<ReadonlyMap<string, ResumeSend>>(() => new Map());
  const [sends] = useState(() => new ResumeSends(publish));
  useLayoutEffect(() => {
    // 等本轮前后台通道和发送门禁的 layout effect 均已更新。
    let active = true;
    queueMicrotask(() => { if (active) sends.update(options); });
    return () => { active = false; };
  });
  useLayoutEffect(() => () => sends.clear(), [sends]);
  return { list, sends };
}
