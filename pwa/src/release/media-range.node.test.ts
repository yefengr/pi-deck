import { describe, expect, it, vi } from "vitest";
import { interceptMedia, mediaRange, MEDIA_ROOT } from "./media-range";

const origin = "https://app.invalid";
const handle = "a5042aba-b1e3-4a5f-a919-38f9b436542e";
const bytes = new Uint8Array([10, 20, 30, 40]);

function harness(source = "/app/settings") {
  const pulls: number[][] = [];
  const postMessage = vi.fn((_message: unknown, [port]: MessagePort[]) => {
    port.onmessage = ({ data }) => {
      if (data.type === "close") return port.close();
      pulls.push([data.offset, data.length]);
      port.postMessage(bytes.slice(data.offset, data.offset + data.length).buffer);
    };
    port.postMessage({ size: bytes.length, mime: "video/mp4" });
  });
  const get = vi.fn(async () => ({ id: "page", type: "window", url: new URL(source, origin).href, postMessage }));
  const scope = { location: { origin }, clients: { get } } as unknown as ServiceWorkerGlobalScope;
  function load(range?: string, overrides: Partial<Request> = {}, clientId = "page") {
    const request = { url: origin + MEDIA_ROOT + handle, mode: "no-cors", destination: "video", method: "GET",
      signal: new AbortController().signal, headers: new Headers(range ? { Range: range } : {}), ...overrides };
    let response: Promise<Response> | undefined;
    const stopImmediatePropagation = vi.fn();
    const handled = interceptMedia(scope, { clientId, request, stopImmediatePropagation,
      respondWith: (reply: Promise<Response>) => { response = reply; } } as unknown as FetchEvent);
    expect(stopImmediatePropagation).toHaveBeenCalledTimes(handled ? 1 : 0);
    return response;
  }
  return { get, postMessage, pulls, load };
}

describe("同源媒体 Range", () => {
  it.each(["bytes=4-", "bytes=3-2", "bytes=-0", "bytes=-", "bytes=0-1,3-", "items=1-2", "bytes=1.5-", "bytes=1-1e2",
    "bytes=9007199254740993-"])("拒绝 %s", value => expect(mediaRange(value, 4)).toBeUndefined());

  it.each([["bytes=0-1", 0, 2], ["bytes=2-", 2, 4], ["bytes=-1", 3, 4], ["bytes=-9", 0, 4], ["bytes=1-10", 1, 4]] as const)(
    "只在消费时读取 %s", async (range, start, end) => {
      const { load, pulls } = harness();
      const response = await load(range)!;
      expect(response.status).toBe(206);
      expect(response.headers.get("Content-Range")).toBe(`bytes ${start}-${end - 1}/4`);
      expect(response.headers.get("Content-Length")).toBe(String(end - start));
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(pulls).toEqual([]);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes.slice(start, end));
      expect(pulls).toEqual([[start, end - start]]);
    });

  it("HEAD、416 不读正文；无范围可流式返回", async () => {
    const { load, pulls } = harness();
    const head = await load("bytes=0-1", { method: "HEAD" })!;
    expect(head.status).toBe(206);
    expect(head.body).toBeNull();
    const invalid = await load("bytes=4-")!;
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("Content-Range")).toBe("bytes */4");
    expect(pulls).toEqual([]);
    const response = await load()!;
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("空 clientId、导航、非媒体目的、非 GET/HEAD 不触达页面", async () => {
    const { load, get } = harness();
    expect((await load(undefined, {}, ""))?.status).toBe(404);
    for (const invalid of [{ mode: "navigate" }, { destination: "" }, { method: "POST" }] as const) {
      expect((await load(undefined, invalid))?.status).toBe(404);
    }
    expect(load(undefined, { url: origin + "/app" })).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });

  it.each(["/", "/app/_push/", "/application", "https://other.invalid/app"])("拒绝非应用页面 %s", async source => {
    const { load, postMessage } = harness(source);
    expect((await load())?.status).toBe(404);
    expect(postMessage).not.toHaveBeenCalled();
  });
});
