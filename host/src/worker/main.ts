import { providerSelectionSchema } from '@pi-deck/protocol/control';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentSession, AgentSessionRuntime } from '@earendil-works/pi-coding-agent';
import { displayNameSchema, identitySchema } from '@pi-deck/protocol/outer';
import { encodeServerFrameV2, type ClientFrame, type ServerFrame } from '@pi-deck/protocol/session';
import { delegationSchema, SESSION_BYTES, worktreeTaskSchema, type ParentMessage, type WorkerMessage } from '../daemon/supervisor-ipc.js';
import { managers, bindRuntime, createRuntime, matchesDelegation, MissingCredentials, planSession, type WorkerInit } from './runtime.js';
import { decodeSession, executeSession, sessionError, unsupportedUiNotice } from './session.js';
import { WorkerConversation } from './conversation.js';
import { WorkspaceLifecycle } from './workspace-lifecycle.js';
import { readSessionName } from './session-name.js';
import { PushQueue } from './push-queue.js';
import { LAUNCH_INSPECT_ARG } from '../launch-inspect-ipc.js';
import { startLaunchInspect } from './launch-inspect.js';

const pathname = z.string().min(1).max(4096);
const token = z.string().min(1).max(96);
const ownerId = z.string().length(44);
const ipc = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('init'), providerSelection:providerSelectionSchema.optional(), cwd: pathname, agentDir: pathname, sessionId: z.uuid(), sessionPath: pathname.optional(),
    delegation: delegationSchema.optional() }),
  z.strictObject({ type: z.literal('worktree_reply'), id: z.uuid(), text: z.string().min(1).max(SESSION_BYTES),
    details: z.record(z.string(), z.unknown()).optional() }),
  z.strictObject({ type: z.literal('worktree_prompt'), id: z.uuid(), ownerId: identitySchema, sessionId: z.uuid(), task: worktreeTaskSchema, sessionName: displayNameSchema.optional() }),
  z.strictObject({ type: z.literal('grant'), sessionPath: pathname }),
  z.strictObject({ type: z.literal('task'), id: token, ownerId, ct: z.string().min(1).max(SESSION_BYTES), trafficClass: z.enum(['normal', 'bulk']) }),
  z.strictObject({ type: z.literal('permit'), id: token, allowed: z.boolean() }),
  z.strictObject({ type: z.literal('output_ack'), id: token, seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), accepted: z.boolean() }),
  z.strictObject({ type: z.literal('push_ack'), id: token, accepted: z.boolean() }),
  z.strictObject({ type: z.literal('replace_grant'), id: token, allowed: z.boolean() }),
  z.strictObject({ type: z.literal('turn_permit'), id: token, allowed: z.boolean() }),
  z.strictObject({ type: z.literal('workspace_grant'), id: token, allowed: z.boolean(), sessionId: z.string().uuid().optional(),
    cwd: pathname.optional(), workspaceName: displayNameSchema.optional(), code: z.enum(['unavailable', 'occupied', 'denied']).optional() }),
  z.strictObject({ type: z.literal('revoke'), ownerId }),
  z.strictObject({ type: z.literal('stop') }),
]);
type Task = Extract<z.infer<typeof ipc>, { type: 'task' }>;
const OUTPUT_ACK_TIMEOUT_MS = 3_000;
const STREAMED = new Set(['session_sync', 'user_message_observed', 'session_status_subscribe', 'tool_details_open', 'tool_details_close', 'queued_message_steer']);
type Active = { task: Task; cancelled: boolean; unsupportedUi: boolean; run?: Promise<void>;
  outputSeq: number; output?: { seq: number; complete: (accepted: boolean) => void };
  replacing?: boolean; lease?: (allowed: boolean) => void; afterResult?: () => void; sdkOwned?: boolean };

