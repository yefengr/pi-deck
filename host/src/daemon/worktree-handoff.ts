import { DeckError, type Slot, type Store } from './store.js';
import type { Workspace } from './store-types.js';
import { LIVE_STATES, type SlotJournal } from './supervisor-journal.js';
import type { WorkerIdle } from './worker-idle.js';

export type Occupant = {
  slot: Slot;
  release(projectId: string, workspace: Workspace, authorized: () => void): Promise<void>;
};

/** 从请求开始钉住唯一旧写者和它本次空闲期。争用者立即返回占用，不排队接力关闭刚启动的新实例。 */
export class WorktreeHandoff {
  private readonly pending = new Set<string>();

  constructor(private readonly store: Store, private readonly journal: SlotJournal,
    private readonly idle: (slot: Slot) => WorkerIdle | undefined) {}

  async run<T>(treeId: string | undefined, operation: (occupant?: Occupant) => Promise<T>, except?: string): Promise<T> {
    if (!treeId) return operation();
    if (this.pending.has(treeId)) throw new DeckError('slot_active');
    this.pending.add(treeId);
    try {
      const slot = this.store.state.slots.find(item => item.slot_id !== except && item.workspace?.worktreeId === treeId &&
        (item.state === 'unknown' || LIVE_STATES.has(item.state) || item.workspaceLease));
      if (!slot) return await operation();
      const idle = this.idle(slot);
      const token = idle?.token;
      return await operation({ slot, release: async (projectId, workspace, authorized) => {
        const guard = () => {
          const current = this.journal.requireSlot(slot.slot_id);
          if (slot.state === 'unknown' || current.state === 'unknown') throw new DeckError('slot_unknown');
          if (workspace.kind !== 'worktree' || workspace.worktreeId !== treeId || current.workspace?.root !== workspace.root ||
              current.workspace.worktreeId !== treeId || current.project_id !== projectId || current.session_id !== slot.session_id ||
              current.runtime_instance_id !== slot.runtime_instance_id || current.state !== 'ready' || current.workspaceLease ||
              slot.state !== 'ready' || slot.workspaceLease || !token || idle?.token !== token || this.idle(current) !== idle) {
            throw new DeckError('slot_active');
          }
          const other = this.journal.occupancy(workspace.root, slot.slot_id);
          if (other) throw new DeckError(other);
        };
        guard();
        if (!await idle?.acquire(() => { guard(); authorized(); })) throw new DeckError('slot_active');
        const stopped = this.journal.requireSlot(slot.slot_id);
        if (stopped.state !== 'stopped' || stopped.runtime_instance_id || stopped.workspaceLease || !stopped.stopRequested ||
            stopped.session_id !== slot.session_id) throw new DeckError('slot_unknown');
        const occupied = this.journal.occupancy(workspace.root);
        if (occupied) throw new DeckError(occupied);
      } });
    } finally { this.pending.delete(treeId); }
  }
}
