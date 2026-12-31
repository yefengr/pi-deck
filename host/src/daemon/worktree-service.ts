import { createHash } from 'node:crypto';
import {
  controlErrorCodeSchema, worktreeSummarySchema, type ControlRequest, type WorktreeRemoval, type WorktreeSummary,
} from '@pi-air/protocol/control';
import { WORKTREE_OPERATION_TIMEOUT_MS, WORKTREE_REMOVE_TIMEOUT_MS } from '../lifecycle-timeouts.js';
import { PersistentIdentities } from './filesystem-identity.js';
import { AirError, type Project, type Slot, type Store } from './store.js';
import type { Workspace, WorktreeOperation } from './store-types.js';
import { type SlotJournal } from './supervisor-journal.js';
import { deferred, type Deferred } from './supervisor-process.js';
import { authorizeWorkspace, contains, workspaceSummary } from './workspace.js';
import { WorktreeGit, worktreeGone, type GitTree } from './worktree-git.js';
import { WorktreeHandoff, type Occupant } from './worktree-handoff.js';
import { WorktreeTransfer } from './worktree-transfer.js';
import { pendingTransfers } from './worktree-transfer-journal.js';

export type WorktreeWrite = Extract<ControlRequest, { type: 'create_worktree' | 'remove_worktree' }>;
/** 受管入口只由 Supervisor 用当前轮上下文构造；Control 仅能提供认证后的公钥。 */
export type ManagedWorktreeActor = { ownerId: string; signal: AbortSignal; check(projectId: string, batch?: PersistentIdentities): Project };
type Actor = string | ManagedWorktreeActor;
type Cleanup = { slot: Slot; stop: () => Promise<void> };

/** Git 的实际状态来自共享包；这里仅维护 Host 的授权、实例占用和会话关联。 */
export class WorktreeService {
  private readonly pending = new Map<AbortController, Actor>();
  private readonly git: WorktreeGit;

  constructor(
    private readonly store: Store, private readonly journal: SlotJournal, private readonly sessionsRoot: string,
    agentDir: string, private readonly env: NodeJS.ProcessEnv, private readonly identities = new PersistentIdentities(),
    readonly handoff = new WorktreeHandoff(store, journal, () => undefined),
  ) { this.git = new WorktreeGit(agentDir, env); }

  cancel(owner?: string) {
    for (const [controller, actor] of this.pending) if (!owner || actor === owner) controller.abort();
  }

  private guard(projectId: string, actor: Actor, signal?: AbortSignal, batch?: PersistentIdentities): Project {
    if (signal?.aborted) throw new AirError('stale');
    if (typeof actor !== 'string') return actor.check(projectId, batch);
    this.journal.assertOwner(actor);
    return this.journal.checkProject(projectId, batch);
  }

  private authorize(project: Project, tree: GitTree, identities = this.identities): Workspace {
    const workspace = authorizeWorkspace(project, tree.root, this.sessionsRoot, identities, undefined, true);
    if (workspace.worktreeId !== tree.id || tree.unavailable) throw new AirError('worktree_unavailable');
    return workspace;
  }

  private authorizeTarget(actor: Actor, projectId: string, tree: GitTree, signal?: AbortSignal): Workspace {
    const batch = this.journal.createIdentityBatch(this.identities);
    return this.authorize(this.guard(projectId, actor, signal, batch), tree, batch);
  }

  async target(actor: Actor, projectId: string, id: string, signal?: AbortSignal) {
    const project = this.guard(projectId, actor, signal);
    const { trees } = await this.git.list(project);
    const tree = trees.find((item) => item.id === id);
    if (!tree) throw new AirError('worktree_unavailable');
    const workspace = this.authorizeTarget(actor, projectId, tree, signal);
    return { tree, workspace };
  }

  /** 预览只返回已核验的树摘要，不探测卷或派生执行租约。 */
  async previewTarget(actor: ManagedWorktreeActor, projectId: string, id: string): Promise<Pick<GitTree, 'branch'>> {
    const project = this.guard(projectId, actor, actor.signal);
    const tree = await this.git.previewTarget(project, id, actor.signal);
    this.guard(projectId, actor, actor.signal);
    return tree;
  }

  checkTarget(projectId: string, workspace: Workspace): void {
    authorizeWorkspace(this.journal.checkProject(projectId), workspace.cwd, this.sessionsRoot, this.identities, workspace, true);
  }

  private summary(tree: GitTree): WorktreeSummary {
    const occupancy = this.journal.occupancy(tree.root);
    const busy = occupancy === 'slot_active' || this.journal.removing.has(tree.root);
    const session_count = this.store.state.slots.filter(({ workspace }) => workspace?.worktreeId === tree.id).length;
    return worktreeSummarySchema.parse({
      worktree_id: tree.id, name: tree.name, head: tree.head, branch: tree.branch, locked: tree.locked, session_count,
      status: tree.unavailable || occupancy === 'slot_unknown' ? 'unavailable' : busy ? 'busy' : tree.dirty ? 'dirty' : 'idle',
    });
  }

