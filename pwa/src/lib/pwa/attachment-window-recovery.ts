import { AttachmentUploadError } from "./attachment-upload-types";

const RECONNECT_MS = 30_000;
const MAX_RETRIES = 3;
const BACKOFF_MS = 50;

/** 仅在同一上传尝试内退避和重连；手动重试仍交由客户端原入口。 */
export class AttachmentWindowRecovery {
  private readonly timeout = new AbortController();
  private deadline?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private stalled?: { offset: number; count: number; error: AttachmentUploadError };
  readonly signal: AbortSignal;

  constructor(signal: AbortSignal) {
    this.signal = AbortSignal.any([signal, this.timeout.signal]);
  }

  get recovering(): boolean { return this.stalled !== undefined; }

  interrupt(): void {
    if (this.deadline !== undefined || this.signal.aborted) return;
    this.deadline = Date.now() + RECONNECT_MS;
    this.timer = setTimeout(() => this.expire(), RECONNECT_MS);
  }

  check(): void {
    if (this.deadline !== undefined && Date.now() >= this.deadline) this.expire();
    this.signal.throwIfAborted();
  }

  advanced(): void {
    this.stalled = undefined;
    this.close();
  }

  close(): void {
    clearTimeout(this.timer);
    this.deadline = undefined;
  }

  retry(offset: number, error: AttachmentUploadError, statusFailed: boolean): void {
    const count = this.stalled?.offset === offset ? this.stalled.count + 1 : 1;
    // 最后一次失败仍允许查证旧块实际落盘；确认位置没动就不再补发。
    if (statusFailed && count > MAX_RETRIES) throw error;
    this.stalled = { offset, count, error };
  }

  verify(): void {
    if (this.stalled && this.stalled.count > MAX_RETRIES) throw this.stalled.error;
  }

  async backoff(signal: AbortSignal): Promise<void> {
    if (!this.stalled) return;
    signal.throwIfAborted();
    const delay = BACKOFF_MS * 2 ** (Math.min(this.stalled.count, MAX_RETRIES) - 1);
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, delay);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  private expire(): void {
    this.timeout.abort(new AttachmentUploadError("timeout", true));
  }
}
