import { createHash, randomUUID } from 'node:crypto';
import type { AgentSession, AgentSessionEvent, ExtensionError, InputSource } from '@earendil-works/pi-coding-agent';
import { type AttachmentMetadata, type ClientFrame, type ServerFrame, type TimelineEvent, TOOL_DETAILS_CAPABILITY } from '@pi-deck/protocol/session';
import { confirmsNativeUser } from './native-receipt.js';
import { DeliveryJournal, type DeliveryRecord } from './delivery-journal.js';
import { sessionError } from './session.js';
import { SessionOutput, type OutputFrame } from './session-output.js';
import { isAttachmentFrame, isFileFrame, SessionResources } from './session-resources.js';
import { TimelineHistoryPager } from './timeline/history.js';
import { TimelineRequestScope } from './timeline/request_scope.js';
import { TimelineRuntime, type Correlation, type TimelineStarted } from './timeline/runtime.js';
import { SessionStatusExtensions, readSessionStatus, readStatusBranch } from './timeline/session-status-data.js';
import { SessionStatusService, type StatusBinding } from './timeline/session-status-service.js';
import { ToolDetailService } from './timeline/tool_detail_service.js';

const MAX_CHANNELS = 256;
const CHANNEL_TTL_MS = 30 * 60_000;
const MAX_QUEUED_MESSAGES = 24;
const MAX_QUEUED_BYTES = 512 * 1024;

type UserMessage = Extract<ClientFrame, { type: 'user_message' }>;
type StatusRequest = Extract<ClientFrame, { type: 'user_message_status_request' }>;
type Receipt = Extract<ServerFrame, { type: 'user_message_status' }>;
type Channel = { owner: string; advanced: boolean; seen: number };
type Queued = { frame: UserMessage; owner: string; created: number; bytes: number };
type SteerReceipt = { item: Queued; replyId: string; message: object; started?: TimelineStarted };
type Attempt = { owner: string; correlation: Correlation;
  candidate?: { message: object; started: TimelineStarted }; ambiguous: boolean; commandError: boolean; cancelled: boolean; unsupportedUi?: boolean;
  committed?: { id: string; group: string }; attachment?: AttachmentMetadata };

export function senderRef(owner: string): string {
  return createHash('sha256').update(owner).digest('hex').slice(0, 32);
}

export class WorkerConversation {
  readonly timeline: TimelineRuntime;
  private readonly channels = new Map<string, Channel>();
  private readonly receipts: DeliveryJournal;
  private readonly queue: Queued[] = [];
  private readonly steered = new Map<string, SteerReceipt>();
  private liveOutput: SessionOutput;
  private readonly statusService: SessionStatusService;
  private readonly statusBinding: StatusBinding;
  private readonly details: ToolDetailService;
  private readonly statusExtensions = new SessionStatusExtensions();
  private attempt?: Attempt;
  private run?: Promise<void>;
  private closed = false;
  private readonly history: TimelineHistoryPager;
  private readonly requestScope: TimelineRequestScope;
  private didObserveInput = false;
  readonly resources: SessionResources;

  constructor(private readonly session: AgentSession, attachmentRoot?: string,
    private readonly push: (owner: string, frame: ServerFrame) => Promise<boolean> = async () => false,
    dataRoot?: string, private readonly permitTurn: (owner: string, execute: () => Promise<void>) => Promise<boolean> = async (_owner, execute) => {
      await execute(); return true;
    }) {
    this.receipts = new DeliveryJournal(dataRoot, session.sessionId);
    this.liveOutput = this.createLiveOutput();
    this.resources = new SessionResources(session.sessionManager, attachmentRoot, (id, owner) => this.isAdvanced(id, owner));
    this.timeline = new TimelineRuntime({
      prepareStarted: (started, _manager, timeline) => {
        const active = this.attempt;
        return active?.attachment && started.role === 'user' && started.correlation.deliveryToken === active.correlation.deliveryToken
          ? this.resources.bind(started, active.attachment, timeline) : started;
      },
      onPublished: (event, correlation) => this.onPublished(event, correlation),
      onPartial: (partial) => this.liveOutput.output(partial),
    });
    this.timeline.attach(session.sessionManager);
    this.history = new TimelineHistoryPager(session.sessionManager, () => this.timeline.recover(session.sessionManager));
    this.requestScope = new TimelineRequestScope(session.sessionManager);
    this.statusService = new SessionStatusService(async () => readSessionStatus(session,
      session.settingsManager.getCompactionSettings(session.model).enabled, this.statusExtensions.snapshot(),
      await readStatusBranch(session.sessionManager.getCwd())));
    const valid = (frame: { channel_id: string; session_id: string }) => this.channels.get(frame.channel_id)?.advanced === true
      && frame.session_id === this.session.sessionId;
    this.statusBinding = this.statusService.bind(valid, (frame) => this.pushToChannel(frame));
    this.details = new ToolDetailService(this.timeline, valid, (frame) => this.pushToChannel(frame));
  }

