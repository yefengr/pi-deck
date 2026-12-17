import { MAX_CONTROL_PAGE_ITEMS } from "@pi-deck/protocol/control";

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
  private timedOut = false;
  private consumedEvents = 0;
  private requestCount = 0;
  private receivedFragments = 0;
  private readonly startedFragments = new WeakSet<object>();
  private extraFragment?: object;

  get remainingEvents(): number {
    return MAX_HISTORY_EVENTS - this.consumedEvents;
  }

  get requests(): number {
    return this.requestCount;
  }

  /** 仅统计本轮新取得且尚未完成事件的分片，不把请求或重试当成进展。 */
  get fragmentProgress(): number {
    return this.receivedFragments;
  }

  /** Control 新页必须预留整页额度；不足时由调用方串行开启下一轮。 */
  get controlPageExhausted(): boolean {
    return this.exhausted || this.remainingEvents < MAX_CONTROL_PAGE_ITEMS;
  }

  /** 相邻读取先查包含边界的本地页；遇到缺口还需给一整页远端响应留足额度。 */
  get controlAdjacentExhausted(): boolean {
    return this.exhausted || this.remainingEvents < MAX_CONTROL_PAGE_ITEMS * 2 + 1;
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
    this.receivedFragments += 1;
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
        // 定时器按整数毫秒调度。超时一经触发就结束本轮，不能因时钟仍有小数余量而自动续片。
        this.timedOut = true;
        clearTimeout(timer);
        reject(new HistoryBudgetExceeded());
        controller.abort();
      };
      const timer = setTimeout(expire, Math.ceil(this.remainingTime));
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
    return this.timedOut ? 0 : this.deadline - performance.now();
  }
}

/** 首次打开与正在阅读的接管都需要完整事件。只在本轮续到了新片时继续，超时仍走原有恢复流程。 */
export async function readThroughFragments<T>(budget: HistoryReadBudget, read: (round: HistoryReadBudget) => Promise<T>) {
  for (;;) {
    const fragments = budget.fragmentProgress;
    try {
      return { value: await read(budget), budget };
    } catch (error) {
      if (!(error instanceof HistoryBudgetExceeded) || budget.remainingTime <= 0 || budget.fragmentProgress === fragments) throw error;
      budget = new HistoryReadBudget();
    }
  }
}
