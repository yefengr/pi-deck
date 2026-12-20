import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentSession, AgentSessionEvent, ExtensionError, InputSource } from '@earendil-works/pi-coding-agent';
import { type AttachmentMetadata, type ClientFrame, MODEL_THINKING_LEVELS_CAPABILITY, SESSION_RELOAD_BUSY,
  SESSION_WITHDRAW_BUSY, SESSION_WITHDRAW_FAILED, SESSION_WITHDRAW_INVALID_TARGET, SESSION_WITHDRAW_QUEUE_NOT_EMPTY,
  type ServerFrame, type TimelineEvent, TOOL_DETAILS_CAPABILITY } from '@pi-deck/protocol/session';
import { AgentRetry } from './agent-retry.js';
import { getExtensionCommand, isSessionReloadCommand, listCommands } from './commands.js';
import { ExtensionCommandRun, type CommandDisposition } from './extension-command-run.js';
import { confirmsNativeUser } from './native-receipt.js';
import { DeliveryJournal, type DeliveryRecord } from './delivery-journal.js';
import { sessionError, unsupportedUiNotice } from './session.js';
import { autoSessionTitle } from './auto-session-title.js';
import { isSessionNameCommand, readSessionName, renameSession } from './session-name.js';
import { SessionExecution } from './session-execution.js';
import { SessionOutput, type OutputFrame } from './session-output.js';
import { type ReloadRequest, sdkReloadBusy, SessionReloadTask } from './session-reload.js';
import { isAttachmentFrame, isFileFrame, SessionResources } from './session-resources.js';
import { prepareWithdrawDraft, SessionWithdrawTask, type WithdrawOutcome, type WithdrawRequest } from './session-withdraw.js';
import { TimelineHistoryPager } from './timeline/history.js';
import { TimelineRequestScope } from './timeline/request_scope.js';
import { TimelineRuntime, type Correlation, type TimelineStarted } from './timeline/runtime.js';
import { managers, sessionBuses } from './runtime.js';
import { SessionStatusExtensions, readSessionStatus, readStatusBranch } from './timeline/session-status-data.js';
import { SessionStatusService, type StatusBinding } from './timeline/session-status-service.js';
import { ToolDetailService } from './timeline/tool_detail_service.js';

const MAX_CHANNELS = 256;
const CHANNEL_TTL_MS = 30 * 60_000;
const MAX_QUEUED_MESSAGES = 24;
const MAX_QUEUED_BYTES = 512 * 1024;
const WITHDRAW_BACKGROUND_STOP_TIMEOUT_MS = 30_000;

type UserMessage = Extract<ClientFrame, { type: 'user_message' }>;
type StatusRequest = Extract<ClientFrame, { type: 'user_message_status_request' }>;
type Receipt = Extract<ServerFrame, { type: 'user_message_status' }>;
type Channel = { owner: string; advanced: boolean; seen: number };
type Queued = { frame: UserMessage; owner: string; created: number; bytes: number; sessionName?: string; delegated?: (accepted: boolean) => void };
type SteerReceipt = { item: Queued; replyId: string; message: object; started?: TimelineStarted };
type CompactionStatus = Extract<ServerFrame, { type: 'compaction_activity' }>['status'];
type CompactionOutcome = Exclude<CompactionStatus, 'running'>;
type ManualCompaction = { owner: string; cancelled: boolean; unsupportedUi?: boolean; outcome?: CompactionOutcome;
  request: Extract<ClientFrame, { type: 'session_compact' }> };
