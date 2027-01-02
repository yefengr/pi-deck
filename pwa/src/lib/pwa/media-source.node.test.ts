import { afterEach, describe, expect, it, vi } from "vitest";
import { interceptMedia, MEDIA_REQUEST } from "../../release/media-range";
import { createMediaSource } from "./media-source";

const origin = "https://app.invalid";

function setup() {
  const controller = {} as ServiceWorker;
  const workers = Object.assign(new EventTarget(), { controller });
  const send = (data: unknown, ports: MessagePort[], source = controller, senderOrigin = origin) => {
    workers.dispatchEvent(Object.assign(new Event("message"), { source, origin: senderOrigin, data, ports }));
  };
  vi.stubGlobal("navigator", { serviceWorker: workers });
  vi.stubGlobal("location", { origin });
  const scope = { location: { origin }, clients: { get: async () => ({ id: "page", url: `${origin}/app`,
    type: "window", postMessage: send }) } } as unknown as ServiceWorkerGlobalScope;
  const source = (byte: number) => {
    const read = vi.fn(async () => new Uint8Array([0, byte, 0]).subarray(1, 2));
    return Object.assign(createMediaSource(controller, { size: 1, mime: "video/mp4", valid: () => true, read }), { read });
  };
  function fetchMedia(path: string) {
    const request = { url: origin + path, destination: "video", method: "GET", headers: new Headers(),
      signal: new AbortController().signal };
    let response!: Promise<Response>;
    interceptMedia(scope, { request, clientId: "page", stopImmediatePropagation() {},
      respondWith(reply: Promise<Response>) { response = reply; } } as unknown as FetchEvent);
    return response;
  }
  return { source, fetchMedia, send };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("页面媒体桥", () => {
  it("同页两个句柄独立消费；目标句柄不存在时不借用其他源", async () => {
    const { source, fetchMedia, send } = setup();
    const a = source(10);
    const b = source(20);
    try {
      const first = await fetchMedia(a.url);
      const second = await fetchMedia(b.url);
      expect(a.read).not.toHaveBeenCalled();
      expect(b.read).not.toHaveBeenCalled();
      expect(new Uint8Array(await second.arrayBuffer())).toEqual(new Uint8Array([20]));
      expect(new Uint8Array(await first.arrayBuffer())).toEqual(new Uint8Array([10]));
      const postMessage = vi.fn();
      const port = { postMessage, close() {} } as unknown as MessagePort;
      send({ type: MEDIA_REQUEST, handle: "another", destination: "video" }, [port]);
      send({ type: MEDIA_REQUEST, handle: a.url.split("/").at(-1), destination: "video" }, [port], {} as ServiceWorker);
      expect(postMessage).not.toHaveBeenCalled();
    } finally { a.dispose(); b.dispose(); }
  });

  it("最多四个活动请求，取消归还名额且不读取未消费正文", async () => {
    const { source, fetchMedia } = setup();
    const a = source(10);
    try {
      const responses = await Promise.all(Array.from({ length: 4 }, () => fetchMedia(a.url)));
      expect((await fetchMedia(a.url)).status).toBe(404);
      expect(a.read).not.toHaveBeenCalled();
      await responses[0].body?.cancel();
      await vi.waitFor(() => expect(a.streams).toBe(3));
      const another = await fetchMedia(a.url);
      expect(another.status).toBe(200);
      await another.body?.cancel();
      await Promise.all(responses.slice(1).map(response => response.body?.cancel()));
      expect(a.read).not.toHaveBeenCalled();
    } finally { a.dispose(); }
  });
});
