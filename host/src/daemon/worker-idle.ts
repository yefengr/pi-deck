import { randomUUID } from 'node:crypto';
import { IDLE_CHECK_TIMEOUT_MS } from '../lifecycle-timeouts.js';
import type { IdleProof, ParentMessage } from './supervisor-ipc.js';
import { deferred, withTimeout, type Deferred } from './supervisor-process.js';

export const WORKER_IDLE_MS = 30 * 60_000;
export type IdleClock = { now(): number; after(ms: number, run: () => void): () => void };
const systemClock: IdleClock = {
  now: () => performance.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms).unref();
    return () => clearTimeout(timer);
  },
};
type Host = {
  send(message: ParentMessage, failed: () => void): boolean;
  available(): boolean | 'renewing';
  resume(): void;
  commit(version: string | null, guard: () => void): Promise<void>;
  error(error?: unknown): void;
};
type Candidate = IdleProof & { sessionId: string; deadline: number };
type Probe = { id: string; ack: Deferred<boolean>; sent: boolean };

/** 每个运行代一只单次定时器。Host 排队和在途读取只推迟最后复核，不重置已核实的空闲期。 */
export class WorkerIdle {
  private candidate?: Candidate;
  private pending?: Probe;
  private cancelTimer?: () => void;
  private elapsed = false;
  private closed = false;

  constructor(private readonly host: Host, private readonly clock: IdleClock = systemClock) {}

  get token(): string | undefined { return this.candidate?.token; }
  get checking(): boolean { return !!this.pending; }

  report(sessionId: string, proof: IdleProof | null): void {
    if (this.closed || (proof && proof.token === this.token)) return;
    this.reset();
    if (!proof) return;
    this.candidate = { ...proof, sessionId, deadline: this.clock.now() + WORKER_IDLE_MS };
    this.arm();
  }

  private arm(): void {
    const candidate = this.candidate;
    if (!candidate || this.cancelTimer) return;
    this.cancelTimer = this.clock.after(Math.max(0, Math.ceil(candidate.deadline - this.clock.now())), () => {
      if (this.candidate !== candidate) return;
      this.cancelTimer = undefined;
      if (this.clock.now() < candidate.deadline) { this.arm(); return; }
      this.elapsed = true;
      this.drained();
    });
  }

  drained(): void {
    const probe = this.pending;
    if (!probe) {
      if (!this.elapsed || this.host.available() !== true) return;
      this.elapsed = false;
      void this.acquire().catch(error => this.host.error(error));
      return;
    }
    if (probe.sent || !this.candidate || this.host.available() !== true) return;
    const { sessionId, token } = this.candidate;
    probe.sent = true;
    if (!this.host.send({ type: 'idle_lock', id: probe.id, sessionId, token }, () => probe.ack.resolve(false))) probe.ack.resolve(false);
  }

  /** 新准入优先；先在同一条有序 IPC 发解锁，再把新任务交给 Worker。 */
  interrupt(): void {
    const probe = this.pending;
    if (!probe) return;
    this.pending = undefined;
    this.elapsed = !!this.candidate && this.clock.now() >= this.candidate.deadline;
    probe.ack.resolve(false);
    this.release(probe);
  }

  private release(probe: Probe): void {
    if (probe.sent) this.host.send({ type: 'idle_release', id: probe.id }, () => this.host.error());
    this.host.resume();
  }

  acknowledge(id: string, allowed: boolean): void {
    if (this.pending?.id === id) this.pending.ack.resolve(allowed);
  }

  /** 提前交接只跳过计时。commit 必须在同步复核之后、首次 await 之前进入 stopping。 */
  async acquire(guard: () => void = () => {}): Promise<boolean> {
    const candidate = this.candidate;
    if (!candidate || this.pending || this.host.available() === false) return false;
    const probe = { id: randomUUID(), ack: deferred<boolean>(), sent: false };
    this.pending = probe;
    try {
      // 若已有心跳在途，等其结算后由 drained 发锁；共用原复核时限。
      this.drained();
      const allowed = await withTimeout(probe.ack.promise, IDLE_CHECK_TIMEOUT_MS).catch(() => false);
      if (!allowed || this.pending !== probe || this.candidate !== candidate || this.host.available() !== true) return false;
      await this.host.commit(candidate.version, guard);
      return true;
    } finally {
      if (this.pending === probe) {
        this.pending = undefined;
        // 成功停机会 dispose；复核未通过且原期限已到时，隔一个空闲周期再试，不重放交接请求。
        if (this.candidate === candidate && !this.cancelTimer) {
          this.elapsed = false;
          candidate.deadline = this.clock.now() + WORKER_IDLE_MS;
          this.arm();
        }
        if (!this.closed) this.release(probe);
      }
    }
  }

  private reset(): void {
    this.candidate = undefined;
    this.elapsed = false;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.interrupt();
  }

  dispose(): void {
    this.closed = true;
    this.pending?.ack.resolve(false);
    this.pending = undefined;
    this.reset();
  }
}
