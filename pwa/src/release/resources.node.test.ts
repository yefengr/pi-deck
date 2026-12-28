import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { confirmedCacheKey } from "./resource-paths";
import { decodeResourceIndex, downloadBundle, markConfirmed, readCachedBundle, readCatalogText } from "./resources";

const origin = "http://127.0.0.1:4173";
const pwa = 12;
const html = '<div id="root"></div><script type="module" src="/versions/12/assets/main.js"></script>';
const js = 'console.log("hello");';
const indexPath = "/versions/12/index.json";
const htmlPath = "/versions/12/index.html";
const jsPath = "/versions/12/assets/main.js";
const digest = (body: string) => createHash("sha256").update(body).digest("hex");
const file = (path: string, body = js) => ({ path, bytes: Buffer.byteLength(body), sha256: digest(body) });
const index = { schema: 1, build: pwa, files: [file("index.html", html), file("assets/main.js")] };
const indexText = JSON.stringify(index);
const build = { pwa, cacheName: "pi-air-release-build-12-test", indexSha256: digest(indexText) };

function networkResponse(url: string, body: string, type: string, init?: { redirected?: boolean; url?: string }): Response {
  const response = new Response(body, { headers: { "Content-Type": type } });
  Object.defineProperties(response, { url: { value: init?.url ?? url }, redirected: { value: init?.redirected ?? false } });
  return response;
}

function transport(overrides: Record<string, (url: string) => Response> = {}) {
  const fetch = vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (overrides[path]) return overrides[path](url);
    if (path === indexPath) return networkResponse(url, indexText, "application/json");
    if (path === htmlPath) return networkResponse(url, html, "text/html; charset=utf-8");
    if (path === jsPath) return networkResponse(url, js, "application/javascript");
    throw new Error("Unexpected request");
  });
  return { origin, fetch };
}

function memoryCache() {
  const records = new Map<string, Response>();
  const cache = {
    put: vi.fn(async (path: string, response: Response) => { records.set(path, response); }),
    match: vi.fn(async (path: string) => records.get(path)?.clone()),
  };
  return { cache: cache as unknown as Cache, records };
}

describe("release resource index", () => {
  it("rejects an unknown field, wrong build, duplicate paths or an absent entry", () => {
    expect(decodeResourceIndex(indexText, pwa)).toEqual(index);
    for (const value of [
      { ...index, build: 7 }, { ...index, another: true },
      { ...index, files: [...index.files, index.files[0]] }, { ...index, files: [index.files[1]] },
      { ...index, files: [index.files[0], { ...index.files[1], bytes: 2 ** 53 }] },
    ]) expect(() => decodeResourceIndex(JSON.stringify(value), pwa)).toThrow();
  });

  it.each(["/index.html", "../x.js", "https://example.invalid/x.js", "assets/../x.js", "assets/x.js?z", "assets/%2ex.js", "assets/x.js\n",
    "assets/.hidden/x.js", "assets/x.map/z.js", "assets/main.js.map", "startup/unknown-800x800.png", "index.json"])("rejects path %j", (path) => {
    expect(() => decodeResourceIndex(JSON.stringify({ ...index, files: [index.files[0], file(path)] }), pwa)).toThrow();
  });
});

describe("release resource transport", () => {
  it("stages verified resources, revalidates them offline and only marks the selected cache explicitly", async () => {
    const network = transport();
    const { cache, records } = memoryCache();
    expect(await downloadBundle(network, build, cache)).toEqual({ html, files: new Set(["index.html", "assets/main.js"]) });
    expect(Array.from(records.keys()).sort()).toEqual([jsPath, htmlPath, indexPath]);
    expect(network.fetch).toHaveBeenCalledWith(`${origin}${indexPath}`, expect.objectContaining({
      cache: "no-store", credentials: "omit", mode: "same-origin", redirect: "error",
    }));
    expect((await readCachedBundle(cache, build)).html).toBe(html);
    expect(records.has(confirmedCacheKey(pwa))).toBe(false);
    await markConfirmed(cache, build);
    expect(await records.get(confirmedCacheKey(pwa))?.text()).toBe(build.indexSha256);
    records.delete(jsPath);
    await expect(readCachedBundle(cache, build)).rejects.toThrow();
  });

  it.each([
    ["digest", (url: string) => networkResponse(url, js.replace("hello", "other"), "application/javascript")],
    ["size", (url: string) => networkResponse(url, `${js}\n`, "application/javascript")],
    ["MIME", (url: string) => networkResponse(url, js, "text/html")],
    ["redirect", (url: string) => networkResponse(url, js, "application/javascript", { redirected: true })],
    ["origin", (url: string) => networkResponse(url, js, "application/javascript", { url: "https://example.invalid/x.js" })],
  ] as const)("rejects mismatched %s without confirming the resource cache", async (_reason, response) => {
    const { cache, records } = memoryCache();
    await expect(downloadBundle(transport({ [jsPath]: response }), build, cache)).rejects.toThrow();
    expect(records.has(confirmedCacheKey(pwa))).toBe(false);
    expect(records.has(jsPath)).toBe(false);
  });

  it("rejects an index with a mismatched digest before fetching resources", async () => {
    const network = transport();
    await expect(downloadBundle(network, { ...build, indexSha256: digest("different") })).rejects.toThrow();
    expect(network.fetch).toHaveBeenCalledTimes(1);
  });

  it("verifies a build without CacheStorage and bounds the uncached catalog response", async () => {
    expect((await downloadBundle(transport(), build)).html).toBe(html);
    const catalogPath = "/releases/catalog.json";
    const makeCatalog = (body: string) => transport({ [catalogPath]: (url) => networkResponse(url, body, "application/json") });
    expect(await readCatalogText(makeCatalog("{}"))).toBe("{}");
    await expect(readCatalogText(makeCatalog(" ".repeat(128 * 1024 + 1)))).rejects.toThrow();
  });
});
