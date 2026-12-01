import { randomUUID } from 'node:crypto';
import type { ControlRequest, OperationResult, SlotSummary } from '@pi-deck/protocol/control';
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
  /** 恢复操作在 fork 前已校验的 canonical 会话路径。 */
  sessionPath?: string;
  fileIdentity?: string;
};

/** 槽位、启动意图与写锁的持久状态。 */
export class SlotJournal {
  constructor(private readonly store: Store, private readonly sessionsRoot: string) {}

  prepareStart(projectId: string): StartPlan {
    const project = this.store.state.projects.find((candidate) => candidate.project_id === projectId);
    if (!project) throw new DeckError('not_found');
    this.assertProjectAvailable(project);
    return {
      operation: 'start_slot',
      slotId: randomUUID(),
      sessionId: randomUUID(),
      project,
    };
  }

  prepareResume(request: Extract<StartRequest, { type: 'resume_slot' }>): StartPlan {
    const slot = this.requireSlot(request.slot_id);
    if (slot.state === 'unknown') throw new DeckError('slot_unknown');
    if (LIVE_STATES.has(slot.state)) throw new DeckError('slot_active');
    if (request.session_id !== slot.session_id) throw new DeckError('stale');
    if (!slot.sessionPath) throw new DeckError('slot_unknown');
    const project = this.store.state.projects.find(
      (candidate) => candidate.project_id === slot.project_id,
    );
    if (!project) throw new DeckError('project_unavailable');
    this.assertProjectAvailable(project);
    const file = canonicalizeSessionFile(slot.sessionPath, this.sessionsRoot, 'stale');
    if (file.path !== slot.sessionPath) throw new DeckError('stale');
    if (slot.fileIdentity !== undefined && slot.fileIdentity !== file.identity) {
      throw new DeckError('stale');
    }
    this.assertPathAvailable(file.path, file.identity, slot.slot_id);
    return {
      operation: 'resume_slot',
      slotId: slot.slot_id,
      sessionId: slot.session_id,
      project,
      // 没有写过消息的原生会话没有文件；仍用已登记 ID，让 SDK 重新分配原生路径。
      ...(file.identity !== undefined ? { sessionPath: file.path, fileIdentity: file.identity } : {}),
    };
  }

  persistIntent(
    ownerId: string,
    requestId: string,
    params: string,
    plan: StartPlan,
    runtimeId: string,
  ): void {
    this.store.update((draft) => {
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

  private assertProjectAvailable(project: Project): void {
    const identity = readDirectoryIdentity(project.cwd, 'project_unavailable');
    if (identity.path !== project.cwd || identity.dev !== project.dev || identity.ino !== project.ino) {
      throw new DeckError('project_unavailable');
    }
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