  get leaf(): string | null { return this.timeline.leafId; }
  canPublish(): boolean { return this.attempt !== undefined && !this.attempt.cancelled; }
  get isCancelling(): boolean { return this.attempt?.cancelled === true; }
  get canReplace(): boolean { return !this.run && this.queue.length === 0 && !this.session.isStreaming && !this.session.isCompacting; }

  replacementNotice(): () => void {
    const owners = this.owners();
    const notice: ServerFrame = { type: 'bye', protocol_version: 2, session_id: this.session.sessionId, leaf_id: this.leaf, reason: 'session_replaced' };
    return () => { for (const owner of owners) void this.push(owner, notice); };
  }

  noteInput(source: InputSource): void {
    const current = this.attempt;
    if (!current || this.timeline.currentCorrelation() !== current.correlation) return;
    if (source !== 'rpc' || this.didObserveInput) current.ambiguous = true;
    this.didObserveInput = true;
  }

  noteStatus(payload: unknown): void { if (this.statusExtensions.update(payload)) this.statusService.changed(); }

  unsupportedInteraction(): boolean {
    if (!this.attempt) return false;
    this.attempt.unsupportedUi = true;
    return true;
  }

  noteError(error: ExtensionError): void {
    const current = this.attempt;
    if (current && error.event === 'command' && this.timeline.currentCorrelation() === current.correlation) current.commandError = true;
  }

  onEvent(event: AgentSessionEvent): void {
    const manager = this.session.sessionManager;
    switch (event.type) {
      case 'agent_start': this.timeline.onAgentStart(); break;
      case 'message_start': {
        const started = this.timeline.onMessageStart(event.message, manager);
        const attempt = this.attempt;
        if (event.message.role === 'user' && started) {
          const inserted = this.steered.get(started.correlation.deliveryToken ?? '');
          if (inserted?.message === event.message) inserted.started = started;
          else if (attempt && this.timeline.currentCorrelation() === attempt.correlation) {
            if (attempt.candidate) attempt.ambiguous = true;
            else if (started.correlation.deliveryToken === attempt.correlation.deliveryToken) attempt.candidate = { message: event.message, started };
          }
        }
        break;
      }
      case 'message_update': this.timeline.onMessageUpdate(event, manager); break;
      case 'message_end': this.timeline.onMessageEnd(event.message, manager); break;
      case 'turn_end': this.timeline.onTurnEnd(manager); break;
      case 'agent_end':
        if (!event.willRetry) this.timeline.onAgentEnd(event.messages);
        this.statusService.changed();
        break;
      case 'compaction_start': this.compaction('running', event.reason); break;
      case 'compaction_end': {
        if (event.result) {
          const entry = [...manager.getBranch()].reverse().find((item) => item.type === 'compaction');
          if (entry) this.timeline.publishSessionEntry(entry, manager);
        }
        this.compaction(event.aborted ? 'cancelled' : event.result ? 'completed' : 'failed', event.reason);
        this.statusService.changed();
        setImmediate(() => this.schedule());
        break;
      }
      case 'thinking_level_changed': this.statusService.changed(); break;
      case 'tool_execution_start': this.timeline.onToolExecutionStart(event, manager); break;
      case 'tool_execution_update': this.timeline.onToolExecutionUpdate(event, manager); break;
      case 'tool_execution_end': this.timeline.onToolExecutionEnd(event, manager); break;
      case 'entry_appended': this.timeline.publishSessionEntry(event.entry, manager); break;
    }
  }

