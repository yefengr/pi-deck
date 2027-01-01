import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from '@pi-air/protocol/session';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { AgentSession, AgentSessionRuntime, EventBus } from '@earendil-works/pi-coding-agent';
import type { ServerFrame, WorkspaceSwitchFrame } from '@pi-air/protocol/session';
import { WORKTREE_CREATE_REPLY_TIMEOUT_MS, WORKTREE_REMOVE_REPLY_TIMEOUT_MS } from '../lifecycle-timeouts.js';
import { delegationSchema, managedWorktreeRequestSchema, type ParentMessage, type WorkerMessage, type WorkspaceRequest } from '../daemon/supervisor-ipc.js';
import type { WorkerConversation } from './conversation.js';
import { worktreeOptions } from './managed-worktree.js';
import type { Sdk } from './runtime.js';

const GRANT_TIMEOUT_MS = 5_000;
const TRANSITION_TIMEOUT_MS = 30_000;
const WORKTREE_LIST_REPLY_TIMEOUT_MS = 120_000;
type WorktreeReply = Extract<ParentMessage, { type: 'worktree_reply' }>;
type WorktreeResult = Pick<WorktreeReply, 'text' | 'details'>;
type WorktreeCall = Claim<WorktreeResult> & { request: unknown; signal?: AbortSignal };
type Grant = Extract<ParentMessage, { type: 'workspace_grant' }>;
type Failure = Extract<WorkspaceSwitchFrame, { status: 'failed' }>['code'];
type Context = ReturnType<AgentSession['createReplacedSessionContext']>;
type Callback = (ctx: Context) => Promise<void>;
type SwitchResult = { cancelled: boolean; sessionPath?: string };
type Claim<T> = { claim(result: Promise<T>): void };
type Migration = Claim<SwitchResult> & { targetCwd: string; created: boolean; withSession: Callback };
type Removal = Claim<unknown> & { targetCwd: string; remove(): Promise<unknown> };
type Turn = { id: string; owner: string; outputClosed: boolean };
type Target = { sessionId: string; cwd: string; sessionPath: string };
type Session = { runtime: AgentSessionRuntime; conversation: WorkerConversation };
type Host = {
  current(): Session | undefined;
  send(message: WorkerMessage): Promise<void>;
  push(owner: string, frame: ServerFrame): Promise<boolean>;
  activated(path: string): void;
  switched(session: AgentSession): void;
};
type Operation = {
  operationId: string; previousSessionId: string; turn: Turn; source: WorkerConversation;
  target?: Target; reserved?: boolean; forked?: boolean; invalidated?: boolean; activated?: boolean; completed?: boolean;
  name: string; created: boolean; switching: boolean; leaf: string | null; observers: Set<string>; timer?: NodeJS.Timeout;
};

class TransitionError extends Error {
  constructor(readonly code: Failure) { super(code); }
}

function directory(path: string): string {
  if (typeof path !== 'string' || !isAbsolute(path) || path.length > 4096) throw new TransitionError('denied');
  try { return realpathSync.native(path); } catch { throw new TransitionError('unavailable'); }
}

/** 绑定 Worker 现有的 detached turn。扩展只能提供目录/回调，不能指定租约或 Owner。 */
export class WorkspaceLifecycle {
  private readonly scope = new AsyncLocalStorage<Turn>();
  private turn?: Turn;
  private operation?: Operation;
  private pending?: { id: string; finish(grant?: Grant): void };
  private worktree?: { id: string; removing: boolean; finish(reply?: WorktreeReply): void };
  private failed = false;

  constructor(private readonly host: Host) {}

  // 通用 B3 移除只占用被移除目录。受管工作树移除可能停止自身，需额外阻断新投递。
  get switching(): boolean { return this.failed || this.operation?.switching === true; }
  get busy(): boolean { return !!(this.failed || this.turn || this.operation || this.pending || this.worktree); }
  get transferring(): boolean { return this.operation?.activated === true; }
  get removing(): boolean { return this.worktree?.removing === true; }

  unsubscribe(owner: string): void { this.operation?.observers.delete(owner); }

  async run(turn: Turn, execute: () => Promise<void>): Promise<void> {
    this.turn = turn;
    try { await this.scope.run(turn, execute); }
    finally {
      // 未等待认领 Promise 的调用方不能把尚有写入资格的操作移交给下一轮。
      this.cancelWorktree();
      if (this.operation?.turn === turn) this.failClosed();
      this.turn = undefined;
    }
  }

