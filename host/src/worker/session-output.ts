import {
  boundedJsonByteLength, encodeServerFrameV2, getUtf8ByteLengthV2, MAX_FRAGMENT_DECODE_BYTES,
  TimelinePartialSchema, type ServerFrame, type TimelineEvent,
} from '@pi-deck/protocol/session';
import { MAX_PARTIAL_DELTA_CHARS } from './timeline/partial_delta.js';

export type OutputFrame = (frame: ServerFrame) => Promise<boolean>;
const LIVE_QUEUE_BYTES = 1024 * 1024;
const LIVE_QUEUE_FRAMES = 128;
const DIRECT_EVENT_BYTES = 256 * 1024;

type TextDelta = Extract<ServerFrame, { kind: 'assistant' | 'thinking'; type: 'timeline_partial' }> & { delta: string };
type QueuedFrame = { frame: ServerFrame; bytes: number; merged?: { chunks: string[]; chars: number } };

function isTextDelta(frame: ServerFrame): frame is TextDelta {
  return frame.type === 'timeline_partial' && (frame.kind === 'assistant' || frame.kind === 'thinking')
    && frame.status === 'delta' && typeof frame.delta === 'string' && !('blocks' in frame);
}

function appendedDeltaBytes(delta: string, lastChunk: string): number | null {
  const bytes = boundedJsonByteLength(delta, DIRECT_EVENT_BYTES);
  if (bytes === null) return null;
  const last = lastChunk.charCodeAt(lastChunk.length - 1);
  const first = delta.charCodeAt(0);
  const joinsSurrogates = last >= 0xD800 && last <= 0xDBFF && first >= 0xDC00 && first <= 0xDFFF;
  // 拼接不增加 JSON 引号；跨片段配对时两个 6 字节转义合为 4 字节。
  return bytes - 2 - (joinsSurrogates ? 8 : 0);
}

/** SDK 事件监听不能 await；积压超限时结束本次输出，正式记录由重同步补齐。 */
export class SessionOutput {
  private readonly queued: QueuedFrame[] = [];
  private bytes = 0;
  private draining?: Promise<void>;
  private active = true;

  constructor(private readonly emit: OutputFrame, private readonly overflow?: () => void) {}

  output(frame: ServerFrame): void {
    if (!this.active || this.tryMergeDelta(frame)) return;
    const bytes = getUtf8ByteLengthV2(frame);
    if (bytes + this.bytes > LIVE_QUEUE_BYTES || this.queued.length >= LIVE_QUEUE_FRAMES) { this.stop(); this.overflow?.(); return; }
    this.bytes += bytes;
    this.queued.push({ frame, bytes });
    this.draining ??= this.drain().finally(() => { this.draining = undefined; if (this.queued.length) this.restart(); });
  }

  private tryMergeDelta(frame: ServerFrame): boolean {
    if (!isTextDelta(frame)) return false;
    const tail = this.queued.at(-1);
    if (!tail || !isTextDelta(tail.frame)) return false;
    const previous = tail.frame;
    if (previous.session_id !== frame.session_id || previous.leaf_id !== frame.leaf_id
      || previous.group_id !== frame.group_id || previous.partial_id !== frame.partial_id
      || previous.kind !== frame.kind || previous.protocol_version !== frame.protocol_version) return false;

    const chars = (tail.merged?.chars ?? previous.delta.length) + frame.delta.length;
    if (chars > MAX_PARTIAL_DELTA_CHARS) return false;
    const extraBytes = appendedDeltaBytes(frame.delta, tail.merged?.chunks.at(-1) ?? previous.delta);
    // 沿用直发预算，防止大量 JSON 转义字符合并后经 base64 编码超出下游 Owner 推送额度。
    if (extraBytes === null || tail.bytes + extraBytes > DIRECT_EVENT_BYTES || this.bytes + extraBytes > LIVE_QUEUE_BYTES) return false;
    // 原本会在发送时拒绝的非法帧，不能因为合并而丢掉其非法字段。
    if (!TimelinePartialSchema.safeParse(frame).success
      || (!tail.merged && !TimelinePartialSchema.safeParse(previous).success)) return false;

    // 保留片段直到派发，避免逐次重扫或复制已排队的长文本。
    const merged = tail.merged ??= { chunks: [previous.delta], chars };
    if (frame.delta.length) merged.chunks.push(frame.delta);
    merged.chars = chars;
    tail.bytes += extraBytes;
    this.bytes += extraBytes;
    return true;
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
        const frame = item.merged && isTextDelta(item.frame)
          ? { ...item.frame, delta: item.merged.chunks.join('') } : item.frame;
        encodeServerFrameV2(frame);
        accepted = await this.emit(frame);
      } catch { /* 编码或输出失败时由请求返回明确的重同步信号。 */ }
      if (!this.active) return;
      this.bytes -= item.bytes;
      if (!accepted) this.stop();
    }
  }
}