  replyScope(frame: ClientFrame) {
    return { protocol_version: 2 as const, in_reply_to: frame.id, target_channel_id: frame.channel_id };
  }

  async handle(frame: ClientFrame, owner: string, emit: OutputFrame): Promise<ServerFrame | undefined> {
    const direct = this.replyScope(frame);
    if (frame.type === 'session_hello') {
      if (!this.openChannel(frame.channel_id, owner, frame.tool_details === TOOL_DETAILS_CAPABILITY)) return sessionError(frame, 'invalid_channel', '会话通道不可用');
      const advanced = this.channels.get(frame.channel_id)!.advanced;
      const events = advanced ? this.timeline.recover(this.session.sessionManager) : [];
      if (advanced) { this.requestScope.hello(frame.channel_id); setImmediate(() => this.pushQueue(owner)); }
      return { ...direct, type: 'session_ready', session_id: this.session.sessionId, leaf_id: advanced ? this.leaf : null,
        head_seq: events.length, self_sender_ref: senderRef(owner), ...(advanced ? { tool_details: TOOL_DETAILS_CAPABILITY } : {}) };
    }
    const channel = this.channels.get(frame.channel_id);
    if (channel && channel.owner !== owner) return sessionError(frame, 'invalid_channel', '会话通道不可用');
    if (!channel?.advanced) return;
    channel.seen = Date.now();
    if (frame.session_id !== this.session.sessionId) return sessionError(frame, 'invalid_leaf', '会话已变更');
    if (frame.type === 'session_sync') {
      const frames = this.history.sync({ requestId: frame.id, targetChannelId: frame.channel_id,
        leafId: frame.leaf_id, before: frame.before, limit: frame.limit });
      for (const outgoing of frames) if (!await emit(outgoing)) return sessionError(frame, 'reset_required', '历史传输未完成，请重新同步');
      return;
    }
    const invalid = this.requestScope.invalidReason(frame.channel_id, { sessionId: frame.session_id,
      ...('leaf_id' in frame ? { leafId: frame.leaf_id } : {}) });
    if (invalid) return this.requestScope.resetFrame(frame.channel_id, invalid);
    if (frame.type === 'ping') { this.statusBinding.renew(frame.channel_id); this.details.renew(frame.channel_id); return { ...direct, type: 'pong' }; }
    if (frame.type === 'user_message_status_request') return this.status(frame, this.knownReceipt(owner, frame.client_request_id));
    if (frame.type === 'session_status_subscribe') { this.statusBinding.subscribe(frame); return; }
    if (frame.type === 'tool_details_open') { this.details.open(frame); return; }
    if (frame.type === 'tool_details_close') { this.details.close(frame.channel_id, frame.subscription_id); return; }
    if (frame.type === 'cancel') {
      if (this.attempt?.owner !== owner || this.timeline.currentGroupId !== frame.group_id) return sessionError(frame, 'invalid_message', '当前任务不可停止');
      this.session.clearQueue();
      await this.session.abort();
      return { ...direct, type: 'cancelled' };
    }
    if (frame.type === 'user_message') return this.offer(frame, owner);
    if (frame.type === 'queued_message_clear' || frame.type === 'queued_message_steer') return this.changeQueue(frame, owner);
    if (isAttachmentFrame(frame)) return this.resources.attachment(frame, owner);
    if (isFileFrame(frame)) return this.resources.file(frame, owner);
    if (frame.type === 'user_message_observed') return;
  }

  isAdvanced(channelId: string, owner: string): boolean { const channel = this.channels.get(channelId); return channel?.owner === owner && channel.advanced; }

  async dispose(): Promise<void> {
    this.closed = true; this.cancel(); this.liveOutput.stop(); this.queue.length = 0;
    this.statusService.dispose(); this.details.dispose(); this.channels.clear(); this.steered.clear();
    await this.run;
    await this.resources.dispose();
  }

  revoke(owner: string): void {
    for (const [id, channel] of this.channels) if (channel.owner === owner) this.closeChannel(id);
    for (let index = this.queue.length - 1; index >= 0; index--) if (this.queue[index]?.owner === owner) {
      const [item] = this.queue.splice(index, 1);
      this.receipts.cancel(owner, item!.frame.client_request_id);
    }
    if (this.attempt?.owner === owner) {
      this.cancel();
      this.session.clearQueue();
      void this.session.abort().catch(() => undefined);
    }
    for (const [token, record] of this.steered) if (record.item.owner === owner) {
      this.timeline.unbindSteerMessage(record.message); this.steered.delete(token);
    }
    this.queueChanged();
    void this.resources.revoke(owner).catch(() => undefined);
  }