class Worker {
  private runtime?: AgentSessionRuntime;
  private leasedPath?: string;
  private conversation?: WorkerConversation;
  private readonly pushes = new PushQueue((message) => this.send(message));
  private readonly workspace = new WorkspaceLifecycle({
    current: () => this.ready && !this.stopping && this.runtime && this.conversation
      ? { runtime: this.runtime, conversation: this.conversation } : undefined,
    send: (message) => this.send(message),
    push: (owner, frame) => this.pushes.output(owner, frame),
    activated: (path) => { this.leasedPath = path; },
    switched: (session) => this.projectSessionName(session.sessionId, readSessionName(session)),
  });
  private planning?: Promise<Awaited<ReturnType<typeof planSession>>>;
  private boot?: Promise<void>;
  private unbind?: () => void;
  private init?: WorkerInit;
  private active?: Active;
  private readonly activeScope = new AsyncLocalStorage<Active>();
  private turn?: { id: string; owner: string; finishPermit?: (allowed: boolean) => void; revoked: boolean };
  private delegationId?: string;
  private acceptingDelegation = false;
  private ready = false;
  private stopping = false;
  private uiNoticeSent = false;

  message(raw: unknown): void {
    if (this.stopping) return;
    const parsed = ipc.safeParse(raw);
    if (!parsed.success) { void this.stop(); return; }
    const msg = parsed.data;
    switch (msg.type) {
      case 'init': {
        if (this.init) { void this.stop(); return; }
        this.init = msg;
        this.planning = planSession(msg);
        void this.planning.then(({ planned }) => { if (!this.stopping) void this.send({ type: 'plan', sessionPath: planned }); }, (error) => this.fail(error));
        return;
      }
      case 'grant':
        if (!this.planning || !this.init || this.boot) { void this.stop(); return; }
        this.boot = this.start(this.init, this.planning, msg.sessionPath);
        void this.boot.catch((error) => this.fail(error));
        return;
      case 'task':
        if (!this.ready || this.active || Buffer.byteLength(msg.ct) > SESSION_BYTES) { void this.send({ type: 'result', id: msg.id }); return; }
        this.active = { task: msg, cancelled: false, unsupportedUi: false, outputSeq: 0 };
        void this.send({ type: 'admit', id: msg.id });
        return;
      case 'permit': {
        const active = this.active;
        if (active?.task.id !== msg.id || active.run) return;
        if (!msg.allowed || active.cancelled) { void this.finish(active); return; }
        active.run = this.activeScope.run(active, () => this.execute(active));
        return;
      }
      case 'output_ack':
        if (this.active?.task.id === msg.id && this.active.output?.seq === msg.seq) this.active.output.complete(msg.accepted);
        return;
      case 'push_ack': this.pushes.acknowledge(msg.id, msg.accepted); return;
      case 'workspace_grant': this.workspace.grant(msg); return;
      case 'worktree_reply': this.workspace.replyWorktree(msg); return;
      case 'worktree_prompt': void this.delegate(msg); return;
      case 'replace_grant':
        if (this.active?.task.id === msg.id) this.active.lease?.(msg.allowed);
        return;
      case 'turn_permit':
        if (this.turn?.id === msg.id) this.turn.finishPermit?.(msg.allowed);
        return;
      case 'revoke':
        this.pushes.cancel(msg.ownerId);
        if (this.turn?.owner === msg.ownerId) {
          this.turn.revoked = true;
          this.turn.finishPermit?.(false);
          this.workspace.cancelWorktree();
        }
        this.conversation?.revoke(msg.ownerId);
        if (this.active?.task.ownerId === msg.ownerId) this.cancel(this.active);
        return;
      case 'stop': void this.stop();
    }
  }

