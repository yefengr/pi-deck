import { randomUUID } from 'node:crypto';
import { lstatSync, type BigIntStats } from 'node:fs';
import type { ControlRequest, OperationResult, SlotSummary } from '@pi-deck/protocol/control';
import { PersistentIdentities, samePersistentIdentity } from './filesystem-identity.js';
import type { PersistentIdentity } from './store-types.js';
import { DeckError, type Operation, type Project, type Slot, type Store } from './store.js';
import { canonicalizeSessionFile, fileIdentityOf, readDirectoryIdentity, type SessionFile } from './supervisor-paths.js';

export const LIVE_STATES: ReadonlySet<Slot['state']> = new Set(['starting', 'ready', 'running', 'stopping']);

/** 落盘状态只接受小写 UUID 形式的公开会话 ID。 */
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function slotSummary(slot: Slot): SlotSummary {
  const { slot_id, project_id, session_id, state, runtime_instance_id } = slot;
  return {
    slot_id, project_id, session_id, state,
    ...(runtime_instance_id !== undefined && LIVE_STATES.has(state) ? { runtime_instance_id } : {}),
  };
}

export type StartRequest = Extract<ControlRequest, { type: 'start_slot' | 'resume_slot' }>;

export type StartPlan = {
  operation: 'start_slot' | 'resume_slot';
  slotId: string;
  sessionId: string;
  project: Project;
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
};

/** 槽位、启动意图与写锁的持久状态。 */
export class SlotJournal {
  constructor(
    private readonly store: Store,
    private readonly sessionsRoot: string,
    private readonly identities = new PersistentIdentities(),
  ) {}

  prepareStart(projectId: string): StartPlan {
    const project = this.store.state.projects.find((candidate) => candidate.project_id === projectId);
    if (!project) throw new DeckError('not_found');
    const seedProjectIdentity = this.checkProjectIdentity(project);
    return {
      operation: 'start_slot',
      slotId: randomUUID(),
      sessionId: randomUUID(),
      project,
      ...(seedProjectIdentity !== undefined ? { seedProjectIdentity } : {}),
    };
  }

  prepareResume(request: Pick<Extract<StartRequest, { type: 'resume_slot' }>, 'slot_id' | 'session_id'>): StartPlan {
    const slot = this.requireSlot(request.slot_id);
    if (slot.state === 'unknown') throw new DeckError('slot_unknown');
    if (LIVE_STATES.has(slot.state)) throw new DeckError('slot_active');
    if (request.session_id !== slot.session_id) throw new DeckError('stale');
    if (!slot.sessionPath) throw new DeckError('slot_unknown');
    const project = this.requireSlotProject(slot);
    const seedProjectIdentity = this.checkProjectIdentity(project);
    const file = canonicalizeSessionFile(slot.sessionPath, this.sessionsRoot, 'stale');
    if (file.path !== slot.sessionPath) throw new DeckError('stale');
    if (slot.persistentFileIdentity === undefined && slot.fileIdentity !== undefined && slot.fileIdentity !== file.identity) {
      throw new DeckError('stale');
    }
    this.assertPathAvailable(file.path, file.identity, slot.slot_id);
    const seedFileIdentity = this.checkSessionIdentity(slot, file);
    return {
      operation: 'resume_slot',
      slotId: slot.slot_id,
      sessionId: slot.session_id,
      project,
      ...(seedProjectIdentity !== undefined ? { seedProjectIdentity } : {}),
      // 没有写过消息的原生会话没有文件；仍用已登记 ID，让 SDK 重新分配原生路径。
      ...(file.identity !== undefined ? { sessionPath: file.path, fileIdentity: file.identity } : {}),
      ...(seedFileIdentity !== undefined ? { seedFileIdentity } : {}),
    };
  }

