import type { ClientFrame, ServerFrame } from "@pi-deck/protocol/session";
import { PeerChannel, type EndpointRouteIdentity } from "../pi-deck/peer-channel";
import type { RelayClient } from "../pi-deck/relay-client";
import type { ConnectionContext } from "./runtime";
import { workspaceSessionKey } from "./active-selection-keys";
import { attachmentTargetKey } from "./attachment-composer";
import { OPERATION_CONFIRMATION_TIMEOUT_MS, type ExecutionSnapshot } from "./operation-feedback";
import { SessionStatusController } from "./session-status";
import { endDisplayBatch, invalidateDisplayContext, scheduleContextInvalidation, sessionStatusPersistence } from "./session-status-persistence";
import { receiveTimelineFrame } from "./timeline-frame-handler";
import { HistoryReadBudget } from "./history-read-budget";
import { TimelineHistoryLoader, type TimelineHistoryLoaderOptions } from "./timeline-history-loader";
import { beginTimelinePersistenceEpoch } from "./timeline-persistence";
import { TimelineRuntime, type TimelineRuntimeChange, type TimelineScope } from "./timeline-runtime";
import { bindLiveHistory, latestTimelineEvent } from "./timeline-store";
import { TimelineEventFragmentAssembler } from "./timeline-transfer";
import { branchCheck, commitTimelineReplacement, watchQueue } from "./use-timeline";
import type { TimelineEvent } from "../pi-deck/protocol-v2/schema";
import type { UnifiedSession } from "./unified-sessions";

export function subscribeSessionStatus(status: SessionStatusController, channel: PeerChannel, runtime: TimelineRuntime) {
  const scope = runtime.currentScope!;
  status.setVisible(!document.hidden);
  status.start({ origin: channel, channelId: channel.channelId, sessionId: scope.sessionId,
    get leafId() { return runtime.currentScope?.leafId ?? null; }, send: frame => channel.send(frame),
    onStatus: sessionStatusPersistence(runtime, () => !channel.closed) });
}

export type RetainedSession = {
  context: ConnectionContext;
  status: SessionStatusController;
  runtime: TimelineRuntime;
  fragments: TimelineEventFragmentAssembler | null;
  execution: ExecutionSnapshot | null;
};
type SessionReady = Extract<ServerFrame, { type: "session_ready" }>;
type PreparationTarget = Omit<ConnectionContext, "channel"> & { sessionId: string };
type Anchor = { seq: number; id: string };
type Preparation = { anchor?: Anchor; retained?: boolean; promise: Promise<RetainedSession | null>; resolve: (entry: RetainedSession | null) => void };
type Entry = RetainedSession & {
  key: string;
  watch?: ReturnType<typeof watchQueue>;
  loader?: TimelineHistoryLoader;
  hello?: { id: string; timer: ReturnType<typeof setTimeout> };
  invalidated?: boolean;
  preparation?: Preparation;
};
type Callbacks = {
  active: (frame: ServerFrame, context: ConnectionContext) => void;
  canSend: (frame: ClientFrame, context: ConnectionContext) => boolean;
  onMalformed: (reason: string, context: ConnectionContext) => void;
  noteReply: (key: string, event: TimelineEvent) => void;
  history: () => void;
  receiveAttachment?: (scope: TimelineScope, frame: ServerFrame) => boolean;
  disconnected?: (scope: TimelineScope) => void;
};

/** 持有已打开或用户已点击发送的会话；保留原通道和数据，不维护视口。 */
export class BackgroundSessions {
  private readonly entries = new Map<PeerChannel, Entry>();
  private readonly negotiated = new WeakMap<PeerChannel, SessionReady>();
  constructor(private readonly callbacks: Callbacks) {}

