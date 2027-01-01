import { FILE_FRAME_BYTES } from '@pi-air/protocol/outer';

const HIGH_WATER = 4 * FILE_FRAME_BYTES;
const LOW_WATER = 2 * FILE_FRAME_BYTES;

/** 文件块共享连接的实际待写字节；只在跨过高水位后启用滞回。 */
export class FileBackpressure {
  private readonly high: number;
  private readonly low: number;
  private paused = false;
  private resume?: NodeJS.Immediate;

  constructor(capacity: number) {
    this.high = Math.min(HIGH_WATER, capacity);
    this.low = Math.min(LOW_WATER, Math.floor(this.high / 2));
  }

  accepts(bytes: number): boolean {
    return bytes <= this.high;
  }

  allows(pending: number, bytes: number): boolean {
    if (this.resume) return false;
    if (this.paused && pending > this.low) return false;
    this.paused = pending + bytes > this.high;
    return !this.paused;
  }

  /** ws 可能在一次 I/O 回调内交付多条消息，下一轮再允许发文件块。 */
  yield(wake: () => void): void {
    this.resume = setImmediate(() => {
      this.resume = undefined;
      wake();
    }).unref();
  }

  close(): void {
    if (this.resume) clearImmediate(this.resume);
    this.resume = undefined;
  }
}
