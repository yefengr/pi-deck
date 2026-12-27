import { randomUUID } from 'node:crypto';
import { lstatSync, type BigIntStats } from 'node:fs';
import type { ControlRequest, OperationResult, SlotSummary } from '@pi-air/protocol/control';
import { PersistentIdentities, samePersistentIdentity } from './filesystem-identity.js';
import { dirname } from 'node:path';
import { prepareSlotCreationRead } from './slot-creation.js';
import type { PersistentIdentity, Workspace, WorkspaceLease } from './store-types.js';
import { nativeVersion, type WorkspaceRequest } from './supervisor-ipc.js';
import { assertNotRemoving, authorizeWorkspace, contains, readWorkspaceSession, workspaceSummary } from './workspace.js';
import { AirError, type Operation, type Project, type Slot, type Store } from './store.js';
import { canonicalizeDirectory, canonicalizeSessionFile, fileIdentityOf, readDirectoryIdentity, readRegisteredProjectDirectory,
  readRegisteredSessionFile, type RegisteredReadPath, type SessionFile } from './supervisor-paths.js';

export const LIVE_STATES: ReadonlySet<Slot['state']> = new Set(['starting', 'ready', 'running', 'stopping']);

export function slotSummary(slot: Slot): SlotSummary {
  const { slot_id, project_id, session_id, state, runtime_instance_id } = slot;
  return {
    slot_id, project_id, session_id, state,
    ...(slot.sourceSessionId ? { source_session_id: slot.sourceSessionId } : {}),
    ...(slot.pinnedAt !== undefined ? { pinned_at: slot.pinnedAt } : {}),
    ...(slot.workspace ? { workspace: workspaceSummary(slot.workspace) } : {}),
    ...(runtime_instance_id !== undefined && LIVE_STATES.has(state) ? { runtime_instance_id } : {}),
  };
}

export type StartRequest = Extract<ControlRequest, { type: 'start_slot' | 'resume_slot' }>;

export type StartPlan = {
  operation: 'start_slot' | 'resume_slot';
  slotId: string;
  sessionId: string;
  sourceSessionId?: string;
  delegation?: { provider: string; model: string; thinking: string };
  project: Project;
  workspace?: Workspace;
  seedProjectIdentity?: PersistentIdentity;
  /** 恢复操作在 fork 前已校验的 canonical 会话路径和本次启动的写锁身份。 */
  sessionPath?: string;
  fileIdentity?: string;
  seedFileIdentity?: PersistentIdentity;
};

export type SlotNameReadPlan = {
  sessionId: string;
  path: string;
  fileIdentity: string;
  fileBirthtimeNs: bigint;
  cwd: string;
  directory: Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs'>;
  isCurrent: () => boolean;
};

/** 槽位、启动意图与写锁的持久状态。 */
export class SlotJournal {
  constructor(
    private readonly store: Store,
    private readonly sessionsRoot: string,
    private readonly identities = new PersistentIdentities(),
    // 只读列表与写入路径共享清理互斥表。
    readonly removing = new Map<string, Promise<void> | null>(),
  ) {}

  /** 只为当前同步授权创建批次；不同来源仍使用各自的解析器。 */
  createIdentityBatch(): PersistentIdentities;
  createIdentityBatch(source: PersistentIdentities): PersistentIdentities | undefined;
  createIdentityBatch(source = this.identities): PersistentIdentities | undefined {
    return source === this.identities ? this.identities.withVolumeCache() : undefined;
  }

  checkProject(projectId: string, identities = this.identities): Project {
    const project = this.store.state.projects.find((item) => item.project_id === projectId);
    if (!project) throw new AirError('not_found');
    this.checkProjectIdentity(project, identities);
    return project;
  }