  connect({ deviceId, endpointId, runtimeInstanceId, relay, generation }: Omit<ConnectionContext, "channel">, channelId: string) {
    const endpoint = { deviceId, endpointId, runtimeInstanceId };
    let helloId: string | undefined;
    const channel: PeerChannel = new PeerChannel({ relay, endpoint, channelId,
      canSend: frame => {
        if (!this.callbacks.canSend(frame, context)) return false;
        if (frame.type === "session_hello") {
          helloId = frame.id;
          this.negotiated.delete(channel);
        }
        return true;
      },
      onFrame: frame => {
        // 前台握手后再驻留的通道，同样只能凭关联的 ready 判断能力。
        if (!channel.closed && frame.type === "session_ready" && frame.in_reply_to === helloId && frame.target_channel_id === channelId) {
          helloId = undefined;
          if (frame.tool_details === 1) this.negotiated.set(channel, frame);
        }
        if (frame.type === "reset" || frame.type === "bye") this.negotiated.delete(channel);
        this.route(frame, context);
      },
      onMalformed: reason => {
        const entry = this.entries.get(channel);
        if (entry) this.close(entry);
        else this.callbacks.onMalformed(reason, context);
      },
    });
    const context: ConnectionContext = { ...endpoint, generation, relay, channel };
    return context;
  }

  retain(session: RetainedSession) {
    const scope = session.runtime.currentScope!;
    const key = workspaceSessionKey(scope.deviceId, scope.endpointId, scope.sessionId);
    const entry = { ...session, key };
    this.entries.set(entry.context.channel, entry);
    this.watch(entry);
  }

  /** 恢复已确认后才允许在后台打开原运行代；这一步不接管输入，也不发送消息。 */
  prepare(target: PreparationTarget, channelId: string, anchor: Anchor | undefined): Promise<RetainedSession | null> {
    if (target.relay.state !== "open") return Promise.resolve(null);
    const key = workspaceSessionKey(target.deviceId, target.endpointId, target.sessionId);
    for (const entry of this.entries.values()) {
      if (entry.key !== key) continue;
      const { context } = entry;
      if (context.relay === target.relay && context.runtimeInstanceId === target.runtimeInstanceId && !context.channel.closed) {
        const pending = entry.preparation;
        if (pending) return pending.anchor?.seq === anchor?.seq && pending.anchor?.id === anchor?.id ? pending.promise : Promise.resolve(null);
        if (this.readyScope(entry)) return this.checkRetainedAnchor(entry, anchor);
      }
      this.close(entry);
    }
    let context: ConnectionContext;
    try { context = this.connect(target, channelId); } catch { return Promise.resolve(null); }
    const runtime = new TimelineRuntime();
    runtime.presenting = false;
    const preparation = { ...Promise.withResolvers<RetainedSession | null>(), anchor };
    const entry: Entry = { context, runtime, key, status: new SessionStatusController(), fragments: null, execution: null, preparation };
    this.entries.set(context.channel, entry);
    try { this.hello(entry, true); } catch { this.close(entry); }
    return preparation.promise;
  }

  private readyScope(entry: Entry) {
    const { context, runtime } = entry;
    const scope = runtime.currentScope;
    const ready = this.negotiated.get(context.channel);
    if (!scope || !ready || entry.preparation || entry.hello || entry.loader || entry.invalidated || runtime.replacing
      || context.channel.closed || context.relay.state !== "open" || ready.session_id !== scope.sessionId
      || scope.deviceId !== context.deviceId || scope.endpointId !== context.endpointId
      || scope.runtimeInstanceId !== context.runtimeInstanceId || scope.channelId !== context.channel.channelId) return undefined;
    return scope;
  }

  /** 同一通道换支后会重新握手；旧分支的发送许可不能沿用到下一次 ready。 */
  handshakeFor(channel: PeerChannel) {
    return channel.closed ? undefined : this.negotiated.get(channel)?.in_reply_to;
  }

  getReady(key: string): RetainedSession | undefined {
    for (const entry of this.entries.values()) if (entry.key === key && this.readyScope(entry)) return entry;
  }