  private async start(init: WorkerInit, planning: NonNullable<Worker['planning']>, path: string): Promise<void> {
    const { sdk, fresh, planned } = await planning;
    if (this.stopping) return;
    if (path !== planned) throw new Error('invalid session claim');
    this.leasedPath = path;
    this.runtime = await createRuntime(sdk, init, path, fresh, {
      workspace: this.workspace,
      input: (source) => this.conversation?.noteInput(source),
      status: (payload) => this.conversation?.noteStatus(payload),
      leaseNewSession: (previous, next, native) => this.leaseNewSession(previous, next, native),
      publication: {
        getManager: () => this.runtime?.session.sessionManager ?? null,
        isCurrent: () => !this.stopping && this.conversation?.canPublish() === true,
        getGeneration: () => this.conversation?.timeline.currentEpoch ?? 0,
        getGroupId: () => this.conversation?.timeline.currentGroupId ?? null,
        inspect: async (file) => {
          if (!this.conversation) throw new Error('publication unavailable');
          return this.conversation.resources.files.inspectForPublication(file);
        },
      },
    });
    if (this.stopping) return;
    this.unbind = await bindRuntime(sdk, this.runtime, () => this.leasedPath, {
      workspace: this.workspace,
      rebind: (session) => this.rebindConversation(session),
      event: (event) => this.conversation?.onEvent(event),
      error: (error) => this.conversation?.noteError(error),
      notice: () => this.notice(), shutdown: () => { void this.stop(); },
      working: (value) => {
        if (value && (this.stopping || (this.active?.sdkOwned && this.active.cancelled) || this.conversation?.isCancelling)) {
          // prompt 的扩展输入钩子可能仍在收尾，真正进入 SDK 运行时再次发出中止。
          queueMicrotask(() => { void this.runtime?.session.abort().catch(() => undefined); });
        }
        if (!this.stopping) void this.send({ type: 'working', value });
      },
    });
    if (this.stopping) return;
    if (!this.runtime.session.model || this.runtime.session.model.provider==='openai-codex') throw new MissingCredentials();
    const binding=await this.reportProvider();
    if(this.init?.providerSelection && (binding?.stale||binding?.groupId!==this.init.providerSelection.groupId))throw new MissingCredentials();
    if (init.delegation && !matchesDelegation(this.runtime.session, init.delegation)) throw new Error('delegation changed');
    this.ready = true;
    const sessionName = readSessionName(this.runtime.session);
    await this.send({ type: 'ready', sessionId: this.runtime.session.sessionId, sessionPath: path,
      ...(sessionName === undefined ? {} : { sessionName }) });
  }

  private async delegate(msg: Extract<ParentMessage, { type: 'worktree_prompt' }>): Promise<void> {
    if (this.delegationId === msg.id) return;
    const session = this.runtime?.session;
    if (!this.ready || !session || !this.conversation || !this.init?.delegation || this.delegationId ||
        msg.sessionId !== this.init.sessionId || session.sessionId !== msg.sessionId || !matchesDelegation(session, this.init.delegation)) {
      await this.send({ type: 'worktree_accepted', id: msg.id, accepted: false });
      return;
    }
    this.delegationId = msg.id;
    this.acceptingDelegation = true;
    const accepted = await this.conversation.delegate(msg.ownerId, msg.id, msg.task, msg.sessionName).catch(() => false);
    this.acceptingDelegation = false;
    if (!this.stopping) await this.send({ type: 'worktree_accepted', id: msg.id, accepted });
  }

  private async execute(active: Active): Promise<void> {
    let ct: string | undefined;
    try {
      const frame = decodeSession(active.task.ct);
      if (!this.runtime || this.stopping || active.cancelled) return;
      const conversation = this.conversation;
      const owner = active.task.ownerId;
      const emit = (outgoing: ServerFrame) => this.output(active, outgoing);
      let result: ServerFrame | undefined;
      try {
        const advanced = conversation?.isAdvanced(frame.channel_id, owner) === true;
        if (this.acceptingDelegation && (frame.type === 'model_set' || frame.type === 'thinking_set')) {
          result = sessionError(frame, 'unsupported_type', '正在投递工作树任务');
        } else if (this.workspace.switching || (this.workspace.removing && frame.type === 'user_message')) {
          result = frame.type === 'user_message'
            ? { ...conversation!.replyScope(frame), type: 'user_message_status', session_id: frame.session_id, leaf_id: frame.leaf_id,
                client_request_id: frame.client_request_id, status: 'rejected', code: 'unavailable', retryable: true }
            : sessionError(frame, 'reset_required', '工作区正在切换');
        } else result = await conversation?.handle(frame, owner, emit);
        if (!result && advanced && frame.type === 'session_new') result = await this.replaceSession(active, frame);
        if (!result && (!advanced || !STREAMED.has(frame.type))) {
          active.sdkOwned = frame.type === 'user_message';
          result = await executeSession(this.runtime, frame, owner, advanced && 'leaf_id' in frame ? frame.leaf_id : null, advanced);
        }
      } catch { result = sessionError(frame, 'internal_error', '会话操作未完成'); }
      if (result?.type === 'action_ok') {await this.reportProvider();if(result.action==='model_set'||result.action==='provider_select')conversation?.modelChanged();}
      if (active.unsupportedUi) {
        if (result?.type === 'action_ok' && result.action === 'session_new') {
          const notifyReplacement = active.afterResult;
          active.afterResult = () => { void this.pushes.output(owner, unsupportedUiNotice(frame)); notifyReplacement?.(); };
        } else result = sessionError(frame, 'unsupported_type', 'extension_ui_unsupported');
      }
      if (result && !active.cancelled && !this.stopping) ct = Buffer.from(encodeServerFrameV2(result)).toString('base64');
    } catch {
      // 不解码未知域、不输出正文或 SDK 错误详情。
    } finally { await this.finish(active, ct); }
  }

