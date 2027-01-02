import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import type { ControlRequest } from '@pi-air/protocol/control';
import type { ToolRef } from '@pi-air/protocol/session';
import type { FileScope } from '../worker/files/reader.js';
import type { TimelineRuntime } from '../worker/timeline/runtime.js';
import type { DetailResult } from '../worker/timeline/tool_detail_source.js';
import type { ControlContext } from './control.js';
import { fileAccess } from './file-access.js';
import { authorizeActiveBranch, authorizeFileBranch, authorizeHistory, type HistoryAuthorization } from './history-authorization.js';
import { AirError, type Slot } from './store-types.js';
import { LIVE_STATES } from './supervisor-journal.js';
import { deferred } from './supervisor-process.js';
import { withHistoryBranch } from './worktree-history.js';

export type ResourceRequest = Extract<ControlRequest, { type: 'session_resource' }>;
type Tool = { groupId: string; ref: ToolRef };
type Snapshot = { leafId: string | null; detail?: DetailResult };
type Projection<T> = { authorization: HistoryAuthorization; leaf: string | null; value: T };
const stale = () => new AirError('stale');
const TRANSITION_WAIT_MS = 50;
const MAX_TRANSITION_MS = 10_000;
const MAX_PROJECTION_ATTEMPTS = 3;
const MAX_BRANCH_READS = 2;
let reading = 0;
const waiting = new Set<() => void>();

/** 先占用文件/详情的进程租约，再排队读取原生树；只有两棵大 JSONL 同时驻留，关闭订阅立即退出等待。 */
async function acquireRead(signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw stale();
  if (reading < MAX_BRANCH_READS) { reading++; return; }
  const ready = deferred<void>();
  waiting.add(ready.resolve);
  const detach = addAbortListener(signal, () => { if (waiting.delete(ready.resolve)) ready.reject(stale()); });
  try { await ready.promise; } finally { detach[Symbol.dispose](); }
}

function releaseRead(): void {
  const next = waiting.values().next().value;
  if (!next) { reading--; return; }
  waiting.delete(next);
  next();
}

export function resourceScope(ctx: ControlContext, owner: string, request: ResourceRequest, signal: AbortSignal): FileScope {
  const { session_id, channel_id, frame } = request;
  if (frame.channel_id !== channel_id || frame.session_id !== session_id || frame.id === request.request_id) throw stale();
  return captureScope(ctx, owner, request, signal, frame.type.startsWith('file_'));
}

export function captureScope(ctx: ControlContext, owner: string,
  { slot_id, session_id, channel_id }: Pick<ResourceRequest, 'slot_id' | 'session_id' | 'channel_id'>,
  signal: AbortSignal, file: boolean): FileScope {
  const { deviceId, aclRevision, slots } = ctx.store.state;
  const slot = slots.find(item => item.slot_id === slot_id);
  if (!slot) throw new AirError('not_found');
  const scope = { ownerId: owner, deviceId, channelId: channel_id, sessionId: session_id, slotId: slot_id,
    projectId: slot.project_id, aclRevision, ...(file && { fileGrant: fileAccess(ctx).grant(owner) }) };
  checkResourceScope(ctx, scope, signal);
  return scope;
}

/** 控制代由 Relay 断线信号标识。每次交付前复核准入，不能把重新配对当成原授权继续使用。 */
export function checkResourceScope(ctx: ControlContext, scope: FileScope, signal: AbortSignal): Slot {
  if (signal.aborted) throw stale();
  if (!ctx.accepting()) throw new AirError('shutting_down');
  const state = ctx.store.state;
  const valid = scope.fileGrant === undefined ? state.aclRevision === scope.aclRevision : ctx.fileAccess?.valid(scope.ownerId, scope.fileGrant);
  if (state.deviceId !== scope.deviceId || !valid ||
      !state.owners.some(owner => owner.publicKey === scope.ownerId)) throw new AirError('unauthorized');
  const slot = state.slots.find(entry => entry.slot_id === scope.slotId);
  if (!slot || slot.project_id !== scope.projectId || slot.session_id !== scope.sessionId) throw stale();
  if (slot.state === 'unknown' || slot.workspaceLease || !slot.sessionPath) throw new AirError('slot_unknown');
  if (ctx.unavailableProjects.has(scope.projectId) || !state.projects.some(project => project.project_id === scope.projectId)) {
    throw new AirError('project_unavailable');
  }
  return slot;
}

function sameOriginal(previous: HistoryAuthorization, current: HistoryAuthorization): boolean {
  const a = previous.expected;
  const b = current.expected;
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs &&
    previous.slot.sessionPath === current.slot.sessionPath && previous.cwd === current.cwd &&
    previous.project.cwd === current.project.cwd && previous.project.ino === current.project.ino &&
    isDeepStrictEqual(previous.slot.workspace, current.slot.workspace);
}

