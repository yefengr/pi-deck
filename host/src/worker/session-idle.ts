import { randomUUID } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { AgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import type { ClientFrame, ServerFrame } from '@pi-deck/protocol/session';
import { nativeVersion, type IdleProof, type ParentMessage, type WorkerMessage } from '../daemon/supervisor-ipc.js';
import type { Sdk } from './runtime.js';

type Lock = Extract<ParentMessage, { type: 'idle_lock' }>;
type Snapshot = { manager: SessionManager; version: string | null };
const WORK = new Set<ClientFrame['type']>([
  'user_message', 'session_name_set', 'model_set', 'provider_select', 'thinking_set', 'session_compact', 'session_reload',
  'session_message_withdraw', 'queued_message_clear', 'queued_message_steer', 'retry_cancel', 'cancel',
  'attachment_begin', 'attachment_chunk', 'attachment_finish', 'attachment_cancel',
]);
export function sessionWork(frame: ClientFrame): boolean { return WORK.has(frame.type); }

/** 上传响应是写入结算点。receiving 包含相邻分块之间的间隙，失败待重试和已签发的凭证均不占用进程。 */
export class ReceivingUploads {
  private readonly uploads = new Map<string, Set<string>>();

  get busy(): boolean { return this.uploads.size > 0; }
  revoke(owner: string): void { this.uploads.delete(owner); }

  observe(owner: string, frame: ClientFrame, reply: ServerFrame): void {
    if (!('upload_id' in frame) || !sessionWork(frame)) return;
    const key = JSON.stringify([frame.upload_scope, frame.upload_id]);
    const receiving = this.uploads.get(owner) ?? new Set<string>();
    if (reply.type === 'attachment_state' && reply.status === 'receiving') receiving.add(key);
    else receiving.delete(key);
    if (receiving.size) this.uploads.set(owner, receiving);
    else this.uploads.delete(owner);
  }
}

const INACTIVE_MONITOR = new Set(['paused', 'stopped', 'completed', 'expired']);

/** pi-monitor 0.5 的同步状态快照不是可取消任务，不向 pi:background:stop 注册或暴露它。 */
export function monitorBusy(entries: ReturnType<SessionManager['getBranch']>): boolean {
  const seen = new Set<string>();
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type !== 'custom' || entry.customType !== 'monitor-state') continue;
    const data = entry.data as { version?: unknown; record?: { id?: unknown; status?: unknown; pending?: unknown } } | undefined;
    const record = data?.record;
    if (data?.version !== 1 || !record || typeof record.id !== 'string' || !record.id.trim()) return true;
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    if (typeof record.status !== 'string' || !INACTIVE_MONITOR.has(record.status) || !Array.isArray(record.pending) || record.pending.length) return true;
  }
  return false;
}

export function sdkIdle(session: AgentSession): boolean {
  return session.isIdle && !session.isStreaming && !session.isCompacting && !session.isRetrying && !session.isBashRunning &&
    !session.hasPendingBashMessages && !session.pendingMessageCount && !session.agent.state.isStreaming && !session.agent.hasQueuedMessages();
}

/** SDK 默认模型和思考级别在首条消息前只留在内存。仅未指定启动选择、从未变更的默认空会话可重新规划。 */
export function pristineLeaf(manager: SessionManager): string | null | undefined {
  if (manager.getEntries().some(entry => entry.type !== 'model_change' && entry.type !== 'thinking_level_change')) return;
  return manager.getLeafId();
}

// 内置 provider-manager 在扩展启动时记录未选分组；只识别紧接启动叶的这条默认记录。
function defaultProviderMarker(entry: ReturnType<SessionManager['getLeafEntry']>, pristine: string | null): boolean {
  if (entry?.type !== 'custom' || entry.customType !== 'provider-manager.selection' || entry.parentId !== pristine) return false;
  const data = entry.data as { version?: unknown; groupId?: unknown } | undefined;
  return data?.version === 1 && data.groupId === null && Object.keys(data).length === 2;
}

