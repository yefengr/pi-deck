import { randomUUID } from 'node:crypto';
import { CONTROL_VERSION } from '@pi-air/protocol/control';
import { encodeFileFrame, FILE_FRAME_BYTES, type FileRoute, type OuterFrame } from '@pi-air/protocol/outer';
import type WebSocket from 'ws';
import type { ControlContext } from './control.js';
import { readSessionRange, type RangeRequest } from './session-resources.js';

type Input = Extract<FileRoute<'relayToHost'>, { op: 'read' }>;
type Ack = Extract<OuterFrame<'relayToHost'>, { type: 'route_ack' }>;
type Output = { owner: string; channel: string; id: string; packet: Uint8Array; valid: () => boolean };
const HIGH = 4 * FILE_FRAME_BYTES;
const LOW = 2 * FILE_FRAME_BYTES;
const ACK_MS = 5_000;
const BUSY_MS = 100;
const MAX_IN_FLIGHT = 32; // 8 个句柄，各四个在办；不借用普通控制请求额度。

/** 每条连接独享；回程拒绝后只留短暂限发时间，不留原块，也不向其他窗口重发。 */
export class RelayDownloads {
  private readonly queue: Output[] = [];
  private readonly pending = new Map<string, { owner: string; channel: string; timer: NodeJS.Timeout }>();
  private readonly busy = new Map<string, number>();
  private blocked = false;
  private scheduled = false;
  private reading = 0;

  constructor(private readonly ctx: ControlContext, private readonly ws: WebSocket, private readonly signal: AbortSignal) {
    signal.addEventListener('abort', () => {
      this.queue.length = 0;
      for (const ack of this.pending.values()) clearTimeout(ack.timer);
      this.pending.clear();
      this.busy.clear();
    }, { once: true });
  }

  revoke(owner: string): void {
    for (const [id, ack] of this.pending) if (ack.owner === owner) {
      clearTimeout(ack.timer);
      this.pending.delete(id);
    }
    for (let index = this.queue.length - 1; index >= 0; index--) {
      if (this.queue[index]!.owner === owner) this.queue.splice(index, 1);
    }
  }

  acknowledge(ack: Ack): void {
    const entry = this.pending.get(ack.route_id);
    if (!entry) return;
    this.pending.delete(ack.route_id);
    clearTimeout(entry.timer);
    if (ack.outcome === 'busy') {
      for (const [id, until] of this.busy) if (until <= Date.now()) this.busy.delete(id);
      if (this.busy.size < MAX_IN_FLIGHT) this.busy.set(entry.channel, Date.now() + BUSY_MS);
    }
  }

  async accept(route: Input, frame: RangeRequest | Omit<RangeRequest, 'length' | 'protocol_version' | 'type'>, valid: () => boolean): Promise<void> {
    const owner = route.source_owner_id;
    const channel = route.return_id;
    if (this.reading + this.queue.length + this.pending.size >= MAX_IN_FLIGHT || this.throttled(channel)) return;
    this.reading++;
    try {
      const result = 'length' in frame
        ? await readSessionRange(this.ctx, owner, frame, this.signal).catch(() => ({ code: 'invalid_transfer' as const }))
        : { code: 'invalid_transfer' as const };
      if (!valid() || this.signal.aborted || this.throttled(channel)) return;
      const id = randomUUID();
      const common = { protocol_version: CONTROL_VERSION, in_reply_to: frame.id, target_channel_id: frame.channel_id,
        slot_id: frame.slot_id, session_id: frame.session_id, transfer_id: frame.transfer_id, offset: frame.offset };
      const packet = encodeFileFrame('hostToRelay', {
        route: { type: 'route', purpose: 'control', device_id: route.device_id, target: route.target, target_owner_id: owner,
          traffic_class: 'bulk', route_id: id, return_id: channel, op: 'code' in result ? 'read_error' : 'data' },
        header: 'code' in result ? { ...common, type: 'read_error', code: result.code }
          : { ...common, type: 'data', length: result.bytes.byteLength, sha256: result.sha256 },
        bytes: 'code' in result ? new Uint8Array() : result.bytes,
      });
      const current = 'code' in result ? valid : this.guard(valid, result.current);
      this.queue.push({ owner, channel, id, packet, valid: current });
      this.wake();
    } finally { this.reading--; }
  }

  private guard(valid: () => boolean, current: () => boolean) { return () => valid() && current(); }
  private throttled(channel: string) { return (this.busy.get(channel) ?? 0) > Date.now(); }

  wake(): void {
    if (this.scheduled || !this.queue.length || this.signal.aborted) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      const item = this.queue[0];
      if (!item || this.signal.aborted) return;
      const amount = this.ws.bufferedAmount;
      this.blocked = (this.blocked && amount > LOW) || amount + item.packet.byteLength > HIGH;
      if (this.blocked) return; // 文本及二进制的写回调都能唤醒。
      this.queue.shift();
      try {
        if (!item.valid() || this.throttled(item.channel)) return;
        const { owner, channel, id } = item;
        this.ws.send(item.packet, error => { if (error) this.ws.terminate(); else this.wake(); });
        this.pending.set(id, { owner, channel, timer: setTimeout(() => this.pending.delete(id), ACK_MS).unref() });
      } catch { this.ws.terminate(); }
      finally { this.wake(); }
    });
  }
}