/** 只保留本次读取所需的投影。叶子来自受管运行代，或停机授权下的磁盘末叶，不采用客户端的 leaf。 */
export class ResourceBranch<T> {
  private projection?: Projection<T>;
  private pending?: Promise<{ value: T; live?: Snapshot }>;

  constructor(private readonly ctx: ControlContext, private readonly scope: FileScope, private readonly signal: AbortSignal,
    private readonly project: (manager: SessionManager, timeline: TimelineRuntime, auth: HistoryAuthorization) => T | Promise<T>) {}

  private authorize(slot: Slot): HistoryAuthorization {
    const previous = this.projection?.authorization;
    if (previous) {
      try { previous.check(); return previous; }
      catch { /* 运行代或原件版本可能已经推进，须重新钉住授权和原件。 */ }
    }
    const { slotId: slot_id, sessionId: session_id, channelId: channel_id, ownerId } = this.scope;
    const target = { slot_id, session_id, channel_id };
    const active = LIVE_STATES.has(slot.state);
    if (active && !slot.runtime_instance_id) throw stale();
    const auth = this.scope.fileGrant !== undefined
      ? authorizeFileBranch(this.ctx, ownerId, target, this.signal, this.scope.fileGrant, active ? slot.runtime_instance_id : undefined)
      : active ? authorizeActiveBranch(this.ctx, ownerId, target, this.signal, slot.runtime_instance_id!)
      : authorizeHistory(this.ctx, ownerId, target, this.signal);
    if (!auth.expected || (previous && !sameOriginal(previous, auth))) throw stale();
    return auth;
  }

  private async snapshot(auth: HistoryAuthorization, tool?: Tool): Promise<Snapshot | undefined> {
    const { slot } = auth;
    if (!LIVE_STATES.has(slot.state)) return;
    const snapshot = await this.ctx.supervisor.resourceSnapshot(slot.slot_id, slot.runtime_instance_id!, slot.session_id, tool);
    auth.check();
    if (snapshot.leafId !== null && (typeof snapshot.leafId !== 'string' || !snapshot.leafId)) throw stale();
    return snapshot;
  }

  private async projectBranch(auth: HistoryAuthorization, live?: Snapshot): Promise<Projection<T>> {
    // 上限与历史投影相同；缓存里不保留整棵树，也不为每块重新解析 JSONL。
    await acquireRead(this.signal);
    try {
      return await withHistoryBranch(auth, live?.leafId, async (manager, timeline) => {
        const leaf = manager.getLeafId();
        const previous = this.projection?.leaf;
        if (previous && previous !== leaf && !manager.getBranch().some(entry => entry.id === previous)) throw stale();
        return { authorization: auth, leaf, value: await this.project(manager, timeline, auth) };
      });
    } finally { releaseRead(); }
  }

  read(tool?: Tool): Promise<{ value: T; live?: Snapshot }> {
    // 并发重放共用本次核验；每次独立读请求仍重新看 ACL、文件版本和活动叶子。
    return this.pending ??= this.refresh(tool).finally(() => { this.pending = undefined; });
  }

  private async refresh(tool?: Tool): Promise<{ value: T; live?: Snapshot }> {
    const deadline = Date.now() + MAX_TRANSITION_MS;
    for (let attempt = 0; attempt < MAX_PROJECTION_ATTEMPTS;) {
      const slot = checkResourceScope(this.ctx, this.scope, this.signal);
      // 交接中没有可信叶子。仅等待已有实例完成交接，不启动也不阻止回收。
      if (slot.state === 'starting' || slot.state === 'stopping') {
        if (Date.now() >= deadline) throw stale();
        await delay(TRANSITION_WAIT_MS, undefined, { signal: this.signal });
        continue;
      }
      attempt++;
      const auth = this.authorize(slot);
      try {
        let live = await this.snapshot(auth, tool);
        auth.check();
        const previous = this.projection;
        if (previous?.authorization === auth && (!live || previous.leaf === live.leafId)) return { value: previous.value, live };
        const current = await this.projectBranch(auth, live);
        if (live) {
          // 读文件过程中可能发生只改内存、不改 JSONL 的撤回。
          live = await this.snapshot(auth, tool);
          if (!live || live.leafId !== current.leaf) continue;
        }
        auth.checkFull();
        this.projection = current;
        return { value: current.value, live };
      } catch (error) {
        checkResourceScope(this.ctx, this.scope, this.signal);
        try { auth.check(); }
        catch { continue; } // 只在读期间授权快照确实失效时重新核验，不重试无资格的引用。
        throw error;
      }
    }
    throw stale();
  }
}
