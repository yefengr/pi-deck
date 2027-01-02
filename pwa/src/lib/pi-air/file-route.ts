import { encodeFileFrame, FILE_FRAME_BYTES, type FileFrame, type OuterFrame } from "@pi-air/protocol/outer";

export type UploadHeader = Extract<FileFrame<"ownerToRelay">["header"], { type: "upload" }>;
export type ReadHeader = Extract<FileFrame<"ownerToRelay">["header"], { type: "read" }>;
export type FileReply = FileFrame<"relayToOwner">;
type Ack = Extract<OuterFrame<"relayToOwner">, { type: "route_ack" }>;
export type FileOutcome = Ack["outcome"] | "timeout";
export interface FileCallbacks {
  signal: AbortSignal;
  sent(): void;
  admitted(outcome: FileOutcome): void;
}
export type SendUpload = (header: UploadHeader, bytes: Uint8Array, callbacks: FileCallbacks) => boolean;

type Pending = { id: string; packet: Uint8Array<ArrayBuffer>; callbacks: FileCallbacks; valid: () => boolean };
const HIGH = 4 * FILE_FRAME_BYTES;
const LOW = 2 * FILE_FRAME_BYTES;
const MAX_PENDING = 8;
const CHECK_MS = 12;
const ACK_MS = 5_000;

/** 单代连接的本地排队与逐跳回执。业务先结算时，调用者 abort，迟到的 ACK 不再驱动业务。 */
export class FileRoutes {
  private readonly queue: Pending[] = [];
  private readonly pending = new Map<string, (outcome?: FileOutcome) => void>();
  private scheduled = false;
  private blocked = false;
  private wake?: ReturnType<typeof setTimeout>;
  constructor(private readonly socket: { readonly bufferedAmount?: number; send(data: Uint8Array<ArrayBuffer>): void }) {}

  send(frame: FileFrame<"ownerToRelay">, callbacks: FileCallbacks, valid: () => boolean): boolean {
    const id = frame.route.route_id;
    if (callbacks.signal.aborted || this.pending.has(id) || !valid()) return false;
    if (this.pending.size >= MAX_PENDING) {
      callbacks.admitted("busy");
      return true;
    }
    const packet = encodeFileFrame("ownerToRelay", frame);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const abort = () => settle();
    const settle = (outcome?: FileOutcome) => {
      if (!this.pending.delete(id)) return;
      clearTimeout(timeout);
      callbacks.signal.removeEventListener("abort", abort);
      const index = this.queue.findIndex(item => item.id === id);
      if (index !== -1) this.queue.splice(index, 1);
      if (!this.queue.length) {
        clearTimeout(this.wake);
        this.wake = undefined;
      }
      if (outcome) callbacks.admitted(outcome);
    };
    this.pending.set(id, settle);
    callbacks.signal.addEventListener("abort", abort, { once: true });
    this.queue.push({ id, valid, packet, callbacks: { ...callbacks, sent() {
      timeout = setTimeout(() => settle("timeout"), ACK_MS);
      callbacks.sent();
    } } });
    this.schedule();
    return true;
  }

  ack({ route_id, outcome }: Ack) { this.pending.get(route_id)?.(outcome); }
  close() {
    clearTimeout(this.wake);
    for (const settle of [...this.pending.values()]) settle("closed");
  }

  private schedule() {
    if (this.scheduled || this.wake !== undefined || !this.queue.length) return;
    if (this.blocked && (this.socket.bufferedAmount ?? 0) > LOW) {
      this.wake = setTimeout(() => { this.wake = undefined; this.schedule(); }, CHECK_MS);
      return;
    }
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      const next = this.queue[0];
      if (!next) return;
      const amount = this.socket.bufferedAmount ?? 0;
      this.blocked = (this.blocked && amount > LOW) || amount + next.packet.byteLength > HIGH;
      if (!this.blocked) {
        this.queue.shift();
        try {
          if (!next.valid()) this.pending.get(next.id)?.("closed");
          else {
            this.socket.send(next.packet);
            next.callbacks.sent();
          }
        } catch { this.pending.get(next.id)?.("closed"); }
      }
      this.schedule();
    });
  }
}
