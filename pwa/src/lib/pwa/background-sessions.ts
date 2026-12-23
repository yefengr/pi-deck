import type { ClientFrame, ServerFrame } from "@pi-deck/protocol/session";
import { PeerChannel, type EndpointRouteIdentity } from "../pi-deck/peer-channel";
import type { RelayClient } from "../pi-deck/relay-client";
import type { ConnectionContext } from "./runtime";
import { workspaceSessionKey } from "./active-selection-keys";
import { OPERATION_CONFIRMATION_TIMEOUT_MS, type ExecutionSnapshot } from "./operation-feedback";
import { SessionStatusController } from "./session-status";
import { sessionStatusPersistence } from "./session-status-persistence";
import { receiveTimelineFrame } from "./timeline-frame-handler";
import { HistoryReadBudget } from "./history-read-budget";
import { TimelineHistoryLoader } from "./timeline-history-loader";
import { beginTimelinePersistenceEpoch } from "./timeline-persistence";
import type { TimelineRuntime, TimelineScope } from "./timeline-runtime";
import { bindLiveHistory, invalidateTimelineSessionContext } from "./timeline-store";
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
type Entry = RetainedSession & {
  key: string;
  watch?: ReturnType<typeof watchQueue>;
  loader?: TimelineHistoryLoader;
  hello?: { id: string; timer: ReturnType<typeof setTimeout> };
  invalidated?: boolean;
};
type Callbacks = {
  active: (frame: ServerFrame, context: ConnectionContext) => void;
  canSend: (frame: ClientFrame, context: ConnectionContext) => boolean;
  onMalformed: (reason: string, context: ConnectionContext) => void;
  noteReply: (key: string, event: TimelineEvent) => void;
  history: () => void;
};

/** 这里只持有已经由用户打开过的会话。展示层切走后保留原通道和数据，不再维护它的视口。 */
export class BackgroundSessions {
  private readonly entries = new Map<PeerChannel, Entry>();
  constructor(private readonly callbacks: Callbacks) {}

