// 监督范围仅为当前父进程启动的 Worker；落盘状态不作为进程信号依据。
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { CONTROL_VERSION, type OperationResult, type SlotSummary } from '@pi-air/protocol/control';

import { ENVIRONMENT_READY_MS, NORMAL_STOP_TIMEOUT_MS, WORKER_START_PHASE_TIMEOUT_MS } from '../lifecycle-timeouts.js';
import { diagnose, type DiagnosisTarget } from './environment-diagnosis.js';
import { PersistentIdentities, samePersistentIdentity } from './filesystem-identity.js';
import { readSlotCreationTime, type SlotCreationTime } from './slot-creation.js';
import { readSlotSessionName } from './slot-session-name.js';
import { workspaceDisplayName } from './workspace.js';
import { WorkerIdle, type IdleClock } from './worker-idle.js';
import { WorktreeHandoff, type Occupant } from './worktree-handoff.js';
import { restartSessions, settlePreviousWorkers } from './supervisor-restart.js';
import { WorktreeService, type ManagedWorktreeActor } from './worktree-service.js';
import { resolveLaunch, type LaunchSelection } from './project-model.js';
import { runWorktreeTool, type WorktreeCall } from './worktree-delegation.js';
import { CompletionReceiver } from './completion-receiver.js';
import { notificationsFor } from './notifications.js';
import { AirError, type Operation, type Slot, type Store } from './store.js';
import {
  canonicalizeDirectory,
  canonicalizeSessionFile,
  fileIdentityOf,
  readDirectoryIdentity,
  type SessionFile,
} from './supervisor-paths.js';
import {
  PUSH_BYTES,
  SESSION_BYTES,
  ownsUploadBytes,
  parseWorkerMessage,
  sendToWorker,
  uploadTaskSchema,
  type ParentMessage,
  type ParentTask,
  type UploadChunk,
  type ResourceTool,
  type TrafficClass,
  type Delegation,
  type WorkerFailureCode,
  type WorkerMessage,
} from './supervisor-ipc.js';
import { SessionRevocations } from './session-revocations.js';
import { TaskQueue, type QueuedTask } from './supervisor-queue.js';
import { SupervisorResources, type ResourceBranchListener } from './supervisor-resources.js';
import { deferred, readBootId, resolveWorkerEntry, spawnWorker, terminateWorker, terminationFailure, withTimeout, type Deferred } from './supervisor-process.js';
import { SlotJournal, LIVE_STATES, slotSummary, type StartPlan, type StartRequest } from './supervisor-journal.js';

type StopCause = 'requested' | 'shutdown' | 'fault';
type StopFailure = NonNullable<ReturnType<typeof terminationFailure>> | 'session_identity_failed';

type SessionTask = { ownerId: string } & (
  | { ct: string; upload?: never; trafficClass: TrafficClass; heartbeat: boolean; onOutput?: (ct: string) => Promise<boolean> }
  | { upload: UploadChunk; ct?: never; trafficClass: 'bulk'; heartbeat: false; onOutput?: never }
);

function sessionMessage(id: string, task: SessionTask): { message: ParentTask; bytes: number } {
  const base = { type: 'task' as const, id, ownerId: task.ownerId, trafficClass: task.trafficClass };
  if (!('upload' in task)) return { message: { ...base, ct: task.ct }, bytes: Buffer.byteLength(task.ct, 'utf8') };
  if ('ct' in task || task.heartbeat !== false || task.onOutput !== undefined) throw new AirError('invalid_message');
  const parsed = uploadTaskSchema.safeParse({ ...base, upload: task.upload });
  if (!parsed.success || !ownsUploadBytes(parsed.data.upload.bytes)) throw new AirError('invalid_message');
  const { header, bytes } = parsed.data.upload;
  return { message: parsed.data, bytes: Buffer.byteLength(JSON.stringify(header), 'utf8') + bytes.byteLength };
}

/** 仅在 Host 内部区分失败原因，对外仍是 runtime_error。 */
class WorkerStopError extends AirError {
  constructor(readonly reason: StopFailure, code = 'runtime_error') { super(code); }
}

export type SupervisorOptions = {
  /** Pi agent 目录；Worker 只允许在其 sessions 子树写会话。 */
  agentDir: string;
  /** 槽位公开状态或运行实例变化时回调；实现方负责端点注册/展示。 */
  onEndpoint: (slot: Slot) => void;
  onError?: (reason?: StopFailure) => void;
  /** 基于全端点快照阻断超预算启动；抛出即拒绝启动。 */
  validateStart?: (slots: Slot[]) => void;
  /** Worker 会话主动推送；返回 false 表示未送达任何当前订阅方。 */
  onSessionPush?: (slotId: string, runtimeId: string, ownerId: string, ct: string) => Promise<boolean>;
  /** Worker 环境；缺省继承父进程（调用方负责隔离）。 */
  env?: NodeJS.ProcessEnv;
  stopTimeoutMs?: number;
  startupTimeoutMs?: number;
  /** 默认真实 Worker；测试可显式注入隔离子进程。 */
  workerEntry?: string | URL;
  persistentIdentities?: PersistentIdentities;
  idleClock?: IdleClock;
};

type PlanMessage = Extract<WorkerMessage, { type: 'plan' }>;
type ReadyMessage = Extract<WorkerMessage, { type: 'ready' }>;

type StartSource =
  | { kind: 'remote'; ownerId: string; signal: AbortSignal }
  | { kind: 'recovery'; ownerId: string }
  | (ManagedWorktreeActor & { kind: 'delegated'; sessionId: string; model: Delegation });

type Runtime = {
  completions?: CompletionReceiver;
  retiringForFault?: boolean;
  provider?: {groupId:string|null;modelId:string};
  slotId: string;
  runtimeId: string;
  projectId: string;
  ownerId: string;
  startKind: StartSource['kind'];
  stopPromise?: Promise<SlotSummary>;
  /** 只有撤权后重新完成准入的终端才能接收本运行代的推送。 */
  admittedOwners: Set<string>;
  revocations: SessionRevocations;
  /** detached turn：无在途请求任务仍占用该 Worker 的唯一执行权。 */
  turn?: { id: string; ownerId: string };
  worktree?: { id: string; cancel: AbortController };
  delivery?: { id: string; actor?: ManagedWorktreeActor; receipt: Deferred<boolean> };
  child: ReturnType<typeof spawnWorker>;
  pid: number;
  queue: TaskQueue;
  idle?: WorkerIdle;
  startingIdle?: Extract<WorkerMessage, { type: 'idle_state' }>;
  phase: 'starting' | 'ready' | 'stopping' | 'dead';
  /** 是否已通过 ready 校验；决定退出时按崩溃还是启动失败处理。 */
  started: boolean;
  disposedSeen: boolean;
  failedCode?: WorkerFailureCode;
  abortReason?: Error;
  environment: Deferred<void>;
  plan: Deferred<PlanMessage>;
  ready: Deferred<ReadyMessage>;
  session: { id: string; path: string | undefined; pendingCreatedAt?: number };
  sessionName?: { sessionId: string; name: string };
  /** 每个 runtime 同时只允许一个 push 在途，与 task 输出独立。 */
  push?: { id: string; ownerId: string };
};

const TASK_STATES: ReadonlySet<Slot['state']> = new Set(['ready', 'running']);
const FAULT_STOP_TIMEOUT_MS = 5_000;
const SLOT_NAME_PAGE_TIMEOUT_MS = 4_000;
const HOST_IPC_BYTES_PER_CLASS = 32 * 1024 * 1024;
const HOST_IPC_TASKS_PER_CLASS = 512;