  async list(actor: Actor, projectId: string) {
    const project = this.guard(projectId, actor);
    const controller = new AbortController();
    this.pending.set(controller, actor);
    try {
      const { trees, hook } = await this.git.list(project);
      this.guard(projectId, actor, controller.signal);
      this.refresh(this.store.state.slots.filter((slot) => slot.project_id === projectId));
      const transfers = typeof actor === 'string' ? [] : pendingTransfers(this.store, project, trees);
      return { items: trees.map((tree) => this.summary(tree)), ...(hook ? { setup_hook_blob_id: hook } : {}),
        ...(transfers.length ? { pending_transfers: transfers } : {}) };
    } catch (error) {
      if (typeof actor === 'string') throw error;
      this.guard(projectId, actor, controller.signal);
      const transfers = pendingTransfers(this.store, project, []);
      if (!transfers.length) throw error;
      return { items: [], listing_error: '工作树列表不可用，仅展示待核对的移交批次', pending_transfers: transfers };
    } finally { this.pending.delete(controller); }
  }

  /** 列表缺项不是移除证明；只对已登记但身份失配的目标做 Git 复核。 */
  refresh(slots: readonly Slot[]) {
    const changes = new Map<string, Workspace>();
    for (const { slot_id, workspace, project_id } of slots) {
      if (workspace?.kind !== 'worktree' || workspace.removed || this.journal.removing.has(workspace.root)) continue;
      try {
        const available = workspaceSummary(workspace).available;
        if (available && workspace.worktreeId) continue;
        const project = this.journal.checkProject(project_id);
        if (available) {
          changes.set(slot_id, authorizeWorkspace(project, workspace.cwd, this.sessionsRoot, this.identities, workspace));
        } else if (worktreeGone(project, workspace)) changes.set(slot_id, { ...workspace, removed: true });
      } catch { /* 卷或 Git 暂不可达时保留登记，不能把历史永久标成移除。 */ }
    }
    if (changes.size) this.store.update(({ slots }) => {
      for (const slot of slots) {
        const update = changes.get(slot.slot_id);
        if (update) slot.workspace = update;
      }
    });
  }

  busy(slot: Slot): boolean {
    const workspace = slot.workspace;
    return workspace?.kind === 'worktree' && !workspace.removed &&
      (this.journal.removing.has(workspace.root) || !!this.journal.occupancy(workspace.root, slot.slot_id));
  }

  // 自清理时端点会在停止之初撤下；由端点变化触发的槽位查询应看到 Host 结算后的状态。
  pendingCleanup(root: string) { return this.journal.removing.get(root); }

  transfer(actor: ManagedWorktreeActor, slot: Slot, request: string, paths: string[]) {
    const { project_id, workspace } = slot;
    if (workspace && workspace.kind !== 'main') throw new AirError('worktree_unsafe');
    return new WorktreeTransfer(paths, this.store.root, request, this.env, actor.signal, target => {
      const batch = this.journal.createIdentityBatch(this.identities) ?? this.identities;
      const project = this.guard(project_id, actor, actor.signal, batch);
      const main = authorizeWorkspace(project, project.cwd, this.sessionsRoot, batch, workspace);
      if (target) authorizeWorkspace(project, target.cwd, this.sessionsRoot, batch, target, true);
      return { main, project };
    });
  }

  async install(actor: ManagedWorktreeActor, projectId: string, summary: WorktreeSummary, transfer: WorktreeTransfer) {
    // handoff 保护启动和删除；removing 同时阻止原生会话切换。释放后才走正常的派生启动锁。
    await this.handoff.run(summary.worktree_id, async occupant => {
      if (occupant) throw new AirError('slot_active');
      const { tree, workspace } = await this.target(actor, projectId, summary.worktree_id, actor.signal);
      if (tree.branch !== summary.branch || tree.head !== summary.head || tree.locked) throw new AirError('worktree_conflict');
      if (this.journal.removing.has(tree.root) || this.journal.occupancy(tree.root)) throw new AirError('slot_active');
      this.journal.removing.set(tree.root, null);
      try { await transfer.install(tree, workspace); }
      finally { this.journal.removing.delete(tree.root); }
    });
  }

