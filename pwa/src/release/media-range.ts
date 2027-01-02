import { isAppPath } from "./resource-paths";

export const MEDIA_ROOT = "/_air_media/v1/";
export const MEDIA_REQUEST = "PI_AIR_MEDIA_V1";
export const MEDIA_TYPES = ["video/mp4", "audio/mpeg", "audio/mp4", "audio/wav"];
const HANDLE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CHUNK = 256 * 1024;
const HANDSHAKE_TIMEOUT = 2_000;
const PORT_TIMEOUT = 30_000;
const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const unavailable = () => new Response(null, { status: 404, headers: HEADERS });

// 统一使用半开区间，避免末块或后缀多取一字节。
export function mediaRange(header: string | null, size: number) {
  if (header === null) return { start: 0, end: size };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || !size || (!match[1] && !match[2])) return;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return;
  if (!match[1]) return last ? { start: Math.max(0, size - last), end: size } : undefined;
  if (first >= size || (match[2] && last < first)) return;
  return { start: first, end: !match[2] || last >= size ? size : last + 1 };
}

// 每次 fetch 只有一个端口，元信息与每次 pull 都仅有一个未完成请求。
async function streamFromPage(request: Request, page: Client, handle: string): Promise<Response> {
  const { port1, port2 } = new MessageChannel();
  let closed = false;
  let fail: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let body: ReadableStreamDefaultController<Uint8Array> | undefined;
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    request.signal.removeEventListener("abort", abort);
    fail?.();
    port1.postMessage({ type: "close" });
    port1.close();
  }
  function abort() {
    if (closed) return;
    close();
    body?.error(new Error("Media request expired"));
  }
  function wait(timeout = PORT_TIMEOUT): Promise<unknown> {
    if (closed) return Promise.reject(new Error("Media request closed"));
    clearTimeout(timer);
    timer = setTimeout(abort, timeout);
    return new Promise((resolve, reject) => {
      fail = () => reject(new Error("Media request cancelled"));
      port1.onmessageerror = abort;
      port1.onmessage = (event) => {
        if (!fail) return abort();
        fail = undefined;
        resolve(event.data);
      };
    });
  }
  try {
    if (request.signal.aborted) throw new Error();
    request.signal.addEventListener("abort", abort, { once: true });
    page.postMessage({ type: MEDIA_REQUEST, handle, destination: request.destination }, [port2]);
    const meta = await wait(HANDSHAKE_TIMEOUT) as { size: number; mime: string };
    if (!Number.isSafeInteger(meta?.size) || meta.size <= 0 || !MEDIA_TYPES.includes(meta.mime) ||
      !meta.mime.startsWith(`${request.destination}/`)) throw new Error();
    const range = request.headers.get("Range");
    const segment = mediaRange(range, meta.size);
    const headers = new Headers({ ...HEADERS, "Accept-Ranges": "bytes", "Content-Type": meta.mime });
    if (!segment) {
      close();
      headers.set("Content-Range", `bytes */${meta.size}`);
      return new Response(null, { status: 416, headers });
    }
    const { start, end } = segment;
    headers.set("Content-Length", String(end - start));
    if (range) headers.set("Content-Range", `bytes ${start}-${end - 1}/${meta.size}`);
    const init = { status: range ? 206 : 200, headers };
    if (request.method === "HEAD") {
      close();
      return new Response(null, init);
    }
    let offset = start;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { body = controller; },
      async pull(controller) {
        try {
          const length = Math.min(CHUNK, end - offset);
          port1.postMessage({ type: "pull", offset, length });
          const buffer = await wait();
          if (closed || !(buffer instanceof ArrayBuffer) || buffer.byteLength !== length) throw new Error();
          controller.enqueue(new Uint8Array(buffer));
          offset += length;
          if (offset === end) {
            controller.close();
            close();
          }
        } catch { abort(); }
      },
      cancel: close,
    }, { highWaterMark: 0 }), init);
  } catch {
    close();
    return unavailable();
  }
}

async function respond(scope: ServiceWorkerGlobalScope, event: FetchEvent, url: URL) {
  const { request, clientId } = event;
  const handle = url.pathname.slice(MEDIA_ROOT.length);
  if (!clientId || request.mode === "navigate" || !["audio", "video"].includes(request.destination) ||
      !["GET", "HEAD"].includes(request.method) || url.search || !url.pathname.startsWith(MEDIA_ROOT) || !HANDLE.test(handle)) return unavailable();
  const page = await scope.clients.get(clientId);
  if (!page || page.type !== "window" || page.id !== clientId) return unavailable();
  const source = new URL(page.url);
  if (source.origin !== scope.location.origin || !isAppPath(source.pathname)) return unavailable();
  return streamFromPage(request, page, handle);
}

export function interceptMedia(scope: ServiceWorkerGlobalScope, event: FetchEvent) {
  const url = new URL(event.request.url);
  if (url.origin !== scope.location.origin || !url.pathname.startsWith("/_air_media/")) return false;
  event.stopImmediatePropagation();
  event.respondWith(respond(scope, event, url).catch(unavailable));
  return true;
}