  private checkEntry(cwd: string, workspace?: Workspace, except?: string, occupiedCode = 'slot_active'): void {
    assertNotRemoving(this.store.state, cwd);
    for (const root of this.removing.keys()) if (contains(root, cwd)) throw new AirError('request_conflict');
    if (workspace?.kind === 'worktree') {
      const blocked = this.occupancy(workspace.root, except);
      if (blocked) throw new AirError(occupiedCode === 'request_conflict' ? occupiedCode : blocked);
    }
    if (!workspace && this.store.state.slots.some((slot) => {
      const target = slot.workspaceLease?.workspace ?? slot.workspace;
      return slot.slot_id !== except && (slot.workspaceLease || LIVE_STATES.has(slot.state) || slot.state === 'unknown') &&
        target?.kind === 'worktree' && contains(target.root, cwd);
    })) throw new AirError(occupiedCode);
  }

  prepareStart(projectId: string, workspace?: Workspace, occupant?: Slot): StartPlan {
    const project = this.store.state.projects.find((candidate) => candidate.project_id === projectId);
    if (!project) throw new AirError('not_found');
    const seedProjectIdentity = this.checkProjectIdentity(project);
    this.checkEntry(workspace?.cwd ?? project.cwd, workspace, this.preflightException(workspace, occupant));
    return {
      operation: 'start_slot',
      slotId: randomUUID(),
      sessionId: randomUUID(),
      project, workspace,
      ...(seedProjectIdentity !== undefined ? { seedProjectIdentity } : {}),
    };
  }

  // 只给安全预检让路，persistIntent、启动复核和各类租约申请始终要求占用已实际释放。
  private preflightException(workspace?: Workspace, occupant?: Slot): string | undefined {
    if (!occupant) return;
    if (occupant.state === 'unknown') throw new AirError('slot_unknown');
    if (workspace?.kind !== 'worktree' || !workspace.worktreeId || workspace.worktreeId !== occupant.workspace?.worktreeId ||
        workspace.root !== occupant.workspace.root) throw new AirError('slot_active');
    return occupant.slot_id;
  }

  prepareResume(request: Pick<Extract<StartRequest, { type: 'resume_slot' }>, 'slot_id' | 'session_id'>, occupant?: Slot): StartPlan {
    const slot = this.requireSlot(request.slot_id);
    if (slot.state === 'unknown') throw new AirError('slot_unknown');
    if (LIVE_STATES.has(slot.state)) throw new AirError('slot_active');
    if (request.session_id !== slot.session_id) throw new AirError('stale');
    if (!slot.sessionPath || slot.workspaceLease) throw new AirError('slot_unknown');
    const project = this.requireSlotProject(slot);
    const seedProjectIdentity = this.checkProjectIdentity(project);
    assertNotRemoving(this.store.state, slot.workspace?.cwd ?? project.cwd);
    const workspace = slot.workspace && authorizeWorkspace(project, slot.workspace.cwd, this.sessionsRoot, this.identities, slot.workspace);
    const file = canonicalizeSessionFile(slot.sessionPath, this.sessionsRoot, 'stale');
    if (file.path !== slot.sessionPath) throw new AirError('stale');
    if (slot.persistentFileIdentity === undefined && slot.fileIdentity !== undefined && slot.fileIdentity !== file.identity) {
      throw new AirError('stale');
    }
    this.assertPathAvailable(file.path, file.identity, slot.slot_id);
    this.assertSessionAvailable(slot.session_id, slot.slot_id);
    this.checkEntry(workspace?.cwd ?? project.cwd, workspace, this.preflightException(workspace, occupant) ?? slot.slot_id);
    const seedFileIdentity = this.checkSessionIdentity(slot, file);
    if (occupant && file.identity) this.checkSource(slot, project);
    return {
      operation: 'resume_slot',
      slotId: slot.slot_id,
      sessionId: slot.session_id,
      project, workspace,
      ...(seedProjectIdentity !== undefined ? { seedProjectIdentity } : {}),
      // 没有写过消息的原生会话没有文件；仍用已登记 ID，让 SDK 重新分配原生路径。
      ...(file.identity !== undefined ? { sessionPath: file.path, fileIdentity: file.identity } : {}),
      ...(seedFileIdentity !== undefined ? { seedFileIdentity } : {}),
    };
  }

