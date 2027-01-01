import { FileTransferError } from "./file-transfer-types";

const FULL_READS = 4;
const waiting = new Set<() => void>();
let active = 0;

function claim() {
  active++;
  return () => {
    active--;
    waiting.values().next().value?.();
  };
}

/** 等到文件名额再 open，避免占用 Host 句柄等网窗。分块调度仍由 readFileWindow 负责。 */
export function admitRead(signal: AbortSignal) {
  signal.throwIfAborted();
  if (active < FULL_READS) return claim();
  return new Promise<() => void>((resolve, reject) => {
    const abort = () => {
      waiting.delete(grant);
      reject(new FileTransferError("cancelled"));
    };
    const grant = () => {
      waiting.delete(grant);
      signal.removeEventListener("abort", abort);
      resolve(claim());
    };
    signal.addEventListener("abort", abort, { once: true });
    waiting.add(grant);
  });
}

const RECONNECT_MS = 30_000;

/** 连续断开不能刷新时限。仅在成功消费新字节时结束本次恢复。 */
export class ReadRecovery {
  private deadline?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private resume?: () => void;

  interrupt(expire: () => void) {
    if (this.deadline !== undefined) return;
    this.deadline = Date.now() + RECONNECT_MS;
    this.timer = setTimeout(expire, RECONNECT_MS);
  }

  wait() {
    return new Promise<void>(resolve => { this.resume = resolve; });
  }

  wake() {
    this.resume?.();
    this.resume = undefined;
  }

  check() {
    if (this.deadline !== undefined && Date.now() >= this.deadline) throw new FileTransferError("disconnected");
  }

  clear() {
    this.wake();
    clearTimeout(this.timer);
    this.deadline = undefined;
  }
}