  prepareNameReadPlans(slots: readonly Slot[], canRead: (slot: Slot) => boolean): Map<Slot, SlotNameReadPlan> {
    const plans = new Map<Slot, SlotNameReadPlan>();
    // 只在同步预检阶段复用成功的查卷结果，异步扫描不持有卷缓存。
    const reader = new SlotJournal(this.store, this.sessionsRoot, this.identities.withVolumeCache());
    for (const slot of slots) {
      if (!slot.sessionPath || slot.state === 'unknown' || LIVE_STATES.has(slot.state) || !canRead(slot)) continue;
      try {
        const plan = reader.prepareResume(slot);
        if (!plan.sessionPath || !plan.fileIdentity) continue;
        const file = lstatSync(plan.sessionPath, { bigint: true });
        const directory = lstatSync(plan.project.cwd, { bigint: true });
        const fileBirthtime = (slot.persistentFileIdentity ?? plan.seedFileIdentity)?.birthtimeNs;
        const projectBirthtime = (plan.project.persistentIdentity ?? plan.seedProjectIdentity)?.birthtimeNs;
        if (!file.isFile() || `${file.dev}:${file.ino}` !== plan.fileIdentity ||
            (fileBirthtime !== undefined && String(file.birthtimeNs) !== fileBirthtime) ||
            !directory.isDirectory() || String(directory.ino) !== plan.project.ino ||
            (projectBirthtime === undefined ? String(directory.dev) !== plan.project.dev : String(directory.birthtimeNs) !== projectBirthtime)) continue;
        plans.set(slot, { sessionId: plan.sessionId, path: plan.sessionPath, fileIdentity: plan.fileIdentity,
          fileBirthtimeNs: file.birthtimeNs, cwd: plan.project.cwd, directory });
      } catch { /* 单个槽位未能证明只读资格，照常返回其公开状态。 */ }
    }
    return plans;
  }

  private checkSessionIdentity(slot: Slot, file: SessionFile): PersistentIdentity | undefined {
    if (file.identity === undefined) {
      if (slot.persistentFileIdentity !== undefined) throw new DeckError('stale');
      return undefined;
    }
    // 旧槽可能只有路径；保留租约检查，但没有旧原始身份就不能在 intent 补持久身份。
    if (slot.persistentFileIdentity === undefined && slot.fileIdentity === undefined) return undefined;
    const persistent = this.identities.read(file.path, file.identity, 'file', 'stale');
    if (slot.persistentFileIdentity === undefined) return persistent;
    if (!samePersistentIdentity(persistent, slot.persistentFileIdentity)) throw new DeckError('stale');
    return undefined;
  }

