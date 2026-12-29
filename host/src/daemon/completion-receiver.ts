import { randomUUID } from 'node:crypto';
import type { CompletionBatch } from './supervisor-ipc.js';
import type { Completion } from './completion-ledger.js';

/** 独立于任务队列寿命。只持有该子进程最后一个尚未收尾的批次，不推断投递结果。 */
export class CompletionReceiver {
  private seq = 0;
  private latest?: CompletionBatch;
  private closedBatch?: string;
  private stopped = false;
  private exited = false;
  private drained = false;

  constructor(private readonly finish: (sessionId: string, result: Completion, cancelled: boolean) => void,
    private readonly invalidate: (sessionId: string, retained?: readonly string[]) => void) {}

  receive(frame: CompletionBatch): void {
    if (this.stopped || this.drained || frame.seq <= this.seq) return;
    this.seq = frame.seq;
    if (frame.phase === 'invalidated') {
      this.reset();
      this.invalidate(frame.sessionId, frame.retainedResultIds);
      return;
    }
    if (frame.batchId === this.closedBatch || (this.latest && frame.batchId !== this.latest.batchId)) return;
    if (frame.phase !== 'settled') { this.latest = frame; return; }
    this.closedBatch = frame.batchId;
    this.latest = undefined;
    if (frame.candidate) this.finish(frame.sessionId, frame.candidate, frame.cancelled);
  }

  reset(): void { this.latest = undefined; this.closedBatch = undefined; }
  stop(): void { this.stopped = true; this.reset(); }
  exit(): void { this.exited = true; this.tryFinish(); }
  drain(): void { this.drained = true; this.tryFinish(); }

  private tryFinish(): void {
    if (this.stopped || !this.exited || !this.drained) return;
    const last = this.latest;
    this.stop();
    if (!last) return;
    if (last.pending || (!last.cancelled && !last.candidate && last.phase === 'running')) {
      this.finish(last.sessionId, {kind:'fault',reason:'blocked',resultId:randomUUID()}, false);
    } else if (last.candidate) this.finish(last.sessionId, last.candidate, last.cancelled);
  }
}
