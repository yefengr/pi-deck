// 单个 Worker 的有界任务队列。
// 一个子进程同时最多持有一个未消费任务；父进程按 normal/bulk 独立记账，
// 在任务真正结算（结果、撤销或停止）时才归还 credit。

import { DeckError } from './store.js';
import { SESSION_BYTES, SESSION_TASKS, type TrafficClass } from './supervisor-ipc.js';

export type QueuedTask = {
  readonly id: string;
  readonly ownerId: string;
  readonly ct: string;
  readonly trafficClass: TrafficClass;
  readonly bytes: number;
  readonly resolve: (value: string | undefined) => void;
  settled: boolean;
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

  get inFlight(): QueuedTask | undefined {
    return this.current;
  }

  /** 入队并按预算拒绝；调用方负责在失败时立即归还 credit。 */
  enqueue(task: QueuedTask): void {
    const bucket = this.buckets[task.trafficClass];
    if (bucket.count >= SESSION_TASKS) throw new DeckError('capacity');
    if (bucket.bytes + task.bytes > SESSION_BYTES) throw new DeckError('capacity');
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

  /** 撤销时清掉该 Owner 尚未发出的排队任务（在途任务交给 Worker 中止）。 */
  cancelOwner(ownerId: string): void {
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
    const bucket = this.buckets[task.trafficClass];
    bucket.count -= 1;
    bucket.bytes -= task.bytes;
    task.resolve(ct);
  }
}