  // 同一 Owner 的原请求只能观察第一次执行的结果。若中途掉电留下意图，则只允许刷新核对。
  async write(actor: Actor, request: WorktreeWrite, abort?: AbortSignal, self?: Cleanup,
    transfer?: WorktreeTransfer): Promise<WorktreeRemoval | WorktreeSummary> {
    const owner = typeof actor === 'string' ? actor : actor.ownerId;
    const { type, request_id: requestId, project_id: projectId, channel_id: _channel, ...body } = request;
    const controller = new AbortController();
    const timeout = type === 'remove_worktree' ? WORKTREE_REMOVE_TIMEOUT_MS : WORKTREE_OPERATION_TIMEOUT_MS;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout), ...(abort ? [abort] : [])]);
    const project = this.guard(projectId, actor, signal);
    const params = createHash('sha256').update(JSON.stringify([projectId, body, ...(transfer ? [transfer.paths] : [])])).digest('hex');
    const matches = (item: { ownerId: string; requestId: string }) => item.ownerId === owner && item.requestId === requestId;
    const previous = this.store.state.operations.find(matches);
    if (previous) {
      if (previous.operation !== type || previous.params !== params || 'slotId' in previous) throw new AirError('request_conflict');
      if (transfer) throw new AirError('request_conflict');
      if (!previous.result) throw new AirError(previous.error ?? 'request_conflict');
      return previous.result;
    }
    const operation: WorktreeOperation = { ownerId: owner, requestId, operation: type, params };
    this.store.update((draft) => draft.operations.push(operation));
    this.pending.set(controller, actor);
    try {
      if (request.type === 'create_worktree') {
        if (transfer) {
          if (typeof actor === 'string' || request.worktree.mode !== 'new-branch' || request.worktree.base_ref !== 'HEAD') {
            throw new AirError('worktree_unsafe');
          }
          await transfer.prepare();
          this.guard(projectId, actor, signal);
        }
        const tree = await this.git.create(project, request.worktree, signal);
        this.authorizeTarget(actor, projectId, tree, signal);
        operation.result = this.summary(tree);
      } else operation.result = await this.handoff.run(request.worktree_id,
        occupant => this.remove(actor, request, signal, self, occupant), self?.slot.slot_id);
      return operation.result;
    } catch (error) {
      const parsed = controlErrorCodeSchema.safeParse(error instanceof AirError ? error.code : null);
      operation.error = parsed.success ? parsed.data : 'runtime_error';
      throw new AirError(operation.error);
    } finally {
      this.pending.delete(controller);
      this.store.update((draft) => {
        const entry = draft.operations.find(matches);
        if (entry) Object.assign(entry, operation);
      });
    }
  }

  private async remove(actor: Actor, request: Extract<WorktreeWrite, { type: 'remove_worktree' }>, signal: AbortSignal,
    self?: Cleanup, occupant?: Occupant): Promise<WorktreeRemoval> {
    const { worktree_id, project_id, delete_branch: deleteBranch = false } = request;
    const { tree, workspace } = await this.target(actor, project_id, worktree_id, signal);
    const project = this.guard(project_id, actor, signal);
    if (!request.confirmed || tree.head !== request.head || tree.branch !== request.branch || contains(tree.root, project.cwd)) {
      throw new AirError('worktree_conflict');
    }
    if (tree.locked) throw new AirError('worktree_locked');
    if (tree.dirty) throw new AirError('worktree_dirty');
    this.refresh(this.store.state.slots.filter((slot) => slot.workspace?.root === tree.root));
    if (occupant?.slot.state === 'unknown') throw new AirError('slot_unknown');
    const occupied = this.journal.occupancy(tree.root, self?.slot.slot_id ?? occupant?.slot.slot_id);
    if (occupied) throw new AirError(occupied);
    if (this.journal.removing.has(tree.root)) throw new AirError('slot_active');
    this.journal.removing.set(tree.root, null);
    let stopping: Deferred<void> | undefined;
    try {
      const expected = await this.git.inspect(project, tree, deleteBranch);
      const authorized = () => { this.authorize(this.guard(project_id, actor, signal), tree); };
      authorized();
      if (occupant) {
        stopping = deferred<void>();
        this.journal.removing.set(tree.root, stopping.promise);
        await occupant.release(project_id, workspace, authorized);
        authorized();
        // 退出钩子也可能修改工作区；删除仍受原确认的 HEAD、分支以及完整 Git 检查约束。
        await this.git.inspect(project, tree, deleteBranch);
        authorized();
      } else if (self) {
        if (typeof actor === 'string') throw new AirError('unauthorized');
        const slot = this.journal.requireSlot(self.slot.slot_id);
        if (slot.workspaceLease || slot.workspace?.worktreeId !== tree.id || slot.session_id !== self.slot.session_id ||
            slot.runtime_instance_id !== self.slot.runtime_instance_id || !slot.runtime_instance_id) throw new AirError('stale');
        stopping = deferred<void>();
        this.journal.removing.set(tree.root, stopping.promise);
        await self.stop();
        // 自清理由 Host 在停机前接管；之后只能完成这次已确认的删除，仍复核项目、目标和占用。
        if (signal.aborted) throw new AirError('stale');
        this.authorize(this.journal.checkProject(project_id), tree);
      }
      const remaining = this.journal.occupancy(tree.root);
      if (remaining) throw new AirError(remaining);
      const branch_status = await this.git.remove(project, tree, expected, deleteBranch, signal);
      this.store.update(({ slots }) => {
        for (const slot of slots) {
          if (slot.workspace?.worktreeId !== tree.id) continue;
          slot.workspace.removed = true;
          slot.workspace.branchStatus = branch_status;
          delete slot.workspace.cleanupError;
        }
      });
      return { worktree_id, branch_status };
    } catch (error) {
      if (self && stopping) this.store.update(({ slots }) => {
        const slot = slots.find((item) => item.slot_id === self.slot.slot_id && item.session_id === self.slot.session_id);
        if (slot?.workspace?.worktreeId === tree.id) slot.workspace.cleanupError = true;
      });
      throw error;
    } finally {
      this.journal.removing.delete(tree.root);
      stopping?.resolve();
    }
  }
}