  findReadyUpload(target: string): RetainedSession | undefined {
    for (const entry of this.entries.values()) {
      const scope = this.readyScope(entry);
      if (scope && attachmentTargetKey(scope) === target) return entry;
    }
  }

  private watch(entry: Entry) {
    const { channel } = entry.context;
    const watch: ReturnType<typeof watchQueue> = watchQueue(entry.runtime,
      () => this.entries.get(channel) === entry && entry.watch === watch && !channel.closed, () => this.hello(entry));
    entry.watch = watch;
    watch.watch();
  }

  private endHello(entry: Entry) {
    if (entry.hello) clearTimeout(entry.hello.timer);
    entry.hello = undefined;
  }

  private settlePreparation(entry: Entry, accepted: boolean) {
    const pending = entry.preparation;
    entry.preparation = undefined;
    pending?.resolve(accepted && this.readyScope(entry) ? entry : null);
  }

  private release(entry: Entry) {
    this.endHello(entry);
    this.settlePreparation(entry, false);
    this.entries.delete(entry.context.channel);
    entry.loader?.dispose();
    entry.watch?.dispose();
    entry.loader = undefined;
    entry.watch = undefined;
  }

  private disconnectEntry(entry: Entry, reason: "leave" | "invalidate") {
    endDisplayBatch(entry.runtime, reason);
    const { channel } = entry.context;
    const scope = entry.runtime.currentScope;
    entry.status.disconnect(false);
    // 关闭后才通知，上传交接不能在取消回调中重新取得这个通道。
    if (!channel.closed) {
      channel.close();
      if (scope) this.callbacks.disconnected?.(scope);
    }
    beginTimelinePersistenceEpoch(entry.runtime);
    entry.runtime.markDisconnected();
  }

  private close(entry: Entry, reason: "leave" | "invalidate" = "invalidate") {
    if (this.entries.get(entry.context.channel) !== entry) return;
    this.release(entry);
    this.disconnectEntry(entry, reason);
  }

  clear(deviceId?: string) {
    for (const entry of this.entries.values()) if (!deviceId || entry.context.deviceId === deviceId) this.close(entry, deviceId ? "invalidate" : "leave");
  }

  pendingScopes() { return [...this.entries.values()].flatMap(entry => entry.runtime.pendingScopes()); }

  setVisible(visible: boolean) {
    for (const entry of this.entries.values()) entry.status.setVisible(visible);
  }

  has(row: UnifiedSession) {
    for (const entry of this.entries.values()) {
      if (entry.key === row.key && entry.context.runtimeInstanceId === row.endpoint?.runtime_instance_id && !entry.context.channel.closed) return true;
    }
    return false;
  }

  take(target: EndpointRouteIdentity, relay: RelayClient, sessionId?: string) {
    for (const entry of this.entries.values()) {
      const { context } = entry;
      if (context.deviceId !== target.deviceId || context.endpointId !== target.endpointId || entry.preparation) continue;
      if (context.runtimeInstanceId !== target.runtimeInstanceId || sessionId && entry.runtime.currentScope?.sessionId !== sessionId) {
        this.close(entry);
        continue;
      }
      const ready = !context.channel.closed && context.relay === relay && !entry.hello && !entry.loader && !entry.invalidated
        && !entry.runtime.replacing && entry.runtime.currentScope !== null;
      if (ready) this.release(entry);
      else this.close(entry, "leave");
      return { entry, ready };
    }
  }

  disconnect() {
    for (const entry of this.entries.values()) {
      if (entry.preparation && !entry.preparation.retained) { this.close(entry); continue; }
      this.endHello(entry);
      this.settlePreparation(entry, false);
      entry.watch?.dispose();
      entry.loader?.dispose();
      entry.watch = undefined;
      entry.loader = undefined;
      this.disconnectEntry(entry, "leave");
    }
  }

