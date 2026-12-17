const MAX_CONCURRENT = 6;
const MAX_WAITING = 512;
const cancelled = () => new DOMException('额度查询已取消', 'AbortError');

export function checkQuotaAbort(signal: AbortSignal) {
  if (signal.aborted) throw cancelled();
}

export function waitForQuota<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const finish = () => signal.removeEventListener('abort', stop);
    const stop = () => { finish(); reject(cancelled()); };
    task.then((value) => { finish(); resolve(value); }, (error) => { finish(); reject(error); });
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

export class QuotaLimiter {
  private running = 0;
  private readonly waiting = new Set<() => void>();

  async run<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      checkQuotaAbort(signal);
      return await task();
    } finally {
      const next = this.waiting.values().next().value;
      if (next) next();
      else this.running--;
    }
  }

  private async acquire(signal: AbortSignal): Promise<void> {
    checkQuotaAbort(signal);
    if (this.running < MAX_CONCURRENT) {
      this.running++;
      return;
    }
    if (this.waiting.size >= MAX_WAITING) throw new Error('额度查询繁忙');
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        this.waiting.delete(start);
        signal.removeEventListener('abort', stop);
      };
      const start = () => { finish(); resolve(); };
      const stop = () => { finish(); reject(cancelled()); };
      this.waiting.add(start);
      signal.addEventListener('abort', stop, { once: true });
    });
  }
}