  private createReadBatch() {
    // 创建时间与名称各自查卷，读批次不会传给租约核对。
    const identities = this.identities.withVolumeCache();
    const state = this.store.state;
    const projects = new Map(state.projects.map((project) => [project.project_id, project]));
    const directories = new Map<string, RegisteredReadPath | undefined>();
    const projectDirectory = (projectId: string) => {
      if (!directories.has(projectId)) {
        const project = projects.get(projectId);
        const path = project && readRegisteredProjectDirectory(project, identities);
        directories.set(projectId, project && path && { ...path, isCurrent: () => {
          const latest = this.store.state;
          const current = latest === state ? project : latest.projects.find((item) => item.project_id === projectId);
          return current !== undefined && current.cwd === project.cwd && current.dev === project.dev && current.ino === project.ino &&
            ((!current.persistentIdentity && !project.persistentIdentity) ||
              samePersistentIdentity(current.persistentIdentity, project.persistentIdentity)) && path.isCurrent();
        } });
      }
      return directories.get(projectId);
    };
    return { identities, projectDirectory };
  }

  prepareCreationReadPlans(slots: readonly Slot[], canRead: (slot: Slot) => boolean, pendingCreatedAt: (slot: Slot) => number | undefined) {
    const { identities, projectDirectory } = this.createReadBatch();
    return slots.flatMap((slot) => {
      if (slot.state === 'unknown' || !slot.sessionPath || !canRead(slot)) return [];
      const pending = pendingCreatedAt(slot);
      if (pending === undefined && !slot.fileIdentity && !slot.persistentFileIdentity) return [];
      const project = projectDirectory(slot.project_id);
      if (!project) return [];
      const plan = prepareSlotCreationRead(slot, this.sessionsRoot, pending, identities);
      return plan ? [{ slot, project, plan }] : [];
    });
  }

  prepareNameReadPlans(slots: readonly Slot[], canRead: (slot: Slot) => boolean): Map<Slot, SlotNameReadPlan> {
    const plans = new Map<Slot, SlotNameReadPlan>();
    const { identities, projectDirectory } = this.createReadBatch();
    const reader = new SlotJournal(this.store, this.sessionsRoot, identities, this.removing);
    for (const slot of slots) {
      if (!slot.sessionPath || (!slot.fileIdentity && !slot.persistentFileIdentity) ||
          slot.state === 'unknown' || LIVE_STATES.has(slot.state) || !canRead(slot)) continue;
      try {
        const plan = reader.prepareResume(slot);
        if (!plan.sessionPath || !plan.fileIdentity) continue;
        const project = projectDirectory(plan.project.project_id);
        if (!project?.isCurrent() || (plan.seedProjectIdentity &&
            String(project.stat.birthtimeNs) !== plan.seedProjectIdentity.birthtimeNs)) continue;
        const file = readRegisteredSessionFile(slot, this.sessionsRoot, identities);
        if (!file || plan.sessionPath !== file.path || plan.fileIdentity !== file.identity || (plan.seedFileIdentity &&
            String(file.stat.birthtimeNs) !== plan.seedFileIdentity.birthtimeNs)) continue;
        const { workspace } = plan;
        const cwd = workspace?.cwd ?? plan.project.cwd;
        const directory = workspace ? lstatSync(cwd, { bigint: true }) : project.stat;
        if (workspace && (!directory.isDirectory() || String(directory.dev) !== workspace.dev ||
            String(directory.ino) !== workspace.ino || String(directory.birthtimeNs) !== workspace.birthtimeNs)) continue;
        plans.set(slot, { sessionId: plan.sessionId, path: file.path, fileIdentity: file.identity,
          fileBirthtimeNs: file.stat.birthtimeNs, cwd, directory, isCurrent: () => project.isCurrent() && file.isCurrent() });
      } catch { /* 单个槽位未能证明只读资格，照常返回其公开状态。 */ }
    }
    return plans;
  }

  private checkSessionIdentity(slot: Slot, file: SessionFile): PersistentIdentity | undefined {
    if (file.identity === undefined) {
      if (slot.persistentFileIdentity !== undefined) throw new AirError('stale');
      return undefined;
    }
    // 旧槽可能只有路径；保留租约检查，但没有旧原始身份就不能在 intent 补持久身份。
    if (slot.persistentFileIdentity === undefined && slot.fileIdentity === undefined) return undefined;
    const persistent = this.identities.read(file.path, file.identity, 'file', 'stale');
    if (slot.persistentFileIdentity === undefined) return persistent;
    if (!samePersistentIdentity(persistent, slot.persistentFileIdentity)) throw new AirError('stale');
    return undefined;
  }