type Execution = { owner: string; cancelled: boolean; extension?: true; steeringClosed?: boolean; pendingSteers?: Set<Promise<boolean>> };
type Attempt = Execution & { item: Queued; correlation: Correlation;
  candidate?: { message: object; started: TimelineStarted }; ambiguous: boolean; commandError: boolean; unsupportedUi?: boolean;
  workspaceFailure?: Extract<ServerFrame, { type: 'workspace_switch'; status: 'failed' }>;
  committed?: { id: string; group: string }; attachment?: AttachmentMetadata;
  retryEnd?: { groupId: string; messages: readonly unknown[]; resuming: boolean; cancelled?: true } };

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
  private continuation?: Execution & { firstGroup?: string };
  private inFlight?: Queued;
  private readonly compactionScope = new AsyncLocalStorage<ManualCompaction>();
  private manualCompaction?: ManualCompaction;
  private reloadTask?: SessionReloadTask;
  private withdrawTask?: SessionWithdrawTask;
  private withdrawRun?: Promise<void>;
  private run?: Promise<void>;
  private closed = false;
  private readonly history: TimelineHistoryPager;
  private readonly requestScope: TimelineRequestScope;
  private readonly commandRun: ExtensionCommandRun;
  private readonly retry: AgentRetry;
  private readonly activity: SessionExecution;
  private awaitingTitle: boolean;
  private pendingTitle?: string;
  private didObserveInput = false;
  readonly resources: SessionResources;

  constructor(private readonly session: AgentSession, attachmentRoot?: string,
    private readonly push: (owner: string, frame: ServerFrame) => Promise<boolean> = async () => false,
    dataRoot?: string, private readonly permitTurn: (owner: string, execute: () => Promise<void>) => Promise<boolean> = async (_owner, execute) => {
      await execute(); return true;
    }, private readonly projectSessionName: (sessionId: string, name: string | undefined) => void = () => {}) {
    // 恢复和切换到有历史的会话时不追补标题，包括其他分支已有的原生消息。
    this.awaitingTitle = !session.sessionManager.getEntries().some(entry => entry.type === 'message' || entry.type === 'session_info');
    this.receipts = new DeliveryJournal(dataRoot, session.sessionId);
    this.commandRun = new ExtensionCommandRun(session);
    this.liveOutput = this.createLiveOutput();
    this.timeline = new TimelineRuntime({
      prepareStarted: (started, _manager, timeline) => {
        const active = this.attempt;
        return active?.attachment && started.role === 'user' && started.correlation.deliveryToken === active.correlation.deliveryToken
          ? this.resources.bind(started, active.attachment, timeline) : started;
      },
      onPublished: (event, correlation) => this.onPublished(event, correlation),
      onPartial: (partial) => this.liveOutput.output(partial),
    });
    this.resources = new SessionResources(session.sessionManager, attachmentRoot, this.timeline, (id, owner) => this.isAdvanced(id, owner));
    this.timeline.attach(session.sessionManager);
    this.activity = new SessionExecution(this.timeline, sessionBuses.get(session), (frame) => this.liveOutput.output(frame));
    this.history = new TimelineHistoryPager(session.sessionManager, () => this.timeline.recover(session.sessionManager));
    this.requestScope = new TimelineRequestScope(session.sessionManager);
    this.statusService = new SessionStatusService(async () => {
      const [branch, binding] = await Promise.all([
        readStatusBranch(session.sessionManager.getCwd()), managers.get(session)?.binding(),
      ]);
      const snapshot = readSessionStatus(session, session.settingsManager.getCompactionSettings(session.model).enabled,
        this.statusExtensions.snapshot(), branch);
      if (binding) snapshot.status.provider_binding = binding;
      return snapshot;
    });
    const valid = (frame: { channel_id: string; session_id: string }) => this.channels.get(frame.channel_id)?.advanced === true
      && frame.session_id === this.session.sessionId;
    this.statusBinding = this.statusService.bind(valid, (frame) => this.pushToChannel(frame));
    this.details = new ToolDetailService(this.timeline, valid, (frame) => this.sendToChannel(frame));
    this.retry = new AgentRetry(session, (owner, frame) => {
      if (this.targetOwner(frame) !== owner || this.requestScope.invalidReason(frame.target_channel_id, { sessionId: frame.session_id })) return false;
      void this.push(owner, frame);
      return true;
    });
  }

  get leaf(): string | null { return this.timeline.leafId; }
  private get execution(): Execution | undefined { return this.attempt ?? this.continuation; }
  canPublish(): boolean { return !this.closed && this.execution !== undefined && !this.isCancelling; }
  get isCancelling(): boolean { return this.execution?.cancelled === true || this.commandRun.isCancelling; }

  ownsExecution(owner: string): boolean {
    return !this.closed && this.execution?.owner === owner && !this.isCancelling && this.commandRun.activity.executing;
  }

  lockSwitch(allowActiveTool = false): boolean {
    if (!this.run || this.closed || this.manualCompaction || this.reloadTask || this.withdrawTask || this.queue.length || this.steered.size ||
        this.execution?.pendingSteers?.size || sdkReloadBusy(this.session, allowActiveTool) || !this.commandRun.activity.canSwitch) return false;
    this.commandRun.activity.lock(true);
    return true;
  }

  unlockSwitch(): void { if (!this.closed) this.commandRun.activity.lock(false); }

  /** 交接仍属于原 turn；不能在 SDK 的 rebind 回调里等待包含它自己的 run。 */
  async handoff(next: WorkerConversation, owner: string, operationId: string): Promise<void> {
    const run = this.run;
    if (!run || this.execution?.owner !== owner || this.isCancelling) throw new Error('inactive workspace handoff');
    const execution = { owner, cancelled: false, extension: true as const, firstGroup: operationId };
    next.continuation = execution;
    next.run = run.finally(async () => {
      await next.finishSteers(execution);
      next.continuation = undefined;
      next.run = undefined;
      next.schedule();
    });
    if (this.attempt?.extension && this.inFlight === this.attempt.item) this.finishCommand(this.attempt, 'handled');
    this.shutdownBindings();
    await this.resources.dispose();
  }

  subscribers(): Set<string> { return this.owners(); }
  private get canStartTurn(): boolean {
    return !this.closed && !this.run && !this.reloadTask && !this.withdrawTask && !this.session.isStreaming && !this.session.isCompacting;
  }
  private get isIdle(): boolean { return this.canStartTurn && !this.inFlight; }
  get canReplace(): boolean { return this.isIdle && this.queue.length === 0; }

  noteInput(source: InputSource): void {
    const current = this.attempt;
    if (!current || this.timeline.currentCorrelation() !== current.correlation) return;
    if (source !== 'rpc' || this.didObserveInput) current.ambiguous = true;
    this.didObserveInput = true;
  }

  noteStatus(payload: unknown): void { if (this.statusExtensions.update(payload) && !this.reloadTask) this.statusService.changed(); }
  modelChanged(): void { this.statusService.changed(); }

  unsupportedInteraction(): boolean {
    if (this.reloadTask?.noteFailure()) return true;
    const attempt = this.attempt;
    if (this.commandRun.unsupportedInteraction(() => {
      if (attempt && !this.closed && !attempt.cancelled) void this.push(attempt.owner, unsupportedUiNotice(attempt.item.frame));
    })) return true;
    if (attempt && this.timeline.currentCorrelation() === attempt.correlation) {
      if (!attempt.unsupportedUi && attempt.committed && !attempt.cancelled) {
        void this.push(attempt.owner, unsupportedUiNotice(attempt.item.frame));
      }
      attempt.unsupportedUi = true;
      return true;
    }
    // 手动压缩与 IPC 请求可并行；它的 UI hook 不能覆盖碰巧在途的请求。
    const compaction = this.manualCompaction;
    if (!compaction || this.compactionScope.getStore() !== compaction) return false;
    if (!compaction.cancelled && !compaction.unsupportedUi) void this.push(compaction.owner, unsupportedUiNotice(compaction.request));
    compaction.unsupportedUi = true;
    return true;
  }

  noteError(error: ExtensionError): void {
    if (this.reloadTask?.noteFailure()) return;
    this.commandRun.noteError(error);
    const current = this.attempt;
    if (current && error.event === 'command' && this.timeline.currentCorrelation() === current.correlation) current.commandError = true;
  }

  onEvent(event: AgentSessionEvent): void {
    this.commandRun.activity.observe(event);
    const manager = this.session.sessionManager;
    switch (event.type) {
      case 'agent_start': {
        const attempt = this.ordinaryAttempt();
        const ending = attempt?.retryEnd;
        if (attempt) this.retry.clear();
        if (ending?.resuming && !ending.cancelled && !attempt?.cancelled && this.timeline.currentGroupId === ending.groupId) {
          // SDK continue 的新请求仍属于已落盘的正式用户组，不重开时间线 epoch。
          ending.resuming = false;
          break;
        }
        if (attempt) this.finishRetry(attempt);
        // 首段输出前就同步主轮，包括没有投递请求的扩展通知唤醒。
        this.timeline.onAgentStart(this.continuation?.firstGroup);
        this.activity.changed();
        if (this.continuation) this.continuation.firstGroup = undefined;
        break;
      }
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
      case 'turn_end':
        this.timeline.onTurnEnd(manager);
        this.flushTitle();
        break;
      case 'agent_end': {
        const attempt = this.ordinaryAttempt();
        const groupId = this.timeline.currentGroupId;
        if (event.willRetry) {
          if (attempt && groupId) attempt.retryEnd = { groupId, messages: event.messages, resuming: false };
        } else {
          if (attempt) attempt.retryEnd = undefined;
          this.timeline.onAgentEnd(event.messages);
          this.activity.changed();
          setImmediate(() => this.schedule());
        }
        this.statusService.changed();
        break;
      }
      case 'auto_retry_start': {
        const attempt = this.ordinaryAttempt();
        if (!attempt || attempt.cancelled || !attempt.retryEnd || this.timeline.currentGroupId !== attempt.retryEnd.groupId) break;
        attempt.retryEnd.resuming = true;
        this.retry.start(attempt.owner, event);
        break;
      }
      case 'auto_retry_end': {
        const attempt = this.ordinaryAttempt();
        if (!attempt) break;
        if (attempt.retryEnd) attempt.retryEnd.resuming = false;
        this.retry.clear();
        break;
      }
      case 'agent_settled': {
        const attempt = this.ordinaryAttempt();
        if (attempt) {
          this.retry.clear();
          this.finishRetry(attempt, event.aborted);
        } else if (this.timeline.currentGroupId) {
          // 通知唤起的主轮没有普通投递记录，重试被中断时 SDK 不会再发 agent_end。
          this.timeline.onAgentEnd();
          this.activity.changed();
        }
        setImmediate(() => this.schedule());
        break;
      }
      case 'compaction_start':
        if (event.reason === 'manual' && this.manualCompaction?.cancelled) this.session.abortCompaction();
        this.compaction('running', event.reason);
        break;
      case 'compaction_end': {
        if (event.result) {
          const entry = [...manager.getBranch()].reverse().find((item) => item.type === 'compaction');
          if (entry) this.timeline.publishSessionEntry(entry, manager);
        }
        const outcome = event.aborted ? 'cancelled' : event.result ? 'completed' : 'failed';
        const task = this.manualCompaction;
        if (event.reason === 'manual' && task && this.compactionScope.getStore() === task) task.outcome = outcome;
        this.compaction(outcome, event.reason);
        this.statusService.changed();
        setImmediate(() => this.schedule());
        break;
      }
      case 'session_info_changed': {
        this.awaitingTitle = false;
        this.pendingTitle = undefined;
        const sessionId = this.session.sessionId;
        const name = readSessionName(this.session);
        this.projectSessionName(sessionId, name);
        void this.broadcast({ type: 'session_name_changed', protocol_version: 2, session_id: sessionId, leaf_id: this.leaf,
          ...(name === undefined ? {} : { session_name: name }) });
        break;
      }
      case 'thinking_level_changed': this.statusService.changed(); break;
      case 'tool_execution_start': this.timeline.onToolExecutionStart(event, manager); break;
      case 'tool_execution_update': this.timeline.onToolExecutionUpdate(event, manager); break;
      case 'tool_execution_end': this.timeline.onToolExecutionEnd(event, manager); break;
      case 'entry_appended': this.timeline.publishSessionEntry(event.entry, manager); break;
    }
  }

  private ordinaryAttempt(): Attempt | undefined {
    const attempt = this.attempt;
    return attempt && !attempt.extension && this.timeline.currentCorrelation() === attempt.correlation ? attempt : undefined;
  }

  private finishRetry(attempt: Attempt, aborted = false): void {
    const ending = attempt.retryEnd;
    attempt.retryEnd = undefined;
    if (!ending || this.timeline.currentGroupId !== ending.groupId) return;
    // SDK 在等待被取消时不会另发 agent_end；无 assistant 输入表示已核实的中断。
    this.timeline.onAgentEnd(aborted || attempt.cancelled || ending.cancelled ? undefined : ending.messages);
    this.activity.changed();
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
      const name = readSessionName(this.session);
      return { ...direct, type: 'session_ready', session_id: this.session.sessionId, leaf_id: advanced ? this.leaf : null,
        head_seq: events.length, self_sender_ref: senderRef(owner), ...(advanced ? { tool_details: TOOL_DETAILS_CAPABILITY } : {}),
        ...(advanced && this.activity.snapshot()),
        ...(name === undefined ? {} : { session_name: name }) };
    }
    const channel = this.channel(frame.channel_id);
    if (!channel || channel.owner !== owner) return sessionError(frame, 'invalid_channel', '会话通道不可用');
    channel.seen = Date.now();
    // /name 是 Deck 的控制操作，不能作为普通消息进入投递或计入回执。
    if (frame.type === 'user_message' && isSessionNameCommand(frame.text)) {
      return sessionError(frame, 'unsupported_type', '请使用会话重命名操作');
    }
    if (frame.type === 'user_message' && isSessionReloadCommand(frame.text)) {
      return sessionError(frame, 'unsupported_type', '请使用不带参数的会话重载操作');
    }
    if (!channel.advanced) {
      if ((this.reloadTask || this.withdrawTask) && frame.session_id === this.session.sessionId && 'leaf_id' in frame && frame.leaf_id === null) {
        if (frame.type === 'user_message') return this.reloadDeliveryRejected(frame, null);
        if (frame.type === 'provider_select' || frame.type === 'model_set') {
          return sessionError(frame, 'unsupported_type', this.withdrawTask ? SESSION_WITHDRAW_BUSY : SESSION_RELOAD_BUSY);
        }
      }
      return;
    }
    if (frame.session_id !== this.session.sessionId) return sessionError(frame, 'invalid_leaf', '会话已变更');
    const withdraw = this.withdrawTask;
    if (withdraw) {
      // 不让 SDK 后置钩子暴露半切换的历史，也不占住单请求 IPC 等它返回。
      // 仅撤回终态负责发布 branch_changed；期间的请求按当下状态拒绝，不能留到新分支执行。
      if (frame.type === 'user_message') return this.reloadDeliveryRejected(frame, frame.leaf_id);
      if (frame.type === 'session_message_withdraw') return new SessionWithdrawTask(frame, owner).reply(SESSION_WITHDRAW_BUSY);
      if (frame.type === 'session_reload') return this.startReload(frame, owner);
      if (frame.type === 'session_compact') return this.startCompaction(frame, owner);
      if (frame.type === 'provider_select' || frame.type === 'model_set' || frame.type === 'thinking_set' || frame.type === 'session_name_set'
        || (withdraw.started && (frame.type === 'session_sync' || isFileFrame(frame)))) return sessionError(frame, 'unsupported_type', SESSION_WITHDRAW_BUSY);
    }
    if (frame.type === 'session_sync') {
      const invalid = this.requestScope.invalidReason(frame.channel_id, { sessionId: frame.session_id });
      if (invalid) return this.requestScope.resetFrame(frame.channel_id, invalid);
      const frames = this.history.sync({ requestId: frame.id, targetChannelId: frame.channel_id,
        leafId: frame.leaf_id, before: frame.before, limit: frame.limit });
      for (const outgoing of frames) if (!await emit(outgoing)) return sessionError(frame, 'reset_required', '历史传输未完成，请重新同步');
      return;
    }
    const invalid = this.requestScope.invalidReason(frame.channel_id, { sessionId: frame.session_id,
      ...('leaf_id' in frame ? { leafId: frame.leaf_id } : {}) });
    if (invalid && !withdraw?.started) return this.requestScope.resetFrame(frame.channel_id, invalid);
    if (frame.type === 'ping') {
      if (!invalid) {
        this.statusBinding.renew(frame.channel_id);
        this.details.renew(frame.channel_id);
      }
      return { ...direct, type: 'pong', ...(frame.model_thinking_levels === MODEL_THINKING_LEVELS_CAPABILITY
        ? { model_thinking_levels: MODEL_THINKING_LEVELS_CAPABILITY } : {}) };
    }
    if (frame.type === 'session_reload') return this.startReload(frame, owner);
    if (invalid) return sessionError(frame, 'unsupported_type', SESSION_WITHDRAW_BUSY);
    if (frame.type === 'session_message_withdraw') return this.startWithdraw(frame, owner);
    if (this.reloadTask && (frame.type === 'list_commands' || frame.type === 'list_models' || frame.type === 'provider_select' || frame.type === 'model_set'
      || frame.type === 'thinking_set' || frame.type === 'session_name_set')) return sessionError(frame, 'unsupported_type', SESSION_RELOAD_BUSY);
    if (frame.type === 'list_commands') return { ...direct, type: 'commands_list', ...listCommands(this.session) };
    if (frame.type === 'user_message_status_request') return this.status(frame, this.knownReceipt(owner, frame.client_request_id));
    if (frame.type === 'session_status_subscribe') { this.statusBinding.subscribe(frame); return; }
    if (frame.type === 'retry_subscribe') return this.retry.subscribe(frame, owner);
    if (frame.type === 'retry_cancel') {
      const result = this.retry.cancel(frame, owner);
      if (result.result === 'accepted' && this.attempt?.retryEnd) this.attempt.retryEnd.cancelled = true;
      return result;
    }
    if (frame.type === 'tool_details_open') return this.details.open(frame, emit);
    if (frame.type === 'tool_details_close') { this.details.close(frame.channel_id, frame.subscription_id); return; }
    if (frame.type === 'session_compact') return this.startCompaction(frame, owner);
    if (frame.type === 'session_name_set') return renameSession(this.session, frame);
    if (frame.type === 'cancel') {
      const group = this.timeline.currentGroupId;
      // 旧主轮请求不能降格为后台停止；无组请求也不能穿过新投递的预约、预检或扩展回放。
      const valid = frame.group_id !== undefined ? frame.group_id === group
        : !group && this.activity.backgroundActive && !this.inFlight && !this.execution && !this.session.isStreaming
          && !this.commandRun.activity.hasPendingRun;
      if (!valid || this.reloadTask || this.withdrawTask) return sessionError(frame, 'invalid_message', '当前任务不可停止');
      // 扩展必须先同步撤下待发通知。只确认已发出中断，不让 SDK 的等待占住下一条 IPC。
      this.activity.stopBackground();
      if (group) {
        // 停止后拒绝新插队，但仍要核验已经落盘的原始投递，不能把它标作撤销。
        if (this.execution) this.execution.steeringClosed = true;
        if (this.continuation) this.continuation.cancelled = true;
        this.commandRun.cancel();
        this.session.clearQueue();
        void this.session.abort().catch(() => undefined);
      }
      return { ...direct, type: 'cancelled' };
    }
    if (frame.type === 'user_message') return this.offer(frame, owner);
    if (frame.type === 'queued_message_clear' || frame.type === 'queued_message_steer') return this.changeQueue(frame, owner, emit);
    if (isAttachmentFrame(frame)) return this.resources.attachment(frame, owner);
    if (isFileFrame(frame)) return this.resources.file(frame, owner);
    if (frame.type === 'user_message_observed') return;
  }

  isAdvanced(channelId: string, owner: string): boolean { const channel = this.channel(channelId); return channel?.owner === owner && channel.advanced; }

  private shutdownBindings(): void {
    this.closed = true; this.liveOutput.stop(); this.queue.length = 0;
    if (!this.run) this.inFlight = undefined;
    this.activity.dispose();
    this.statusService.dispose(); this.details.dispose(); this.retry.dispose(); this.channels.clear(); this.steered.clear();
  }

  async dispose(): Promise<void> {
    this.cancel();
    this.shutdownBindings();
    await this.run;
    await this.withdrawRun;
    await this.resources.dispose();
  }

  revoke(owner: string): void {
    for (const [id, channel] of this.channels) if (channel.owner === owner) this.closeChannel(id);
    for (let index = this.queue.length - 1; index >= 0; index--) if (this.queue[index]?.owner === owner) {
      const [item] = this.queue.splice(index, 1);
      this.receipts.cancel(owner, item!.frame.client_request_id);
    }
    const reservation = this.inFlight;
    const revokedReservation = !this.run && reservation?.owner === owner;
    if (revokedReservation) {
      this.receipts.cancel(owner, reservation.frame.client_request_id);
      this.inFlight = undefined;
    }
    if (this.execution?.owner === owner) {
      this.execution.cancelled = true;
      this.retry.clear();
      this.commandRun.cancel();
      this.session.clearQueue();
      void this.session.abort().catch(() => undefined);
    }
    if (this.manualCompaction?.owner === owner) this.cancelCompaction();
    for (const [token, record] of this.steered) if (record.item.owner === owner) {
      this.timeline.unbindSteerMessage(record.message); this.steered.delete(token);
    }
    this.queueChanged();
    if (revokedReservation) setImmediate(() => this.schedule());
    void this.resources.revoke(owner).catch(() => undefined);
  }

  cancel(): void {
    if (this.execution) this.execution.cancelled = true;
    this.retry.clear();
    this.commandRun.cancel();
    this.cancelCompaction();
    if (this.reloadTask) this.reloadTask.cancelled = true;
    this.withdrawTask?.cancel(this.session);
  }

  private cancelCompaction(): void {
    if (!this.manualCompaction) return;
    this.manualCompaction.cancelled = true;
    this.session.abortCompaction();
  }

  private channel(id: string): Channel | undefined {
    const channel = this.channels.get(id);
    if (!channel || Date.now() - channel.seen <= CHANNEL_TTL_MS) return channel;
    this.closeChannel(id);
    return undefined;
  }

  private closeChannel(id: string): void {
    if (this.reloadTask?.request.channel_id === id) this.reloadTask.cancelled = true;
    if (this.withdrawTask?.request.channel_id === id) this.withdrawTask.cancel(this.session);
    this.channels.delete(id); this.requestScope.close(id); this.statusBinding.close(id); this.details.closeChannel(id); this.retry.close(id);
    void this.resources.files.closeWhere((scope, source) => scope.channelId === id && source?.kind === 'reference');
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

  private status(frame: UserMessage | StatusRequest, saved?: Omit<DeliveryRecord, 'fingerprint'>): Receipt {
    const base = this.statusBase(frame);
    if (saved?.committed) return { ...base, status: 'committed', message_id: saved.committed.id, group_id: saved.committed.group };
    if (saved?.handled) return { ...base, status: 'handled' };
    return { ...base, status: saved?.cancelled ? 'cancelled' : 'unknown_delivery' };
  }

  private nameFromCommitted(item: Queued): void {
    if (!this.awaitingTitle || this.closed) return;
    const title = (item.sessionName && autoSessionTitle(item.sessionName)) || autoSessionTitle(item.frame.text);
    if (!title) return;
    this.awaitingTitle = false;
    this.pendingTitle = title;
    this.flushTitle();
  }

  private flushTitle(): void {
    if (!this.pendingTitle || this.closed) return;
    // 不能把 session_info 插到已开始的助手消息 marker 和正文之间。
    if (this.timeline.hasPendingMessage) return;
    const title = this.pendingTitle;
    this.pendingTitle = undefined;
    try {
      if (!this.session.sessionManager.getSessionName()) this.session.setSessionName(title);
    } catch { /* 命名失败不改变已确认的消息回执。 */ }
  }

  private onPublished(event: TimelineEvent, correlation: Correlation): void {
    const active = this.attempt;
    const candidate = active?.candidate;
    if (active && !active.cancelled && event.kind === 'user' && candidate && !active.ambiguous && this.didObserveInput && !active.committed
      && event.event_id === candidate.started.eventId && correlation.deliveryToken === active.correlation.deliveryToken
      && confirmsNativeUser(this.session.sessionManager, candidate.message, event.event_id)) {
      const { item } = active;
      const committed = { id: event.event_id, group: event.group_id };
      if (this.receipts.settle(item.owner, item.frame.client_request_id, committed)) {
        active.committed = committed;
        this.nameFromCommitted(item);
        if (item.delegated) item.delegated(true);
        else {
          void this.push(item.owner, this.status(item.frame, { committed }));
          if (active.unsupportedUi) void this.push(item.owner, unsupportedUiNotice(item.frame));
        }
        this.clearInFlight(item);
      }
    }
    const token = correlation.deliveryToken;
    const inserted = token ? this.steered.get(token) : undefined;
    if (token && inserted && event.kind === 'user' && inserted.started?.eventId === event.event_id &&
        confirmsNativeUser(this.session.sessionManager, inserted.message, event.event_id)) {
      this.steered.delete(token);
      const committed = { id: event.event_id, group: event.group_id };
      if (this.receipts.settle(inserted.item.owner, inserted.item.frame.client_request_id, committed)) {
        this.nameFromCommitted(inserted.item);
        void this.push(inserted.item.owner, this.status({ ...inserted.item.frame, id: inserted.replyId }, { committed }));
      }
    }
    this.liveOutput.timeline(event);
  }

  private reloadDeliveryRejected(frame: UserMessage, leaf = this.leaf): Receipt {
    return { ...this.statusBase(frame), leaf_id: leaf, status: 'rejected', code: 'unavailable', retryable: true };
  }

  /** 委派没有浏览器通道。仍经同一投递日志、turn 许可和原生用户消息落盘核验。 */
  async delegate(owner: string, id: string, task: string, sessionName?: string): Promise<boolean> {
    if (!this.canReplace || this.session.sessionManager.getBranch().some((entry) => entry.type === 'message')) return false;
    const frame: UserMessage = { type: 'user_message', protocol_version: 2, id, channel_id: id,
      client_request_id: id, session_id: this.session.sessionId, leaf_id: this.leaf, text: task };
    return new Promise((resolve) => {
      const result = this.offer(frame, owner, resolve, sessionName);
      if (result.type !== 'user_message_status' || result.status !== 'received') resolve(false);
    });
  }

  private offer(frame: UserMessage, owner: string, delegated?: Queued['delegated'], sessionName?: string): ServerFrame {
    if (frame.images?.length || (frame.attachment_ids?.length && frame.streaming_behavior)) {
      return this.reloadTask || this.withdrawTask ? this.reloadDeliveryRejected(frame) : sessionError(frame, 'unsupported_type', '该消息类型不可插入运行中任务');
    }
    const fingerprint = createHash('sha256').update(JSON.stringify([frame.text, frame.attachment_ids ?? [], frame.streaming_behavior])).digest('hex');
    const previous = this.knownReceipt(owner, frame.client_request_id);
    if (previous) return previous.fingerprint === fingerprint ? this.status(frame, previous) : sessionError(frame, 'invalid_message', '投递标识冲突');
    if (this.reloadTask || this.withdrawTask) return this.reloadDeliveryRejected(frame);
    const insert = this.execution?.owner === owner && frame.streaming_behavior === 'steer';
    if (insert && getExtensionCommand(this.session, frame.text)) return sessionError(frame, 'unsupported_type', '扩展命令不能插入运行中任务');
    if (insert && this.cannotAcceptSteer()) return sessionError(frame, 'unsupported_type', '当前没有可插入的运行任务');
    const bytes = Buffer.byteLength(frame.text);
    if (this.queue.length + Number(this.inFlight !== undefined) >= MAX_QUEUED_MESSAGES ||
        this.queue.reduce((sum, item) => sum + item.bytes, bytes + (this.inFlight?.bytes ?? 0)) > MAX_QUEUED_BYTES) {
      return { ...this.statusBase(frame), status: 'rejected', code: 'queue_full', retryable: true };
    }
    if (!this.receipts.reserve(owner, frame.client_request_id, fingerprint)) {
      return sessionError(frame, 'internal_error', this.receipts.atCapacity ? 'delivery_journal_full' : 'delivery_journal_unavailable');
    }
    const item = { frame, owner, bytes, created: Date.now(), delegated, sessionName };
    if (insert) void this.insert(item, frame.id);
    else if (this.isIdle && this.queue.length === 0) {
      this.inFlight = item;
      this.queueChanged();
      if (delegated) this.startInFlight(item);
      else setImmediate(() => this.startInFlight(item));
    } else {
      this.queue.push(item);
      this.queueChanged();
      setImmediate(() => this.schedule());
    }
    return { ...this.statusBase(frame), status: 'received' };
  }

  private async changeQueue(frame: Extract<ClientFrame, { type: 'queued_message_clear' | 'queued_message_steer' }>,
    owner: string, emit: OutputFrame): Promise<ServerFrame | undefined> {
    const index = this.queue.findIndex((item) => item.owner === owner && (frame.target_id === undefined || item.frame.client_request_id === frame.target_id));
    if (index < 0) return sessionError(frame, 'invalid_message', '排队消息已离开队列');
    const item = this.queue[index]!;
    if (frame.type === 'queued_message_steer') {
      const hasAttachments = !!item.frame.attachment_ids?.length;
      // 有附件时，只有原文已经包含 SDK 分隔符才能在准备正文前确定命令名。
      const command = (!hasAttachments || item.frame.text.includes(' ')) && getExtensionCommand(this.session, item.frame.text);
      if (command || (this.execution?.owner === owner && this.cannotAcceptSteer())) {
        await emit(sessionError(frame, 'queued_insert_not_applied', command ? '扩展命令不能插入运行中任务' : '当前没有可插入的运行任务'));
        const snapshot = this.queueFrame(owner);
        if (snapshot) await emit(snapshot);
        return;
      }
      if (hasAttachments || this.execution?.owner !== owner) return sessionError(frame, 'unsupported_type', '当前排队消息不能插入');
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

  private cannotAcceptSteer(): boolean {
    if (this.withdrawTask || this.execution?.steeringClosed || this.isCancelling) return true;
    return this.execution?.extension === true && (!this.session.agent.state.isStreaming || this.timeline.currentGroupId === null);
  }

  private insert(item: Queued, replyId: string): Promise<boolean> {
    const active = this.execution;
    const result = this.insertIntoSdk(item, replyId, active);
    if (active) {
      const pending = active.pendingSteers ??= new Set();
      pending.add(result);
      const forget = () => { pending.delete(result); };
      void result.then(forget, forget);
    }
    return result;
  }

  private async insertIntoSdk(item: Queued, replyId: string, active: Execution | undefined): Promise<boolean> {
    const correlation: Correlation = { deliveryToken: randomUUID(), origin: 'pwa', delivery: 'queued', senderRef: senderRef(item.owner),
      clientRequestId: item.frame.client_request_id, requestId: replyId, channelId: item.frame.channel_id };
    const before = this.session.getSteeringMessages().length;
    let updates = 0;
    let captured: Promise<void> | undefined;
    let message: object | undefined;
    const stop = this.session.subscribe((event) => {
      if (event.type !== 'queue_update') return;
      if (++updates !== 1 || before !== 0 || event.steering.length !== 1 || this.timeline.currentCorrelation() !== correlation) return;
      // 当前锁定的 SDK 先公开队列变化、后同步登记原生对象；微任务读取对象而非文字。
      captured = Promise.resolve().then(() => {
        const preview = this.session.agent.peekQueuedMessages();
        if (updates === 1 && preview.length === 1 && preview[0]?.role === 'user' && this.execution === active && !active?.cancelled) {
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
    if (!this.canStartTurn) return;
    if (this.inFlight) { this.startInFlight(this.inFlight); return; }
    const item = this.queue.shift();
    if (!item) return;
    this.inFlight = item;
    this.queueChanged();
    this.startInFlight(item);
  }

  private startInFlight(item: Queued): void {
    // 已公开的预约不退回可编辑队列；若 SDK 抢先忙起来，由结束事件重新唤醒。
    if (this.inFlight !== item || !this.canStartTurn) return;
    this.run = this.permitTurn(item.owner, () => this.prompt(item)).then((allowed) => {
      if (!allowed && !this.closed) {
        const cancelled = this.receipts.cancel(item.owner, item.frame.client_request_id);
        if (!item.delegated) void this.push(item.owner, this.status(item.frame, { cancelled }));
      }
    }).catch(() => { if (!item.delegated && !this.closed && this.inFlight === item) void this.push(item.owner, this.status(item.frame)); }).finally(() => {
      item.delegated?.(false);
      this.clearInFlight(item);
      this.run = undefined;
      this.schedule();
    });
  }

  private clearInFlight(item: Queued): void {
    if (this.inFlight !== item) return;
    this.inFlight = undefined;
    this.queueChanged();
  }

  private startWithdraw(frame: WithdrawRequest, owner: string): ServerFrame {
    const task = new SessionWithdrawTask(frame, owner);
    if (this.hasWaitingInput()) return task.reply(SESSION_WITHDRAW_QUEUE_NOT_EMPTY);
    if (this.withdrawTask || this.reloadTask || this.manualCompaction || (this.session.isCompacting && !this.session.isStreaming)) {
      return task.reply(SESSION_WITHDRAW_BUSY);
    }
    if (!this.timeline.resolveUserMessage(this.session.sessionManager, frame.message_id)) return task.reply(SESSION_WITHDRAW_INVALID_TARGET);
    this.withdrawTask = task;
    this.withdrawRun = new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.finishWithdraw(task)).finally(() => {
      this.withdrawTask = undefined;
      this.withdrawRun = undefined;
      this.schedule();
    });
    return task.reply('accepted');
  }

  private hasWaitingInput(): boolean {
    // 普通 prompt 在输入钩子和鉴权期间已有 attempt，但 Pi 尚未进入可被 abort 的运行阶段。
    const waiting = this.inFlight && (this.inFlight !== this.attempt?.item || (!this.attempt.extension && !this.session.isStreaming));
    return !!(this.queue.length || waiting || this.steered.size
      || this.execution?.pendingSteers?.size || this.session.getSteeringMessages().length || this.session.getFollowUpMessages().length);
  }

  private async finishWithdraw(task: SessionWithdrawTask): Promise<void> {
    const { request, owner } = task;
    const channelIsCurrent = () => !this.closed && !task.cancelled && this.isAdvanced(request.channel_id, owner);
    const scopeIsCurrent = () => channelIsCurrent() && !this.requestScope.invalidReason(request.channel_id,
      { sessionId: request.session_id, leafId: request.leaf_id });
    let outcome: WithdrawOutcome = SESSION_WITHDRAW_FAILED;
    try {
      if (!scopeIsCurrent()) outcome = SESSION_WITHDRAW_INVALID_TARGET;
      else if (this.hasWaitingInput()) outcome = SESSION_WITHDRAW_QUEUE_NOT_EMPTY;
      else {
        // 不清队列，不取消已落盘的投递事实；旧轮仍按原流程核对回执并 flush。
        this.activity.stopBackground();
        const backgroundIdle = this.activity.waitForBackgroundIdle(AbortSignal.any([
          task.signal, AbortSignal.timeout(WITHDRAW_BACKGROUND_STOP_TIMEOUT_MS),
        ]));
        if (this.execution) this.execution.steeringClosed = true;
        if (this.continuation) this.continuation.cancelled = true;
        this.commandRun.cancel();
        const run = this.run;
        const abort = run || this.session.isStreaming || this.session.isRetrying ? this.session.abort() : undefined;
        const [backgroundStopped] = await Promise.all([backgroundIdle, abort, run]);
        this.timeline.onTurnEnd(this.session.sessionManager);
        await this.liveOutput.flush();
        if (!scopeIsCurrent()) outcome = SESSION_WITHDRAW_INVALID_TARGET;
        else if (!backgroundStopped) outcome = SESSION_WITHDRAW_BUSY;
        else await this.permitTurn(owner, async () => {
          if (!scopeIsCurrent()) { outcome = SESSION_WITHDRAW_INVALID_TARGET; return; }
          if (this.hasWaitingInput()) { outcome = SESSION_WITHDRAW_QUEUE_NOT_EMPTY; return; }
          if (this.activity.backgroundActive || !this.session.isIdle || this.commandRun.activity.hasPendingRun) {
            outcome = SESSION_WITHDRAW_BUSY;
            return;
          }
          const target = this.timeline.resolveUserMessage(this.session.sessionManager, request.message_id);
          if (!target) { outcome = SESSION_WITHDRAW_INVALID_TARGET; return; }
          const draft = prepareWithdrawDraft(target, owner, senderRef(owner), request.session_id, this.resources);
          if (draft) {
            // 导航的 SDK 钩子可能尚未返回；先同步标记引用传输失效，不能等撤回终态才关。
            void this.resources.files.closeWhere((_scope, source) => source?.kind === 'reference');
            outcome = await task.navigate(this.session, target, draft);
          }
        });
      }
    } catch { /* 终态只使用固定错误文本，该分支是否改变由任务单独记录。 */ }
    if (this.closed) return;
    if (task.changed) {
      await this.liveOutput.flush();
      if (this.closed) return;
      this.timeline.resetSession(this.session.sessionManager);
      this.liveOutput.stop();
      this.liveOutput = this.createLiveOutput();
      this.statusService.invalidate();
      this.details.dispose();
      this.retry.dispose();
      this.requestScope.invalidate();
      await this.resources.files.closeWhere(() => true);
    }
    // 只等既有的 Host push ACK，不等浏览器确认；失效发起端不能阻止其他订阅者完成同步。
    if (channelIsCurrent()) await this.push(owner, task.reply(outcome)).catch(() => false);
    if (task.changed) for (const [id, channel] of this.channels) {
      if (channel.advanced) this.pushToChannel(this.requestScope.resetFrame(id, 'branch_changed'));
    }
  }

  private startReload(frame: ReloadRequest, owner: string): ServerFrame {
    const task = new SessionReloadTask(frame, owner);
    if (!this.canReplace || sdkReloadBusy(this.session)) return task.reply(SESSION_RELOAD_BUSY);
    this.reloadTask = task;
    this.run = task.run(this.session, this.permitTurn, () => this.reloadIsCurrent(task), (phase) => {
      if (phase === 'before_start') this.statusExtensions.clear();
      this.activity.resetBackground();
    }).then((outcome) => {
      this.reloadTask = undefined;
      this.run = undefined;
      if (this.reloadIsCurrent(task)) void this.push(owner, task.reply(outcome));
      if (!this.closed && outcome === 'completed' && this.session.sessionId === frame.session_id) {
        // SDK 已改动当前会话时，结果与发起请求的通道寿命无关。
        void this.broadcast({ type: 'session_reloaded', protocol_version: 2, session_id: frame.session_id, leaf_id: this.leaf });
      }
      if (!this.closed) this.statusService.changed();
      this.schedule();
    });
    return task.reply('accepted');
  }

  private reloadIsCurrent({ request, owner, cancelled }: SessionReloadTask): boolean {
    return !this.closed && !cancelled && this.isAdvanced(request.channel_id, owner)
      && !this.requestScope.invalidReason(request.channel_id, { sessionId: request.session_id, leafId: request.leaf_id });
  }

  private startCompaction(frame: ManualCompaction['request'], owner: string): ServerFrame {
    const direct = this.replyScope(frame);
    if (!this.canReplace) return { ...direct, type: 'action_error', action: 'session_compact', error: '当前会话正忙，无法压缩' };
    const task: ManualCompaction = { owner, cancelled: false, request: frame };
    this.manualCompaction = task;
    this.run = this.finishCompaction(task).finally(() => {
      this.manualCompaction = undefined;
      this.run = undefined;
      this.schedule();
    });
    return { ...direct, type: 'action_ok', action: 'session_compact', phase: 'accepted' };
  }

  private async finishCompaction(task: ManualCompaction): Promise<void> {
    let outcome: CompactionOutcome = 'failed';
    try {
      const allowed = await this.permitTurn(task.owner, async () => {
        if (task.cancelled) return;
        const instructions = task.request.instructions?.trim();
        const result = await this.compactionScope.run(task, () => instructions ? this.session.compact(instructions) : this.session.compact());
        outcome = result ? 'completed' : 'cancelled';
      });
      if (!allowed || task.cancelled) outcome = 'cancelled';
    } catch {
      // SDK 连扩展主动取消也会抛错；以对应 compaction_end 的 aborted 为准。
      outcome = task.outcome ?? 'failed';
    }
    if (!task.outcome && !this.closed) this.compaction(outcome, 'manual');
    await this.liveOutput.flush();
    if (this.closed || task.cancelled) return;
    const direct = this.replyScope(task.request);
    void this.push(task.owner, outcome === 'failed'
      ? { ...direct, type: 'action_error', action: 'session_compact', error: '压缩未完成' }
      : { ...direct, type: 'action_ok', action: 'session_compact', phase: outcome });
  }

  private async prompt(item: Queued): Promise<void> {
    const { frame, owner } = item;
    const attempt: Attempt = { item, owner, ambiguous: false, commandError: false, cancelled: false,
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
      const command = !item.delegated && getExtensionCommand(this.session, input);
      if (command) {
        attempt.extension = true;
        await this.commandRun.prompt(input, command.invocationName, (result) => this.finishCommand(attempt, result));
      } else {
        await this.timeline.runWithCorrelation(attempt.correlation, () => this.session.prompt(input, {
          source: 'rpc', expandPromptTemplates: !item.delegated,
        }));
      }
    } catch { /* SDK 拒绝或抛错不证明当前消息未执行。 */ }
    finally {
      if (this.attempt === attempt && !attempt.extension) {
        this.retry.clear();
        this.finishRetry(attempt);
      }
      if (!this.closed) this.timeline.onTurnEnd(this.session.sessionManager);
      this.flushTitle();
      await this.finishSteers(attempt);
      if (this.attempt === attempt) this.attempt = undefined;
      await this.liveOutput.flush();
      if (!item.delegated && !this.closed && !attempt.cancelled && !attempt.committed && !attempt.extension) {
        const reply = attempt.unsupportedUi ? sessionError(frame, 'unsupported_type', 'extension_ui_unsupported')
          : attempt.commandError ? sessionError(frame, 'invalid_message', '扩展命令未完成') : this.status(frame);
        void this.push(owner, reply);
      }
    }
  }

  private async finishSteers(execution: Execution): Promise<void> {
    execution.steeringClosed = true;
    if (execution.pendingSteers) {
      // 中断可能先于已接纳的异步输入钩子结束；不让迟到的 steering 泄入下一轮。
      await Promise.allSettled([...execution.pendingSteers]);
      if (!this.closed && this.session.getSteeringMessages().length) this.session.clearQueue();
    }
    for (const [token, record] of this.steered) if (record.item.owner === execution.owner) {
      this.timeline.unbindSteerMessage(record.message); this.steered.delete(token);
      if (!this.closed && !execution.cancelled) void this.push(execution.owner, this.status({ ...record.item.frame, id: record.replyId }));
    }
  }

  // 普通扩展命令的 handled 只证明确实处理过；最后推送具体结果，避免通用提示盖过切换失败。
  deferWorkspaceFailure(frame: NonNullable<Attempt['workspaceFailure']>): boolean {
    const attempt = this.attempt;
    if (!attempt?.extension || attempt.item !== this.inFlight || this.closed) return false;
    attempt.workspaceFailure = frame;
    return true;
  }

  private finishCommand(attempt: Attempt, result: CommandDisposition): void {
    if (this.closed || attempt.cancelled) return;
    const { owner, item: { frame } } = attempt;
    const handled = result === 'handled' && this.receipts.markHandled(owner, frame.client_request_id);
    const reply = result === 'unsupported_ui' ? sessionError(frame, 'unsupported_type', 'extension_ui_unsupported')
      : result === 'failed' ? sessionError(frame, 'invalid_message', '扩展命令未完成')
      : this.status(frame, handled ? { handled: true } : undefined);
    void this.push(owner, reply);
    if (attempt.workspaceFailure) void this.push(owner, attempt.workspaceFailure);
    this.clearInFlight(attempt.item);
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
    const owner = this.targetOwner(frame);
    if (!owner) return false;
    void this.push(owner, frame);
    return true;
  }

  private sendToChannel(frame: ServerFrame): Promise<boolean> {
    const owner = this.targetOwner(frame);
    return owner ? this.push(owner, frame) : Promise.resolve(false);
  }

  private targetOwner(frame: ServerFrame): string | undefined {
    if (!('target_channel_id' in frame) || !frame.target_channel_id || this.closed) return;
    const channel = this.channel(frame.target_channel_id);
    return channel?.advanced ? channel.owner : undefined;
  }

  private compaction(status: CompactionStatus,
    reason: Extract<ServerFrame, { type: 'compaction_activity' }>['reason']): void {
    this.liveOutput.output({ protocol_version: 2, type: 'compaction_activity', session_id: this.session.sessionId, leaf_id: this.leaf, status, reason });
  }

  private queueChanged(): void { for (const owner of this.owners()) this.pushQueue(owner); }

  private pushQueue(owner: string): void {
    const snapshot = this.queueFrame(owner);
    if (snapshot) void this.push(owner, snapshot);
  }

  private queueFrame(owner: string): ServerFrame | undefined {
    if (this.closed || !this.owners().has(owner)) return;
    const queued = this.inFlight ? [this.inFlight, ...this.queue] : this.queue;
    const items = queued.filter((item) => item.owner === owner).map((item) => ({ id: item.frame.client_request_id,
      text: item.frame.text, sender_ref: senderRef(owner), editable: item !== this.inFlight, created_at: item.created,
      insertable: !item.frame.attachment_ids?.length && !getExtensionCommand(this.session, item.frame.text) }));
    return { protocol_version: 2, type: 'queued_message_state', session_id: this.session.sessionId,
      leaf_id: this.leaf, snapshot_id: randomUUID(), chunk_index: 0, final: true, items };
  }
}
