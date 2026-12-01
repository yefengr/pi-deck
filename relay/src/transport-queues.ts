import WebSocket from "ws";
import type { Lane, QueuedFrame, Ticket, TransportPeer } from "./transport.js";

type LaneQueue = { readonly buckets: Map<string, QueuedFrame[]>; readonly order: string[]; cursor: number };
type SchedulerState = { readonly granted: Record<Lane, number> };

export const LANES: readonly Lane[] = ["control", "normal", "bulk", "pairing"];
export const LANE_QUOTAS: Record<Lane, number> = { control: 4, normal: 2, bulk: 1, pairing: 1 };
function createQueue(): LaneQueue {
  return { buckets: new Map(), order: [], cursor: 0 };
}

export function enqueue(queue: LaneQueue, key: string, frame: QueuedFrame): void {
  const frames = queue.buckets.get(key);
  if (frames === undefined) {
    queue.buckets.set(key, [frame]);
    queue.order.push(key);
    return;
  }
  frames.push(frame);
}

/** 从游标开始找下一个有帧的 endpoint，不改动轮转状态。 */
export function peekBucket(queue: LaneQueue): string | undefined {
  const total = queue.order.length;
  for (let offset = 0; offset < total; offset += 1) {
    const key = queue.order[(queue.cursor + offset) % total];
    if (key === undefined) continue;
    const frames = queue.buckets.get(key);
    if (frames !== undefined && frames.length > 0) return key;
  }
  return undefined;
}

/** 取走队首帧并推进 endpoint 轮转；空掉的分组立即删除，避免轮转表和 map 无界增长。 */
export function takeFrame(queue: LaneQueue, key: string): void {
  const frames = queue.buckets.get(key);
  if (frames === undefined) return;
  frames.shift();
  const index = queue.order.indexOf(key);
  if (frames.length > 0) {
    if (index >= 0) queue.cursor = (index + 1) % queue.order.length;
    return;
  }
  queue.buckets.delete(key);
  if (index >= 0) queue.order.splice(index, 1);
  if (queue.order.length === 0) queue.cursor = 0;
  else if (index >= 0) queue.cursor = index % queue.order.length;
}

export function clearQueue(queue: LaneQueue): void {
  queue.buckets.clear();
  queue.order.length = 0;
  queue.cursor = 0;
}

export function resetLap(scheduler: SchedulerState): void {
  for (const lane of LANES) scheduler.granted[lane] = 0;
}

function deadlineOf(ticket: Ticket): number {
  return ticket.deadline ?? Number.POSITIVE_INFINITY;
}

export class PeerState {
  readonly inboundTickets = new Set<string>();
  readonly outboundTickets = new Set<string>();
  readonly queues: Record<Lane, LaneQueue>;
  readonly scheduler: SchedulerState = { granted: { control: 0, pairing: 0, normal: 0, bulk: 0 } };
  removed = false;
  closeNotified = false;
  flushing = false;
  wsPendingBytes = 0;

  constructor(readonly id: number, readonly socket: TransportPeer, readonly onClose: () => void) {
    this.queues = { control: createQueue(), pairing: createQueue(), normal: createQueue(), bulk: createQueue() };
  }
}

export function isOpen(peer: PeerState): boolean {
  return !peer.removed && peer.socket.readyState === WebSocket.OPEN;
}

/** 自己记账与 ws 自报缓冲取较大值，避免任一方暂时滞后时低估待写量。 */
export function pendingFor(peer: PeerState): number {
  return Math.max(peer.wsPendingBytes, peer.socket.bufferedAmount);
}

/** 按 deadline 排序的票据堆；已归还/撤销的票据惰性跳过。 */
export class DeadlineHeap {
  private readonly items: Ticket[] = [];

  push(ticket: Ticket): void {
    this.items.push(ticket);
    let index = this.items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      const parentTicket = this.items[parent];
      if (parentTicket === undefined || deadlineOf(parentTicket) <= deadlineOf(ticket)) break;
      this.items[index] = parentTicket;
      this.items[parent] = ticket;
      index = parent;
    }
  }

  peek(): Ticket | undefined {
    return this.items[0];
  }

  shift(): Ticket | undefined {
    const first = this.items[0];
    const last = this.items.pop();
    if (first === undefined || last === undefined || this.items.length === 0) return first;
    this.items[0] = last;
    let index = 0;
    for (;;) {
      const left = index * 2 + 1;
      const right = left + 1;
      let smallest = index;
      const leftTicket = left < this.items.length ? this.items[left] : undefined;
      const rightTicket = right < this.items.length ? this.items[right] : undefined;
      if (leftTicket !== undefined && deadlineOf(leftTicket) < deadlineOf(this.items[smallest]!)) smallest = left;
      if (rightTicket !== undefined && deadlineOf(rightTicket) < deadlineOf(this.items[smallest]!)) smallest = right;
      if (smallest === index) break;
      const moved = this.items[smallest]!;
      this.items[smallest] = this.items[index]!;
      this.items[index] = moved;
      index = smallest;
    }
    return first;
  }

  get size(): number {
    return this.items.length;
  }

  clear(): void {
    this.items.length = 0;
  }

  rebuild(tickets: readonly Ticket[]): void {
    this.items.length = 0;
    for (const ticket of tickets) this.push(ticket);
  }
}
