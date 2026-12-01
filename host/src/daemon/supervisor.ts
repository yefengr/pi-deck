// 监督范围仅为当前父进程启动的 Worker；落盘状态不作为进程信号依据。
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import type { OperationResult, SlotSummary } from '@pi-deck/protocol/control';

import { DeckError, type Operation, type Slot, type Store } from './store.js';
import {
  canonicalizeDirectory,
  canonicalizeSessionFile,
  fileIdentityOf,
  type SessionFile,
} from './supervisor-paths.js';
import {
  SESSION_BYTES,
  parseWorkerMessage,
  sendToWorker,
  type ParentMessage,
  type TrafficClass,
  type WorkerFailureCode,
} from './supervisor-ipc.js';
import { TaskQueue, type QueuedTask } from './supervisor-queue.js';
import { deferred, resolveWorkerEntry, spawnWorker, terminateWorker, withTimeout, type Deferred } from './supervisor-process.js';
import { SlotJournal, LIVE_STATES, slotSummary, type StartPlan, type StartRequest } from './supervisor-journal.js';

export type SupervisorOptions = {
  /** Pi agent 目录；Worker 只允许在其 sessions 子树写会话。 */
  agentDir: string;
  /** 槽位公开状态或运行实例变化时回调；实现方负责端点注册/展示。 */
  onEndpoint: (slot: Slot) => void;
  onError?: () => void;
  /** 基于全端点快照阻断超预算启动；抛出即拒绝启动。 */
  validateStart?: (slots: Slot[]) => void;
  /** Worker 环境；缺省继承父进程（调用方负责隔离）。 */
  env?: NodeJS.ProcessEnv;
  stopTimeoutMs?: number;
  startupTimeoutMs?: number;
  /** 默认真实 Worker；测试可显式注入隔离子进程。 */
  workerEntry?: string | URL;
};

type Runtime = {
  slotId: string;
  runtimeId: string;
  ownerId: string;
  stopPromise?: Promise<SlotSummary>;
  revokeTimer?: NodeJS.Timeout;
  child: ReturnType<typeof spawnWorker>;
  pid: number;
  queue: TaskQueue;
  phase: 'starting' | 'ready' | 'stopping' | 'dead';
  /** 是否已通过 ready 校验；决定退出时按崩溃还是启动失败处理。 */
  started: boolean;
  disposedSeen: boolean;
  failedCode?: WorkerFailureCode;
  abortReason?: Error;
  plan: Deferred<{ sessionPath: string }>;
  ready: Deferred<{ sessionId?: string; sessionPath?: string }>;
};

const TASK_STATES: ReadonlySet<Slot['state']> = new Set(['ready', 'running']);
const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const REVOKE_STOP_MS = 2_000;
const HOST_IPC_BYTES_PER_CLASS = 32 * 1024 * 1024;
const HOST_IPC_TASKS_PER_CLASS = 512;

function operationParams(request: StartRequest): string {
  if (request.type === 'start_slot') return JSON.stringify({ project_id: request.project_id });
  return JSON.stringify({ session_id: request.session_id, slot_id: request.slot_id });
}

function persistableError(code: string): Operation['error'] {
  if (code === 'missing_credentials' || code === 'runtime_error' || code === 'slot_unknown') {
    return code;
  }
  return 'runtime_error';
}

function cloneSlot(slot: Slot): Slot {
  return { ...slot };
}

export class Supervisor {
  private readonly store: Store;
  private readonly agentDir: string;
  private readonly sessionsRoot: string;
  private readonly journal: SlotJournal;
  private readonly onEndpoint: (slot: Slot) => void;
  private readonly onError: (() => void) | undefined;
  private readonly validateStart: ((slots: Slot[]) => void) | undefined;
  private readonly childEnv: NodeJS.ProcessEnv;
  private readonly workerEntry: string;
  private readonly stopTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly runtimes = new Map<string, Runtime>();
  private readonly inflight = new Map<string, Promise<OperationResult>>();
  private readonly ipcUsage = { normal: { bytes: 0, tasks: 0 }, bulk: { bytes: 0, tasks: 0 } };
  private shuttingDown = false;