  cancel(): void { if (this.attempt) this.attempt.cancelled = true; }

  private closeChannel(id: string): void {
    this.channels.delete(id); this.requestScope.close(id); this.statusBinding.close(id); this.details.closeChannel(id);
  }

  private openChannel(id: string, owner: string, advanced: boolean): boolean {
    const now = Date.now();
    for (const [channelId, channel] of this.channels) if (now - channel.seen > CHANNEL_TTL_MS) this.closeChannel(channelId);
    const occupied = this.channels.get(id);
    if (occupied ? occupied.owner !== owner : this.channels.size >= MAX_CHANNELS) return false;
    this.closeChannel(id);
    this.channels.set(id, { owner, advanced, seen: now });
    return true;
  }

  private knownReceipt(owner: string, request: string): DeliveryRecord | undefined {
    const record = this.receipts.get(owner, request);
    if (!record?.committed) return record;
    // 当前分支不能证明该事件时，仅保留防重意图，不将旧分支的消息认领为当前结果。
    const event = this.timeline.recover(this.session.sessionManager).find((event) => event.event_id === record.committed!.id);
    if (event?.kind === 'user' && event.sender_ref === senderRef(owner) && event.group_id === record.committed.group) return record;
    return { fingerprint: record.fingerprint };
  }

  private statusBase(frame: UserMessage | StatusRequest) {
    return { ...this.replyScope(frame), type: 'user_message_status' as const,
      client_request_id: frame.client_request_id, session_id: this.session.sessionId, leaf_id: this.leaf };
  }

  private status(frame: UserMessage | StatusRequest, saved?: { committed?: Attempt['committed']; cancelled?: boolean }): Receipt {
    const base = this.statusBase(frame);
    if (saved?.committed) return { ...base, status: 'committed', message_id: saved.committed.id, group_id: saved.committed.group };
    return { ...base, status: saved?.cancelled ? 'cancelled' : 'unknown_delivery' };
  }

  private onPublished(event: TimelineEvent, correlation: Correlation): void {
    const active = this.attempt;
    const candidate = active?.candidate;
    if (active && !active.cancelled && event.kind === 'user' && candidate && !active.ambiguous && this.didObserveInput && !active.committed
      && event.event_id === candidate.started.eventId && correlation.deliveryToken === active.correlation.deliveryToken
      && confirmsNativeUser(this.session.sessionManager, candidate.message, event.event_id)) {
      active.committed = { id: event.event_id, group: event.group_id };
    }
    const token = correlation.deliveryToken;
    const inserted = token ? this.steered.get(token) : undefined;
    if (token && inserted && event.kind === 'user' && inserted.started?.eventId === event.event_id &&
        confirmsNativeUser(this.session.sessionManager, inserted.message, event.event_id)) {
      this.steered.delete(token);
      const committed = { id: event.event_id, group: event.group_id };
      if (this.receipts.settle(inserted.item.owner, inserted.item.frame.client_request_id, committed)) {
        void this.push(inserted.item.owner, this.status({ ...inserted.item.frame, id: inserted.replyId }, { committed }));
      }
    }
    this.liveOutput.timeline(event);
  }

  private offer(frame: UserMessage, owner: string): ServerFrame {
    if (frame.images?.length || (frame.attachment_ids?.length && frame.streaming_behavior)) return sessionError(frame, 'unsupported_type', '该消息类型不可插入运行中任务');
    const fingerprint = createHash('sha256').update(JSON.stringify([frame.text, frame.attachment_ids ?? [], frame.streaming_behavior])).digest('hex');
    const previous = this.knownReceipt(owner, frame.client_request_id);
    if (previous) return previous.fingerprint === fingerprint ? this.status(frame, previous) : sessionError(frame, 'invalid_message', '投递标识冲突');
    const bytes = Buffer.byteLength(frame.text);
    if (this.queue.length >= MAX_QUEUED_MESSAGES ||
        this.queue.reduce((sum, item) => sum + item.bytes, bytes) > MAX_QUEUED_BYTES) {
      return { ...this.statusBase(frame), status: 'rejected', code: 'queue_full', retryable: true };
    }
    if (!this.receipts.reserve(owner, frame.client_request_id, fingerprint)) {
      return sessionError(frame, 'internal_error', this.receipts.atCapacity ? 'delivery_journal_full' : 'delivery_journal_unavailable');
    }
    const item = { frame, owner, bytes, created: Date.now() };
    if (this.attempt?.owner === owner && frame.streaming_behavior === 'steer') void this.insert(item, frame.id);
    else { this.queue.push(item); this.queueChanged(); setImmediate(() => this.schedule()); }
    return { ...this.statusBase(frame), status: 'received' };
  }

