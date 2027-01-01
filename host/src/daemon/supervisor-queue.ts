// 单个 Worker 的有界任务队列。
// 一个子进程同时最多持有一个未消费任务；父进程按 normal/bulk 独立记账，
// 在任务真正结算（结果、撤销或停止）时才归还 credit。

import { AirError } from './store.js';
import { SESSION_BYTES, SESSION_TASKS, type ParentTask, type TrafficClass } from './supervisor-ipc.js';

export type QueuedTask = Readonly<ParentTask> & {
  readonly heartbeat: boolean;
  readonly bytes: number;
  readonly resolve: (value: string | undefined) => void;
  /** 已知租约失效可先拒绝调用方；IPC credit 仍等 Worker 结算后归还。 */
  readonly reject: (error: AirError) => void;
  /** 可选的流式输出；返回 false 表示接收方停止接收。任务结算后释放引用。 */
  onOutput?: (ct: string) => Promise<boolean>;
  settled: boolean;
  /** Worker 的 permit 已获准；只有获准后的任务才接受输出。 */
  admitted: boolean;
  /** 本次准入和回包已封闭；同一公钥重新配对也不能复用。 */
  revoked?: boolean;
  /** 下一片期望的 Worker 序号。 */
  outputNext: number;
  /** 当前等待接收方确认的序号；同一任务最多一个。 */
  outputPending?: number;
  /** 接收方拒绝、撤销或协议违背后不再接收任何输出。 */
  outputClosed: boolean;
};

type Bucket = {
  items: QueuedTask[];
  /** 排队 + 在途任务数，结算前不归还。 */
  count: number;
  /** 排队 + 在途任务字节数。 */
  bytes: number;
};

const CLASSES: readonly TrafficClass[] = ['normal', 'bulk'];

export class TaskQueue {
  private readonly buckets: Record<TrafficClass, Bucket> = {
    normal: { items: [], count: 0, bytes: 0 },
    bulk: { items: [], count: 0, bytes: 0 },
  };

  private current: QueuedTask | undefined;
  private normalBurst = 0;

  get empty(): boolean { return CLASSES.every((key) => this.buckets[key].count === 0); }

  get inFlight(): QueuedTask | undefined {
    return this.current;
  }

  /** 在途续租先结算；只剩未发出的心跳时，允许回收锁先行。 */
  get idleReady(): boolean | 'renewing' {
    if (this.current && !this.current.heartbeat) return false;
    if (CLASSES.some(key => this.buckets[key].items.some(task => !task.heartbeat))) return false;
    return this.current ? 'renewing' : true;
  }

  /** 入队并按预算拒绝；调用方负责在失败时立即归还 credit。 */
  enqueue(task: QueuedTask): void {
    const bucket = this.buckets[task.trafficClass];
    if (bucket.count >= SESSION_TASKS) throw new AirError('capacity');
    if (bucket.bytes + task.bytes > SESSION_BYTES) throw new AirError('capacity');
    bucket.items.push(task);
    bucket.count += 1;
    bucket.bytes += task.bytes;
  }

  /** 取下一个任务；当前仍有在途任务时返回 undefined。 */
  take(): QueuedTask | undefined {
    if (this.current) return undefined;
    const normal = this.buckets.normal.items;
    const bulk = this.buckets.bulk.items;
    const task = normal.length && (this.normalBurst < 2 || !bulk.length) ? normal.shift() : bulk.shift();
    if (!task) return undefined;
    this.normalBurst = task.trafficClass === 'normal' ? Math.min(this.normalBurst + 1, 2) : 0;
    this.current = task;
    return task;
  }

  /** 只结算当前在途任务；未知或已结算的 id 返回 false。 */
  settleInFlight(id: string, ct?: string): boolean {
    const task = this.current;
    if (!task || task.id !== id) return false;
    this.current = undefined;
    this.settle(task, ct);
    return true;
  }

  /** 未发出的任务直接结算；在途任务封闭准入和输出，不抢回已发出的许可或提前归还 credit。 */
  cancelOwner(ownerId: string): void {
    if (this.current?.ownerId === ownerId) {
      this.current.revoked = true;
      this.current.outputClosed = true;
    }
    for (const trafficClass of CLASSES) {
      const bucket = this.buckets[trafficClass];
      const kept: QueuedTask[] = [];
      for (const task of bucket.items) {
        if (task.ownerId === ownerId) this.settle(task, undefined);
        else kept.push(task);
      }
      bucket.items = kept;
    }
  }

  /** 停止或子进程退出时归还全部 credit，包括在途任务。 */
  clear(): void {
    for (const trafficClass of CLASSES) {
      const bucket = this.buckets[trafficClass];
      const pending = bucket.items;
      bucket.items = [];
      for (const task of pending) this.settle(task, undefined);
    }
    if (this.current) {
      const task = this.current;
      this.current = undefined;
      this.settle(task, undefined);
    }
  }

  private settle(task: QueuedTask, ct: string | undefined): void {
    if (task.settled) return;
    task.settled = true;
    task.outputClosed = true;
    // 结算后不再持有接收方监听器；在途 ACK 由代次/任务校验自行失效。
    task.onOutput = undefined;
    const bucket = this.buckets[task.trafficClass];
    bucket.count -= 1;
    bucket.bytes -= task.bytes;
    task.resolve(ct);
  }
}
