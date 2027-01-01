import { projectModelChoiceSchema, providerSelectionSchema } from '@pi-air/protocol/control';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { z } from 'zod';
import type { AgentSession, AgentSessionRuntime } from '@earendil-works/pi-coding-agent';
import { displayNameSchema, identitySchema } from '@pi-air/protocol/outer';
import { encodeServerFrameV2, type ServerFrame } from '@pi-air/protocol/session';
import { delegationSchema, idleLockSchema, idleReleaseSchema, ownsUploadBytes, parentTaskSchema, resourceSnapshotRequestSchema,
  SESSION_BYTES, revokeSchema, worktreeTaskSchema, type ParentMessage, type ParentTask, type UploadChunk, type WorkerMessage } from '../daemon/supervisor-ipc.js';
import { environmentQuery, type EnvironmentQuery } from '../environment-ipc.js';
import { environmentReport } from './environment-report.js';
import { initializeEnvironment, ShellInitError } from './login-environment.js';
import { idleSnapshot, pristineLeaf, SessionIdle, sessionWork } from './session-idle.js';
import { attachmentError, isAttachmentFrame } from './session-resources.js';
import { parseSessionCreatedAt } from '../daemon/session-header.js';
import { managers, bindRuntime, createRuntime, matchesDelegation, MissingCredentials, planSession, type Sdk, type WorkerInit } from './runtime.js';
import { decodeSession, executeSession, sessionError } from './session.js';
import { WorkerConversation } from './conversation.js';
import { assertPublicSource } from './files/reference.js';
import { WorkspaceLifecycle } from './workspace-lifecycle.js';
import { readSessionName } from './session-name.js';
import { PushQueue } from './push-queue.js';
import { LAUNCH_INSPECT_ARG } from '../launch-inspect-ipc.js';
import { startLaunchInspect } from './launch-inspect.js';
import { QUOTA_AUTH_THREAD, runQuotaAuthThread } from './provider-quota-auth.js';

const pathname = z.string().min(1).max(4096);
const token = z.string().min(1).max(96);
const ipc = z.union([z.discriminatedUnion('type', [
  idleLockSchema, idleReleaseSchema, resourceSnapshotRequestSchema, environmentQuery,
  z.strictObject({ type: z.literal('init'), dev: token, ino: token, modelChoice: projectModelChoiceSchema.optional(), providerSelection: providerSelectionSchema.optional(), cwd: pathname, agentDir: pathname, sessionId: z.uuid(), sessionPath: pathname.optional(),
    delegation: delegationSchema.optional() }),
  z.strictObject({ type: z.literal('worktree_reply'), id: z.uuid(), text: z.string().min(1).max(SESSION_BYTES),
    details: z.record(z.string(), z.unknown()).optional() }),
  z.strictObject({ type: z.literal('worktree_prompt'), id: z.uuid(), ownerId: identitySchema, sessionId: z.uuid(), task: worktreeTaskSchema, sessionName: displayNameSchema.optional() }),
  z.strictObject({ type: z.literal('grant'), sessionPath: pathname }),
  z.strictObject({ type: z.literal('permit'), id: token, allowed: z.boolean() }),
  z.strictObject({ type: z.literal('output_ack'), id: token, seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), accepted: z.boolean() }),
  z.strictObject({ type: z.literal('push_ack'), id: token, accepted: z.boolean() }),
  z.strictObject({ type: z.literal('turn_permit'), id: token, allowed: z.boolean() }),
  z.strictObject({ type: z.literal('workspace_grant'), id: token, allowed: z.boolean(), sessionId: z.string().uuid().optional(),
    cwd: pathname.optional(), workspaceName: displayNameSchema.optional(), code: z.enum(['unavailable', 'occupied', 'denied']).optional() }),
  revokeSchema,
  z.strictObject({ type: z.literal('stop') }),
]), parentTaskSchema]);
const OUTPUT_ACK_TIMEOUT_MS = 3_000;
const STREAMED = new Set(['session_sync', 'user_message_observed', 'session_status_subscribe', 'queued_message_steer']);
type Active = { task: ParentTask; cancelled: boolean; unsupportedUi: boolean; run?: Promise<void>;
  outputSeq: number; output?: { seq: number; complete: (accepted: boolean) => void };
  sdkOwned?: boolean };

