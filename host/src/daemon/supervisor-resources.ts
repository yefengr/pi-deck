import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  resourceSnapshotRequestSchema, sendToWorker, SESSION_TASKS,
  type ResourceTool, type WorkerMessage, type WorkerResourceSnapshot,
} from './supervisor-ipc.js';
import { DeckError } from './store-types.js';
import { deferred } from './supervisor-process.js';

const SNAPSHOT_TIMEOUT_MS = 3_000;
type Reply = Extract<WorkerMessage, { type: 'resource_snapshot_result' }>;
type Pending = { sessionId: string; tool?: ResourceTool; current: () => boolean; finish: (snapshot?: WorkerResourceSnapshot) => void };
export type ResourceBranchListener = (slotId: string, sessionId: string) => void;

/** 只读快照绕过执行队列和空闲计时；请求和预览各自受 IPC 定额约束。 */
export class SupervisorResources {
  private readonly children = new Map<ChildProcess, Map<string, Pending>>();
  private readonly listeners = new Set<ResourceBranchListener>();
  private size = 0;

  constructor(private readonly maxTasks: number) {}

  onBranchChanged(listener: ResourceBranchListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  branchChanged(child: ChildProcess, slotId: string, sessionId: string): void {
    for (const pending of this.children.get(child)?.values() ?? []) {
      if (pending.sessionId === sessionId) pending.finish();
    }
    for (const listener of this.listeners) listener(slotId, sessionId);
  }

  read(child: ChildProcess, sessionId: string, tool: ResourceTool | undefined, current: () => boolean): Promise<WorkerResourceSnapshot> {
    if (!child.connected || !current()) throw new DeckError('stale');
    const requests = this.children.get(child) ?? new Map<string, Pending>();
    if (requests.size >= SESSION_TASKS || this.size >= this.maxTasks) throw new DeckError('capacity');
    const id = randomUUID();
    const request = resourceSnapshotRequestSchema.safeParse({ type: 'resource_snapshot', id, sessionId, tool });
    if (!request.success) throw new DeckError('stale');
    const result = deferred<WorkerResourceSnapshot>();
    const finish = (snapshot?: WorkerResourceSnapshot) => {
      if (!requests.delete(id)) return;
      this.size--;
      if (!requests.size) this.children.delete(child);
      clearTimeout(timer);
      if (snapshot) result.resolve(snapshot);
      else result.reject(new DeckError('stale'));
    };
    const timer = setTimeout(finish, SNAPSHOT_TIMEOUT_MS).unref();
    requests.set(id, { sessionId, tool: request.data.tool, current, finish });
    this.children.set(child, requests);
    this.size++;
    if (!sendToWorker(child, request.data, () => finish())) finish();
    return result.promise;
  }

  receive(child: ChildProcess, { id, sessionId, snapshot }: Reply): void {
    const pending = this.children.get(child)?.get(id);
    if (!pending) return;
    const { detail } = snapshot ?? {};
    const ref = detail && 'content' in detail ? detail.content.tool_ref : undefined;
    if (pending.sessionId !== sessionId || !pending.current() || !child.connected || !!pending.tool !== !!detail ||
        (ref && (ref.call_entry_id !== pending.tool?.ref.call_entry_id || ref.tool_call_id !== pending.tool.ref.tool_call_id))) {
      pending.finish();
      return;
    }
    pending.finish(snapshot);
  }

  clear(child: ChildProcess): void {
    for (const pending of this.children.get(child)?.values() ?? []) pending.finish();
  }
}
