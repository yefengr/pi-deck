const MAX_HISTORY_EVENTS = 320;
const MAX_HISTORY_REQUESTS = 8;
const MAX_FRAGMENT_CONTINUATIONS = 2;
const HISTORY_READ_DURATION_MS = 5_000;

export class HistoryBudgetExceeded extends Error {
  readonly name = "HistoryBudgetExceeded";

  constructor() {
    super("History read budget exceeded");
  }
}

/** 一次进入或主动续读共用；分片续取不会重新开始计时。 */
export class HistoryReadBudget {
  private readonly deadline = performance.now() + HISTORY_READ_DURATION_MS;
  private consumedEvents = 0;
  private requestCount = 0;
  private readonly startedFragments = new WeakSet<object>();
  private extraFragment?: object;

  get remainingEvents(): number {
    return MAX_HISTORY_EVENTS - this.consumedEvents;
  }

  get requests(): number {
    return this.requestCount;
  }

  /** 常规额度耗尽后，已开始的同一分片事件仍可能使用专用续片额度。 */
  get exhausted(): boolean {
    return this.remainingEvents === 0 || this.requestCount >= MAX_HISTORY_REQUESTS || this.remainingTime <= 0;
  }

  consumeEvents(count: number): void {
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("Invalid history event count");
    if (count > this.remainingEvents || this.remainingTime <= 0) throw new HistoryBudgetExceeded();
    this.consumedEvents += count;
  }

  /** 在发包前扣额度，失败和超时也不退回请求数。 */
  beginRequest(fragment?: object): void {
    if (this.remainingEvents === 0 || this.remainingTime <= 0) throw new HistoryBudgetExceeded();
    if (this.requestCount >= MAX_HISTORY_REQUESTS) {
      if (!fragment || !this.startedFragments.has(fragment)
        || (this.extraFragment !== undefined && this.extraFragment !== fragment)
        || this.requestCount >= MAX_HISTORY_REQUESTS + MAX_FRAGMENT_CONTINUATIONS) {
        throw new HistoryBudgetExceeded();
      }
      this.extraFragment = fragment;
    }
    this.requestCount += 1;
    if (fragment) this.startedFragments.add(fragment);
  }

  retainFragment(fragment: object): void {
    this.startedFragments.add(fragment);
  }

  completeFragment(fragment: object): void {
    this.startedFragments.delete(fragment);
  }

  /** 只约束等待；本地读取也可复用，不自动扣请求数或事件数。 */
  run<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.remainingTime <= 0) return Promise.reject(new HistoryBudgetExceeded());
    const controller = new AbortController();
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const expire = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new HistoryBudgetExceeded());
        controller.abort();
      };
      const timer = setTimeout(expire, this.remainingTime);
      const finish = (callback: () => void) => {
        if (settled) return;
        if (this.remainingTime <= 0) {
          expire();
          return;
        }
        settled = true;
        clearTimeout(timer);
        callback();
      };
      try {
        Promise.resolve(operation(controller.signal)).then(
          value => finish(() => resolve(value)),
          error => finish(() => reject(error)),
        );
      } catch (error) {
        finish(() => reject(error));
      }
    });
  }

  get remainingTime(): number {
    return this.deadline - performance.now();
  }
}
