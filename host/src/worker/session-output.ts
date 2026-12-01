import { encodeServerFrameV2, getUtf8ByteLengthV2, MAX_FRAGMENT_DECODE_BYTES, type ServerFrame, type TimelineEvent } from '@pi-deck/protocol/session';

export type OutputFrame = (frame: ServerFrame) => Promise<boolean>;
const LIVE_QUEUE_BYTES = 1024 * 1024;
const LIVE_QUEUE_FRAMES = 128;
const DIRECT_EVENT_BYTES = 256 * 1024;

/** SDK 事件监听不能 await；积压超限时结束本次输出，正式记录由重同步补齐。 */
export class SessionOutput {
  private readonly queued: { frame: ServerFrame; bytes: number }[] = [];
  private bytes = 0;
  private draining?: Promise<void>;
  private active = true;

  constructor(private readonly emit: OutputFrame, private readonly overflow?: () => void) {}

  output(frame: ServerFrame): void {
    if (!this.active) return;
    const bytes = getUtf8ByteLengthV2(frame);
    if (bytes + this.bytes > LIVE_QUEUE_BYTES || this.queued.length >= LIVE_QUEUE_FRAMES) { this.stop(); this.overflow?.(); return; }
    this.bytes += bytes;
    this.queued.push({ frame, bytes });
    this.draining ??= this.drain().finally(() => { this.draining = undefined; if (this.queued.length) this.restart(); });
  }

  timeline(event: TimelineEvent): void {
    if (!this.active) return;
    if (getUtf8ByteLengthV2(event) <= DIRECT_EVENT_BYTES) {
      this.output({ type: 'timeline_event', protocol_version: 2, session_id: event.session_id, leaf_id: event.leaf_id, event });
      return;
    }
    const data = Buffer.from(JSON.stringify(event));
    if (data.length > LIVE_QUEUE_BYTES) { this.stop(); this.overflow?.(); return; }
    for (let offset = 0, index = 0; this.active && offset < data.length; offset += MAX_FRAGMENT_DECODE_BYTES, ++index) {
      const part = data.subarray(offset, offset + MAX_FRAGMENT_DECODE_BYTES);
      this.output({ type: 'timeline_event_fragment', protocol_version: 2, session_id: event.session_id, leaf_id: event.leaf_id,
        event_id: event.event_id, index, data_base64: part.toString('base64'), final: offset + part.length === data.length });
    }
  }

  stop(): void {
    this.active = false;
    this.queued.length = 0;
    this.bytes = 0;
  }

  async flush(): Promise<boolean> {
    while (this.draining) await this.draining;
    return this.active;
  }

  private restart(): void {
    this.draining = this.drain().finally(() => { this.draining = undefined; if (this.queued.length) this.restart(); });
  }

  private async drain(): Promise<void> {
    while (this.active && this.queued.length) {
      const item = this.queued.shift()!;
      let accepted = false;
      try {
        encodeServerFrameV2(item.frame);
        accepted = await this.emit(item.frame);
      } catch { /* 编码或输出失败时由请求返回明确的重同步信号。 */ }
      if (!this.active) return;
      this.bytes -= item.bytes;
      if (!accepted) this.stop();
    }
  }
}