  reconcile(relay: RelayClient | null, paired: ReadonlySet<string>, confirmed: readonly string[], rows: readonly UnifiedSession[], active: string | null) {
    for (const entry of [...this.entries.values()]) {
      const { context, key } = entry;
      if (!paired.has(context.deviceId) || relay && relay.ownerId !== context.relay.ownerId) { this.close(entry); continue; }
      if (entry.preparation && relay && context.relay !== relay) { this.close(entry); continue; }
      if (!relay || relay.state !== "open" || !confirmed.includes(context.deviceId) || key === active && !entry.preparation) continue;
      const row = rows.find(candidate => candidate.key === key);
      if (!row?.endpoint) {
        const matching = rows.filter(candidate => candidate.deviceId === context.deviceId && candidate.endpointId === context.endpointId && candidate.endpoint);
        if (!matching.some(candidate => !candidate.sessionId)) this.close(entry, matching.length ? "invalidate" : "leave");
        continue;
      }
      const runtimeInstanceId = row.endpoint.runtime_instance_id;
      if (entry.preparation) {
        if (context.runtimeInstanceId !== runtimeInstanceId || context.channel.closed) this.close(entry);
        continue;
      }
      if (!context.channel.closed && context.relay === relay && context.runtimeInstanceId === runtimeInstanceId || document.hidden) continue;
      this.close(entry, context.runtimeInstanceId === runtimeInstanceId ? "leave" : "invalidate");
      entry.context = this.connect({ ...context, runtimeInstanceId, relay }, context.channel.channelId);
      this.entries.set(entry.context.channel, entry);
      this.hello(entry);
    }
  }

  private hello(entry: Entry, initialPrepare = false, previousScope = entry.runtime.currentScope) {
    // 正在准备的发送只认原握手；常规后台改分支仍沿用原来的重订阅流程。
    if (entry.preparation && !initialPrepare) { this.close(entry, "leave"); return; }
    const { channel } = entry.context;
    if (previousScope) endDisplayBatch(entry.runtime, entry.invalidated ? "invalidate" : "leave");
    const id = crypto.randomUUID();
    this.endHello(entry);
    entry.hello = { id, timer: setTimeout(() => this.close(entry, "leave"), OPERATION_CONFIRMATION_TIMEOUT_MS) };
    entry.status.disconnect(false);
    if (previousScope) this.callbacks.disconnected?.(previousScope);
    entry.watch?.dispose();
    entry.loader?.dispose();
    entry.watch = undefined;
    entry.loader = undefined;
    entry.fragments = null;
    if (!channel.send({ protocol_version: 2, type: "session_hello", id, channel_id: channel.channelId, tool_details: 1 })) this.close(entry, "leave");
  }

  route(frame: ServerFrame, context: ConnectionContext) {
    const { channel } = context;
    if (channel.closed || "target_channel_id" in frame && frame.target_channel_id !== channel.channelId) return;
    const entry = this.entries.get(channel);
    if (!entry) { this.callbacks.active(frame, context); return; }
    if (entry.hello && frame.type === "protocol_error" && frame.in_reply_to === entry.hello.id) { this.close(entry); return; }
    if (frame.type === "session_ready") {
      if (!entry.hello || frame.in_reply_to !== entry.hello.id) return;
      if (workspaceSessionKey(context.deviceId, context.endpointId, frame.session_id) !== entry.key
        || entry.preparation && frame.tool_details !== 1) { this.close(entry); return; }
      this.endHello(entry);
      void this.synchronize(entry, frame).catch(() => { if (this.entries.get(channel) === entry) this.close(entry); });
      return;
    }
    if (entry.hello || entry.loader?.receive(frame)) return;
    if (entry.status.channelExpired(frame, channel)) { this.hello(entry); return; }
    if (entry.status.configuration?.receive(frame) || entry.status.receive(frame, channel)) return;
    const { runtime } = entry;
    const scope = runtime.currentScope;
    if (!scope || "session_id" in frame && scope.sessionId !== frame.session_id) return;
    if (frame.type === "reset" || frame.type === "bye") {
      if (frame.type === "reset" && frame.reason === "branch_changed") invalidateDisplayContext(runtime);
      if (frame.type === "bye" || frame.reason === "session_replaced" || entry.preparation) {
        this.close(entry, frame.type === "bye" && frame.reason !== "session_replaced" ? "leave" : "invalidate");
        return;
      }
      entry.invalidated = true;
      endDisplayBatch(runtime, "invalidate");
      runtime.invalidateScope();
      this.hello(entry, false, scope);
      return;
    }
    if (frame.type === "execution_state") { entry.execution = frame; return; }
    if (!entry.invalidated && !runtime.replacing && "target_channel_id" in frame
      && (frame.type.startsWith("attachment_") || frame.type === "protocol_error")
      && this.callbacks.receiveAttachment?.(scope, frame)) return;
    if (frame.type === "protocol_error" && runtime.consumeDeliveryStatusError(frame)) return;
    const fragmentAssemblerRef = { current: entry.fragments };
    receiveTimelineFrame(frame, {
      runtime, fragmentAssemblerRef, isCurrent: () => this.entries.has(channel),
      applyTimelineChange: change => this.applyChange(entry, change),
      onHistoryChanged: this.callbacks.history, setLastSyncedAt() {}, receiveRealtimeOutput() {}, setError() {},
    });
    entry.fragments = fragmentAssemblerRef.current;
  }

