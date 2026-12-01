import { randomUUID } from 'node:crypto';
import { encodeServerFrameV2, MAX_TOOL_DETAIL_SUBSCRIPTIONS, type ServerFrame } from '@pi-deck/protocol/session';
import type { WorkerMessage } from '../daemon/supervisor-ipc.js';

const OWNER_QUEUE_BYTES = 512 * 1024;
const TOTAL_QUEUE_BYTES = 2 * 1024 * 1024;
const OWNER_QUEUE_FRAMES = 48;
const WAIT_ACK_MS = 2_500;
// 终态回执最多 7 个协议 ID；计入最坏 JSON 转义与 base64 后仍不超过此上限。
const DETAIL_TERMINAL_BYTES = 16 * 1024;

type Item = { ct: string; resolve: (accepted: boolean) => void };
type Push = { ownerId: string; item: Item };
type Pending = Push & { id: string; timer: NodeJS.Timeout; reserved: boolean };

/** 每一轮取一位 Owner 的一帧；一个接收方的积压不能无限占用 Worker。 */
export class PushQueue {
  private readonly owners = new Map<string, { bytes: number; items: Item[] }>();
  private readonly detailTerminals: Push[] = [];
  private pending?: Pending;
  private bytes = 0;
  private closed = false;
  constructor(private readonly send: (message: WorkerMessage) => Promise<void>) {}

  output(ownerId: string, frame: ServerFrame): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    let ct: string;
    try { ct = Buffer.from(encodeServerFrameV2(frame)).toString('base64'); } catch { return Promise.resolve(false); }
    if (frame.type === 'tool_details_error' && frame.code === 'busy' && frame.terminal) {
      if (ct.length > DETAIL_TERMINAL_BYTES || this.detailTerminals.length + Number(this.pending?.reserved ?? false) >= MAX_TOOL_DETAIL_SUBSCRIPTIONS) {
        return Promise.resolve(false);
      }
      // 普通推送额度用尽也要留下报告背压的空间；终态仍按同一条 IPC 等待 ACK。
      return new Promise<boolean>((resolve) => {
        this.detailTerminals.push({ ownerId, item: { ct, resolve } });
        this.dispatch();
      });
    }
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
    if (!pending.reserved) this.bytes -= pending.item.ct.length;
    pending.item.resolve(accepted);
    if (!accepted && !pending.reserved) this.dropQueued(pending.ownerId);
    this.dispatch();
  }

  cancel(ownerId: string): void {
    this.dropQueued(ownerId);
    this.dropDetailTerminals(ownerId);
    // 保留正在等待 Host ACK 的槽，不向仍在忙的 transport 重叠发帧。
    if (this.pending?.ownerId === ownerId) this.pending.item.resolve(false);
  }

  dispose(): void {
    this.closed = true;
    for (const owner of this.owners.keys()) this.dropQueued(owner);
    this.dropDetailTerminals();
    if (this.pending) this.acknowledge(this.pending.id, false);
  }

  private dropQueued(owner: string): void {
    const bucket = this.owners.get(owner);
    if (!bucket) return;
    this.owners.delete(owner);
    this.bytes -= bucket.bytes;
    for (const item of bucket.items) item.resolve(false);
  }

  private dropDetailTerminals(ownerId?: string): void {
    for (let i = this.detailTerminals.length - 1; i >= 0; --i) {
      const terminal = this.detailTerminals[i]!;
      if (ownerId !== undefined && terminal.ownerId !== ownerId) continue;
      this.detailTerminals.splice(i, 1);
      terminal.item.resolve(false);
    }
  }

  private dispatch(): void {
    if (this.closed || this.pending) return;
    const terminal = this.detailTerminals.shift();
    if (terminal) { this.sendPush(terminal, true); return; }
    const head = this.owners.entries().next();
    if (head.done) return;
    const [ownerId, bucket] = head.value;
    const item = bucket.items.shift()!;
    bucket.bytes -= item.ct.length;
    this.owners.delete(ownerId);
    if (bucket.items.length) this.owners.set(ownerId, bucket);
    this.sendPush({ ownerId, item }, false);
  }

  private sendPush(push: Push, reserved: boolean): void {
    const id = randomUUID();
    const timer = setTimeout(() => this.acknowledge(id, false), WAIT_ACK_MS);
    this.pending = { ...push, id, timer, reserved };
    void this.send({ type: 'push', id, ownerId: push.ownerId, ct: push.item.ct });
  }
}