function operationParams(request: StartRequest): string {
  if (request.type === 'start_slot') return JSON.stringify({ project_id: request.project_id, worktree_id: request.worktree_id,
    provider_selection: request.provider_selection, model_choice: request.model_choice, expected_default: request.expected_default });
  return JSON.stringify({ session_id: request.session_id, slot_id: request.slot_id });
}

function persistableError(code: string): Operation['error'] {
  if (code === 'shell_init_failed' || code === 'shell_init_timeout' || code === 'missing_credentials' || code === 'runtime_error' || code === 'slot_unknown') {
    return code;
  }
  return 'runtime_error';
}

// APFS 重新挂载可改变 dev。授权已由 Journal 按持久身份核验，子进程只比对本次挂载。
function environmentDirectory(target: DiagnosisTarget): DiagnosisTarget {
  return { cwd: target.cwd, dev: readDirectoryIdentity(target.cwd, 'stale').dev, ino: target.ino };
}

function cloneSlot(slot: Slot): Slot {
  return { ...slot };
}

export class Supervisor {
  private readonly store: Store;
  private readonly agentDir: string;
  readonly sessionsRoot: string;
  readonly worktrees: WorktreeService;
  private readonly journal: SlotJournal;
  private readonly onEndpoint: (slot: Slot) => void;
  private readonly onSessionPush:
    | ((slotId: string, runtimeId: string, ownerId: string, ct: string) => Promise<boolean>)
    | undefined;
  private readonly onError: SupervisorOptions['onError'];
  private readonly validateStart: ((slots: Slot[]) => void) | undefined;
  private readonly diagnostics = new AbortController();
  private readonly childEnv: NodeJS.ProcessEnv;
  private readonly workerEntry: string;
  private readonly normalStopTimeoutMs: number;
  private readonly faultStopTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly idleClock?: IdleClock;
  private readonly runtimes = new Map<string, Runtime>();
  private readonly resources = new SupervisorResources(HOST_IPC_TASKS_PER_CLASS);
  private readonly inflight = new Map<string, { ownerId: string; cancel: AbortController; params: string; promise: Promise<OperationResult> }>();
  private readonly ipcUsage = { normal: { bytes: 0, tasks: 0 }, bulk: { bytes: 0, tasks: 0 } };
  private shuttingDown = false;
  private readonly bootId = readBootId();
  readonly settled: Promise<void>;

  constructor(store: Store, options: SupervisorOptions) {
    this.store = store;
    this.agentDir = canonicalizeDirectory(options.agentDir, 'runtime_error');
    this.sessionsRoot = canonicalizeDirectory(join(this.agentDir, 'sessions'), 'runtime_error');
    const identities = options.persistentIdentities ?? new PersistentIdentities();
    this.journal = new SlotJournal(store, this.sessionsRoot, identities);
    this.onEndpoint = options.onEndpoint;
    this.onSessionPush = options.onSessionPush;
    this.onError = options.onError;
    this.validateStart = options.validateStart;
    this.childEnv = { ...(options.env ?? process.env) };
    this.idleClock = options.idleClock;
    const handoff = new WorktreeHandoff(store, this.journal, slot => {
      const runtime = this.runtimes.get(slot.slot_id);
      return runtime && this.currentRuntimeSlot(runtime)?.runtime_instance_id === slot.runtime_instance_id ? runtime.idle : undefined;
    });
    this.worktrees = new WorktreeService(store, this.journal, this.sessionsRoot, this.agentDir, this.childEnv, identities, handoff);
    this.workerEntry = resolveWorkerEntry(options.workerEntry);
    this.normalStopTimeoutMs = options.stopTimeoutMs ?? NORMAL_STOP_TIMEOUT_MS;
    this.faultStopTimeoutMs = options.stopTimeoutMs ?? FAULT_STOP_TIMEOUT_MS;
    this.startupTimeoutMs = options.startupTimeoutMs ?? WORKER_START_PHASE_TIMEOUT_MS;
    this.settled = settlePreviousWorkers(store, this.bootId, this.faultStopTimeoutMs);
  }

  restart(unavailableProjects: ReadonlySet<string>): Promise<void> {
    return restartSessions(this.store, this.journal, unavailableProjects, () => this.shuttingDown,
      (ownerId, plan) => this.launch({ kind: 'recovery', ownerId }, plan, {}), () => this.safeOnError());
  }

  checkProject(projectId: string) { return this.journal.checkProject(projectId); }

  async start(ownerId: string, request: StartRequest, signal?: AbortSignal): Promise<OperationResult> {
    if (this.shuttingDown) throw new AirError('shutting_down');
    this.journal.assertOwner(ownerId);
    const key = `${ownerId}\u0000${request.request_id}`;
    const params = operationParams(request);
    const pending = this.inflight.get(key);
    if (pending) {
      if (params !== pending.params) throw new AirError('request_conflict');
      return pending.promise;
    }
    const existing = this.journal.findOperation(ownerId, request.request_id);
    if (existing) {
      if (existing.operation !== request.type || existing.params !== params) {
        throw new AirError('request_conflict');
      }
      return this.journal.operationResult(existing);
    }
    // 覆盖尚未产生 runtime 的异步项目、模型与工作树预检；重配对不能复活原请求。
    const cancel = new AbortController();
    const pendingSignal = signal ? AbortSignal.any([cancel.signal, signal]) : cancel.signal;
    const promise = this.performStart({ kind: 'remote', ownerId, signal: cancel.signal }, request, params, pendingSignal);
    this.inflight.set(key, { ownerId, cancel, promise, params });
    try {
      return await promise;
    } finally {
      this.inflight.delete(key);
    }
  }

  getOperation(ownerId: string, requestId: string): OperationResult {
    this.journal.assertOwner(ownerId);
    const operation = this.journal.findOperation(ownerId, requestId);
    if (!operation) throw new AirError('not_found');
    return this.journal.operationResult(operation);
  }

  async slotCreationTimes(slots: readonly Slot[], canRead: (slot: Slot) => boolean): Promise<Map<string, SlotCreationTime>> {
    const times = new Map<string, SlotCreationTime>();
    if (this.shuttingDown) return times;
    const state = this.store.state;
    const authorized = (slot: Slot) => !this.shuttingDown && canRead(slot) &&
      (state === this.store.state || this.slotReadCurrent(slot, true));
    const plans = this.journal.prepareCreationReadPlans(slots, authorized, (slot) => {
      const runtime = this.runtimes.get(slot.slot_id);
      return LIVE_STATES.has(slot.state) && runtime && runtime.phase !== 'dead' &&
        runtime.runtimeId === slot.runtime_instance_id && runtime.session.id === slot.session_id && runtime.session.path === slot.sessionPath
        ? runtime.session.pendingCreatedAt : undefined;
    });
    for (const { slot, project, plan } of plans) {
      if (!project.isCurrent()) continue;
      const creation = await readSlotCreationTime(plan, () => authorized(slot));
      if (creation) times.set(slot.slot_id, { milliseconds: creation.milliseconds,
        isCurrent: () => project.isCurrent() && creation.isCurrent() });
    }
    // 读取不同原件之间可能发生撤销或切换，旧排序键不再参与本次分页。
    for (const slot of slots) {
      const time = times.get(slot.slot_id);
      if (time && (!authorized(slot) || !time.isCurrent())) times.delete(slot.slot_id);
    }
    return times;
  }