  private async reportProvider(){
    const session=this.runtime?.session;
    if(!session)return;
    const binding=await managers.get(session)?.binding();
    if(binding)await this.send({type:'provider_state',groupId:binding.groupId,modelId:session.model?.provider==='pm'?session.model.id:''});
    return binding;
  }
  private async rebindConversation(session: AgentSession): Promise<void> {
    const previous = this.conversation;
    const next = new WorkerConversation(session, process.env.PI_DECK_ATTACHMENT_ROOT,
      (owner, frame) => this.pushes.output(owner, frame), process.env.PI_DECK_DATA_ROOT,
      (owner, execute) => this.runTurn(owner, execute), (sessionId, name) => this.projectSessionName(sessionId, name));
    if (previous && this.workspace.transferring) await this.workspace.rebind(previous, next);
    else if (previous) {
      if (!this.active?.replacing) throw new Error('unexpected native transition');
      this.active.afterResult = previous.replacementNotice();
      await previous.dispose();
    }
    this.conversation = next;
  }

  private projectSessionName(sessionId: string, sessionName: string | undefined): void {
    if (this.ready && !this.stopping) {
      void this.send({ type: 'session_name', sessionId, ...(sessionName === undefined ? {} : { sessionName }) });
    }
  }

  private async runTurn(owner: string, execute: () => Promise<void>): Promise<boolean> {
    if (this.stopping || this.turn) return false;
    const turn: NonNullable<Worker['turn']> = { id: randomUUID(), owner, revoked: false };
    this.turn = turn;
    try {
      const allowed = await new Promise<boolean>((resolve) => {
        const finish = (value: boolean) => { clearTimeout(timer); turn.finishPermit = undefined; resolve(value); };
        const timer = setTimeout(() => finish(false), OUTPUT_ACK_TIMEOUT_MS);
        turn.finishPermit = finish;
        void this.send({ type: 'turn_start', id: turn.id, ownerId: owner });
      });
      if (!allowed || turn.revoked || this.stopping) return false;
      await this.workspace.run(turn, execute);
      return true;
    } finally {
      this.turn = undefined;
      await this.send({ type: 'turn_done', id: turn.id });
    }
  }

  private async replaceSession(active: Active, frame: Extract<ClientFrame, { type: 'session_new' }>): Promise<ServerFrame> {
    const error = { type: 'action_error' as const, protocol_version: 2 as const, in_reply_to: frame.id, target_channel_id: frame.channel_id,
      action: 'session_new' as const, error: '新会话未完成' };
    const runtime = this.runtime;
    if (!runtime || !this.conversation?.canReplace) return error;
    active.replacing = true;
    try {
      const result = await runtime.newSession();
      if (result.cancelled) return error;
      if (!runtime.session.model) throw new MissingCredentials();
      this.projectSessionName(runtime.session.sessionId, readSessionName(runtime.session));
      return { type: 'action_ok', protocol_version: 2, in_reply_to: frame.id, target_channel_id: frame.channel_id,
        action: 'session_new', session_id: runtime.session.sessionId };
    } catch {
      // SDK 已可能销毁原会话；不恢复旧对象或在未租用路径继续运行。
      active.afterResult = () => { void this.stop(); };
      return error;
    } finally { active.replacing = false; }
  }

