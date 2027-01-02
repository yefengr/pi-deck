import type { ParentMessage } from './supervisor-ipc.js';

type Revoke = Extract<ParentMessage, { type: 'revoke' }>;
const ACK_WAIT_MS = 1500;
const MAX_SENDS = 3;

/** 一个实例只服务一个 Worker 运行代。只认子进程完成同步撤销后的显式确认。 */
export class SessionRevocations {
  private serial = 0;
  private readonly pending = new Map<string, { serial: number; timer?: NodeJS.Timeout }>();

  blocked(owner: string): boolean { return this.pending.has(owner); }

  begin(ownerId: string, send: (message: Revoke) => void): void {
    const serial = ++this.serial;
    const item: { serial: number; timer?: NodeJS.Timeout } = { serial };
    clearTimeout(this.pending.get(ownerId)?.timer);
    this.pending.set(ownerId, item);
    const dispatch = (remaining: number) => {
      if (this.pending.get(ownerId) !== item) return;
      // 超时只允许重送同一撤权，不解除隔离，也不停止已接收的工作。
      if (remaining > 1) item.timer = setTimeout(() => dispatch(remaining - 1), ACK_WAIT_MS).unref();
      send({ type: 'revoke', ownerId, serial });
    };
    dispatch(MAX_SENDS);
  }

  acknowledge(ownerId: string, serial: number): void {
    const item = this.pending.get(ownerId);
    if (item?.serial !== serial) return;
    clearTimeout(item.timer);
    this.pending.delete(ownerId);
  }

  dispose(): void {
    for (const item of this.pending.values()) clearTimeout(item.timer);
    this.pending.clear();
  }
}