  persistIntent(
    ownerId: string,
    requestId: string | undefined,
    params: string,
    plan: StartPlan,
    runtimeId: string,
  ): void {
    this.checkEntry(plan.workspace?.cwd ?? plan.project.cwd, plan.workspace, plan.slotId);
    this.assertSessionAvailable(plan.sessionId, plan.slotId);
    this.store.update((draft) => {
      if (plan.seedProjectIdentity !== undefined) {
        const project = draft.projects.find((candidate) => candidate.project_id === plan.project.project_id);
        if (project) project.persistentIdentity ??= plan.seedProjectIdentity;
      }
      let slot = draft.slots.find((candidate) => candidate.slot_id === plan.slotId);
      if (!slot) {
        slot = {
          slot_id: plan.slotId,
          project_id: plan.project.project_id,
          session_id: plan.sessionId,
          state: 'starting',
        };
        draft.slots.push(slot);
      }
      slot.state = 'starting';
      if (plan.workspace) slot.workspace = plan.workspace;
      if (plan.sourceSessionId) slot.sourceSessionId = plan.sourceSessionId;
      slot.runtime_instance_id = runtimeId;
      if (plan.sessionPath !== undefined) slot.sessionPath = plan.sessionPath;
      if (plan.fileIdentity !== undefined) slot.fileIdentity = plan.fileIdentity;
      if (plan.seedFileIdentity !== undefined) slot.persistentFileIdentity ??= plan.seedFileIdentity;
      // Host 自动重开只持久化槽位意图，不占用远程请求的幂等台账。
      if (requestId === undefined) return;
      draft.operations.push({
        ownerId,
        requestId,
        operation: plan.operation,
        params,
        slotId: plan.slotId,
        status: 'intent',
      });
    });
  }

  /** fork、grant 和 ready 之间可发生项目移除、目录替换或停止。 */
  checkStarting(plan: StartPlan, runtimeId: string, identities = this.identities): void {
    const slot = this.requireSlot(plan.slotId);
    if (slot.state !== 'starting' || slot.runtime_instance_id !== runtimeId || slot.session_id !== plan.sessionId ||
        slot.project_id !== plan.project.project_id || slot.workspaceLease) throw new AirError('stale');
    const project = this.checkProject(slot.project_id, identities);
    if (project.cwd !== plan.project.cwd) throw new AirError('stale');
    if (plan.workspace) authorizeWorkspace(project, plan.workspace.cwd, this.sessionsRoot, identities, plan.workspace);
    this.checkEntry(plan.workspace?.cwd ?? project.cwd, plan.workspace, plan.slotId);
    this.assertSessionAvailable(plan.sessionId, plan.slotId);
  }

  persistClaim(slotId: string, runtimeId: string, claim: SessionFile): void {
    this.store.update((draft) => {
      const slot = draft.slots.find((candidate) => candidate.slot_id === slotId);
      if (!slot || slot.runtime_instance_id !== runtimeId || slot.state !== 'starting') {
        throw new AirError('runtime_error');
      }
      slot.sessionPath = claim.path;
      if (claim.identity !== undefined) slot.fileIdentity = claim.identity;
      else delete slot.fileIdentity;
    });
  }

  /** 首次写入通知不提供路径；只从当前授予的原件核对会话和执行目录。 */
  captureCreatedFile(slot: Slot): void {
    if (!slot.sessionPath || slot.fileIdentity) return;
    const file = readWorkspaceSession(slot.sessionPath, this.sessionsRoot);
    const cwd = slot.workspace?.cwd ?? this.requireSlotProject(slot).cwd;
    if (file.sessionId !== slot.session_id || file.cwd !== cwd) throw new AirError('stale');
    this.store.update(draft => {
      const target = draft.slots.find(item => item.slot_id === slot.slot_id)!;
      this.captureSessionIdentity(target, file.sessionPath, 'stale');
      if (target.fileIdentity !== file.fileIdentity) throw new AirError('stale');
    });
  }

