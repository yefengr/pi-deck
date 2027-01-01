import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import type { FileReaderRuntime, FileScope } from '../worker/files/reader.js';
import { ResumeAnchors } from '../worker/files/resume-anchors.js';
import type { ControlContext } from './control.js';
import type { ResourceDetails } from './resource-details.js';
import { AirError } from './store-types.js';

type Pending = { scope: FileScope; invalid: boolean };
type Generation = { pending: Set<Pending>; files?: FileReaderRuntime; details?: ResourceDetails };

/** 随 Daemon 而非 socket 存活。分支切换和撤权也覆盖失联期间保留的锚。 */
export class FileAccess {
  readonly anchors = new ResumeAnchors();
  private readonly grants = new Map<string, { device: string; grant: string }>();
  private readonly generations = new Map<AbortSignal, Generation>();

  constructor(private readonly ctx: ControlContext) {
    ctx.supervisor.onResourceBranchChanged((slot, session) => {
      this.invalidate(scope => scope.slotId === slot && scope.sessionId === session);
    });
  }

  grant(owner: string): string {
    const { deviceId, owners } = this.ctx.store.state;
    if (!owners.some(entry => entry.publicKey === owner)) throw new AirError('unauthorized');
    const saved = this.grants.get(owner);
    if (saved?.device === deviceId) return saved.grant;
    const grant = randomUUID();
    this.grants.set(owner, { device: deviceId, grant });
    return grant;
  }

  valid(owner: string, grant: string): boolean {
    const saved = this.grants.get(owner);
    return saved?.device === this.ctx.store.state.deviceId && saved.grant === grant;
  }

  revoke(owner: string): void {
    this.grants.delete(owner);
    this.invalidate(scope => scope.ownerId === owner);
  }

  private invalidate(matches: (scope: FileScope) => boolean): void {
    this.anchors.closeWhere(matches);
    for (const current of this.generations.values()) {
      for (const pending of current.pending) if (matches(pending.scope)) pending.invalid = true;
      void current.files?.closeWhere(matches);
      current.details?.closeWhere(matches);
    }
  }

  generation(signal: AbortSignal): Generation {
    if (signal.aborted) throw new AirError('stale');
    const previous = this.generations.get(signal);
    if (previous) return previous;
    const current: Generation = { pending: new Set() };
    this.generations.set(signal, current);
    addAbortListener(signal, () => {
      this.generations.delete(signal);
      for (const pending of current.pending) pending.invalid = true;
      current.details?.dispose();
      void current.files?.dispose();
    });
    return current;
  }
}

export function fileAccess(ctx: ControlContext): FileAccess {
  return ctx.fileAccess ??= new FileAccess(ctx);
}
