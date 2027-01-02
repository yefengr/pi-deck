import { ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_IN_FLIGHT } from "@pi-air/protocol/session";
import { AttachmentUploadError, type UploadState } from "./attachment-upload-types";

type Release = () => void;

// 页面共享 FIFO。切片前即占额度，慢切片即使取消也要等读取实际结束再释放。
class PageUploadWindow {
  private used = 0;
  private readonly waiting = new Set<() => void>();

  acquire(signal: AbortSignal): Promise<Release> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const abort = () => {
        this.waiting.delete(grant);
        reject(signal.reason);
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
      if (this.used < ATTACHMENT_MAX_IN_FLIGHT) grant();
      else {
        this.waiting.add(grant);
        signal.addEventListener("abort", abort, { once: true });
      }
    });
  }
}

const pageWindow = new PageUploadWindow();

export class AttachmentWindowRetry extends Error {
  constructor(readonly failure: AttachmentUploadError) {
    super(failure.message);
  }
}

type WindowOptions = {
  file: File;
  confirmed: () => number;
  send: (offset: number, bytes: Uint8Array, signal: AbortSignal) => Promise<UploadState>;
  confirm: (state: UploadState, end: number) => void;
  signal: AbortSignal;
};

export async function uploadAttachmentWindow({ file, confirmed, send, confirm, signal: parent }: WindowOptions): Promise<UploadState | undefined> {
  const window = new AbortController();
  const signal = AbortSignal.any([parent, window.signal]);
  const pending = new Map<number, Promise<void>>();
  let complete: UploadState | undefined;

  function failed(error: unknown, offset?: number): void {
    if (signal.aborted) return;
    const gap = offset !== undefined && offset > confirmed() && pending.has(confirmed());
    const retryable = error instanceof AttachmentUploadError && (
      error.code === "busy" || error.code === "timeout" || (error.code === "offset_mismatch" && gap)
    );
    window.abort(retryable ? new AttachmentWindowRetry(error) : error);
  }

  try {
    // 同一文件只读完一个切片才排下一个，回执可以并行且乱序到达。
    for (let offset = confirmed(); offset < file.size; offset += ATTACHMENT_CHUNK_BYTES) {
      const release = await pageWindow.acquire(signal);
      try {
        signal.throwIfAborted();
        const end = Math.min(offset + ATTACHMENT_CHUNK_BYTES, file.size);
        const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
        signal.throwIfAborted();
        if (bytes.byteLength !== end - offset) throw new AttachmentUploadError("invalid_upload");
        const request = send(offset, bytes, signal).then((state) => {
          signal.throwIfAborted();
          confirm(state, end);
          if (state.status === "complete") complete = state;
        }).catch((error: unknown) => failed(error, offset)).finally(() => {
          pending.delete(offset);
          release();
        });
        pending.set(offset, request);
      } catch (error) {
        release();
        throw error;
      }
    }
  } catch (error) {
    failed(error);
  }
  await Promise.all(pending.values());
  signal.throwIfAborted();
  return complete;
}