  async slotSessionNames(slots: readonly Slot[], canRead: (slot: Slot) => boolean): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    const deadline = performance.now() + SLOT_NAME_PAGE_TIMEOUT_MS;
    const authorized = (slot: Slot) => canRead(slot) && this.slotReadCurrent(slot);
    const plans = this.journal.prepareNameReadPlans(slots, (slot) => performance.now() < deadline && authorized(slot));
    for (const [slot, plan] of plans) {
      if (performance.now() >= deadline) break;
      if (!plan.isCurrent()) continue;
      const name = await readSlotSessionName(plan, () => authorized(slot), deadline);
      if (name !== undefined && authorized(slot) && plan.isCurrent()) names.set(slot.slot_id, name);
    }
    // 原件扫描期间可能收到 Worker 改名；先读完原件，再取线上快照。
    for (const slot of slots) {
      if (!LIVE_STATES.has(slot.state) || !canRead(slot)) continue;
      const runtime = this.runtimes.get(slot.slot_id);
      if (!runtime || runtime.runtimeId !== slot.runtime_instance_id || this.currentRuntimeSlot(runtime)?.session_id !== slot.session_id ||
          runtime.sessionName?.sessionId !== slot.session_id) continue;
      names.set(slot.slot_id, runtime.sessionName.name);
    }
    return names;
  }

  private slotReadCurrent(slot: Slot, allowLiveStateChange = false): boolean {
    const current = this.store.state.slots.find((candidate) => candidate.slot_id === slot.slot_id);
    // 同运行代内的启停进度不改变创建时间归属；离线名称扫描仍要求状态不变。
    return !this.shuttingDown && current !== undefined &&
      (current.state === slot.state || (allowLiveStateChange && LIVE_STATES.has(current.state) && LIVE_STATES.has(slot.state))) &&
      current.session_id === slot.session_id &&
      current.project_id === slot.project_id && current.runtime_instance_id === slot.runtime_instance_id &&
      current.sessionPath === slot.sessionPath && current.fileIdentity === slot.fileIdentity &&
      ((current.persistentFileIdentity === undefined && slot.persistentFileIdentity === undefined) ||
        samePersistentIdentity(current.persistentFileIdentity, slot.persistentFileIdentity));
  }

  pendingStop(slot: Slot): Promise<void> | undefined {
    const runtime = this.runtimes.get(slot.slot_id);
    if (!runtime || runtime.runtimeId !== slot.runtime_instance_id) return;
    return runtime.stopPromise?.then(() => {}, error => {
      // 停止未获证实也有权威结果：调用方重读已落盘的 unknown，不把它当成停止成功。
      if (!(error instanceof WorkerStopError)) throw error;
    });
  }

  async stop(slotId: string, runtimeId?: string, cause: StopCause = 'requested'): Promise<SlotSummary> {
    const slot = this.journal.requireSlot(slotId);
    if (slot.state === 'unknown') throw new AirError('slot_unknown');
    if (runtimeId !== undefined && slot.runtime_instance_id !== runtimeId) {
      throw new AirError('stale');
    }
    const runtime = this.runtimes.get(slotId);
    if (!runtime || runtime.phase === 'dead') throw new AirError('slot_unknown');
    if (runtime.stopPromise) {
      if (cause === 'requested' && !slot.stopRequested) {
        this.store.update(draft => { draft.slots.find(item => item.slot_id === slotId)!.stopRequested = true; });
      }
      return runtime.stopPromise;
    }
    runtime.stopPromise = this.stopRuntime(runtime, cause);
    return runtime.stopPromise;
  }

  private async stopRuntime(runtime: Runtime, cause: StopCause): Promise<SlotSummary> {
    const slotId = runtime.slotId;
    runtime.idle?.dispose();
    runtime.worktree?.cancel.abort();
    if (cause === 'fault') runtime.retiringForFault = true;
    else runtime.completions?.stop();
    runtime.phase = 'stopping';
    this.resources.clear(runtime.child);
    // 启动请求等待本次停止的组空核验和台账结算。
    runtime.abortReason ??= new AirError('runtime_error');
    runtime.environment.reject(runtime.abortReason);
    runtime.plan.reject(runtime.abortReason);
    runtime.ready.reject(runtime.abortReason);
    this.store.update((draft) => {
      const target = draft.slots.find((candidate) => candidate.slot_id === slotId);
      if (!target || !LIVE_STATES.has(target.state)) return;
      target.state = 'stopping';
      if (cause === 'requested') target.stopRequested = true;
    });
    this.emitEndpoint(slotId);
    if (!runtime.queue.empty) runtime.queue.clear();

    const outcome = await terminateWorker({
      child: runtime.child,
      pid: runtime.pid,
      isDisposed: () => runtime.disposedSeen,
      timeoutMs: cause === 'fault' ? this.faultStopTimeoutMs : this.normalStopTimeoutMs,
    });
    if (!outcome.exited) runtime.completions?.stop();
    this.releaseRuntime(runtime);
    const failure = terminationFailure(outcome);
    const clean = failure === undefined;
    const updated = this.store.update((draft) => {
      const target = draft.slots.find((candidate) => candidate.slot_id === slotId);
      if (!target) return undefined;
      target.state = clean ? 'stopped' : 'unknown';
      if (clean) delete target.workspaceLease;
      if (clean && !runtime.started) {
        const pending = draft.operations.find((item): item is Operation => 'slotId' in item && item.slotId === slotId && item.status === 'intent');
        if (pending) {
          pending.status = 'failed';
          pending.error = runtime.failedCode ?? 'runtime_error';
        }
      }
      if (clean && runtime.started && target.sessionPath) {
        try { this.journal.captureSessionIdentity(target, target.sessionPath, 'stale'); }
        catch { target.state = 'unknown'; }
      }
      delete target.runtime_instance_id;
      delete target.workerGroup;
      return { ...target };
    });
    this.emitEndpoint(slotId);
    if (updated === undefined) throw new AirError('not_found');
    if (updated.state === 'unknown') {
      const reason = failure ?? 'session_identity_failed';
      this.safeOnError(reason);
      throw new WorkerStopError(reason);
    }
    return slotSummary(updated);
  }

  async inspectEnvironment(request: { name: string; slot?: string; project?: string; compare: boolean }, unavailable: ReadonlySet<string>) {
    const runtime = request.slot ? this.runtimes.get(request.slot) : undefined;
    if (request.slot && !runtime) throw new AirError('worker_unavailable');
    const sessionId = runtime?.session.id;
    const current = (): DiagnosisTarget => {
      if (this.shuttingDown) throw new AirError('shutting_down');
      if (unavailable.has(runtime?.projectId ?? request.project!)) throw new AirError('project_unavailable');
      if (!runtime) return this.journal.checkProject(request.project!);
      const slot = this.currentRuntimeSlot(runtime);
      if (!slot || slot.session_id !== sessionId) throw new AirError('worker_unavailable');
      const project = this.journal.checkExecutionLease(slot);
      return slot.workspace ?? project;
    };
    const target = environmentDirectory(current());
    const check = () => {
      const next = environmentDirectory(current());
      if (next.cwd !== target.cwd || next.dev !== target.dev || next.ino !== target.ino) throw new AirError('stale');
    };
    const signal = this.diagnostics.signal;
    const worker = runtime && await diagnose(target, request.name, signal, { child: runtime.child, sessionId: sessionId! });
    check();
    const fresh = (!runtime || request.compare) ? await diagnose(target, request.name, signal,
      { entry: this.workerEntry, env: this.childEnv }) : undefined;
    check();
    return { worker, fresh };
  }

  async resourceSnapshot(slotId: string, runtimeId: string, sessionId: string, tool?: ResourceTool) {
    const runtime = this.runtimes.get(slotId);
    if (!runtime || runtime.runtimeId !== runtimeId) throw new AirError('stale');
    const current = () => {
      const slot = this.currentRuntimeSlot(runtime);
      return slot?.session_id === sessionId && !slot.workspaceLease;
    };
    return this.resources.read(runtime.child, sessionId, tool, current);
  }

  onResourceBranchChanged(listener: ResourceBranchListener): () => void {
    return this.resources.onBranchChanged(listener);
  }

  revoking(slotId: string, runtimeId: string, owner: string): boolean {
    const runtime = this.runtimes.get(slotId);
    return runtime?.runtimeId === runtimeId && runtime.revocations.blocked(owner);
  }

  session(
    slotId: string,
    runtimeId: string,
    task: SessionTask,
  ): Promise<string | undefined> {
    if (this.shuttingDown) throw new AirError('shutting_down');
    const slot = this.journal.requireSlot(slotId);
    if (slot.runtime_instance_id !== runtimeId) throw new AirError('stale');
    const runtime = this.runtimes.get(slotId);
    if (!runtime || runtime.phase !== 'ready' || !TASK_STATES.has(slot.state)) {
      throw new AirError('slot_unknown');
    }
    this.journal.assertOwner(task.ownerId);
    if (runtime.revocations.blocked(task.ownerId)) throw new AirError('capacity');
    const { message, bytes } = sessionMessage(randomUUID(), task);
    if (bytes > SESSION_BYTES) throw new AirError('capacity');
    if (!runtime.child.connected) throw new AirError('stale');
    const usage = this.ipcUsage[message.trafficClass];
    if (usage.bytes + bytes > HOST_IPC_BYTES_PER_CLASS || usage.tasks >= HOST_IPC_TASKS_PER_CLASS) throw new AirError('capacity');
    // 队列持有自己的快照，不让上层变更或转移 backing 导致在途消息失效。
    if ('upload' in message) message.upload.bytes = new Uint8Array(message.upload.bytes);
    const result = deferred<string | undefined>();
    runtime.queue.enqueue({
      ...message, heartbeat: task.heartbeat, bytes, settled: false,
      ...(task.onOutput !== undefined ? { onOutput: task.onOutput } : {}),
      admitted: false, outputNext: 0, outputClosed: false,
      resolve: (value) => { usage.tasks--; usage.bytes -= bytes; result.resolve(value); },
      reject: result.reject,
    });
    usage.tasks++;
    usage.bytes += bytes;
    // 续租仍受原队列预算和撤权约束，但不抢占已经开始的交接。真正的新工作先解锁再发送。
    if (!task.heartbeat) runtime.idle?.interrupt();
    this.dispatch(runtime);
    return result.promise;
  }

  protection() {
    return [...this.runtimes.values()].flatMap(r=>r.provider?.groupId?[{groupId:r.provider.groupId,modelId:r.provider.modelId,running:!!r.turn}]:[]);
  }

  revoke(ownerId: string): void {
    this.worktrees.cancel(ownerId);
    for (const pending of this.inflight.values()) if (pending.ownerId === ownerId) pending.cancel.abort();
    for (const runtime of this.runtimes.values()) {
      runtime.queue.cancelOwner(ownerId);
      runtime.admittedOwners.delete(ownerId);
      if (runtime.startKind === 'remote' && runtime.ownerId === ownerId && runtime.phase === 'starting') {
        void this.stop(runtime.slotId, runtime.runtimeId, 'fault').catch(error => this.reportUnsettledStop(error));
      }
      if (runtime.phase !== 'ready') continue;
      if (runtime.push?.ownerId === ownerId) {
        this.sendPushAck(runtime, runtime.push.id, false);
        runtime.push = undefined;
      }
      // 父进程只知道许可和轮次，不能凭在途状态断言是拒绝退出的私有操作。
      // 由同一有序管道通知 Worker 收口私有资源，不因撤权超时停止已获准的工作。
      runtime.revocations.begin(ownerId, message => {
        if (!sendToWorker(runtime.child, message, () => this.safeOnError())) this.safeOnError();
      });
    }
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.diagnostics.abort();
    this.worktrees.cancel();
    const slotIds = [...this.runtimes.keys()];
    await Promise.all(
      slotIds.map(async (slotId) => {
        try {
          await this.stop(slotId, undefined, 'shutdown');
        } catch (error) {
          this.reportUnsettledStop(error);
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
    source: Exclude<StartSource, { kind: 'recovery' }>, request: StartRequest, params: string, signal = source.signal,
  ): Promise<OperationResult> {
    const treeId = request.type === 'start_slot' ? request.worktree_id : this.journal.requireSlot(request.slot_id).workspace?.worktreeId;
    return this.worktrees.handoff.run(treeId, occupant => this.prepareLaunch(source, request, params, signal, occupant));
  }

  private async prepareLaunch(source: Exclude<StartSource, { kind: 'recovery' }>, request: StartRequest, params: string,
    signal: AbortSignal, occupant?: Occupant): Promise<OperationResult> {
    // 保持原链路断开的预检边界；登记意图后由当次启动来源控制取消，断线不是撤权。
    const actor = source.kind === 'remote' ? source.ownerId : source;
    const target = request.type === 'start_slot' && request.worktree_id
      ? await this.worktrees.target(actor, request.project_id, request.worktree_id, signal) : undefined;
    if (this.shuttingDown || signal.aborted) throw new AirError('stale');
    let selection: LaunchSelection = {};
    if (request.type === 'start_slot' && source.kind === 'remote') {
      const saved = this.journal.checkProject(request.project_id).modelDefault;
      if (saved || request.expected_default || request.model_choice || request.provider_selection) {
        selection = await resolveLaunch(this.agentDir, request, saved);
        if (this.shuttingDown || signal.aborted) throw new AirError('stale');
      }
    }
    const prepare = (except?: Slot) => request.type === 'start_slot' ? this.journal.prepareStart(request.project_id, target?.workspace, except)
      : this.journal.prepareResume(request, except);
    let plan = prepare(occupant?.slot);
    if (occupant) {
      const check = () => {
        if (signal.aborted) throw new AirError('stale');
        this.checkStartSource(source, plan);
        if (target) this.worktrees.checkTarget(plan.project.project_id, target.workspace);
      };
      await occupant.release(plan.project.project_id, plan.workspace!, () => {
        check();
        if (!target) prepare(occupant.slot);
      });
      check();
      plan = prepare();
    }
    if (source.kind === 'delegated') {
      plan.sourceSessionId = source.sessionId;
      plan.delegation = source.model;
    }
    return this.launch(source, plan, selection, request.request_id, params);
  }

  private checkStartSource(source: StartSource, plan: StartPlan, batch?: PersistentIdentities): void {
    if (this.shuttingDown) throw new AirError('shutting_down');
    if (source.kind === 'recovery') return;
    if (source.signal.aborted) throw new AirError('stale');
    if (source.kind === 'remote') this.journal.assertOwner(source.ownerId);
    else source.check(plan.project.project_id, batch);
  }

  private checkStartStage(source: StartSource, plan: StartPlan, runtimeId: string): void {
    const batch = this.journal.createIdentityBatch();
    this.checkStartSource(source, plan, batch);
    this.journal.checkStarting(plan, runtimeId, batch);
  }

  private async launch(source: StartSource, plan: StartPlan, selection: LaunchSelection, requestId?: string, params = ''): Promise<OperationResult> {
    if (this.shuttingDown) throw new AirError('shutting_down');
    const runtimeId = randomUUID();
    this.validateStart?.([
      ...this.store.state.slots.filter((slot) => slot.slot_id !== plan.slotId).map(cloneSlot),
      { slot_id: plan.slotId, project_id: plan.project.project_id, session_id: plan.sessionId, runtime_instance_id: runtimeId, state: 'starting' },
    ]);
    this.checkStartSource(source, plan);
    this.journal.persistIntent(source.ownerId, requestId, params, plan, runtimeId);
    let runtime: Runtime | undefined;
    // 远程启动撤权走 stop，父轮停止则只打断尚未上线的派生启动。
    const signal = source.kind === 'delegated' ? source.signal : undefined;
    const cancel = () => {
      runtime?.environment.reject(new AirError('stale'));
      runtime?.plan.reject(new AirError('stale'));
      runtime?.ready.reject(new AirError('stale'));
    };
    try {
      runtime = this.spawnRuntime(plan, runtimeId, source);
      signal?.addEventListener('abort', cancel, { once: true });
      const claim = await this.establishSession(runtime, plan, selection, source);
      return this.completeStart(runtime, plan, claim, source, requestId);
    } catch (error) {
      if (runtime?.stopPromise) await runtime.stopPromise.catch(() => undefined);
      else if (runtime) await this.abortStart(runtime, plan, requestId, error);
      else this.markUnknown(plan.slotId, runtimeId);
      // 直接回包与重放、查账都以落盘的结果为准。派生启动不能把 unknown 当成可投递目标。
      if (source.kind === 'remote' && requestId) return this.getOperation(source.ownerId, requestId);
      if (this.journal.requireSlot(plan.slotId).state === 'unknown') throw new AirError('slot_unknown');
      throw error instanceof AirError ? error : new AirError('runtime_error');
    } finally { signal?.removeEventListener('abort', cancel); }
  }

  private spawnRuntime(plan: StartPlan, runtimeId: string, source: StartSource): Runtime {
    const env: NodeJS.ProcessEnv = { ...this.childEnv, PI_CODING_AGENT_DIR: this.agentDir };
    let child: ReturnType<typeof spawnWorker>;
    try {
      child = spawnWorker(this.workerEntry, plan.workspace?.cwd ?? plan.project.cwd, env, [], 'advanced');
    } catch {
      throw new AirError('runtime_error');
    }
    if (child.pid === undefined) throw new AirError('runtime_error');
    const runtime: Runtime = {
      slotId: plan.slotId,
      runtimeId,
      projectId: plan.project.project_id,
      ownerId: source.ownerId,
      startKind: source.kind,
      admittedOwners: new Set(),
      revocations: new SessionRevocations(),
      child,
      pid: child.pid,
      queue: new TaskQueue(),
      phase: 'starting',
      started: false,
      disposedSeen: false,
      environment: deferred(),
      plan: deferred(),
      ready: deferred(),
      session: { id: plan.sessionId, path: undefined },
    };
    runtime.idle = this.watchIdle(runtime);
    runtime.completions = this.watchCompletions(runtime);
    child.on('message', (message) => {
      if (this.runtimes.get(plan.slotId) === runtime) this.handleWorkerMessage(runtime, message);
      else if (runtime.retiringForFault) {
        // 运行代释放后只排空该子进程的通知，绝不恢复业务准入。
        const late = parseWorkerMessage(message);
        if (late?.type === 'completion_batch') runtime.completions?.receive(late);
      }
    });
    child.on('disconnect', () => {
      this.resources.clear(child);
      // Node IPC 的消息通过 nextTick 发布，等当前这一批全部交给监听器。
      queueMicrotask(() => runtime.completions?.drain());
    });
    child.on('exit', () => this.onChildExit(runtime));
    child.on('error', () => {
      this.safeOnError();
      if (!runtime.started) {
        runtime.environment.reject(new AirError('runtime_error'));
        runtime.plan.reject(new AirError('runtime_error'));
        runtime.ready.reject(new AirError('runtime_error'));
      }
    });
    this.runtimes.set(plan.slotId, runtime);
    return runtime;
  }

  private watchCompletions(runtime: Runtime): CompletionReceiver {
    const verify = (sessionId: string) => {
      if (this.shuttingDown || !runtime.started || sessionId !== runtime.session.id) return;
      const slot = this.store.state.slots.find(s => s.slot_id === runtime.slotId);
      if (!slot || slot.project_id !== runtime.projectId || slot.session_id !== sessionId ||
          slot.sessionPath !== runtime.session.path || slot.workspaceLease || slot.stopRequested) return;
      if (slot.runtime_instance_id !== runtime.runtimeId && !(runtime.retiringForFault && !slot.runtime_instance_id &&
          (slot.state === 'unknown' || slot.state === 'stopped') && !this.runtimes.has(runtime.slotId))) return;
      this.journal.checkExecutionLease(slot);
      return slot;
    };
    return new CompletionReceiver((sessionId, result, cancelled) => {
      try {
        const slot = verify(sessionId);
        if (slot) notificationsFor(this.store).complete(slot, result,
          runtime.sessionName?.sessionId === sessionId ? runtime.sessionName.name : undefined, cancelled);
      } catch { this.safeOnError(); }
    }, (sessionId, retained) => {
      try {
        const slot = verify(sessionId);
        if (slot) notificationsFor(this.store).ledger.invalidate(slot, retained);
      } catch { this.safeOnError(); }
    });
  }

  private watchIdle(runtime: Runtime): WorkerIdle {
    const available = () => this.currentRuntimeSlot(runtime)?.state === 'ready' && runtime.child.connected &&
      !runtime.turn && !runtime.delivery && !runtime.worktree && !runtime.stopPromise && runtime.queue.idleReady;
    return new WorkerIdle({
      available,
      resume: () => { if (!runtime.queue.empty) this.dispatch(runtime); },
      send: (message, failed) => sendToWorker(runtime.child, message, failed),
      error: error => this.reportUnsettledStop(error),
      commit: async (version, guard) => {
        const slot = this.currentRuntimeSlot(runtime);
        if (!slot || available() !== true) throw new AirError('slot_active');
        try { this.journal.checkIdleLease(slot, version); }
        catch { throw new AirError('slot_active'); }
        guard();
        // 复核与进入 stopping 同步完成，之后不再接受本运行代的新工作。
        try { await this.stop(runtime.slotId, runtime.runtimeId, 'requested'); }
        catch (error) {
          if (error instanceof WorkerStopError) throw new WorkerStopError(error.reason, 'slot_unknown');
          throw new AirError('slot_unknown');
        }
      },
    }, this.idleClock);
  }

  private async establishSession(runtime: Runtime, plan: StartPlan, selection: LaunchSelection, source: StartSource): Promise<SessionFile> {
    const init: ParentMessage = {
      type: 'init', ...selection,
      ...environmentDirectory(plan.workspace ?? plan.project),
      agentDir: this.agentDir,
      sessionId: plan.sessionId,
      ...(plan.delegation ? { delegation: plan.delegation } : {}),
      ...(plan.sessionPath !== undefined ? { sessionPath: plan.sessionPath } : {}),
    };
    if (!sendToWorker(runtime.child, init)) throw new AirError('runtime_error');
    await withTimeout(runtime.environment.promise, ENVIRONMENT_READY_MS);
    this.checkStartStage(source, plan, runtime.runtimeId);
    const planned = await withTimeout(runtime.plan.promise, this.startupTimeoutMs);
    this.checkStartStage(source, plan, runtime.runtimeId);
    const claim = this.claimSessionFile(plan, planned.sessionPath, runtime);
    this.journal.persistClaim(plan.slotId, runtime.runtimeId, claim);
    runtime.session.path = claim.path;
    if (plan.operation === 'start_slot' && claim.identity === undefined && planned.created?.sessionId === plan.sessionId) {
      runtime.session.pendingCreatedAt = planned.created.milliseconds;
    }
    if (!sendToWorker(runtime.child, { type: 'grant', sessionPath: claim.path })) {
      throw new AirError('runtime_error');
    }
    const ready = await withTimeout(runtime.ready.promise, this.startupTimeoutMs);
    this.verifyReady(plan, claim, ready);
    if (ready.sessionId === plan.sessionId && ready.sessionName !== undefined) {
      runtime.sessionName = { sessionId: ready.sessionId, name: ready.sessionName };
    }
    return claim;
  }

  private claimSessionFile(
    plan: StartPlan,
    proposed: string,
    runtime: Runtime,
  ): SessionFile {
    const file = canonicalizeSessionFile(proposed, this.sessionsRoot, 'runtime_error');
    if (runtime.phase !== 'starting') throw new AirError('runtime_error');
    if (plan.sessionPath !== undefined) {
      if (file.path !== plan.sessionPath || !file.identity || file.identity !== plan.fileIdentity) throw new AirError('stale');
    } else if (file.identity !== undefined) throw new AirError('stale');
    this.journal.assertPathAvailable(file.path, file.identity, plan.slotId);
    return file;
  }

  private verifyReady(
    plan: StartPlan,
    claim: SessionFile,
    ready: ReadyMessage,
  ): void {
    if (ready.sessionId !== undefined && ready.sessionId !== plan.sessionId) {
      throw new AirError('runtime_error');
    }
    if (ready.sessionPath !== undefined) {
      const verified = canonicalizeSessionFile(ready.sessionPath, this.sessionsRoot, 'runtime_error');
      if (verified.path !== claim.path) throw new AirError('runtime_error');
    }
  }

  private completeStart(runtime: Runtime, plan: StartPlan, claim: SessionFile, source: StartSource, requestId?: string): OperationResult {
    this.checkStartStage(source, plan, runtime.runtimeId);
    if (runtime.phase !== 'starting' || runtime.child.exitCode !== null || runtime.child.signalCode !== null) {
      throw new AirError('runtime_error');
    }
    if (claim.identity !== undefined && fileIdentityOf(claim.path, 'runtime_error') !== claim.identity) throw new AirError('stale');
    // ready 与当前请求的结果一起落盘；新旧 resume 不共用记录。
    const updated = this.store.update((draft) => {
      const slot = draft.slots.find((candidate) => candidate.slot_id === plan.slotId);
      if (!slot || slot.runtime_instance_id !== runtime.runtimeId) {
        throw new AirError('slot_unknown');
      }
      slot.state = 'ready';
      slot.lastOwnerId = runtime.ownerId;
      delete slot.stopRequested;
      if (this.bootId) slot.workerGroup = { bootId: this.bootId, pgid: runtime.pid, runtimeId: runtime.runtimeId };
      slot.sessionPath = claim.path;
      if (claim.identity === undefined) this.journal.captureSessionIdentity(slot, claim.path, 'runtime_error');
      const operation = requestId && draft.operations.find(
        (candidate) => candidate.ownerId === runtime.ownerId && candidate.requestId === requestId,
      );
      if (operation && 'slotId' in operation) operation.status = 'started';
      return { ...slot };
    });
    runtime.started = true;
    runtime.phase = 'ready';
    // Worker 可能在 Host 完成租约落盘前已上报空闲；仅采用本代最终确认的会话和最新证据。
    const initial = runtime.startingIdle;
    delete runtime.startingIdle;
    if (initial && this.currentRuntimeSlot(runtime)?.session_id === initial.sessionId) runtime.idle?.report(initial.sessionId, initial.idle);
    this.emitEndpoint(plan.slotId);
    this.dispatch(runtime);
    return { operation: plan.operation, slot: slotSummary(updated) };
  }

  private async abortStart(
    runtime: Runtime,
    plan: StartPlan,
    requestId: string | undefined,
    error: unknown,
  ): Promise<void> {
    const code = error instanceof AirError ? error.code : 'runtime_error';
    if (!runtime.started) {
      runtime.abortReason = error instanceof Error ? error : new AirError(code);
      runtime.phase = 'dead';
    }
    const outcome = await terminateWorker({
      child: runtime.child,
      pid: runtime.pid,
      isDisposed: () => runtime.disposedSeen,
      timeoutMs: this.faultStopTimeoutMs,
    });
    this.releaseRuntime(runtime);
    const reported = runtime.failedCode ?? code;
    const clean = terminationFailure(outcome) === undefined;
    this.store.update((draft) => {
      const operation = requestId && draft.operations.find(
        (candidate) => candidate.ownerId === runtime.ownerId && candidate.requestId === requestId,
      );
      if (operation && 'slotId' in operation && clean) {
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
      case 'completion_batch':
        if (runtime.started && message.sessionId === runtime.session.id && !this.shuttingDown) runtime.completions?.receive(message);
        break;
      case 'idle_state':
        if (runtime.phase === 'starting') runtime.startingIdle = message;
        else if (this.currentRuntimeSlot(runtime)?.session_id === message.sessionId) runtime.idle?.report(message.sessionId, message.idle);
        break;
      case 'idle_locked':
        runtime.idle?.acknowledge(message.id, message.allowed);
        break;
      case 'resource_snapshot_result':
        this.resources.receive(runtime.child, message);
        break;
      case 'resource_branch_changed': {
        // 关停可能与已经完成的换支竞争，仍须清理原运行代名下的旧资源。
        const slot = this.store.state.slots.find(candidate => candidate.slot_id === runtime.slotId);
        if (runtime.started && slot?.runtime_instance_id === runtime.runtimeId && slot.project_id === runtime.projectId &&
            slot.session_id === message.sessionId && runtime.session.id === message.sessionId &&
            slot.sessionPath === runtime.session.path && !slot.workspaceLease) {
          this.resources.branchChanged(runtime.child, runtime.slotId, message.sessionId);
        }
        break;
      }
      case 'environment_result': break; // 本机诊断按请求 ID 单独接收。
      case 'environment_ready':
        runtime.environment.resolve();
        break;
      case 'plan':
        runtime.plan.resolve(message);
        break;
      case 'ready':
        runtime.ready.resolve(message);
        break;
      case 'session_created': {
        const slot = this.currentRuntimeSlot(runtime);
        if (slot?.session_id !== message.sessionId) break;
        try { this.journal.captureCreatedFile(slot); } catch { this.safeOnError(); }
        break;
      }
      case 'session_name':
        if (this.currentRuntimeSlot(runtime)?.session_id === message.sessionId) {
          runtime.sessionName = message.sessionName === undefined ? undefined : { sessionId: message.sessionId, name: message.sessionName };
        }
        break;
      case 'failed':
        runtime.failedCode = message.code;
        runtime.environment.reject(new AirError(message.code));
        runtime.plan.reject(new AirError(message.code));
        runtime.ready.reject(new AirError(message.code));
        break;
      case 'output':
        this.handleOutput(runtime, message);
        break;
      case 'push':
        void this.handlePush(runtime, message);
        break;
      case 'result': {
        const task = runtime.queue.inFlight;
        const ct = task?.id === message.id && this.outputAllowed(runtime, task) &&
          message.ct !== undefined && Buffer.byteLength(message.ct, 'utf8') <= SESSION_BYTES ? message.ct : undefined;
        if (runtime.queue.settleInFlight(message.id, ct)) this.dispatch(runtime);
        break;
      }
      case 'notice':
        break;
      case 'provider_state': runtime.provider=message; break;
      case 'working':
        this.applyWorking(runtime, message.value);
        break;
      case 'disposed':
        runtime.disposedSeen = true;
        break;
      case 'revoke_ack':
        runtime.revocations.acknowledge(message.ownerId, message.serial);
        break;
      case 'admit':
        this.handleAdmit(runtime, message.id);
        break;
      case 'worktree_request':
        void this.worktreeRequest(runtime, message).catch(() => this.safeOnError());
        break;
      case 'worktree_cancel':
        if (runtime.worktree?.id === message.id) runtime.worktree.cancel.abort();
        break;
      case 'worktree_accepted':
        if (runtime.delivery?.id === message.id) {
          runtime.delivery.receipt.resolve(message.accepted);
          runtime.delivery = undefined;
        }
        break;
      case 'workspace':
        this.handleWorkspace(runtime, message);
        break;
      case 'workspace_fault':
        if (this.currentRuntimeSlot(runtime)) void this.stop(runtime.slotId, runtime.runtimeId, 'fault').catch(error => this.reportUnsettledStop(error));
        break;
      case 'turn_start':
        this.handleTurnStart(runtime, message);
        break;
      case 'turn_done':
        // 只按 id 清理；迟到的 turn_done 不得清掉后续 turn。
        if (runtime.turn?.id === message.id) {
          runtime.worktree?.cancel.abort();
          runtime.turn = undefined;
        }
        break;
    }
  }

  /** 只有受管 Worker 的内部轮次能申请执行许可。Owner 是来源记录，不是执行凭据。 */
  private handleTurnStart(runtime: Runtime, message: Extract<WorkerMessage, { type: 'turn_start' }>): void {
    const allowed = this.turnStartAllowed(runtime, message);
    if (allowed) {
      runtime.idle?.interrupt();
      runtime.turn = { id: message.id, ownerId: message.ownerId };
    }
    sendToWorker(runtime.child, { type: 'turn_permit', id: message.id, allowed }, () => this.safeOnError());
  }

  private turnStartAllowed(runtime: Runtime, message: Extract<WorkerMessage, { type: 'turn_start' }>): boolean {
    const slot = this.currentRuntimeSlot(runtime);
    if (!slot || runtime.turn) return false;
    try {
      const batch = this.journal.createIdentityBatch();
      this.journal.checkExecutionLease(slot, batch);
      // 派生任务交给 Pi 前最后一次核对父轮；许可后子会话独立执行。
      if (runtime.delivery) {
        const { actor } = runtime.delivery;
        if (!actor || actor.ownerId !== message.ownerId) return false;
        actor.check(slot.project_id, batch);
        runtime.delivery.actor = undefined;
      }
      return true;
    } catch { return false; }
  }

  private async worktreeRequest(runtime: Runtime, call: WorktreeCall): Promise<void> {
    const { id, turnId, sessionId } = call;
    const slot = this.currentRuntimeSlot(runtime);
    const turn = runtime.turn;
    const reply = (result: { text: string; details?: Record<string, unknown> }) => {
      if (this.currentRuntimeSlot(runtime)?.session_id === sessionId && runtime.turn === turn) {
        sendToWorker(runtime.child, { type: 'worktree_reply', id, ...result });
      }
    };
    if (!slot || !turn || turn.id !== turnId || slot.session_id !== sessionId || slot.workspaceLease || runtime.worktree) {
      reply({ text: '未取得工作树操作权限，或已有操作正在进行。' });
      return;
    }
    const cancel = new AbortController();
    runtime.worktree = { id, cancel };
    const actor: ManagedWorktreeActor = {
      ownerId: turn.ownerId, signal: cancel.signal,
      check: (projectId, batch) => {
        const current = this.currentRuntimeSlot(runtime);
        if (cancel.signal.aborted || runtime.worktree?.cancel !== cancel || runtime.turn !== turn ||
            current?.session_id !== sessionId || current.project_id !== projectId) throw new AirError('stale');
        return this.journal.checkExecutionLease(current, batch);
      },
    };
    try {
      const result = await runWorktreeTool(this.worktrees, call, {
        slot, actor,
        stopSelf: async () => {
          actor.check(slot.project_id);
          // 自清理已由 Host 接管；受控退出引起的工具取消不再撤销已授权操作。
          runtime.worktree = undefined;
          await this.stop(slot.slot_id, runtime.runtimeId);
        },
        start: async (tree, model) => {
          const request = { type: 'start_slot' as const, control_version: CONTROL_VERSION, channel_id: turnId,
            request_id: `start:${id}`, project_id: slot.project_id, worktree_id: tree.worktree_id };
          const existing = this.journal.findOperation(turn.ownerId, request.request_id);
          if (existing) throw new AirError('request_conflict');
          const started = await this.performStart({ kind: 'delegated', ...actor, sessionId, model }, request, operationParams(request));
          return started.slot;
        },
        deliver: (child, task, sessionName) => this.deliverWorktreeTask(child, actor, id, task, sessionName),
      });
      if (!cancel.signal.aborted) reply(result);
    } finally {
      if (runtime.worktree?.cancel === cancel) runtime.worktree = undefined;
    }
  }

  private async deliverWorktreeTask(child: SlotSummary, actor: ManagedWorktreeActor, id: string, task: string, sessionName?: string) {
    const runtime = this.runtimes.get(child.slot_id);
    if (!runtime || runtime.runtimeId !== child.runtime_instance_id || runtime.delivery || runtime.turn ||
        runtime.startKind !== 'delegated' || this.currentRuntimeSlot(runtime)?.session_id !== child.session_id) return false;
    actor.check(child.project_id);
    const receipt = deferred<boolean>();
    runtime.idle?.interrupt();
    runtime.delivery = { id, actor, receipt };
    if (!sendToWorker(runtime.child, { type: 'worktree_prompt', id, ownerId: actor.ownerId, sessionId: child.session_id, task, sessionName },
      () => receipt.reject(new AirError('runtime_error')))) {
      runtime.delivery = undefined;
      return false;
    }
    try { return await withTimeout(receipt.promise, this.startupTimeoutMs); }
    finally {
      // 超时不等于未送达。收到 Worker 结算前仍识别迟到的首次执行申请，但不再授权。
      if (runtime.delivery?.id === id) runtime.delivery.actor = undefined;
    }
  }

  private handleWorkspace(runtime: Runtime, message: Extract<WorkerMessage, { type: 'workspace' }>): void {
    const reply: Extract<ParentMessage, { type: 'workspace_grant' }> = { type: 'workspace_grant', id: message.id, allowed: false };
    try {
      const slot = this.currentRuntimeSlot(runtime);
      const { turn } = runtime;
      if (!slot || slot.session_id !== message.previousSessionId || !turn || turn.id !== message.turnId) throw new AirError('stale');
      if (runtime.worktree) throw new AirError('request_conflict');
      const updated = this.journal.workspace(slot, message.operationId, message.request);
      if (updated.workspaceLease && (message.request.action === 'reserve' || message.request.action === 'open')) {
        reply.workspaceName = workspaceDisplayName(updated.workspaceLease.workspace);
      }
      if (message.request.action === 'open' && updated.workspaceLease?.action === 'open') {
        reply.sessionId = updated.workspaceLease.sessionId;
        reply.cwd = updated.workspaceLease.workspace.cwd;
      }
      if (updated.workspaceLease || message.request.action === 'activate') this.resources.clear(runtime.child);
      if (message.request.action === 'activate') {
        runtime.completions?.reset();
        runtime.session = { id: updated.session_id, path: updated.sessionPath };
        notificationsFor(this.store).prune();
        runtime.sessionName = undefined;
        this.emitEndpoint(runtime.slotId);
      }
      reply.allowed = true;
    } catch (error) {
      const code = error instanceof AirError ? error.code : undefined;
      reply.code = code === 'request_conflict' ? 'occupied' : code === 'project_unavailable' || code === 'stale' ? 'unavailable' : 'denied';
    }
    sendToWorker(runtime.child, reply, () => this.safeOnError());
  }

  private handleAdmit(runtime: Runtime, id: string): void {
    const task = runtime.queue.inFlight;
    const slot = this.currentRuntimeSlot(runtime);
    let allowed = task?.id === id && !task.revoked && !task.admitted && !!slot &&
      !runtime.revocations.blocked(task.ownerId) && this.journal.isOwnerAllowed(task.ownerId);
    // 块只能写入受管暂存区。沿用当前 Session permit，逐块复核运行代、会话和交接锁；
    // Worker 再核对 Owner、通道和上传租约。真正交给 Pi 时仍由 turnStartAllowed 完整核验磁盘身份。
    if (allowed && slot && task && 'upload' in task && (slot.workspaceLease || !slot.sessionPath)) {
      allowed = false;
      task.reject(new AirError('stale'));
    }
    if (allowed && task) {
      task.admitted = true;
      runtime.admittedOwners.add(task.ownerId);
    }
    sendToWorker(runtime.child, { type: 'permit', id, allowed }, () => this.safeOnError());
  }

  private handleOutput(runtime: Runtime, message: Extract<WorkerMessage, { type: 'output' }>): void {
    const task = runtime.queue.inFlight;
    // 迟到的分片不得影响下一任务：id、当前在途任务与源 Owner 必须同时匹配。
    if (!task || task.id !== message.id || !task.onOutput) return;
    if (task.outputClosed) {
      if (task.outputPending === undefined) this.sendOutputAck(runtime, task, message.seq, false);
      return;
    }
    if (!task.admitted || !this.outputAllowed(runtime, task)) {
      task.outputClosed = true;
      if (task.outputPending === undefined) this.sendOutputAck(runtime, task, message.seq, false);
      return;
    }
    // Worker 必须逐片等待确认；并发或跳号一律停止该任务后续输出。
    if (task.outputPending !== undefined || message.seq !== task.outputNext) {
      task.outputClosed = true;
      if (task.outputPending === undefined) this.sendOutputAck(runtime, task, message.seq, false);
      return;
    }
    task.outputPending = message.seq;
    void this.runOutput(runtime, task, message.seq, message.ct);
  }

  private async runOutput(runtime: Runtime, task: QueuedTask, seq: number, ct: string): Promise<void> {
    let accepted = false;
    try {
      accepted = await task.onOutput?.(ct) === true;
    } catch {
      accepted = false;
    }
    // 任务已结算、撤销或代次已变更时不回 ACK，也不推进序号；结果通道自行收口。
    if (runtime.queue.inFlight !== task || task.outputPending !== seq) return;
    task.outputPending = undefined;
    const valid = accepted && !task.outputClosed && this.outputAllowed(runtime, task);
    if (valid) task.outputNext = seq + 1;
    else task.outputClosed = true;
    this.sendOutputAck(runtime, task, seq, valid);
  }

  private outputAllowed(runtime: Runtime, task: QueuedTask): boolean {
    return runtime.queue.inFlight === task && task.admitted && !task.revoked &&
      !!this.currentRuntimeSlot(runtime) && this.journal.isOwnerAllowed(task.ownerId);
  }

  private sendOutputAck(runtime: Runtime, task: QueuedTask, seq: number, accepted: boolean): void {
    sendToWorker(runtime.child, { type: 'output_ack', id: task.id, seq, accepted }, () => this.safeOnError());
  }

  private async handlePush(runtime: Runtime, message: Extract<WorkerMessage, { type: 'push' }>): Promise<void> {
    // 死亡/被替换的 runtime 不再回 ACK；当前 runtime 的非法推送用 false 收口。
    if (!this.pushRuntimeCurrent(runtime)) return;
    if (runtime.push || Buffer.byteLength(message.ct, 'utf8') > PUSH_BYTES ||
        !runtime.admittedOwners.has(message.ownerId) || !this.journal.isOwnerAllowed(message.ownerId)) {
      this.sendPushAck(runtime, message.id, false);
      return;
    }
    const callback = this.onSessionPush;
    if (!callback) {
      this.sendPushAck(runtime, message.id, false);
      return;
    }
    const record = { id: message.id, ownerId: message.ownerId };
    runtime.push = record;
    let accepted = false;
    try {
      accepted = await callback(runtime.slotId, runtime.runtimeId, message.ownerId, message.ct) === true;
    } catch {
      accepted = false;
    }
    if (runtime.push !== record) return;
    runtime.push = undefined;
    // 回调期间可能退出、切换代次或撤销；只对仍然当前的 runtime 回 ACK。
    if (!this.pushRuntimeCurrent(runtime)) return;
    this.sendPushAck(runtime, message.id, accepted && this.journal.isOwnerAllowed(message.ownerId));
  }

  private pushRuntimeCurrent(runtime: Runtime): boolean { return this.currentRuntimeSlot(runtime) !== undefined; }

  private currentRuntimeSlot(runtime: Runtime): Slot | undefined {
    if (this.shuttingDown || this.runtimes.get(runtime.slotId) !== runtime || runtime.phase !== 'ready') return;
    const slot = this.store.state.slots.find((candidate) => candidate.slot_id === runtime.slotId);
    return slot?.runtime_instance_id === runtime.runtimeId && TASK_STATES.has(slot.state) && !slot.stopRequested &&
      slot.project_id === runtime.projectId && slot.session_id === runtime.session.id && slot.sessionPath === runtime.session.path ? slot : undefined;
  }

  private sendPushAck(runtime: Runtime, id: string, accepted: boolean): void {
    sendToWorker(runtime.child, { type: 'push_ack', id, accepted }, () => this.safeOnError());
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
    if (runtime.phase === 'ready' && runtime.started) runtime.retiringForFault = true;
    runtime.completions?.exit();
    runtime.queue.clear();
    if (!runtime.started) {
      const reason = runtime.abortReason ?? new AirError('runtime_error');
      runtime.environment.reject(reason);
      runtime.plan.reject(reason);
      runtime.ready.reject(reason);
    }
    // 组长退出后仍需核实整个进程组；由 stopRuntime 结算时统一释放运行代和在途停止凭据。
    if (runtime.phase === 'stopping') return;
    this.releaseRuntime(runtime);
    if (runtime.phase === 'dead') return;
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
      delete slot.workerGroup;
    });
    this.emitEndpoint(slotId);
  }

  private dispatch(runtime: Runtime): void {
    if (runtime.phase !== 'ready' || runtime.queue.inFlight) return;
    if (runtime.idle?.checking) { runtime.idle.drained(); return; }
    const task = runtime.queue.take();
    if (!task) { runtime.idle?.drained(); return; }
    const { type, id, ownerId, trafficClass } = task;
    const message: ParentTask = 'upload' in task
      ? { type, id, ownerId, trafficClass: task.trafficClass, upload: task.upload }
      : { type, id, ownerId, trafficClass, ct: task.ct };
    const sent = sendToWorker(
      runtime.child,
      message,
      () => {
        if (runtime.queue.settleInFlight(task.id)) this.dispatch(runtime);
      },
    );
    if (!sent && runtime.queue.settleInFlight(task.id)) this.safeOnError();
  }

  private releaseRuntime(runtime: Runtime): void {
    this.resources.clear(runtime.child);
    runtime.idle?.dispose();
    runtime.worktree?.cancel.abort();
    runtime.delivery?.receipt.reject(new AirError('stale'));
    runtime.turn = undefined;
    runtime.push = undefined;
    runtime.revocations.dispose();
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

  private reportUnsettledStop(error: unknown): void {
    if (!(error instanceof WorkerStopError)) this.safeOnError();
  }

  private safeOnError(reason?: StopFailure): void {
    if (!this.onError) return;
    try {
      this.onError(reason);
    } catch {
      // onError 自身失败不能影响监督状态机。
    }
  }
}
