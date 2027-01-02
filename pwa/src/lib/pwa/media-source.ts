import { MEDIA_REQUEST, MEDIA_ROOT, MEDIA_TYPES } from "../../release/media-range";

const MAX_STREAMS = 4;
const IDLE_MS = 35_000;
const BLOCK = 256 * 1024;

export interface MediaReader {
  size: number;
  mime: string;
  valid(): boolean;
  read(offset: number, length: number, signal: AbortSignal): Promise<Uint8Array>;
}

// 页面可暂扣 pull 而不读取 Host，也不把未交付的正文伪装成 EOF。
export function createMediaSource(controller: ServiceWorker, reader: MediaReader, take?: (bytes: number) => boolean) {
  const workers = navigator.serviceWorker;
  const handle = crypto.randomUUID();
  const active = new Set<{ close(): void; pump(): void }>();
  let disposed = false;
  const valid = () => !disposed && workers.controller === controller && reader.valid();
  if (!valid() || !MEDIA_TYPES.includes(reader.mime) || !Number.isSafeInteger(reader.size) || reader.size <= 0) {
    throw new Error("Media unavailable");
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    workers.removeEventListener("message", onRequest);
    workers.removeEventListener("controllerchange", change);
    for (const stream of active) stream.close();
  }
  function change() {
    if (workers.controller !== controller) dispose();
  }
  function onRequest(event: MessageEvent) {
    if (event.source !== controller || event.origin !== location.origin || event.data?.type !== MEDIA_REQUEST ||
        event.data.handle !== handle || event.ports.length !== 1) return;
    const [port] = event.ports;
    if (!valid() || event.data.destination !== reader.mime.split("/")[0] || active.size >= MAX_STREAMS) {
      port.postMessage(null);
      port.close();
      return;
    }
    const abort = new AbortController();
    let pending: { offset: number; length: number } | undefined;
    let reading = false;
    let next: number | undefined;
    const stream = { close, pump };
    let timer = setTimeout(close, IDLE_MS);
    function resetTimeout() {
      clearTimeout(timer);
      timer = setTimeout(close, IDLE_MS);
    }
    function close(notify = true) {
      if (!active.delete(stream)) return;
      clearTimeout(timer);
      abort.abort();
      if (notify) port.postMessage(null);
      port.close();
    }
    async function pump() {
      if (!pending) return;
      if (!valid()) return close();
      const { offset, length } = pending;
      if (take && !take(length)) return;
      pending = undefined;
      reading = true;
      resetTimeout();
      try {
        const bytes = await reader.read(offset, length, abort.signal);
        if (!valid() || abort.signal.aborted || bytes.byteLength !== length) return close();
        // 裁剪后的视图不能把底层块的其余数据一起移交。
        const buffer = bytes.buffer instanceof ArrayBuffer && bytes.buffer.byteLength === length ? bytes.buffer : bytes.slice().buffer;
        next = offset + length;
        reading = false;
        resetTimeout();
        port.postMessage(buffer, [buffer]);
      } catch { close(); }
    }
    active.add(stream);
    port.onmessageerror = () => close();
    port.onmessage = ({ data }) => {
      if (data?.type === "close") return close(false);
      if (!valid() || reading || pending || data?.type !== "pull") return close();
      const { offset, length } = data;
      if (!Number.isSafeInteger(offset) || offset < 0 || (next !== undefined && next !== offset) ||
        !Number.isSafeInteger(length) || length <= 0 || length > BLOCK || offset + length > reader.size) return close();
      pending = { offset, length };
      resetTimeout();
      void pump();
    };
    port.postMessage({ size: reader.size, mime: reader.mime });
  }
  workers.addEventListener("message", onRequest);
  workers.addEventListener("controllerchange", change);
  return { url: MEDIA_ROOT + handle, dispose, get streams() { return active.size; },
    wake() {
      // 拖动后的新 Range 优先用暂停预算，不误杀浏览器仍需要的并行索引请求。
      for (const stream of [...active].reverse()) void stream.pump();
    },
  };
}