  /** 仅在已确认写者的 ready、首次落盘或 clean stop 处采纳文件身份。 */
  captureSessionIdentity(slot: Slot, path: string, code: string): void {
    const file = canonicalizeSessionFile(path, this.sessionsRoot, code);
    if (file.path !== path) throw new AirError(code);
    if (file.identity === undefined || slot.persistentFileIdentity !== undefined) return;
    // 已登记的文件不能被同路径的替换文件覆盖；resume 会重新核对原身份。
    if (slot.fileIdentity !== undefined && slot.fileIdentity !== file.identity) return;
    const persistent = this.identities.read(path, file.identity, 'file', code);
    slot.fileIdentity = file.identity;
    if (persistent !== undefined) slot.persistentFileIdentity = persistent;
  }

  private assertSessionAvailable(id: string, except: string): void {
    for (const other of this.store.state.slots) {
      if (other.slot_id === except) continue;
      const held = LIVE_STATES.has(other.state) || other.state === 'unknown';
      const lease = other.workspaceLease;
      if ((held && other.session_id === id) || (lease && lease.action !== 'remove' && lease.sessionId === id)) {
        throw new AirError('request_conflict');
      }
    }
  }

  occupancy(root: string, except?: string): 'slot_active' | 'slot_unknown' | undefined {
    const { slots, projects } = this.store.state;
    let active = false;
    for (const slot of slots) {
      if (slot.slot_id === except) continue;
      const reserved = slot.workspaceLease && contains(root, slot.workspaceLease.workspace.cwd);
      const held = LIVE_STATES.has(slot.state) || slot.state === 'unknown';
      if (!reserved && !held) continue;
      const cwd = slot.workspace?.cwd ?? projects.find((project) => project.project_id === slot.project_id)?.cwd;
      if (!reserved && cwd && !contains(root, cwd)) continue;
      // 不能把无法确认退出的写者当成可以手动停止的在线实例。
      if (!cwd || slot.state === 'unknown') return 'slot_unknown';
      active = true;
    }
    return active ? 'slot_active' : undefined;
  }

  /** 复核本运行代已经持有的租约；新会话首次落盘前允许只有规范路径。 */
  checkExecutionLease(slot: Slot, batch?: PersistentIdentities): Project {
    if (slot.stopRequested || slot.workspaceLease || !slot.sessionPath) throw new AirError('stale');
    const identities = batch ?? this.createIdentityBatch();
    const project = this.checkProject(slot.project_id, identities);
    if (slot.workspace) {
      const workspace = authorizeWorkspace(project, slot.workspace.cwd, this.sessionsRoot, identities, slot.workspace);
      if (workspace.kind === 'worktree' && this.occupancy(workspace.root, slot.slot_id)) throw new AirError('request_conflict');
    }
    assertNotRemoving(this.store.state, slot.workspace?.cwd ?? project.cwd);
    const file = canonicalizeSessionFile(slot.sessionPath, this.sessionsRoot, 'stale');
    if (file.path !== slot.sessionPath || (slot.fileIdentity && file.identity !== slot.fileIdentity)) throw new AirError('stale');
    this.assertSessionAvailable(slot.session_id, slot.slot_id);
    this.assertPathAvailable(file.path, file.identity, slot.slot_id);
    return project;
  }

  /** 回收不是首次认领文件的机会；在同一个同步批次复核租约、持久身份和 Worker 读到的原件版本。 */
  checkIdleLease(slot: Slot, version: string | null): void {
    const project = this.checkExecutionLease(slot);
    const path = slot.sessionPath!;
    if (version === null) {
      if (slot.fileIdentity || slot.persistentFileIdentity || fileIdentityOf(path, 'stale')) throw new AirError('stale');
      return;
    }
    if (!slot.fileIdentity) throw new AirError('stale');
    this.checkSource(slot, project);
    if (nativeVersion(lstatSync(path, { bigint: true })) !== version) throw new AirError('stale');
  }

