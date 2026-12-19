const MAX_CONCURRENT = 6;

export function checkQuotaAbort(signal: AbortSignal) {
  signal.throwIfAborted();
}

export function waitForQuota<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const finish = () => signal.removeEventListener('abort', stop);
    const stop = () => { finish(); reject(signal.reason); };
    task.then((value) => { finish(); resolve(value); }, (error) => { finish(); reject(error); });
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

export class QuotaLimiter {
  private running = 0;

  get available(): boolean { return this.running < MAX_CONCURRENT; }

  async run(task: () => Promise<void>): Promise<void> {
    this.running++;
    try { await task(); }
    finally { this.running--; }
  }
}