export function idleSnapshot(manager: SessionManager, path: string | undefined, pristine?: string | null): Snapshot | undefined {
  if (!path || path !== manager.getSessionFile() || manager.getCwd() !== process.cwd()) return;
  const leaf = manager.getLeafId();
  const entries = manager.getEntries();
  const last = entries.at(-1);
  if ((last?.id ?? null) !== leaf || monitorBusy(manager.getBranch())) return;
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) {
    if (pristine === undefined || manager.getSessionName()) return;
    if (leaf !== pristine && ((entries.at(-2)?.id ?? null) !== pristine || !defaultProviderMarker(last, pristine))) return;
    return { manager, version: null };
  }
  if (!stat.isFile() || !stat.size || realpathSync.native(path) !== path) return;
  return { manager, version: nativeVersion(stat) };
}

/** 只在真正尝试回收时读原件。逐行与当前 SDK 索引核对，不用可能初始化或迁移原件的 SessionManager.open。 */
export async function nativeMatches({ manager, version }: Snapshot, parse: Sdk['parseSessionEntries'], current: () => boolean): Promise<boolean> {
  if (version === null) return true;
  const file = await open(manager.getSessionFile()!, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!current() || nativeVersion(await file.stat({ bigint: true })) !== version) return false;
    const entries = manager.getEntries();
    let header = false;
    let index = 0;
    let name: string | undefined;
    let leaf: string | null = null;
    const lines = file.readLines({ autoClose: false });
    for await (const line of lines) {
      if (!current()) return false;
      if (!line.trim()) continue;
      const entry = parse(line)[0];
      if (!entry) return false;
      if (!header) {
        if (entry.type !== 'session' || entry.id !== manager.getSessionId() || entry.cwd !== manager.getCwd() ||
            entry.version !== manager.getHeader()?.version) return false;
        header = true;
        continue;
      }
      const original = entries[index++];
      if (!original || entry.type === 'session' || !entry.id || entry.id !== original.id || entry.type !== original.type ||
          entry.parentId !== original.parentId) return false;
      leaf = entry.id;
      if (entry.type === 'session_info') name = entry.name?.trim() || undefined;
    }
    return header && index === entries.length && leaf === manager.getLeafId() && name === manager.getSessionName() &&
      nativeVersion(await file.stat({ bigint: true })) === version;
  } finally { await file.close(); }
}

/** 只在业务边界重新观察，不为每个会话轮询。异步读盘结束后，在同一个 JS 调用栈复核并封闭准入。 */
export class SessionIdle {
  private announced?: IdleProof & { manager: SessionManager };
  private pending?: Lock;
  private scheduled = false;
  private lockedId?: string;
  constructor(private readonly read: () => Snapshot | undefined, private readonly lock: (locked: boolean) => void,
    private readonly send: (message: WorkerMessage) => void, private readonly parse: Sdk['parseSessionEntries']) {}

  get locked(): boolean { return this.lockedId !== undefined; }

  changed(): void {
    const previous = this.announced;
    if (previous) {
      this.announced = undefined;
      this.send({ type: 'idle_state', sessionId: previous.manager.getSessionId(), idle: null });
    }
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => { this.scheduled = false; this.refresh(); });
  }

  refresh(): void {
    if (this.locked || this.announced) return;
    const state = this.snapshot();
    if (!state) return;
    const idle = { token: randomUUID(), version: state.version };
    this.announced = { ...idle, manager: state.manager };
    this.send({ type: 'idle_state', sessionId: state.manager.getSessionId(), idle });
  }

  private snapshot(): Snapshot | undefined {
    try { return this.read(); } catch { return; }
  }

  async acquire(request: Lock): Promise<void> {
    const proof = this.announced;
    let allowed = false;
    if (!this.locked && !this.pending && proof?.token === request.token && proof.manager.getSessionId() === request.sessionId) {
      this.pending = request;
      const current = () => this.announced === proof && this.pending === request;
      const matches = await nativeMatches(proof, this.parse, current).catch(() => false);
      if (!current()) {
        if (this.pending === request) this.pending = undefined;
      } else {
        this.pending = undefined;
        const checked = this.snapshot();
        if (matches && checked?.manager === proof.manager && checked.version === proof.version) {
          this.lock(true);
          this.lockedId = request.id;
          allowed = true;
        }
      }
    }
    this.send({ type: 'idle_locked', id: request.id, allowed });
  }

  release(id: string): void {
    if (this.pending?.id === id) this.pending = undefined;
    if (this.lockedId !== id) return;
    this.lockedId = undefined;
    this.lock(false);
    this.refresh();
  }
}