  private checkSource(slot: Slot, project: Project): void {
    if (!slot.sessionPath) throw new AirError('stale');
    const file = readWorkspaceSession(slot.sessionPath, this.sessionsRoot);
    if (file.sessionId !== slot.session_id || file.cwd !== (slot.workspace?.cwd ?? project.cwd) ||
        (!slot.persistentFileIdentity && slot.fileIdentity && file.fileIdentity !== slot.fileIdentity)) throw new AirError('stale');
    this.checkSessionIdentity(slot, { path: file.sessionPath, identity: file.fileIdentity });
  }

  /** 每步核验与落盘之间不让出执行权。预留和清理互斥，也对启动、恢复及 unknown 生效。 */
  workspace(slot: Slot, operationId: string, request: WorkspaceRequest): Slot {
    const lease = slot.workspaceLease;
    const save = (next?: WorkspaceLease) => this.store.update((draft) => {
      const current = draft.slots.find((item) => item.slot_id === slot.slot_id)!;
      if (next) current.workspaceLease = next;
      else delete current.workspaceLease;
      return current;
    });
    if (lease && lease.operationId !== operationId) throw new AirError('request_conflict');
    if (request.action === 'release') {
      if (!lease) throw new AirError('stale');
      return save();
    }
    const project = this.requireSlotProject(slot);
    this.checkProjectIdentity(project);
    if (slot.workspace) authorizeWorkspace(project, slot.workspace.cwd, this.sessionsRoot, this.identities, slot.workspace);
    if (request.action === 'remove' || request.action === 'reserve') {
      if (lease) throw new AirError('request_conflict');
      const workspace = authorizeWorkspace(project, request.cwd, this.sessionsRoot, this.identities, undefined, request.action === 'remove');
      this.checkEntry(request.cwd, undefined, slot.slot_id, 'request_conflict');
      if (request.action === 'remove') {
        if (this.occupancy(workspace.root)) throw new AirError('request_conflict');
        return save({ action: 'remove', operationId, workspace });
      }
      this.checkEntry(request.cwd, workspace, slot.slot_id, 'request_conflict');
      this.checkSource(slot, project);
      const { sessionId, sessionDir } = request;
      if (dirname(sessionDir) !== this.sessionsRoot || canonicalizeDirectory(sessionDir, 'stale') !== sessionDir ||
          this.store.state.slots.some((other) => other.session_id === sessionId)) throw new AirError('stale');
      this.assertSessionAvailable(sessionId, slot.slot_id);
      return save({ action: 'reserve', operationId, workspace, sessionId, sessionDir });
    }
    const file = readWorkspaceSession(request.sessionPath, this.sessionsRoot);
    const { sessionId, cwd, sessionPath, fileIdentity, birthtimeNs } = file;
    if (sessionId === slot.session_id || sessionPath === slot.sessionPath || fileIdentity === slot.fileIdentity) throw new AirError('request_conflict');
    this.assertSessionAvailable(sessionId, slot.slot_id);
    this.assertPathAvailable(sessionPath, fileIdentity, slot.slot_id);
    assertNotRemoving(this.store.state, cwd);
    // 正常停止只释放写锁，不能借接管绕过原件及执行目录的身份核对。
    if (request.action === 'open') {
      for (const other of this.store.state.slots) {
        if (other.slot_id === slot.slot_id || (other.sessionPath !== sessionPath && other.session_id !== sessionId)) continue;
        if (other.sessionPath !== sessionPath || other.session_id !== sessionId ||
            (!other.persistentFileIdentity && other.fileIdentity && other.fileIdentity !== fileIdentity)) throw new AirError('stale');
        this.checkSessionIdentity(other, { path: sessionPath, identity: fileIdentity });
        if (other.workspace) authorizeWorkspace(project, cwd, this.sessionsRoot, this.identities, other.workspace);
        else if (this.requireSlotProject(other).cwd !== cwd) throw new AirError('stale');
      }
    }
    const workspace = authorizeWorkspace(project, cwd, this.sessionsRoot, this.identities, lease?.workspace);
    this.checkEntry(cwd, workspace, slot.slot_id, 'request_conflict');
    if (request.action === 'activate') {
      if (lease?.action !== 'open' || sessionId !== request.sessionId || sessionId !== lease.sessionId || cwd !== request.cwd ||
          lease.sessionPath !== sessionPath || lease.fileIdentity !== fileIdentity || lease.birthtimeNs !== birthtimeNs) throw new AirError('stale');
      const persistentFileIdentity = this.identities.read(sessionPath, fileIdentity, 'file', 'stale');
      return this.store.update((draft) => {
        const current = draft.slots.find((item) => item.slot_id === slot.slot_id)!;
        Object.assign(current, { session_id: sessionId, sessionPath, fileIdentity, workspace, persistentFileIdentity });
        delete current.pinnedAt;
        delete current.workspaceLease;
        return current;
      });
    }
    if (request.action === 'verify') {
      if (lease?.action !== 'reserve' || lease.sessionId !== sessionId || lease.sessionDir !== dirname(sessionPath) ||
          file.parent !== slot.sessionPath) throw new AirError('stale');
    } else if (lease) throw new AirError('request_conflict');
    return save({ action: 'open', workspace, operationId, sessionId, sessionPath, fileIdentity, birthtimeNs });
  }