  connect({ deviceId, endpointId, runtimeInstanceId, relay, generation }: Omit<ConnectionContext, "channel">, channelId: string) {
    const endpoint = { deviceId, endpointId, runtimeInstanceId };
    const channel: PeerChannel = new PeerChannel({ relay, endpoint, channelId,
      canSend: frame => this.callbacks.canSend(frame, context),
      onFrame: frame => this.route(frame, context),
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

  private watch(entry: Entry) {
    const { channel } = entry.context;
    entry.watch = watchQueue(entry.runtime, () => this.entries.has(channel), () => this.hello(entry));
    entry.watch.watch();
  }

  private endHello(entry: Entry) {
    if (entry.hello) clearTimeout(entry.hello.timer);
    entry.hello = undefined;
  }

  private release(entry: Entry) {
    this.endHello(entry);
    this.entries.delete(entry.context.channel);
    entry.loader?.dispose();
    entry.watch?.dispose();
    entry.loader = undefined;
    entry.watch = undefined;
  }

  private close(entry: Entry) {
    this.release(entry);
    entry.status.disconnect(false);
    entry.context.channel.close();
    beginTimelinePersistenceEpoch(entry.runtime);
    entry.runtime.markDisconnected();
  }

  clear(deviceId?: string) {
    for (const entry of this.entries.values()) if (!deviceId || entry.context.deviceId === deviceId) this.close(entry);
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
      if (context.deviceId !== target.deviceId || context.endpointId !== target.endpointId) continue;
      if (context.runtimeInstanceId !== target.runtimeInstanceId || sessionId && entry.runtime.currentScope?.sessionId !== sessionId) {
        this.close(entry);
        continue;
      }
      const ready = !context.channel.closed && context.relay === relay && !entry.hello && !entry.loader && !entry.invalidated;
      if (ready) this.release(entry);
      else this.close(entry);
      return { entry, ready };
    }
  }

  disconnect() {
    for (const entry of this.entries.values()) {
      this.endHello(entry);
      entry.status.disconnect(false);
      entry.context.channel.close();
      entry.watch?.dispose();
      entry.loader?.dispose();
      beginTimelinePersistenceEpoch(entry.runtime);
      entry.runtime.markDisconnected();
    }
  }

  reconcile(relay: RelayClient | null, paired: ReadonlySet<string>, confirmed: readonly string[], rows: readonly UnifiedSession[], active: string | null) {
    for (const entry of [...this.entries.values()]) {
      const { context, key } = entry;
      if (!paired.has(context.deviceId) || relay && relay.ownerId !== context.relay.ownerId) { this.close(entry); continue; }
      if (!relay || relay.state !== "open" || !confirmed.includes(context.deviceId) || key === active) continue;
      const row = rows.find(candidate => candidate.key === key);
      if (!row?.endpoint) {
        if (!rows.some(candidate => candidate.deviceId === context.deviceId && candidate.endpointId === context.endpointId && candidate.endpoint && !candidate.sessionId)) this.close(entry);
        continue;
      }
      const runtimeInstanceId = row.endpoint.runtime_instance_id;
      if (!context.channel.closed && context.relay === relay && context.runtimeInstanceId === runtimeInstanceId || document.hidden) continue;
      this.close(entry);
      entry.context = this.connect({ ...context, runtimeInstanceId, relay }, context.channel.channelId);
      this.entries.set(entry.context.channel, entry);
      this.hello(entry);
    }
  }

  private hello(entry: Entry) {
    entry.status.disconnect(false);
    entry.watch?.dispose();
    entry.loader?.dispose();
    entry.loader = undefined;
    entry.fragments = null;
    const { channel } = entry.context;
    const id = crypto.randomUUID();
    this.endHello(entry);
    entry.hello = { id, timer: setTimeout(() => this.close(entry), OPERATION_CONFIRMATION_TIMEOUT_MS) };
    if (!channel.send({ protocol_version: 2, type: "session_hello", id, channel_id: channel.channelId, tool_details: 1 })) this.close(entry);
  }

  route(frame: ServerFrame, context: ConnectionContext) {
    const { channel } = context;
    const entry = this.entries.get(channel);
    if (!entry) { this.callbacks.active(frame, context); return; }
    if (channel.closed) return;
    if (entry.hello && frame.type === "protocol_error" && frame.in_reply_to === entry.hello.id) { this.close(entry); return; }
    if (frame.type === "session_ready") {
      if (!entry.hello || frame.in_reply_to !== entry.hello.id) return;
      if (workspaceSessionKey(context.deviceId, context.endpointId, frame.session_id) !== entry.key) { this.close(entry); return; }
      this.endHello(entry);
      void this.synchronize(entry, frame).catch(() => { if (this.entries.get(channel) === entry) this.close(entry); });
      return;
    }
    if (entry.hello || entry.loader?.receive(frame)) return;
    if (entry.status.channelExpired(frame, channel)) { this.hello(entry); return; }
    if (entry.status.receive(frame, channel)) return;
    const { runtime, key } = entry;
    const scope = runtime.currentScope;
    if (!scope || "session_id" in frame && scope.sessionId !== frame.session_id) return;
    if (frame.type === "reset" || frame.type === "bye") {
      if (frame.type === "bye" || frame.reason === "session_replaced") { this.close(entry); return; }
      entry.invalidated = true;
      if (frame.reason === "branch_changed") void invalidateTimelineSessionContext(scope).catch(() => {});
      runtime.invalidateScope();
      this.hello(entry);
      return;
    }
    if (frame.type === "execution_state") { entry.execution = frame; return; }
    if (frame.type === "protocol_error" && runtime.consumeDeliveryStatusError(frame)) return;
    const fragmentAssemblerRef = { current: entry.fragments };
    receiveTimelineFrame(frame, {
      runtime, fragmentAssemblerRef, isCurrent: () => this.entries.has(channel),
      applyTimelineChange: change => {
        entry.watch?.watch();
        for (const ack of change.observed) channel.send(ack);
        if (change.newLiveEvent) for (const event of change.committed) this.callbacks.noteReply(key, event);
      },
      onHistoryChanged: this.callbacks.history, setLastSyncedAt() {}, receiveRealtimeOutput() {}, setError() {},
    });
    entry.fragments = fragmentAssemblerRef.current;
  }

  /** 只有通道失效或权威分支改变才补缺；与当前视图使用同一检查点、分页、持久化和队列实现。 */
  private async synchronize(entry: Entry, ready: Extract<ServerFrame, { type: "session_ready" }>) {
    const { context, runtime } = entry;
    const { channel } = context;
    entry.execution = ready;
    const scope: TimelineScope = { deviceId: context.deviceId, endpointId: context.endpointId, runtimeInstanceId: context.runtimeInstanceId,
      sessionId: ready.session_id, leafId: ready.leaf_id, channelId: channel.channelId, selfSenderRef: ready.self_sender_ref };
    const headSeq = ready.head_seq;
    const epoch = beginTimelinePersistenceEpoch(runtime, bindLiveHistory(scope));
    const { plan, sequenceRegressed } = runtime.prepareLive(scope, headSeq);
    if (!runtime.replacing) runtime.stageAppend();
    const current = () => this.entries.get(channel) === entry && entry.loader === loader && !channel.closed;
    const send = channel.send.bind(channel);
    const onBranchMismatch = () => {
      if (!current()) return;
      entry.invalidated = true;
      runtime.invalidateScope();
      this.hello(entry);
    };
    const stale = !!entry.invalidated || sequenceRegressed;
    const branch = branchCheck(runtime, epoch, { scope, headSeq, send, onBranchMismatch, onHistoryChanged: this.callbacks.history }, stale, current, () => {}, sequenceRegressed);
    const loader: TimelineHistoryLoader = new TimelineHistoryLoader({ scope, headSeq, send, currentLeafId: () => runtime.currentScope?.leafId ?? null,
      load: (target, range) => branch.cached(target, range, this.callbacks.history), persist: async () => {},
      onPage: rows => { if (current()) runtime.prependHistory(rows); }, onState() {}, onError() {} });
    entry.loader = loader;
    this.watch(entry);
    subscribeSessionStatus(entry.status, channel, runtime);
    const budget = new HistoryReadBudget();
    const cached = await branch.prepare(budget);
    if (!current()) return;
    if (cached.stale && plan.mode === "append" && plan.earliestSeq !== null) { onBranchMismatch(); return; }
    if (!await branch.verify(loader, budget, () => {}) || plan.startSeq !== null && !await loader.loadRange(plan.startSeq, plan.endSeq, budget)) {
      if (current()) this.close(entry);
      return;
    }
    if (!current()) return;
    const change = await commitTimelineReplacement(runtime, epoch, cached.stale, !cached.stale && plan.mode === "append", budget, current);
    if (!current()) return;
    if (!change) { this.close(entry); return; }
    for (const ack of change.observed) channel.send(ack);
    entry.loader = undefined;
    entry.invalidated = false;
    loader.dispose();
    this.callbacks.history();
  }
}