  private async changeQueue(frame: Extract<ClientFrame, { type: 'queued_message_clear' | 'queued_message_steer' }>, owner: string): Promise<ServerFrame> {
    const index = this.queue.findIndex((item) => item.owner === owner && (frame.target_id === undefined || item.frame.client_request_id === frame.target_id));
    if (index < 0) return sessionError(frame, 'invalid_message', '排队消息已离开队列');
    const item = this.queue[index]!;
    if (frame.type === 'queued_message_steer' && (this.attempt?.owner !== owner || item.frame.attachment_ids?.length)) {
      return sessionError(frame, 'unsupported_type', '当前排队消息不能插入');
    }
    this.queue.splice(index, 1);
    this.queueChanged();
    if (frame.type === 'queued_message_steer') {
      const correlated = await this.insert({ ...item, frame: { ...item.frame, channel_id: frame.channel_id } }, frame.id);
      const target = { ...item.frame, id: frame.id, channel_id: frame.channel_id };
      return correlated ? { ...this.statusBase(target), status: 'accepted' } : this.status(target);
    }
    const cancelled = { cancelled: this.receipts.cancel(owner, item.frame.client_request_id) };
    const reply = this.status({ ...item.frame, id: frame.id, channel_id: frame.channel_id }, cancelled);
    if (item.frame.channel_id !== frame.channel_id) void this.push(owner, this.status(item.frame, cancelled));
    return reply;
  }

  private async insert(item: Queued, replyId: string): Promise<boolean> {
    const correlation: Correlation = { deliveryToken: randomUUID(), origin: 'pwa', delivery: 'queued', senderRef: senderRef(item.owner),
      clientRequestId: item.frame.client_request_id, requestId: replyId, channelId: item.frame.channel_id };
    const active = this.attempt;
    const before = this.session.getSteeringMessages().length;
    let updates = 0;
    let captured: Promise<void> | undefined;
    let message: object | undefined;
    const stop = this.session.subscribe((event) => {
      if (event.type !== 'queue_update') return;
      if (++updates !== 1 || before !== 0 || event.steering.length !== 1 || this.timeline.currentCorrelation() !== correlation) return;
      // SDK 1.7 先公开队列变化、后同步登记原生对象；微任务读取对象而非文字。
      captured = Promise.resolve().then(() => {
        const preview = this.session.agent.peekQueuedMessages();
        if (updates === 1 && preview.length === 1 && preview[0]?.role === 'user' && this.attempt === active && !active?.cancelled) {
          message = preview[0];
          this.steered.set(correlation.deliveryToken!, { item, replyId, message });
          this.timeline.bindSteerMessage(message, correlation);
        }
      });
    });
    try { await this.timeline.runWithCorrelation(correlation, () => this.session.steer(item.frame.text, undefined, { source: 'rpc' })); await captured; }
    catch { /* 无可证明的原生候选时保守保持未知。 */ }
    finally { stop(); }
    if (!message && replyId === item.frame.id) void this.push(item.owner, this.status(item.frame));
    return message !== undefined;
  }

  private schedule(): void {
    if (this.closed || this.run || this.session.isStreaming || this.session.isCompacting) return;
    const item = this.queue.shift();
    if (!item) return;
    this.queueChanged();
    this.run = this.permitTurn(item.owner, () => this.prompt(item)).then((allowed) => {
      if (!allowed) this.receipts.cancel(item.owner, item.frame.client_request_id);
    }).catch(() => { void this.push(item.owner, this.status(item.frame)); }).finally(() => {
      this.run = undefined;
      this.schedule();
    });
  }