  operationResult(operation: Operation): OperationResult {
    if (operation.status === 'failed') {
      throw new AirError(operation.error ?? 'runtime_error');
    }
    const slot = this.requireSlot(operation.slotId);
    return { operation: operation.operation, slot: slotSummary(slot) };
  }

  private requireSlotProject(slot: Slot): Project {
    const project = this.store.state.projects.find((candidate) => candidate.project_id === slot.project_id);
    if (!project) throw new AirError('project_unavailable');
    return project;
  }

  private checkProjectIdentity(project: Project, identities = this.identities): PersistentIdentity | undefined {
    const code = 'project_unavailable';
    const { path, dev, ino } = readDirectoryIdentity(project.cwd, code);
    if (path !== project.cwd || ino !== project.ino || (project.persistentIdentity === undefined && dev !== project.dev)) {
      throw new AirError(code);
    }
    const persistent = identities.read(path, `${dev}:${ino}`, 'directory', code);
    if (project.persistentIdentity === undefined) return persistent;
    if (!samePersistentIdentity(persistent, project.persistentIdentity)) throw new AirError(code);
    return undefined;
  }

  assertPathAvailable(
    sessionPath: string,
    identity: string | undefined,
    exceptSlotId: string,
  ): void {
    for (const other of this.store.state.slots) {
      if (other.slot_id === exceptSlotId) continue;
      const lease = other.workspaceLease;
      if (lease?.action === 'open' && (lease.sessionPath === sessionPath || lease.fileIdentity === identity)) throw new AirError('request_conflict');
      // 只有仍可能持有写者的状态才构成路径/别名占用；failed/stopped 不再阻塞。
      if (!LIVE_STATES.has(other.state) && other.state !== 'unknown') continue;
      if (other.sessionPath === sessionPath) throw new AirError('request_conflict');
      if (identity !== undefined && (other.fileIdentity === identity ||
        (other.sessionPath && fileIdentityOf(other.sessionPath, 'slot_unknown') === identity))) {
        throw new AirError('request_conflict');
      }
    }
  }

  assertOwner(ownerId: string): void {
    if (!this.isOwnerAllowed(ownerId)) throw new AirError('unauthorized');
  }

  isOwnerAllowed(ownerId: string): boolean {
    return this.store.state.owners.some((owner) => owner.publicKey === ownerId);
  }

  findOperation(ownerId: string, requestId: string): Operation | undefined {
    const entry = this.store.state.operations.find(
      (candidate) => candidate.ownerId === ownerId && candidate.requestId === requestId,
    );
    if (entry && !('slotId' in entry)) throw new AirError('request_conflict');
    return entry;
  }

  requireSlot(slotId: string): Slot {
    const slot = this.store.state.slots.find((candidate) => candidate.slot_id === slotId);
    if (!slot) throw new AirError('not_found');
    return slot;
  }
}