  bus(sdk: Sdk, sessionId: string): EventBus {
    const bus = sdk.createEventBus();
    // EventBus 不等待异步回调。认领本身必须同步，所有可能抛错的工作均在 Promise 内。
    bus.on('pi:worktree:request', (payload) => {
      const call = payload as WorktreeCall;
      if (typeof call?.claim !== 'function') return;
      call.claim(Promise.resolve().then(() => this.requestWorktree(sessionId, call)));
    });
    bus.on('pi:workspace:migrate', (payload) => {
      const request = payload as Migration;
      request.claim(Promise.resolve().then(() => this.switch(sessionId, { sdk, request })));
    });
    bus.on('pi:workspace:remove', (payload) => {
      const request = payload as Removal;
      request.claim(Promise.resolve().then(() => this.remove(sessionId, request)));
    });
    return bus;
  }

  replyWorktree(message: WorktreeReply): void {
    if (this.worktree?.id === message.id) this.worktree.finish(message);
  }

  cancelWorktree(notify = true): void {
    const pending = this.worktree;
    if (!pending) return;
    pending.finish();
    // 主机为清理自身主动停机时，只唤醒本地工具，不反向撤销主机已接管的操作。
    if (notify) void this.host.send({ type: 'worktree_cancel', id: pending.id });
  }