class Worker {
  private runtime?: AgentSessionRuntime;
  private leasedPath?: string;
  private conversation?: WorkerConversation;
  private idle?: SessionIdle;
  private readonly revoked = new Map<string, number>();
  private readonly pushes = new PushQueue((message) => this.send(message));
  private readonly workspace = new WorkspaceLifecycle({
    current: () => this.ready && !this.stopping && this.runtime && this.conversation
      ? { runtime: this.runtime, conversation: this.conversation } : undefined,
    send: (message) => {
      if (message.type === 'workspace_fault') this.conversation?.freezeCompletions();
      return this.send(message);
    },
    push: (owner, frame) => this.pushes.output(owner, frame),
    activated: (path) => {
      this.conversation?.freezeCompletions();
      this.leasedPath = path;
    },
    switched: (session) => this.projectSessionName(session.sessionId, readSessionName(session)),
  });
  private readonly home = process.env.HOME!;
  private login?: { shell: string };
  private probe?: Promise<void>;
  private planning?: Promise<Awaited<ReturnType<typeof planSession>>>;
  private boot?: Promise<void>;
  private unbind?: () => void;
  private init?: WorkerInit;
  private active?: Active;
  private readonly activeScope = new AsyncLocalStorage<Active>();
  private readonly stoppingSignal = new AbortController();
  // 固定由 Host 配置的值，不在工具执行时重新读取可能被扩展改写的环境。
  private readonly publicationPath = process.env.PATH;
  private readonly publicationDataRoot = process.env.PI_AIR_DATA_ROOT;
  private turn?: { id: string; owner: string; finishPermit?: (allowed: boolean) => void; outputClosed: boolean };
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
      case 'environment_query': {
        if (msg.sessionId) void this.inspect(msg).catch(() => undefined);
        else if (!this.init && !this.probe) {
          this.probe = this.inspect(msg);
          void this.probe.catch(error => this.fail(error));
        }
        return;
      }
      case 'init': {
        if (this.init || this.probe) { void this.stop(); return; }
        this.init = msg;
        this.planning = initializeEnvironment(msg, this.stoppingSignal.signal).then(async login => {
          this.stoppingSignal.signal.throwIfAborted();
          this.login = login;
          await this.send({ type: 'environment_ready' });
          this.stoppingSignal.signal.throwIfAborted();
          return planSession(msg);
        });
        void this.planning.then(({ planned, fresh }) => {
          if (this.stopping) return;
          const header = fresh?.getHeader();
          const milliseconds = parseSessionCreatedAt(header?.timestamp);
          const created = header?.id === msg.sessionId && milliseconds !== undefined ? { sessionId: header.id, milliseconds } : undefined;
          void this.send({ type: 'plan', sessionPath: planned, ...(created ? { created } : {}) });
        }, (error) => this.fail(error));
        return;
      }
      case 'grant':
        if (!this.planning || !this.init || this.boot) { void this.stop(); return; }
        this.boot = this.start(this.init, this.planning, msg.sessionPath);
        void this.boot.catch((error) => this.fail(error));
        return;
      case 'idle_lock':
        if (this.idle) void this.idle.acquire(msg);
        else void this.send({ type: 'idle_locked', id: msg.id, allowed: false });
        return;
      case 'idle_release': this.idle?.release(msg.id); return;
      case 'resource_snapshot': {
        const snapshot = this.ready && !this.workspace.switching
          ? this.conversation?.resourceSnapshot(msg.sessionId, this.leasedPath, msg.tool) : undefined;
        void this.send({ type: 'resource_snapshot_result', id: msg.id, sessionId: msg.sessionId, ...(snapshot && { snapshot }) });
        return;
      }
      case 'task':
        this.acceptTask(msg);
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
      case 'turn_permit':
        if (this.turn?.id === msg.id) this.turn.finishPermit?.(msg.allowed);
        return;
      case 'revoke':
        if ((this.revoked.get(msg.ownerId) ?? 0) < msg.serial) {
          this.pushes.cancel(msg.ownerId);
          // 撤权只关闭来源端输出；已交接的轮次与受管工具仍由 Host 控制。
          if (this.turn?.owner === msg.ownerId) this.turn.outputClosed = true;
          this.workspace.unsubscribe(msg.ownerId);
          this.conversation?.revoke(msg.ownerId);
          if (this.active?.task.ownerId === msg.ownerId) this.cancel(this.active);
          this.revoked.set(msg.ownerId, msg.serial);
        }
        void this.send({ type: 'revoke_ack', ownerId: msg.ownerId, serial: msg.serial });
        return;
      case 'stop': void this.stop();
    }
  }

  private acceptTask(task: ParentTask): void {
    if (!this.ready || this.idle?.locked || this.active || ('ct' in task && Buffer.byteLength(task.ct) > SESSION_BYTES)) {
      void this.send({ type: 'result', id: task.id });
      return;
    }
    // Node advanced 可能把解码后的视图放在 IPC 缓冲内；进入业务前只保留声明的块。
    if ('upload' in task && !ownsUploadBytes(task.upload.bytes)) task.upload.bytes = new Uint8Array(task.upload.bytes);
    this.active = { task, cancelled: false, unsupportedUi: false, outputSeq: 0 };
    void this.send({ type: 'admit', id: task.id });
  }

  private async inspect(query: EnvironmentQuery): Promise<void> {
    const session = this.runtime?.session;
    if (query.sessionId && (!this.ready || session?.sessionId !== query.sessionId || this.workspace.busy)) return;
    const login = this.login ?? await initializeEnvironment(query, this.stoppingSignal.signal, query.name);
    const result = await environmentReport(query, login, this.home, session?.settingsManager);
    if (this.stopping || this.runtime?.session !== session || this.workspace.busy) return;
    await this.send({ type: 'environment_result', id: query.id, result });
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
      publication: {
        getManager: () => this.runtime?.session.sessionManager ?? null,
        isCurrent: () => !this.stopping && this.conversation?.canPublish() === true,
        getGeneration: () => this.conversation?.timeline.currentEpoch ?? 0,
        getGroupId: () => this.conversation?.timeline.currentGroupId ?? null,
        inspect: async (file, signal) => {
          const manager = this.runtime?.session.sessionManager;
          if (!this.conversation || !manager) throw new Error('publication unavailable');
          const roots = this.publicationDataRoot && { agentDir: init.agentDir, dataRoot: this.publicationDataRoot };
          if (roots) assertPublicSource(file, roots);
          const inspected = await this.conversation.resources.inspectForPublication(file, {
            signal: signal ? AbortSignal.any([signal, this.stoppingSignal.signal]) : this.stoppingSignal.signal,
            ...(roots && { poster: { roots, workerPath: this.publicationPath, projectDirs: [init.cwd, manager.getCwd()] } }),
          });
          if (roots) assertPublicSource(inspected.sourcePath, roots);
          return inspected;
        },
      },
    });
    if (this.stopping) return;
    let awaitingFile = fresh !== undefined;
    const pristine = fresh && !init.modelChoice && !init.providerSelection && !init.delegation ? pristineLeaf(fresh) : undefined;
    this.idle = new SessionIdle(() => {
      if (!this.ready || this.stopping || this.active || this.turn || this.acceptingDelegation || this.workspace.busy ||
          !this.runtime || !this.conversation?.canRetire) return;
      const manager = this.runtime.session.sessionManager;
      return idleSnapshot(manager, this.leasedPath, manager === fresh ? pristine : undefined);
    }, locked => this.conversation!.lockRetirement(locked), message => void this.send(message), sdk.parseSessionEntries);
    this.unbind = await bindRuntime(sdk, this.runtime, () => this.leasedPath, {
      workspace: this.workspace,
      rebind: (session) => this.rebindConversation(session, sdk.parseSessionEntries),
      event: (event) => {
        // Pi 在通知 message_end 之后才同步写入首条消息；working 太早，turn_done 则可能一直等不到。
        if (awaitingFile && event.type === 'message_end' && (event.message.role === 'user' || event.message.role === 'assistant')) {
          queueMicrotask(() => {
            const entry = fresh?.getLeafEntry();
            if (!awaitingFile || entry?.type !== 'message' || entry.message !== event.message || this.stopping) return;
            awaitingFile = false;
            void this.send({ type: 'session_created', sessionId: init.sessionId });
          });
        }
        if (event.type !== 'message_update' && event.type !== 'tool_execution_update') this.idle?.changed();
        this.conversation?.onEvent(event);
      },
      error: (error) => this.conversation?.noteError(error),
      notice: () => this.notice(), shutdown: () => { void this.stop(); },
      working: (value) => {
        if (value && (this.stopping || this.conversation?.isCancelling)) {
          // prompt 的扩展输入钩子可能仍在收尾，真正进入 SDK 运行时再次发出中止。
          queueMicrotask(() => { void this.runtime?.session.abort().catch(() => undefined); });
        }
        if (!this.stopping) void this.send({ type: 'working', value });
      },
    });
    if (this.stopping) return;
    if (!this.runtime.session.model || this.runtime.session.model.provider==='openai-codex') throw new MissingCredentials();
    const binding=await this.reportProvider();
    if (init.providerSelection && (binding?.stale || binding?.groupId !== init.providerSelection.groupId)) throw new MissingCredentials();
    const choice = init.modelChoice;
    if (choice && (this.runtime.session.model.provider !== choice.provider || this.runtime.session.model.id !== choice.modelId ||
      this.runtime.session.thinkingLevel !== choice.thinkingLevel || binding?.groupId !== choice.groupId || binding.stale)) {
      throw new MissingCredentials();
    }
    if (init.delegation && !matchesDelegation(this.runtime.session, init.delegation)) throw new Error('delegation changed');
    this.ready = true;
    const sessionName = readSessionName(this.runtime.session);
    await this.send({ type: 'ready', sessionId: this.runtime.session.sessionId, sessionPath: path,
      ...(sessionName === undefined ? {} : { sessionName }) });
    this.idle.refresh();
  }

  private async delegate(msg: Extract<ParentMessage, { type: 'worktree_prompt' }>): Promise<void> {
    if (this.delegationId === msg.id) return;
    const session = this.runtime?.session;
    if (!this.ready || this.idle?.locked || !session || !this.conversation || !this.init?.delegation || this.delegationId ||
        msg.sessionId !== this.init.sessionId || session.sessionId !== msg.sessionId || !matchesDelegation(session, this.init.delegation)) {
      await this.send({ type: 'worktree_accepted', id: msg.id, accepted: false });
      return;
    }
    this.delegationId = msg.id;
    this.acceptingDelegation = true;
    this.idle?.changed();
    const accepted = await this.conversation.delegate(msg.ownerId, msg.id, msg.task, msg.sessionName).catch(() => false);
    this.acceptingDelegation = false;
    if (!this.stopping) await this.send({ type: 'worktree_accepted', id: msg.id, accepted });
    this.idle?.refresh();
  }

  private async execute(active: Active): Promise<void> {
    let ct: string | undefined;
    let finishConfigurationChange: (() => void) | undefined;
    try {
      if (!this.runtime || this.stopping || active.cancelled) return;
      if ('upload' in active.task) {
        const reply = await this.executeUpload(active.task.upload, active.task.ownerId);
        if (reply && !active.cancelled && !this.stopping) ct = Buffer.from(encodeServerFrameV2(reply)).toString('base64');
        return;
      }
      const frame = decodeSession(active.task.ct);
      if (sessionWork(frame)) this.idle?.changed();
      const conversation = this.conversation;
      const owner = active.task.ownerId;
      const emit = (outgoing: ServerFrame) => this.output(active, outgoing);
      let result: ServerFrame | undefined;
      let providerMayHaveChanged = false;
      try {
        const controlOnly = frame.type.startsWith('file_') || frame.type === 'tool_details_open' || frame.type === 'tool_details_close';
        const advanced = !controlOnly && conversation?.isAdvanced(frame.channel_id, owner) === true;
        if (controlOnly) {
          result = sessionError(frame, 'unsupported_type', '文件与工具详情仅支持 Host 控制通道');
        } else if (this.acceptingDelegation && (frame.type === 'model_set' || frame.type === 'thinking_set')) {
          result = sessionError(frame, 'unsupported_type', '正在投递工作树任务');
        } else if (this.workspace.switching || (this.workspace.removing && frame.type === 'user_message')) {
          result = frame.type === 'user_message'
            ? { ...conversation!.replyScope(frame), type: 'user_message_status', session_id: frame.session_id, leaf_id: frame.leaf_id,
                client_request_id: frame.client_request_id, status: 'rejected', code: 'unavailable', retryable: true }
            : isAttachmentFrame(frame) && 'upload_scope' in frame ? attachmentError(frame, 'busy', true)
              : sessionError(frame, 'reset_required', '工作区正在切换');
        } else result = await conversation?.handle(frame, owner, emit);
        if (!result && (!advanced || !STREAMED.has(frame.type))) {
          const runtime = this.runtime;
          if (frame.type === 'user_message') {
            // 基础通道仍等待原生结果，但执行许可和页面的回包资格相互独立。
            const allowed = conversation?.canReplace && await this.runTurn(owner, async () => {
              active.sdkOwned = true;
              result = await executeSession(runtime, frame, owner);
            });
            if (!allowed) result = sessionError(frame, 'unsupported_type', '当前会话不可投递');
          } else {
            providerMayHaveChanged = frame.type === 'provider_select' || frame.type === 'model_set';
            if (providerMayHaveChanged || frame.type === 'thinking_set') finishConfigurationChange = conversation?.beginConfigurationChange();
            result = await executeSession(runtime, frame, owner, advanced && 'leaf_id' in frame ? frame.leaf_id : null, advanced);
          }
        }
      } catch {
        result = isAttachmentFrame(frame) && 'upload_scope' in frame ? attachmentError(frame, 'io_error', true)
          : sessionError(frame, 'internal_error', '会话操作未完成');
      }
      if (result?.type === 'action_ok') await this.reportProvider();
      else if (providerMayHaveChanged && (result?.type === 'action_error' ||
        (result?.type === 'protocol_error' && result.code === 'internal_error'))) {
        // 切组和模型写入都可能先修改实际配置、再于 SDK 后续步骤报错。
        await this.reportProvider().catch(() => undefined);
      }
      if (active.unsupportedUi) result = isAttachmentFrame(frame) && 'upload_scope' in frame ? attachmentError(frame, 'io_error', true)
        : sessionError(frame, 'unsupported_type', 'extension_ui_unsupported');
      if (result && !active.cancelled && !this.stopping) ct = Buffer.from(encodeServerFrameV2(result)).toString('base64');
    } catch {
      // 不解码未知域、不输出正文或 SDK 错误详情。
    } finally {
      finishConfigurationChange?.();
      await this.finish(active, ct);
    }
  }

  private async executeUpload(upload: UploadChunk, owner: string): Promise<ServerFrame | undefined> {
    this.idle?.changed();
    if (this.workspace.switching) return attachmentError(upload.header, 'busy', true);
    const conversation = this.conversation;
    try {
      const result = await conversation?.handleUpload(upload, owner);
      if (this.conversation === conversation) return result;
    } catch {
      return attachmentError(upload.header, 'io_error', true);
    }
  }

  private async reportProvider(){
    const session=this.runtime?.session;
    if(!session)return;
    const binding=await managers.get(session)?.binding();
    if(binding)await this.send({type:'provider_state',groupId:binding.groupId,modelId:session.model?.provider==='pm'?session.model.id:''});
    return binding;
  }
  private async rebindConversation(session: AgentSession, parseSessionEntries: Sdk['parseSessionEntries']): Promise<void> {
    const previous = this.conversation;
    const next = new WorkerConversation(session, parseSessionEntries, process.env.PI_AIR_ATTACHMENT_ROOT,
      (owner, frame) => this.pushes.output(owner, frame), process.env.PI_AIR_DATA_ROOT,
      (owner, execute) => this.runTurn(owner, execute), (sessionId, name) => this.projectSessionName(sessionId, name),
      () => this.idle?.changed(),
      (sessionId) => { void this.send({ type: 'resource_branch_changed', sessionId }); },
      (snapshot) => { if (!this.stopping) void this.send(snapshot); });
    if (previous && this.workspace.transferring) await this.workspace.rebind(previous, next);
    else if (previous) throw new Error('unexpected native transition');
    this.conversation = next;
  }

  private projectSessionName(sessionId: string, sessionName: string | undefined): void {
    if (this.ready && !this.stopping) {
      void this.send({ type: 'session_name', sessionId, ...(sessionName === undefined ? {} : { sessionName }) });
    }
  }

  private async runTurn(owner: string, execute: () => Promise<void>): Promise<boolean> {
    if (this.stopping || this.idle?.locked || this.turn) return false;
    this.idle?.changed();
    const turn: NonNullable<Worker['turn']> = { id: randomUUID(), owner, outputClosed: false };
    this.turn = turn;
    try {
      const allowed = await new Promise<boolean>((resolve) => {
        const finish = (value: boolean) => { clearTimeout(timer); turn.finishPermit = undefined; resolve(value); };
        const timer = setTimeout(() => finish(false), OUTPUT_ACK_TIMEOUT_MS);
        turn.finishPermit = finish;
        void this.send({ type: 'turn_start', id: turn.id, ownerId: owner });
      });
      if (!allowed || this.stopping) return false;
      await this.workspace.run(turn, execute);
      return true;
    } finally {
      this.turn = undefined;
      await this.send({ type: 'turn_done', id: turn.id });
    }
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
    this.idle?.refresh();
  }

  private cancel(active: Active): void {
    if (active.cancelled) return;
    active.cancelled = true;
    active.output?.complete(false);
    if (!active.run) { void this.finish(active); return; }
    if (!this.stopping || !active.sdkOwned) return;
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
    const code = error instanceof ShellInitError ? error.code : error instanceof MissingCredentials ? 'missing_credentials' : 'runtime_error';
    await this.send({ type: 'failed', code });
    await this.stop();
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.conversation?.freezeCompletions();
    this.stoppingSignal.abort();
    this.workspace.cancelWorktree(false);
    this.turn?.finishPermit?.(false);
    this.conversation?.cancel();
    const active = this.active;
    if (active) this.cancel(active);
    try {
      await this.probe?.catch(() => undefined);
      await this.planning?.catch(() => undefined);
      await this.boot?.catch(() => undefined);
      await active?.run;
      this.runtime?.session.clearQueue();
      await this.runtime?.session.abort();
      this.unbind?.();
      this.pushes.dispose();
      await this.conversation?.dispose();
      await this.runtime?.dispose();
      // 登录脚本成功退出后也可能留下同组助手。先让 SDK 清理，趁组长仍在时再通知整组，最终由 Host 核验。
      try { process.kill(-process.pid, 'SIGTERM'); } catch { /* 不能据此推断已清理。 */ }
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

if (parentPort && workerData?.kind === QUOTA_AUTH_THREAD) {
  void runQuotaAuthThread(workerData, parentPort);
} else if (!process.send || !process.connected) {
  process.exit(1);
} else if (process.argv[2] === LAUNCH_INSPECT_ARG) {
  startLaunchInspect();
} else {
  const worker = new Worker();
  process.on('message', (msg) => worker.message(msg));
  process.once('disconnect', () => { void worker.stop(); });
  process.on('SIGTERM', () => { void worker.stop(); });
  process.once('SIGINT', () => { void worker.stop(); });
}