  persistIntent(
    ownerId: string,
    requestId: string,
    params: string,
    plan: StartPlan,
    runtimeId: string,
  ): void {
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
      slot.runtime_instance_id = runtimeId;
      if (plan.sessionPath !== undefined) slot.sessionPath = plan.sessionPath;
      if (plan.fileIdentity !== undefined) slot.fileIdentity = plan.fileIdentity;
      if (plan.seedFileIdentity !== undefined) slot.persistentFileIdentity ??= plan.seedFileIdentity;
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

  persistClaim(slotId: string, runtimeId: string, claim: SessionFile): void {
    this.store.update((draft) => {
      const slot = draft.slots.find((candidate) => candidate.slot_id === slotId);
      if (!slot || slot.runtime_instance_id !== runtimeId || slot.state !== 'starting') {
        throw new DeckError('runtime_error');
      }
      slot.sessionPath = claim.path;
      if (claim.identity !== undefined) slot.fileIdentity = claim.identity;
      else delete slot.fileIdentity;
    });
  }

  /** 仅在已确认写者的 ready 或 clean stop 处采纳首次看到的文件身份。 */
  captureSessionIdentity(slot: Slot, path: string, code: string): void {
    const file = canonicalizeSessionFile(path, this.sessionsRoot, code);
    if (file.path !== path) throw new DeckError(code);
    if (file.identity === undefined || slot.persistentFileIdentity !== undefined) return;
    // 已登记的文件不能被同路径的替换文件覆盖；resume 会重新核对原身份。
    if (slot.fileIdentity !== undefined && slot.fileIdentity !== file.identity) return;
    const persistent = this.identities.read(path, file.identity, 'file', code);
    slot.fileIdentity = file.identity;
    if (persistent !== undefined) slot.persistentFileIdentity = persistent;
  }

  /**
   * 会话换代：Worker 已在同 runtime 内销毁旧 SDK 会话，这里只把槽位的公开 ID
   * 与新的原生会话路径一次性落盘；旧会话不可恢复，因此不保留旧身份也不回滚。
   */
  replaceSession(
    slotId: string,
    runtimeId: string,
    previousSessionId: string,
    sessionId: string,
    proposedPath: string,
  ): Slot {
    const slot = this.requireSlot(slotId);
    if (slot.runtime_instance_id !== runtimeId || slot.session_id !== previousSessionId) {
      throw new DeckError('stale');
    }
    if (slot.state !== 'ready' && slot.state !== 'running') throw new DeckError('slot_unknown');
    if (sessionId === previousSessionId) throw new DeckError('request_conflict');
    if (!SESSION_ID_PATTERN.test(sessionId)) throw new DeckError('runtime_error');
    const file = canonicalizeSessionFile(proposedPath, this.sessionsRoot, 'runtime_error');
    // 新原生会话必须尚未落盘：已有文件说明计划被复用或指向已登记的会话。
    if (file.identity !== undefined) throw new DeckError('request_conflict');
    if (this.store.state.slots.some((other) => other.session_id === sessionId)) {
      throw new DeckError('request_conflict');
    }
    // 任何已登记槽位路径（含本槽位旧路径）都视为占用，不允许被新会话接管。
    if (this.store.state.slots.some((other) => other.sessionPath === file.path)) {
      throw new DeckError('request_conflict');
    }
    this.assertPathAvailable(file.path, file.identity, slotId);
    return this.store.update((draft) => {
      const target = draft.slots.find((candidate) => candidate.slot_id === slotId);
      if (!target || target.runtime_instance_id !== runtimeId || target.session_id !== previousSessionId) {
        throw new DeckError('stale');
      }
      target.session_id = sessionId;
      target.sessionPath = file.path;
      delete target.fileIdentity;
      delete target.persistentFileIdentity;
      return { ...target };
    });
  }

  operationResult(operation: Operation): OperationResult {
    if (operation.status === 'failed') {
      throw new DeckError(operation.error ?? 'runtime_error');
    }
    const slot = this.requireSlot(operation.slotId);
    return { operation: operation.operation, slot: slotSummary(slot) };
  }

  private requireSlotProject(slot: Slot): Project {
    const project = this.store.state.projects.find((candidate) => candidate.project_id === slot.project_id);
    if (!project) throw new DeckError('project_unavailable');
    return project;
  }

  private checkProjectIdentity(project: Project): PersistentIdentity | undefined {
    const code = 'project_unavailable';
    const { path, dev, ino } = readDirectoryIdentity(project.cwd, code);
    if (path !== project.cwd || ino !== project.ino || (project.persistentIdentity === undefined && dev !== project.dev)) {
      throw new DeckError(code);
    }
    const persistent = this.identities.read(path, `${dev}:${ino}`, 'directory', code);
    if (project.persistentIdentity === undefined) return persistent;
    if (!samePersistentIdentity(persistent, project.persistentIdentity)) throw new DeckError(code);
    return undefined;
  }

  assertPathAvailable(
    sessionPath: string,
    identity: string | undefined,
    exceptSlotId: string,
  ): void {
    for (const other of this.store.state.slots) {
      if (other.slot_id === exceptSlotId) continue;
      // 只有仍可能持有写者的状态才构成路径/别名占用；failed/stopped 不再阻塞。
      if (!LIVE_STATES.has(other.state) && other.state !== 'unknown') continue;
      if (other.sessionPath === sessionPath) throw new DeckError('request_conflict');
      if (identity !== undefined && (other.fileIdentity === identity ||
        (other.sessionPath && fileIdentityOf(other.sessionPath, 'slot_unknown') === identity))) {
        throw new DeckError('request_conflict');
      }
    }
  }

  assertOwner(ownerId: string): void {
    if (!this.isOwnerAllowed(ownerId)) throw new DeckError('unauthorized');
  }

  isOwnerAllowed(ownerId: string): boolean {
    return this.store.state.owners.some((owner) => owner.publicKey === ownerId);
  }

  findOperation(ownerId: string, requestId: string): Operation | undefined {
    return this.store.state.operations.find(
      (candidate) => candidate.ownerId === ownerId && candidate.requestId === requestId,
    );
  }

  requireSlot(slotId: string): Slot {
    const slot = this.store.state.slots.find((candidate) => candidate.slot_id === slotId);
    if (!slot) throw new DeckError('not_found');
    return slot;
  }
}