  private async requestWorktree(sessionId: string, { request, signal }: WorktreeCall): Promise<WorktreeResult> {
    const turn = this.scope.getStore();
    const current = this.host.current();
    if (!turn || turn !== this.turn || this.failed || !current || current.runtime.session.sessionId !== sessionId ||
        !current.conversation.ownsExecution(turn.owner) || signal?.aborted) throw new Error('工作树请求未获当前任务授权');
    const session = current.runtime.session;
    const model = delegationSchema.safeParse({ provider: session.model?.provider, model: session.model?.id, thinking: session.thinkingLevel });
    const options = worktreeOptions.getStore();
    if (request && typeof request === 'object' && 'moveFiles' in request) throw new Error('移交选项必须来自受管创建工具');
    const parsed = managedWorktreeRequestSchema.safeParse(options && request && typeof request === 'object' ? {
      ...request, ...(options.moveFiles !== undefined ? { moveFiles: options.moveFiles } : {}),
      ...('task' in request && request.task && options.sessionName ? { sessionName: options.sessionName } : {}),
    } : request);
    if (!model.success || !parsed.success || (signal !== undefined && !(signal instanceof AbortSignal))) throw new Error('工作树请求参数无效');
    const removing = parsed.data.action === 'remove';
    const timeout = parsed.data.action === 'create' ? WORKTREE_CREATE_REPLY_TIMEOUT_MS
      : removing ? WORKTREE_REMOVE_REPLY_TIMEOUT_MS : WORKTREE_LIST_REPLY_TIMEOUT_MS;
    if (this.operation || this.worktree || (removing && !current.conversation.lockSwitch(true))) throw new Error('会话还有其他任务，请稍后再试');
    const id = randomUUID();
    try {
      return await new Promise<WorktreeResult>((resolve, reject) => {
        const cancel = () => { if (this.worktree?.id === id) this.cancelWorktree(); };
        const timer = setTimeout(cancel, timeout);
        this.worktree = { id, removing, finish: (reply) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          this.worktree = undefined;
          if (reply) resolve({ text: reply.text, details: reply.details });
          else reject(new Error('未收到工作树操作结果，请先核对进度，不要重复操作'));
        } };
        signal?.addEventListener('abort', cancel, { once: true });
        void this.host.send({ type: 'worktree_request', id, turnId: turn.id, sessionId, request: parsed.data, model: model.data }).catch(cancel);
      });
    } finally {
      if (removing) current.conversation.unlockSwitch();
    }
  }

  async open(session: AgentSession, path: string, withSession?: Callback): Promise<SwitchResult> {
    if (this.host.current()?.runtime.session !== session) throw new TransitionError('denied');
    return this.switch(session.sessionId, { path, withSession });
  }

  grant(message: Grant): void {
    if (this.pending?.id === message.id) this.pending.finish(message);
  }

  invalidating(): void {
    if (this.operation?.target) this.operation.invalidated = true;
  }

  async activate(previous: string, sessionId: string, sessionPath: string, cwd: string): Promise<void> {
    const op = this.operation;
    if (!op?.invalidated || previous !== op.previousSessionId || op.target?.sessionId !== sessionId ||
        op.target.cwd !== cwd || op.target.sessionPath !== sessionPath) throw new TransitionError('denied');
    await this.request(op, { action: 'activate', sessionId, sessionPath, cwd });
    op.activated = true;
    op.reserved = false;
    this.host.activated(sessionPath);
  }

  async rebind(previous: WorkerConversation, next: WorkerConversation): Promise<void> {
    const op = this.operation;
    if (!op?.activated || op.source !== previous) throw new TransitionError('denied');
    this.check(op);
    op.observers = previous.subscribers();
    if (!op.turn.outputClosed) op.observers.add(op.turn.owner);
    await previous.handoff(next, op.turn.owner, op.operationId);
  }

  private begin(previousSessionId: string, created: boolean, switching: boolean): Operation {
    const turn = this.scope.getStore();
    const current = this.host.current();
    if (!turn || turn !== this.turn || this.failed || !current || current.runtime.session.sessionId !== previousSessionId ||
        !current.conversation.ownsExecution(turn.owner)) throw new TransitionError('denied');
    const source = current.conversation;
    const op: Operation = { turn, previousSessionId, source, operationId: randomUUID(), leaf: source.leaf,
      name: 'Workspace', created, switching, observers: new Set() };
    if (this.operation || this.worktree || (switching && !source.lockSwitch())) {
      if (switching) void this.failure(op, 'busy');
      throw new TransitionError('busy');
    }
    this.operation = op;
    op.timer = setTimeout(() => this.failClosed(), TRANSITION_TIMEOUT_MS);
    return op;
  }

  private check(op: Operation): void {
    const current = this.host.current();
    if (this.failed || this.operation !== op || !current || op.turn !== this.turn ||
        current.conversation.isCancelling) throw new TransitionError('cancelled');
  }

  private failClosed(): void {
    if (this.failed) return;
    this.failed = true;
    // SDK 的 before_switch / shutdown 钩子可以仍在等待；交由 Supervisor 按真实退出结算。
    void this.host.send({ type: 'workspace_fault' });
  }

  private async request(op: Operation, request: WorkspaceRequest): Promise<Grant> {
    const releasing = request.action === 'release';
    if (!releasing) this.check(op);
    if (this.pending) throw new TransitionError('busy');
    const id = randomUUID();
    const reply = await new Promise<Grant | undefined>((resolve) => {
      const finish = (value?: Grant) => { clearTimeout(timer); this.pending = undefined; resolve(value); };
      const timer = setTimeout(finish, GRANT_TIMEOUT_MS);
      this.pending = { id, finish };
      void this.host.send({ type: 'workspace', id, operationId: op.operationId, previousSessionId: op.previousSessionId,
        turnId: op.turn.id, request });
    });
    if (!reply?.allowed) {
      if (!reply || releasing) this.failClosed();
      throw new TransitionError(reply?.code ?? 'denied');
    }
    if (request.action === 'reserve' || request.action === 'open' || request.action === 'remove') op.reserved = true;
    if (reply.workspaceName) op.name = reply.workspaceName;
    if (!releasing) this.check(op);
    return reply;
  }

  private async finish(op: Operation): Promise<void> {
    clearTimeout(op.timer);
    if (op.completed) return;
    if (op.invalidated || this.failed) { this.failClosed(); return; }
    if (op.reserved) await this.request(op, { action: 'release' });
    this.operation = undefined;
    if (op.switching) op.source.unlockSwitch();
  }

  private async remove(sessionId: string, request: Removal): Promise<unknown> {
    const op = this.begin(sessionId, false, false);
    try {
      const cwd = directory(request.targetCwd);
      await this.request(op, { action: 'remove', cwd });
      return await request.remove();
    } finally { await this.finish(op); }
  }

  private async fork(op: Operation, sdk: Sdk, request: Migration): Promise<Target> {
    const cwd = directory(request.targetCwd);
    const source = this.host.current()?.runtime.session.sessionFile;
    if (!source || !existsSync(source)) throw new TransitionError('source_unsaved');
    const sessionId = randomUUID();
    // create 只计算原生路径；forkFrom 才落盘。不能用当前打开文件的父目录推导目标目录。
    const sessionDir = sdk.SessionManager.create(cwd, undefined, { id: sessionId }).getSessionDir();
    await this.request(op, { action: 'reserve', cwd, sessionId, sessionDir });
    let sessionPath: string | undefined;
    try { sessionPath = sdk.SessionManager.forkFrom(source, cwd, undefined, { id: sessionId }).getSessionFile(); }
    catch { throw new TransitionError('fork_failed'); }
    if (!sessionPath) throw new TransitionError('fork_failed');
    op.forked = true;
    await this.request(op, { action: 'verify', sessionPath });
    return { sessionId, sessionPath, cwd };
  }

  private async existing(op: Operation, sessionPath: string): Promise<Target> {
    if (typeof sessionPath !== 'string' || !isAbsolute(sessionPath) || sessionPath.length > 4096) throw new TransitionError('denied');
    // SessionManager.open 对空文件有初始化写入，不能用它做授权前的探测。
    const { sessionId, cwd } = await this.request(op, { action: 'open', sessionPath });
    if (!sessionId || !cwd) throw new TransitionError('unavailable');
    return { sessionId, sessionPath, cwd };
  }

  private async switch(sessionId: string, input: { sdk: Sdk; request: Migration } | { path: string; withSession?: Callback }): Promise<SwitchResult> {
    const op = this.begin(sessionId, 'request' in input && input.request.created, true);
    try {
      const runtime = this.host.current()!.runtime;
      const callback = 'request' in input ? input.request.withSession : input.withSession;
      if ('request' in input && typeof callback !== 'function') throw new TransitionError('denied');
      this.notify(op, { ...this.base(op), status: 'started' });
      op.target = 'request' in input ? await this.fork(op, input.sdk, input.request) : await this.existing(op, input.path);
      this.check(op);
      const { sessionPath } = op.target;
      const result = await runtime.switchSession(sessionPath, { withSession: async (ctx) => {
        this.check(op);
        if (!op.activated || !op.target || runtime.session.sessionId !== op.target.sessionId || !runtime.session.model ||
            directory(ctx.cwd) !== op.target.cwd) throw new TransitionError('switch_failed');
        this.host.switched(runtime.session);
        const completed = { ...this.base(op), status: 'completed' as const, target_session_id: op.target.sessionId };
        clearTimeout(op.timer);
        op.completed = true;
        this.operation = undefined;
        for (const owner of op.observers) {
          void this.host.push(owner, completed);
          void this.host.push(owner, { type: 'bye', protocol_version: WIRE_SESSION_VERSION, session_id: sessionId, leaf_id: op.leaf, reason: 'session_replaced' });
        }
        if (callback) await this.continue(op, ctx, callback, (continuation) => this.notify(op, { ...completed, continuation }));
      } });
      if (result.cancelled) await this.failure(op, 'cancelled');
      return { ...result, sessionPath };
    } catch (error) {
      if (!op.completed) await this.failure(op, error instanceof TransitionError ? error.code : 'switch_failed');
      throw error;
    } finally { await this.finish(op); }
  }

  private async continue(op: Operation, ctx: Context, callback: Callback, report: (status: 'started' | 'failed') => void): Promise<void> {
    let requested = false;
    let started = false;
    let failed = false;
    const session = this.host.current()!.runtime.session;
    const fail = () => { if (!failed) report('failed'); failed = true; };
    const execute = async (send: () => Promise<void>) => {
      if (requested || failed || op.turn !== this.turn || this.host.current()?.runtime.session !== session) {
        fail(); throw new TransitionError('denied');
      }
      requested = true;
      const off = session.subscribe((event) => {
        if (!started && event.type === 'agent_start') { started = true; report('started'); }
        if (event.type === 'agent_end' && !event.willRetry && event.messages.some((message) =>
          message.role === 'assistant' && message.stopReason === 'error')) fail();
      });
      try { await send(); if (!started) fail(); }
      catch (error) { fail(); throw error; }
      finally { off(); }
    };
    const { sendMessage, sendUserMessage } = ctx;
    ctx.sendMessage = (message, options) => options?.triggerTurn
      ? execute(() => sendMessage(message, options)) : sendMessage(message, options);
    ctx.sendUserMessage = (content, options) => execute(() => sendUserMessage(content, options));
    try { await callback(ctx); }
    catch (error) { fail(); throw error; }
  }

  private base(op: Operation) {
    return { protocol_version: WIRE_SESSION_VERSION, type: 'workspace_switch' as const, session_id: op.previousSessionId, leaf_id: op.leaf,
      operation_id: op.operationId, workspace_name: op.name, created: op.created };
  }

  private notify(op: Operation, frame: WorkspaceSwitchFrame): void {
    if (!op.turn.outputClosed) void this.host.push(op.turn.owner, frame);
  }

  private async failure(op: Operation, code: Failure): Promise<void> {
    if (op.turn.outputClosed) return;
    const frame = { ...this.base(op), status: 'failed' as const, code: op.forked && !op.invalidated ? 'fork_retained' as const : code };
    if (!op.invalidated && !this.failed && op.source.deferWorkspaceFailure(frame)) return;
    // 旧对象已失效时下步即将停机，先在操作超时保护下等推送结算，否则前一帧可能仍占用 IPC。
    const sent = this.host.push(op.turn.owner, frame);
    if (op.invalidated) await sent;
  }
}