  private async leaseNewSession(previousSessionId: string, sessionId: string, sessionPath: string): Promise<boolean> {
    const active = this.active;
    if (!active?.replacing || active.cancelled || this.stopping || active.lease) return false;
    const granted = await new Promise<boolean>((resolve) => {
      const complete = (allowed: boolean) => { clearTimeout(timeout); active.lease = undefined; resolve(allowed); };
      const timeout = setTimeout(() => complete(false), OUTPUT_ACK_TIMEOUT_MS);
      active.lease = complete;
      void this.send({ type: 'replace_plan', id: active.task.id, previousSessionId, sessionId, sessionPath });
    });
    if (!granted || active.cancelled || this.stopping || this.active !== active) return false;
    this.leasedPath = sessionPath;
    return true;
  }

  private output(active: Active, frame: ServerFrame): Promise<boolean> {
    if (this.active !== active || active.cancelled || this.stopping || active.output) return Promise.resolve(false);
    const ct = Buffer.from(encodeServerFrameV2(frame)).toString('base64');
    const seq = active.outputSeq++;
    return new Promise((resolve) => {
      const complete = (accepted: boolean) => {
        clearTimeout(timer);
        if (active.output?.seq === seq) active.output = undefined;
        resolve(accepted);
      };
      const timer = setTimeout(() => complete(false), OUTPUT_ACK_TIMEOUT_MS);
      active.output = { seq, complete };
      void this.send({ type: 'output', id: active.task.id, seq, ct });
    });
  }

  private async finish(active: Active, ct?: string): Promise<void> {
    if (this.active !== active) return;
    this.active = undefined;
    await this.send({ type: 'result', id: active.task.id, ...(ct ? { ct } : {}) });
    active.afterResult?.();
  }

  private cancel(active: Active): void {
    if (active.cancelled) return;
    active.cancelled = true;
    active.output?.complete(false);
    active.lease?.(false);
    if (!active.run) { void this.finish(active); return; }
    if (!active.sdkOwned && !active.replacing) return;
    const sdk = this.runtime?.session;
    sdk?.clearQueue();
    void sdk?.abort().catch(() => undefined);
  }

  private notice(): void {
    const active = this.activeScope.getStore();
    // 未关联的扩展回调不能改写此时恰好在途的其他请求。
    if (!this.conversation?.unsupportedInteraction() && active && this.active === active) active.unsupportedUi = true;
    if (this.uiNoticeSent) return;
    this.uiNoticeSent = true;
    void this.send({ type: 'notice', code: 'unsupported_ui' });
  }

  private async fail(error: unknown): Promise<void> {
    if (this.stopping) return;
    await this.send({ type: 'failed', code: error instanceof MissingCredentials ? 'missing_credentials' : 'runtime_error' });
    await this.stop();
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.workspace.cancelWorktree(false);
    this.turn?.finishPermit?.(false);
    this.conversation?.cancel();
    const active = this.active;
    if (active) this.cancel(active);
    try {
      await this.boot?.catch(() => undefined);
      await active?.run;
      this.runtime?.session.clearQueue();
      await this.runtime?.session.abort();
      this.unbind?.();
      this.pushes.dispose();
      await this.conversation?.dispose();
      await this.runtime?.dispose();
      await this.send({ type: 'disposed' });
      process.exit(0);
    } catch {
      // 父进程不会把缺失 disposed 的退出当成写锁已安全释放。
      process.exit(1);
    }
  }

  private send(message: WorkerMessage): Promise<void> {
    return new Promise((done) => {
      if (!process.connected || !process.send) return done();
      try { process.send(message, () => done()); } catch { done(); }
    });
  }
}

if (!process.send || !process.connected) process.exit(1);
if (process.argv[2] === LAUNCH_INSPECT_ARG) {
  startLaunchInspect();
} else {
  const worker = new Worker();
  process.on('message', (msg) => worker.message(msg));
  process.once('disconnect', () => { void worker.stop(); });
  process.once('SIGTERM', () => { void worker.stop(); });
  process.once('SIGINT', () => { void worker.stop(); });
}
