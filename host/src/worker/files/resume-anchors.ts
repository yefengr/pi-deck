import { randomUUID } from 'node:crypto';
import type { AuthorizedFile, FileScope, FileSource } from './reader.js';

const MAX_ANCHORS = 128;
const RETAIN_MS = 30 * 60 * 1000;

type AnchorFile = {
  version: string;
  byteLength: number;
  branch?: Pick<NonNullable<AuthorizedFile['branch']>, 'identity' | 'leaf'>;
  sha256?: string;
};

export type ResumeAnchor = {
  readonly id: string;
  readonly scope: FileScope;
  readonly source: FileSource;
  transferId: string;
  file?: AnchorFile;
  expiresAt?: number;
};

export function scopeKey(scope: FileScope): string {
  return JSON.stringify([scope.deviceId, scope.ownerId, scope.channelId, scope.projectId, scope.slotId, scope.sessionId,
    scope.fileGrant ?? scope.aclRevision]);
}

export function matchesBranch(original: AnchorFile['branch'], branch: AuthorizedFile['branch']): boolean {
  if (!original || !branch) return !original && !branch;
  return original.identity === branch.identity && (original.leaf === null || branch.contains(original.leaf));
}

export function sameSource(a: FileSource | undefined, b: FileSource): boolean {
  if (a?.kind !== b.kind) return false;
  if (a.kind === 'reference' && b.kind === 'reference') {
    return a.reference.event_id === b.reference.event_id && a.reference.block_index === b.reference.block_index
      && a.reference.offset === b.reference.offset;
  }
  return 'id' in a && 'id' in b && a.id === b.id;
}

function copySource(source: FileSource): FileSource {
  return source.kind === 'reference' ? { kind: 'reference', reference: { ...source.reference } } : { ...source };
}

/** Daemon 跨连接持有的有界元数据；不引用运行代、句柄、分支检查回调或文件字节。 */
export class ResumeAnchors {
  private readonly entries = new Map<string, ResumeAnchor>();
  private timer?: ReturnType<typeof setTimeout>;

  reserve(scope: FileScope, source: FileSource, transferId: string): ResumeAnchor | undefined {
    this.prune();
    if (this.entries.size >= MAX_ANCHORS) return undefined;
    const entry = { id: randomUUID(), scope: { ...scope }, source: copySource(source), transferId };
    this.entries.set(entry.id, entry);
    return entry;
  }

  get(id: string, scope: FileScope, source: FileSource): ResumeAnchor | undefined {
    const entry = this.entries.get(id);
    if (entry?.file && this.current(entry, entry.transferId) && scopeKey(entry.scope) === scopeKey(scope)
      && sameSource(entry.source, source)) return entry;
  }

  current(entry: ResumeAnchor, transferId: string): boolean {
    return this.entries.get(entry.id) === entry && entry.transferId === transferId
      && (entry.expiresAt === undefined || entry.expiresAt > Date.now());
  }

  replace(entry: ResumeAnchor, previous: string, transferId: string): boolean {
    if (!this.current(entry, previous)) return false;
    entry.transferId = transferId;
    // 重开不刷新原窗口；只有后续有效读块才结束这次中断。
    this.retain(entry);
    return true;
  }

  progress(entry: ResumeAnchor, transferId: string): void {
    if (!this.current(entry, transferId) || entry.expiresAt === undefined) return;
    entry.expiresAt = undefined;
    this.schedule();
  }

  detach(entry: ResumeAnchor, transferId: string): void {
    if (!this.current(entry, transferId)) return;
    if (!entry.file) this.drop(entry, transferId);
    else this.retain(entry);
  }

  drop(entry: ResumeAnchor, transferId: string): void {
    if (this.entries.get(entry.id) !== entry || entry.transferId !== transferId) return;
    this.entries.delete(entry.id);
    this.schedule();
  }

  closeTransfer(transferId: string, scope: FileScope): boolean {
    for (const entry of this.entries.values()) {
      if (!this.current(entry, transferId) || scopeKey(entry.scope) !== scopeKey(scope)) continue;
      this.drop(entry, transferId);
      return true;
    }
    return false;
  }

  closeWhere(predicate: (scope: FileScope, source: FileSource) => boolean): void {
    for (const [id, entry] of this.entries) {
      if (predicate({ ...entry.scope }, copySource(entry.source))) this.entries.delete(id);
    }
    this.schedule();
  }

  private retain(entry: ResumeAnchor): void {
    if (entry.expiresAt !== undefined) return;
    entry.expiresAt = Date.now() + RETAIN_MS;
    this.schedule();
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) this.entries.delete(id);
    }
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const deadline = Math.min(...[...this.entries.values()].map(entry => entry.expiresAt ?? Infinity));
    if (!Number.isFinite(deadline)) return;
    this.timer = setTimeout(() => {
      this.prune();
      this.schedule();
    }, Math.max(1, deadline - Date.now()));
    this.timer.unref?.();
  }
}
