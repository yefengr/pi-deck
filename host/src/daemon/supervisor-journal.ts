import { randomUUID } from 'node:crypto';
import type { ControlRequest, OperationResult, SlotSummary } from '@pi-deck/protocol/control';
import { DeckError, type Operation, type Project, type Slot, type Store } from './store.js';
import { canonicalizeSessionFile, fileIdentityOf, readDirectoryIdentity, type SessionFile } from './supervisor-paths.js';

export const LIVE_STATES: ReadonlySet<Slot['state']> = new Set(['starting', 'ready', 'running', 'stopping']);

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