  constructor(store: Store, options: SupervisorOptions) {
    this.store = store;
    this.agentDir = canonicalizeDirectory(options.agentDir, 'runtime_error');
    this.sessionsRoot = canonicalizeDirectory(join(this.agentDir, 'sessions'), 'runtime_error');
    this.journal = new SlotJournal(store, this.sessionsRoot);
    this.onEndpoint = options.onEndpoint;
    this.onError = options.onError;
    this.validateStart = options.validateStart;
    this.childEnv = { ...(options.env ?? process.env) };
    this.workerEntry = resolveWorkerEntry(options.workerEntry);
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    // 无法从落盘状态证明上一代 Host 已释放槽位：一律保守 unknown，不按 PID 猜测。
    if (!this.store.state.slots.some((slot) => LIVE_STATES.has(slot.state))) return;
    this.store.update((draft) => {
      for (const slot of draft.slots) {
        if (!LIVE_STATES.has(slot.state)) continue;
        slot.state = 'unknown';
        delete slot.runtime_instance_id;
      }
    });
  }

  async start(ownerId: string, request: StartRequest): Promise<OperationResult> {
    if (this.shuttingDown) throw new DeckError('shutting_down');
    this.journal.assertOwner(ownerId);
    const key = `${ownerId}\u0000${request.request_id}`;
    const existing = this.journal.findOperation(ownerId, request.request_id);
    if (existing) {
      const params = operationParams(request);
      if (existing.operation !== request.type || existing.params !== params) {
        throw new DeckError('request_conflict');
      }
      return this.inflight.get(key) ?? this.journal.operationResult(existing);
    }
    const promise = this.performStart(ownerId, request, operationParams(request));
    this.inflight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inflight.delete(key);
    }
  }

  getOperation(ownerId: string, requestId: string): OperationResult {
    this.journal.assertOwner(ownerId);
    const operation = this.journal.findOperation(ownerId, requestId);
    if (!operation) throw new DeckError('not_found');
    return this.journal.operationResult(operation);
  }

  async stop(slotId: string, runtimeId?: string): Promise<SlotSummary> {
    const slot = this.journal.requireSlot(slotId);
    if (slot.state === 'unknown') throw new DeckError('slot_unknown');
    if (runtimeId !== undefined && slot.runtime_instance_id !== runtimeId) {
      throw new DeckError('stale');
    }
    const runtime = this.runtimes.get(slotId);
    if (!runtime || runtime.phase === 'dead') throw new DeckError('slot_unknown');
    if (runtime.stopPromise) return runtime.stopPromise;
    runtime.stopPromise = this.stopRuntime(runtime);
    return runtime.stopPromise;
  }

  private async stopRuntime(runtime: Runtime): Promise<SlotSummary> {
    const slotId = runtime.slotId;
    runtime.phase = 'stopping';
    // 启动期间被停止：挂起的 start 以 slot_unknown 结束，而不是伪装成运行失败。
    runtime.abortReason = runtime.abortReason ?? new DeckError('slot_unknown');
    runtime.plan.reject(runtime.abortReason);
    runtime.ready.reject(runtime.abortReason);
    this.store.update((draft) => {
      const target = draft.slots.find((candidate) => candidate.slot_id === slotId);
      if (!target || !LIVE_STATES.has(target.state)) return;
      target.state = 'stopping';
    });
    this.emitEndpoint(slotId);
    runtime.queue.clear();

    const outcome = await terminateWorker({
      child: runtime.child,
      pid: runtime.pid,
      isDisposed: () => runtime.disposedSeen,
      timeoutMs: this.stopTimeoutMs,
    });
    this.releaseRuntime(runtime);
    const clean = outcome.disposedSeen && outcome.exited && outcome.groupEmpty;
    const updated = this.store.update((draft) => {
      const target = draft.slots.find((candidate) => candidate.slot_id === slotId);
      if (!target) return undefined;
      target.state = clean ? 'stopped' : 'unknown';
      if (clean && target.sessionPath) {
        try {
          const identity = fileIdentityOf(target.sessionPath, 'stale');
          if (identity) target.fileIdentity = identity;
        } catch { target.state = 'unknown'; }
      }
      delete target.runtime_instance_id;
      return { ...target };
    });
    this.emitEndpoint(slotId);
    if (updated === undefined) throw new DeckError('not_found');
    if (updated.state === 'unknown') throw new DeckError('runtime_error');
    return slotSummary(updated);
  }

  session(
    slotId: string,
    runtimeId: string,
    task: { ownerId: string; ct: string; trafficClass: TrafficClass },
  ): Promise<string | undefined> {
    if (this.shuttingDown) throw new DeckError('shutting_down');
    const slot = this.journal.requireSlot(slotId);
    if (slot.runtime_instance_id !== runtimeId) throw new DeckError('stale');
    const runtime = this.runtimes.get(slotId);
    if (!runtime || runtime.phase !== 'ready' || !TASK_STATES.has(slot.state)) {
      throw new DeckError('slot_unknown');
    }
    this.journal.assertOwner(task.ownerId);
    const bytes = Buffer.byteLength(task.ct, 'utf8');
    if (bytes > SESSION_BYTES) throw new DeckError('capacity');
    if (!runtime.child.connected) throw new DeckError('stale');
    const id = randomUUID();
    const usage = this.ipcUsage[task.trafficClass];
    if (usage.bytes + bytes > HOST_IPC_BYTES_PER_CLASS || usage.tasks >= HOST_IPC_TASKS_PER_CLASS) throw new DeckError('capacity');
    const result = deferred<string | undefined>();
    runtime.queue.enqueue({
      id, ownerId: task.ownerId, ct: task.ct, trafficClass: task.trafficClass, bytes, settled: false,
      resolve: (value) => { usage.tasks--; usage.bytes -= bytes; result.resolve(value); },
    });
    usage.tasks++;
    usage.bytes += bytes;
    this.dispatch(runtime);
    return result.promise;
  }

  revoke(ownerId: string): void {
    for (const runtime of this.runtimes.values()) {
      runtime.queue.cancelOwner(ownerId);
      if (runtime.ownerId === ownerId && runtime.phase === 'starting') {
        void this.stop(runtime.slotId).catch(() => this.safeOnError());
      }
      // revoke 优先于积压。同步扩展不响应 IPC 时，退回该 Worker 的有界停机，不停其它槽位。
      if (runtime.queue.inFlight?.ownerId !== ownerId) continue;
      const revokedTask = runtime.queue.inFlight.id;
      const force = () => {
        if (runtime.queue.inFlight?.id !== revokedTask || runtime.phase !== 'ready') return;
        void this.stop(runtime.slotId).catch(() => this.safeOnError());
      };
      if (!sendToWorker(runtime.child, { type: 'revoke', ownerId }, force)) force();
      clearTimeout(runtime.revokeTimer);
      runtime.revokeTimer = setTimeout(force, REVOKE_STOP_MS);
    }
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    const slotIds = [...this.runtimes.keys()];
    await Promise.all(
      slotIds.map(async (slotId) => {
        try {
          await this.stop(slotId);
        } catch {
          this.safeOnError();
        }
      }),
    );
  }

  active(projectId?: string): Slot[] {
    return this.store.state.slots
      .filter(
        (slot) =>
          (this.runtimes.has(slot.slot_id) || slot.state === 'unknown') &&
          (projectId === undefined || slot.project_id === projectId),
      )
      .map(cloneSlot);
  }

  private async performStart(
    ownerId: string,
    request: StartRequest,
    params: string,
  ): Promise<OperationResult> {
    const plan =
      request.type === 'start_slot'
        ? this.journal.prepareStart(request.project_id)
        : this.journal.prepareResume(request);
    const runtimeId = randomUUID();
    this.validateStart?.([
      ...this.store.state.slots.filter((slot) => slot.slot_id !== plan.slotId).map(cloneSlot),
      { slot_id: plan.slotId, project_id: plan.project.project_id, session_id: plan.sessionId, runtime_instance_id: runtimeId, state: 'starting' },
    ]);
    this.journal.persistIntent(ownerId, request.request_id, params, plan, runtimeId);
    let runtime: Runtime | undefined;
    try {
      runtime = this.spawnRuntime(plan, runtimeId, ownerId);
      const claim = await this.establishSession(runtime, plan);
      return this.completeStart(runtime, plan, claim, request.request_id);
    } catch (error) {
      if (runtime?.stopPromise) await runtime.stopPromise.catch(() => undefined);
      else if (runtime) await this.abortStart(runtime, plan, request.request_id, error);
      else this.markUnknown(plan.slotId, runtimeId);
      throw error instanceof DeckError ? error : new DeckError('runtime_error');
    }
  }

  private spawnRuntime(plan: StartPlan, runtimeId: string, ownerId: string): Runtime {
    const env: NodeJS.ProcessEnv = { ...this.childEnv, PI_CODING_AGENT_DIR: this.agentDir };
    let child: ReturnType<typeof spawnWorker>;
    try {
      child = spawnWorker(this.workerEntry, plan.project.cwd, env);
    } catch {
      throw new DeckError('runtime_error');
    }
    if (child.pid === undefined) throw new DeckError('runtime_error');
    const runtime: Runtime = {
      slotId: plan.slotId,
      runtimeId,
      ownerId,
      child,
      pid: child.pid,
      queue: new TaskQueue(),
      phase: 'starting',
      started: false,
      disposedSeen: false,
      plan: deferred(),
      ready: deferred(),
    };
    child.on('message', (message) => {
      if (this.runtimes.get(plan.slotId) === runtime) this.handleWorkerMessage(runtime, message);
    });
    child.on('exit', () => this.onChildExit(runtime));
    child.on('error', () => {
      this.safeOnError();
      if (!runtime.started) {
        runtime.plan.reject(new DeckError('runtime_error'));
        runtime.ready.reject(new DeckError('runtime_error'));
      }
    });
    this.runtimes.set(plan.slotId, runtime);
    return runtime;
  }

  private async establishSession(runtime: Runtime, plan: StartPlan): Promise<SessionFile> {
    const init: ParentMessage = {
      type: 'init',
      cwd: plan.project.cwd,
      agentDir: this.agentDir,
      sessionId: plan.sessionId,
      ...(plan.sessionPath !== undefined ? { sessionPath: plan.sessionPath } : {}),
    };
    if (!sendToWorker(runtime.child, init)) throw new DeckError('runtime_error');
    const planned = await withTimeout(runtime.plan.promise, this.startupTimeoutMs);
    const claim = this.claimSessionFile(plan, planned.sessionPath, runtime);
    this.journal.persistClaim(plan.slotId, runtime.runtimeId, claim);
    if (!sendToWorker(runtime.child, { type: 'grant', sessionPath: claim.path })) {
      throw new DeckError('runtime_error');
    }
    const ready = await withTimeout(runtime.ready.promise, this.startupTimeoutMs);
    this.verifyReady(plan, claim, ready);
    return claim;
  }

  private claimSessionFile(
    plan: StartPlan,
    proposed: string,
    runtime: Runtime,
  ): SessionFile {
    const file = canonicalizeSessionFile(proposed, this.sessionsRoot, 'runtime_error');
    if (runtime.phase !== 'starting') throw new DeckError('runtime_error');
    if (plan.sessionPath !== undefined) {
      if (file.path !== plan.sessionPath || !file.identity || file.identity !== plan.fileIdentity) throw new DeckError('stale');
    } else if (file.identity !== undefined) throw new DeckError('stale');
    this.journal.assertPathAvailable(file.path, file.identity, plan.slotId);
    return file;
  }

  private verifyReady(
    plan: StartPlan,
    claim: SessionFile,
    ready: { sessionId?: string; sessionPath?: string },
  ): void {
    if (ready.sessionId !== undefined && ready.sessionId !== plan.sessionId) {
      throw new DeckError('runtime_error');
    }
    if (ready.sessionPath !== undefined) {
      const verified = canonicalizeSessionFile(ready.sessionPath, this.sessionsRoot, 'runtime_error');
      if (verified.path !== claim.path) throw new DeckError('runtime_error');
    }
  }

  private completeStart(runtime: Runtime, plan: StartPlan, claim: SessionFile, requestId: string): OperationResult {
    if (runtime.phase !== 'starting' || !this.journal.isOwnerAllowed(runtime.ownerId) || runtime.child.exitCode !== null || runtime.child.signalCode !== null) {
      throw new DeckError('runtime_error');
    }
    const identity = fileIdentityOf(claim.path, 'runtime_error') ?? claim.identity;
    // ready 与当前请求的结果一起落盘；新旧 resume 不共用记录。
    const updated = this.store.update((draft) => {
      const slot = draft.slots.find((candidate) => candidate.slot_id === plan.slotId);
      if (!slot || slot.runtime_instance_id !== runtime.runtimeId) {
        throw new DeckError('slot_unknown');
      }
      slot.state = 'ready';
      slot.sessionPath = claim.path;
      if (identity !== undefined) slot.fileIdentity = identity;
      const operation = draft.operations.find(
        (candidate) => candidate.ownerId === runtime.ownerId && candidate.requestId === requestId,
      );
      if (operation) operation.status = 'started';
      return { ...slot };
    });
    runtime.started = true;
    runtime.phase = 'ready';
    this.emitEndpoint(plan.slotId);
    this.dispatch(runtime);
    return { operation: plan.operation, slot: slotSummary(updated) };
  }

  private async abortStart(
    runtime: Runtime,
    plan: StartPlan,
    requestId: string,
    error: unknown,
  ): Promise<void> {
    const code = error instanceof DeckError ? error.code : 'runtime_error';
    if (!runtime.started) {
      runtime.abortReason = error instanceof Error ? error : new DeckError(code);
      runtime.phase = 'dead';
    }
    const outcome = await terminateWorker({
      child: runtime.child,
      pid: runtime.pid,
      isDisposed: () => runtime.disposedSeen,
      timeoutMs: this.stopTimeoutMs,
    });
    this.releaseRuntime(runtime);
    const reported = runtime.failedCode ?? code;
    const clean = outcome.disposedSeen && outcome.exited && outcome.groupEmpty;
    this.store.update((draft) => {
      const operation = draft.operations.find(
        (candidate) => candidate.ownerId === runtime.ownerId && candidate.requestId === requestId,
      );
      if (operation && clean) {
        operation.status = 'failed';
        operation.error = persistableError(reported);
      }
      const slot = draft.slots.find((candidate) => candidate.slot_id === plan.slotId);
      if (!slot || slot.state !== 'starting' || slot.runtime_instance_id !== runtime.runtimeId) {
        return;
      }
      // 只有 Worker 明确报错且组内无残留时才算可重试的 failed；
      // 崩溃、超时或残留进程一律 unknown，等待人工处置。
      slot.state = clean ? 'failed' : 'unknown';
      delete slot.runtime_instance_id;
    });
    this.emitEndpoint(plan.slotId);
  }

  private handleWorkerMessage(runtime: Runtime, raw: unknown): void {
    const message = parseWorkerMessage(raw);
    if (!message) {
      this.safeOnError();
      return;
    }
    switch (message.type) {
      case 'plan':
        runtime.plan.resolve({ sessionPath: message.sessionPath });
        break;
      case 'ready':
        runtime.ready.resolve({ sessionId: message.sessionId, sessionPath: message.sessionPath });
        break;
      case 'failed':
        runtime.failedCode = message.code;
        runtime.plan.reject(new DeckError(message.code));
        runtime.ready.reject(new DeckError(message.code));
        break;
      case 'result': {
        const ct = message.ct !== undefined && Buffer.byteLength(message.ct, 'utf8') <= SESSION_BYTES
          ? message.ct
          : undefined;
        if (runtime.queue.settleInFlight(message.id, ct)) {
          clearTimeout(runtime.revokeTimer);
          this.dispatch(runtime);
        }
        break;
      }
      case 'notice':
        break;
      case 'working':
        this.applyWorking(runtime, message.value);
        break;
      case 'disposed':
        runtime.disposedSeen = true;
        break;
      case 'admit':
        this.handleAdmit(runtime, message.id);
        break;
    }
  }

  private handleAdmit(runtime: Runtime, id: string): void {
    const task = runtime.queue.inFlight;
    const allowed = task !== undefined && task.id === id && this.admitAllowed(runtime, task);
    sendToWorker(runtime.child, { type: 'permit', id, allowed }, () => this.safeOnError());
  }

  private admitAllowed(runtime: Runtime, task: QueuedTask): boolean {
    if (this.shuttingDown) return false;
    if (runtime.phase !== 'ready') return false;
    return this.journal.isOwnerAllowed(task.ownerId);
  }

  private applyWorking(runtime: Runtime, working: boolean): void {
    if (runtime.phase !== 'ready') return;
    const next: Slot['state'] = working ? 'running' : 'ready';
    if (this.store.state.slots.find((slot) => slot.slot_id === runtime.slotId)?.state === next) return;
    const changed = this.store.update((draft) => {
      const slot = draft.slots.find((candidate) => candidate.slot_id === runtime.slotId);
      if (!slot || slot.runtime_instance_id !== runtime.runtimeId) return false;
      if (slot.state !== 'ready' && slot.state !== 'running') return false;
      if (slot.state === next) return false;
      slot.state = next;
      return true;
    });
    if (changed) this.emitEndpoint(runtime.slotId);
  }

  private onChildExit(runtime: Runtime): void {
    runtime.queue.clear();
    if (!runtime.started) {
      const reason = runtime.abortReason ?? new DeckError('runtime_error');
      runtime.plan.reject(reason);
      runtime.ready.reject(reason);
    }
    this.releaseRuntime(runtime);
    if (runtime.phase === 'stopping' || runtime.phase === 'dead') return;
    runtime.phase = 'dead';
    if (!runtime.started) return;
    try { this.markUnknown(runtime.slotId, runtime.runtimeId); } finally { this.safeOnError(); }
  }

  private markUnknown(slotId: string, runtimeId: string): void {
    this.store.update((draft) => {
      const slot = draft.slots.find((candidate) => candidate.slot_id === slotId);
      if (!slot || !LIVE_STATES.has(slot.state) || slot.runtime_instance_id !== runtimeId) return;
      slot.state = 'unknown';
      delete slot.runtime_instance_id;
    });
    this.emitEndpoint(slotId);
  }

  private dispatch(runtime: Runtime): void {
    if (runtime.phase !== 'ready' || runtime.queue.inFlight) return;
    const task = runtime.queue.take();
    if (!task) return;
    const sent = sendToWorker(
      runtime.child,
      {
        type: 'task',
        id: task.id,
        ownerId: task.ownerId,
        ct: task.ct,
        trafficClass: task.trafficClass,
      },
      () => {
        if (runtime.queue.settleInFlight(task.id)) this.dispatch(runtime);
      },
    );
    if (!sent && runtime.queue.settleInFlight(task.id)) this.safeOnError();
  }

  private releaseRuntime(runtime: Runtime): void {
    clearTimeout(runtime.revokeTimer);
    if (this.runtimes.get(runtime.slotId) === runtime) this.runtimes.delete(runtime.slotId);
  }

  private emitEndpoint(slotId: string): void {
    const slot = this.store.state.slots.find((candidate) => candidate.slot_id === slotId);
    if (!slot) return;
    try {
      this.onEndpoint(cloneSlot(slot));
    } catch {
      this.safeOnError();
    }
  }

  private safeOnError(): void {
    if (!this.onError) return;
    try {
      this.onError();
    } catch {
      // onError 自身失败不能影响监督状态机。
    }
  }
}
