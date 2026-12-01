import { randomUUID } from 'node:crypto';
import { encodeServerFrameV2, type ServerFrame } from '@pi-deck/protocol/session';
import type { WorkerMessage } from '../daemon/supervisor-ipc.js';

const OWNER_QUEUE_BYTES = 512 * 1024;
const TOTAL_QUEUE_BYTES = 2 * 1024 * 1024;
const OWNER_QUEUE_FRAMES = 48;
const WAIT_ACK_MS = 2_500;

type Item = { ct: string; resolve: (accepted: boolean) => void };
type Pending = { id: string; ownerId: string; timer: NodeJS.Timeout; item: Item };

/** 每一轮取一位 Owner 的一帧；一个接收方的积压不能无限占用 Worker。 */
export class PushQueue {
  private readonly owners = new Map<string, { bytes: number; items: Item[] }>();
  private pending?: Pending;
  private bytes = 0;
  private closed = false;
  constructor(private readonly send: (message: WorkerMessage) => Promise<void>) {}

  output(ownerId: string, frame: ServerFrame): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    let ct: string;
    try { ct = Buffer.from(encodeServerFrameV2(frame)).toString('base64'); } catch { return Promise.resolve(false); }
    const bucket = this.owners.get(ownerId) ?? { bytes: 0, items: [] };
    if (bucket.items.length >= OWNER_QUEUE_FRAMES || bucket.bytes + ct.length > OWNER_QUEUE_BYTES || this.bytes + ct.length > TOTAL_QUEUE_BYTES) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      bucket.items.push({ ct, resolve });
      bucket.bytes += ct.length;
      this.bytes += ct.length;
      this.owners.set(ownerId, bucket);
      this.dispatch();
    });
  }

  acknowledge(id: string, accepted: boolean): void {
    const pending = this.pending;
    if (!pending || pending.id !== id) return;
    this.pending = undefined;
    clearTimeout(pending.timer);
    this.bytes -= pending.item.ct.length;
    pending.item.resolve(accepted);
    if (!accepted) this.dropQueued(pending.ownerId);
    this.dispatch();
  }

  cancel(ownerId: string): void {
    this.dropQueued(ownerId);
    // 保留正在等待 Host ACK 的槽，不向仍在忙的 transport 重叠发帧。
    if (this.pending?.ownerId === ownerId) this.pending.item.resolve(false);
  }

  dispose(): void {
    this.closed = true;
    for (const owner of this.owners.keys()) this.dropQueued(owner);
    if (this.pending) this.acknowledge(this.pending.id, false);
  }

  private dropQueued(owner: string): void {
    const bucket = this.owners.get(owner);
    if (!bucket) return;
    this.owners.delete(owner);
    this.bytes -= bucket.bytes;
    for (const item of bucket.items) item.resolve(false);
  }

  private dispatch(): void {
    if (this.closed || this.pending) return;
    const head = this.owners.entries().next();
    if (head.done) return;
    const [ownerId, bucket] = head.value;
    const item = bucket.items.shift()!;
    bucket.bytes -= item.ct.length;
    this.owners.delete(ownerId);
    if (bucket.items.length) this.owners.set(ownerId, bucket);
    const id = randomUUID();
    const timer = setTimeout(() => this.acknowledge(id, false), WAIT_ACK_MS);
    this.pending = { id, ownerId, item, timer };
    void this.send({ type: 'push', id, ownerId, ct: item.ct });
  }
}
