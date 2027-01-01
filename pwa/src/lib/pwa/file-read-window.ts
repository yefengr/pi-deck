import { FILE_BLOCK_BYTES, FILE_TRANSFER_MAX_BYTES } from "@pi-air/protocol/outer";
import { FileTransferError } from "./file-transfer-types";

export type ReadBlock = (transferId: string, offset: number, length: number, signal: AbortSignal) => Promise<Uint8Array>;

const MAX_IN_FLIGHT = 4;
const MAX_RETRIES = 3;
const BACKOFF_MS = 50;
type Release = () => void;

function abortError(signal: AbortSignal): FileTransferError {
  return signal.reason instanceof FileTransferError ? signal.reason : new FileTransferError("cancelled");
}

// 同页下载和播放共享 FIFO，每个任务只挂一个待分配位置，已到的乱序块仍占额度。
class PageReadWindow {
  private used = 0;
  private readonly waiting = new Set<() => void>();

  acquire(signal: AbortSignal): Promise<Release> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(abortError(signal));
      const abort = () => {
        this.waiting.delete(grant);
        reject(abortError(signal));
      };
      const grant = () => {
        this.waiting.delete(grant);
        signal.removeEventListener("abort", abort);
        ++this.used;
        resolve(() => {
          --this.used;
          this.waiting.values().next().value?.();
        });
      };
      if (this.used < MAX_IN_FLIGHT) grant();
      else {
        this.waiting.add(grant);
        signal.addEventListener("abort", abort, { once: true });
      }
    });
  }
}

const pageWindow = new PageReadWindow();

function whileCurrent<T>(then: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortError(signal));
    signal.addEventListener("abort", abort, { once: true });
    void then.then(value => {
      signal.removeEventListener("abort", abort);
      resolve(value);
    }, error => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
  });
}

async function backoff(retry: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await whileCurrent(new Promise<void>(resolve => { timer = setTimeout(resolve, BACKOFF_MS * 2 ** retry); }), signal);
  } finally { clearTimeout(timer); }
}

async function readWithRetry(read: ReadBlock, id: string, offset: number, length: number, signal: AbortSignal): Promise<Uint8Array> {
  for (let retry = 0; ; ++retry) {
    if (signal.aborted) throw abortError(signal);
    try {
      const bytes = await read(id, offset, length, signal);
      if (bytes.byteLength !== length) throw new FileTransferError("invalid_message");
      return bytes;
    } catch (error) {
      if (signal.aborted) throw abortError(signal);
      if (retry === MAX_RETRIES || !(error instanceof FileTransferError) || (error.code !== "busy" && error.code !== "timeout")) throw error;
      // 保留本位置预算，否则后到的块可能拿完预算并一直等待此缺口。
      await backoff(retry, signal);
    }
  }
}

/** 读取半开区间 [start, end)，只把经过校验的连续块交给消费方。 */
export async function readFileWindow(read: ReadBlock, transferId: string, start: number, end: number, parent: AbortSignal,
  consume: (offset: number, bytes: Uint8Array) => Promise<void>): Promise<void> {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || Object.is(start, -0) || end < start || end > FILE_TRANSFER_MAX_BYTES) {
    throw new FileTransferError("invalid_message");
  }
  const stop = new AbortController();
  const signal = AbortSignal.any([parent, stop.signal]);
  const pending = new Set<Promise<void>>();
  let previous = Promise.resolve();

  const fail = (error: unknown) => { if (!signal.aborted) stop.abort(error); };
  try {
    for (let offset = start; offset < end; offset += FILE_BLOCK_BYTES) {
      const length = Math.min(FILE_BLOCK_BYTES, end - offset);
      const release = await pageWindow.acquire(signal);
      const before = previous;
      const task = readWithRetry(read, transferId, offset, length, signal).then(async bytes => {
        await whileCurrent(before, signal);
        if (signal.aborted) throw abortError(signal);
        await consume(offset, bytes);
      }).catch(fail).finally(() => {
        pending.delete(task);
        release();
      });
      pending.add(task);
      previous = task;
    }
  } catch (error) { fail(error); }

  await Promise.all(pending);
  if (stop.signal.aborted) throw stop.signal.reason;
  if (parent.aborted) throw abortError(parent);
}