  private async prompt(item: Queued): Promise<void> {
    const { frame, owner } = item;
    const attempt: Attempt = { owner, ambiguous: false, commandError: false, cancelled: false,
      correlation: { deliveryToken: randomUUID(), origin: 'pwa', delivery: 'normal', senderRef: senderRef(owner),
        requestId: frame.id, channelId: frame.channel_id, clientRequestId: frame.client_request_id } };
    this.attempt = attempt;
    this.didObserveInput = false;
    try {
      let input = frame.text;
      if (frame.attachment_ids?.length) {
        const prepared = this.resources.prepare(frame, owner, senderRef(owner), this.timeline);
        input = prepared.body;
        attempt.attachment = prepared.metadata;
      }
      await this.timeline.runWithCorrelation(attempt.correlation, () => this.session.prompt(input, { source: 'rpc', expandPromptTemplates: true }));
    } catch { /* SDK 拒绝或抛错不证明当前消息未执行。 */ }
    finally {
      this.timeline.onTurnEnd(this.session.sessionManager);
      const committed = attempt.ambiguous ? undefined : attempt.committed;
      const saved = this.receipts.settle(owner, frame.client_request_id, committed) ? { committed } : undefined;
      if (this.attempt === attempt) this.attempt = undefined;
      for (const [token, record] of this.steered) if (record.item.owner === owner) {
        this.timeline.unbindSteerMessage(record.message); this.steered.delete(token);
        if (!this.closed && !attempt.cancelled) void this.push(owner, this.status({ ...record.item.frame, id: record.replyId }));
      }
      await this.liveOutput.flush();
      if (!this.closed && !attempt.cancelled) {
        const reply = attempt.unsupportedUi ? sessionError(frame, 'unsupported_type', 'extension_ui_unsupported')
          : attempt.commandError ? sessionError(frame, 'invalid_message', '扩展命令未完成') : this.status(frame, saved);
        void this.push(owner, reply);
      }
    }
  }

  private owners(): Set<string> {
    const now = Date.now();
    return new Set([...this.channels.values()].filter((channel) => channel.advanced && now - channel.seen <= CHANNEL_TTL_MS).map((channel) => channel.owner));
  }

  private createLiveOutput(): SessionOutput {
    return new SessionOutput((frame) => this.broadcast(frame), () => {
      for (const [id, channel] of this.channels) if (channel.advanced) this.pushToChannel(this.requestScope.resetFrame(id, 'conflict'));
      // 恢复使用新队列，正式记录仍由重新握手后的历史窗口补齐。
      this.liveOutput = this.createLiveOutput();
    });
  }

  private async broadcast(frame: ServerFrame): Promise<boolean> {
    const owners = this.owners();
    if (!this.closed) await Promise.all([...owners].map((owner) => this.push(owner, frame)));
    // 单个失效订阅不能关闭其他 Owner 后续输出；正式历史仍可重新同步。
    return !this.closed;
  }

  private pushToChannel(frame: ServerFrame): boolean {
    if (!('target_channel_id' in frame) || !frame.target_channel_id || this.closed) return false;
    const channel = this.channels.get(frame.target_channel_id);
    if (!channel?.advanced) return false;
    void this.push(channel.owner, frame);
    return true;
  }

  private compaction(status: Extract<ServerFrame, { type: 'compaction_activity' }>['status'],
    reason: Extract<ServerFrame, { type: 'compaction_activity' }>['reason']): void {
    this.liveOutput.output({ protocol_version: 2, type: 'compaction_activity', session_id: this.session.sessionId, leaf_id: this.leaf, status, reason });
  }

  private queueChanged(): void { for (const owner of this.owners()) this.pushQueue(owner); }

  private pushQueue(owner: string): void {
    if (this.closed || !this.owners().has(owner)) return;
    const items = this.queue.filter((item) => item.owner === owner).map((item) => ({ id: item.frame.client_request_id,
      text: item.frame.text, sender_ref: senderRef(owner), editable: true, created_at: item.created }));
    void this.push(owner, { protocol_version: 2, type: 'queued_message_state', session_id: this.session.sessionId,
      leaf_id: this.leaf, snapshot_id: randomUUID(), chunk_index: 0, final: true, items });
  }
}
