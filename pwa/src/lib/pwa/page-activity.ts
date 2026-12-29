import type { PageActivityResult } from "@pi-air/protocol/control";
import { ControlResponseError } from "../control/control-client";

export const PAGE_IDLE_MS = 300_000;
export const PAGE_HEARTBEAT_MS = 15_000;

export type PageActivity = { active: boolean; idle_ms: number };
type PageActivityRequest = PageActivity & { sequence: number; pairing_id?: string };
type ActivitySender = (request: PageActivityRequest) => Promise<PageActivityResult>;
type Clock = { wall: number; monotonic: number };

/** wall 用于跨系统睡眠，monotonic 防止时钟回拨延长已活跃的页面。 */
export class PageActivityClock {
  private input?: Clock & { initialAge: number; age: number };
  private latestClick = -Infinity;

  operate(now: Clock): void {
    this.input = { ...now, initialAge: 0, age: 0 };
  }

  notificationClick(clickedAt: number, now: Clock): boolean {
    const age = now.wall - clickedAt;
    if (!Number.isFinite(age) || age < 0 || age >= PAGE_IDLE_MS || clickedAt <= this.latestClick) return false;
    this.latestClick = clickedAt;
    // 保留点击之后在页面内已经发生的真实操作（包括页面时钟回拨后的操作）。
    if (this.idle(now) <= age) return false;
    this.input = { ...now, initialAge: age, age };
    return true;
  }

  private idle(now: Clock): number {
    const input = this.input;
    if (!input) return PAGE_IDLE_MS;
    input.age = Math.min(PAGE_IDLE_MS, Math.max(input.age, input.initialAge + now.wall - input.wall,
      input.initialAge + now.monotonic - input.monotonic));
    return Math.floor(input.age);
  }

  sample(now: Clock, foreground: boolean): PageActivity {
    const idle_ms = this.idle(now);
    return { active: foreground && idle_ms < PAGE_IDLE_MS, idle_ms };
  }
}

/** 每个控制客户端一条序号流。释放不等续约回包，由 Host 丢弃乱序旧请求。 */
export class PageActivityReporter {
  private pairing?: string;
  private probe: Promise<void> | undefined;
  private lastProbeAt = -Infinity;
  private retry?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(private readonly send: ActivitySender, private readonly current: () => PageActivity,
    private readonly revision: (revision: number) => void, private readonly sequence = { last: 0 }) {}

  report(): void {
    if (this.closed) return;
    if (!this.pairing) {
      this.probePairing();
      return;
    }
    const pairing_id = this.pairing;
    const sequence = ++this.sequence.last;
    void this.send({ ...this.current(), pairing_id, sequence }).then(result => {
      if (!this.closed && this.pairing === pairing_id) this.revision(result.revision);
    }, error => {
      if (this.closed || this.sequence.last !== sequence || this.pairing !== pairing_id
        || !(error instanceof ControlResponseError) || error.code !== "stale") return;
      this.pairing = undefined;
      clearTimeout(this.retry);
      this.retry = setTimeout(() => { if (!this.closed && !this.pairing) this.probePairing(); },
        Math.max(0, Math.ceil(1000 - (performance.now() - this.lastProbeAt))));
    });
  }

  private probePairing() {
    // 代次未确认时，探测不得建立有效租约，也不随每次活动变化重复发送。
    const now = performance.now();
    if (this.probe || now - this.lastProbeAt < 1000) return;
    this.lastProbeAt = now;
    this.probe = this.send({ ...this.current(), active: false, sequence: ++this.sequence.last }).then(result => {
      if (this.closed) return;
      this.pairing = result.pairing_id;
      this.revision(result.revision);
      if (this.current().active) this.report();
    }, () => { /* 重连、恢复或续约时再探测。 */ }).finally(() => { this.probe = undefined; });
  }

  close(release = false): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.retry);
    if (release && this.pairing) void this.send({ ...this.current(), active: false, pairing_id: this.pairing,
      sequence: ++this.sequence.last }).catch(() => {});
  }
}