  applySubmission(session: RetainedSession, change: TimelineRuntimeChange): void {
    const entry = this.entries.get(session.context.channel);
    if (entry === session && this.readyScope(entry)) this.applyChange(entry, change);
  }

  private applyChange(entry: Entry, change: TimelineRuntimeChange) {
    const { channel } = entry.context;
    const scope = entry.runtime.currentScope;
    entry.watch?.watch();
    for (const ack of change.observed) {
      if (ack.type === "user_message_observed" && ack.channel_id === channel.channelId && ack.session_id === scope?.sessionId) channel.send(ack);
    }
    if (change.newLiveEvent) for (const event of change.committed) this.callbacks.noteReply(entry.key, event);
  }

  private historyLoader(entry: Entry, scope: TimelineScope, headSeq: number,
    callbacks?: Pick<TimelineHistoryLoaderOptions, "load" | "onPage">) {
    return new TimelineHistoryLoader({ scope, headSeq, send: frame => entry.context.channel.send(frame),
      currentLeafId: () => entry.runtime.currentScope?.leafId ?? null,
      load: callbacks?.load ?? (async () => []), onPage: callbacks?.onPage ?? (() => {}),
      persist: async () => {}, onState() {}, onError() {} });
  }

  private async matchesAnchor(runtime: TimelineRuntime, anchor: Anchor | undefined, loader: TimelineHistoryLoader, budget: HistoryReadBudget) {
    if (!anchor) return true;
    const event = runtime.formalEvents().find(item => item.event_seq === anchor.seq);
    return (event?.event_id ?? await loader.fetchEventId(anchor.seq, budget)) === anchor.id;
  }

  private checkRetainedAnchor(entry: Entry, anchor: Anchor | undefined): Promise<RetainedSession | null> {
    if (!anchor) return Promise.resolve(entry);
    const { context, runtime } = entry;
    const events = runtime.formalEvents();
    const event = events.find(item => item.event_seq === anchor.seq);
    if (event) return Promise.resolve(event.event_id === anchor.id ? entry : null);
    const { channel } = context;
    const headSeq = events.reduce((head, item) => Math.max(head, item.event_seq ?? 0), this.negotiated.get(channel)!.head_seq);
    if (anchor.seq > headSeq) return Promise.resolve(null);
    const loader = this.historyLoader(entry, runtime.currentScope!, headSeq);
    const preparation = { ...Promise.withResolvers<RetainedSession | null>(), anchor, retained: true };
    entry.preparation = preparation;
    entry.loader = loader;
    const finish = (accepted: boolean) => {
      if (this.entries.get(channel) !== entry || entry.loader !== loader) return;
      loader.dispose();
      entry.loader = undefined;
      this.settlePreparation(entry, accepted);
    };
    void this.matchesAnchor(runtime, anchor, loader, new HistoryReadBudget()).then(finish, () => finish(false));
    return preparation.promise;
  }

  /** 与当前视图使用同一检查点、分页、持久化和队列实现。 */
  private async synchronize(entry: Entry, ready: SessionReady) {
    const { context, runtime } = entry;
    const { channel } = context;
    const { preparation } = entry;
    entry.execution = ready;
    const scope: TimelineScope = { deviceId: context.deviceId, endpointId: context.endpointId, runtimeInstanceId: context.runtimeInstanceId,
      sessionId: ready.session_id, leafId: ready.leaf_id, channelId: channel.channelId, selfSenderRef: ready.self_sender_ref };
    const headSeq = ready.head_seq;
    if (preparation?.anchor && preparation.anchor.seq > headSeq) { this.close(entry); return; }
    const { plan, sequenceRegressed } = runtime.prepareLive(scope, headSeq);
    if (preparation && (entry.invalidated || sequenceRegressed)) { this.close(entry); return; }
    const writer = bindLiveHistory(scope);
    const epoch = beginTimelinePersistenceEpoch(runtime, writer);
    if (!runtime.replacing) runtime.stageAppend();
    const current = () => this.entries.get(channel) === entry && entry.loader === loader && !channel.closed;
    const send = channel.send.bind(channel);
    const onBranchMismatch = () => {
      if (!current()) return;
      if (preparation) { this.close(entry); return; }
      entry.invalidated = true;
      endDisplayBatch(runtime, "invalidate");
      runtime.invalidateScope();
      this.hello(entry, false, scope);
    };
    const loader: TimelineHistoryLoader = this.historyLoader(entry, scope, headSeq, {
      load: (target, range) => branch.cached(target, range, this.callbacks.history),
      onPage: rows => { if (current()) runtime.prependHistory(rows); },
    });
    entry.loader = loader;
    this.watch(entry);
    if (!preparation) subscribeSessionStatus(entry.status, channel, runtime);
    const budget = new HistoryReadBudget();
    if (preparation) {
      // 常规核对会裁剪回退的缓存尾部；自动交接必须先停，不主动换支或裁剪原历史。
      const localHead = await budget.run(() => latestTimelineEvent(scope));
      if (!current()) return;
      if ((localHead?.event_seq ?? 0) > headSeq) {
        if (writer.started) void scheduleContextInvalidation(runtime, scope, epoch, writer.started).catch(() => {});
        this.close(entry);
        return;
      }
    }
    const stale = !!entry.invalidated || sequenceRegressed;
    const branch = branchCheck(runtime, epoch, { scope, headSeq, send, onBranchMismatch, onHistoryChanged: this.callbacks.history }, stale, current, () => {}, sequenceRegressed);
    const cached = await branch.prepare(budget);
    if (!current()) return;
    if (cached.stale && (preparation || plan.mode === "append" && plan.earliestSeq !== null)) { onBranchMismatch(); return; }
    if (!await branch.verify(loader, budget, () => {}) || plan.startSeq !== null && !await loader.loadRange(plan.startSeq, plan.endSeq, budget)
      || preparation && !await this.matchesAnchor(runtime, preparation.anchor, loader, budget)) {
      if (current()) this.close(entry);
      return;
    }
    if (!current()) return;
    const change = await commitTimelineReplacement(runtime, epoch, cached.stale, !cached.stale && plan.mode === "append", budget, current);
    if (!current()) return;
    if (!change) { this.close(entry); return; }
    this.applyChange(entry, change);
    if (!current()) return;
    entry.loader = undefined;
    entry.invalidated = false;
    loader.dispose();
    if (preparation) subscribeSessionStatus(entry.status, channel, runtime);
    this.callbacks.history();
    this.settlePreparation(entry, true);
  }
}
