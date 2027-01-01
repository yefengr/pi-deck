import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadUrl } from "@pi-air/protocol/release";
import { RELEASE_REPO } from "./repository";
import { confirmedCacheKey, LEGACY_WINDOW_MESSAGE, RELEASE_SHELL_MESSAGE } from "./resource-paths";
import { APP_WORKER_ACTIVATE, APP_WORKER_CAPABILITIES, APP_WORKER_PREPARE, APP_WORKER_RESPONSE_MS } from "./worker-update-protocol";

const origin = "http://127.0.0.1:4173";
const cacheName = "pi-air-release-build-1-checked";
const path = "/versions/1/assets/main.js";
const shell = `<script>window.name=${JSON.stringify(RELEASE_SHELL_MESSAGE)}</script>`;
const page = { id: "page", url: `${origin}/app/settings`, type: "window" };

async function harness() {
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();
  const network = vi.fn<typeof fetch>();
  network.mockRejectedValue(new TypeError("Offline"));
  const clientList = vi.fn().mockResolvedValue([page]);
  const skipWaiting = vi.fn().mockResolvedValue(undefined);
  const claim = vi.fn().mockResolvedValue(undefined);
  const cacheMap = new Map<string, Map<string, Response>>();
  const open = async (name: string) => {
    if (!cacheMap.has(name)) cacheMap.set(name, new Map());
    const entries = cacheMap.get(name)!;
    return {
      put: async (key: string, response: Response) => { entries.set(new URL(key, origin).href, response); },
      match: async (key: string | Request, options?: CacheQueryOptions) => {
        const url = typeof key === "string" ? new URL(key, origin) : new URL(key.url);
        if (!options?.ignoreSearch) return entries.get(url.href)?.clone();
        return [...entries].find(([key]) => key.split("?")[0] === url.href.split("?")[0])?.[1].clone();
      },
    };
  };
  vi.stubGlobal("fetch", network);
  vi.stubGlobal("caches", {
    keys: async () => [...cacheMap.keys()],
    open,
    match: async (key: string | Request, options: MultiCacheQueryOptions) =>
      cacheMap.has(options.cacheName!) ? (await open(options.cacheName!)).match(key, options) : undefined,
  });
  const serviceWorker = { state: "installed" };
  vi.stubGlobal("self", {
    location: { origin },
    clients: { matchAll: clientList, claim },
    serviceWorker,
    registration: { waiting: serviceWorker },
    skipWaiting,
    addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => handlers.set(type, listener),
  });
  await import("./shell-worker");
  const dispatch = async (type: string, properties: Record<string, unknown> = {}) => {
    let result: Promise<Response> | undefined;
    handlers.get(type)?.({ stopImmediatePropagation: vi.fn(), ...properties, waitUntil: (task: Promise<Response>) => { result = task; },
      respondWith: (task: Promise<Response>) => { result = task; } });
    return result;
  };
  const load = (path: string, options?: { mode?: string; cache?: string }) =>
    dispatch("fetch", { request: { method: "GET", url: new URL(path, origin).href, headers: new Headers(), ...options } });
  return { network, clientList, skipWaiting, claim, open, dispatch, load };
}

function shellResponse() {
  const response = new Response(shell, { headers: { "Content-Type": "text/html" } });
  Object.defineProperty(response, "url", { value: `${origin}/app` });
  return response;
}

beforeEach(() => { vi.resetModules(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("versioned shell worker", () => {
  it("waits for ordinary activation, retains the staged shell offline and serves it at deep links", async () => {
    const { network, skipWaiting, claim, dispatch, load } = await harness();
    network.mockResolvedValueOnce(shellResponse());
    await dispatch("install");
    expect(skipWaiting).not.toHaveBeenCalled();
    await dispatch("activate");
    expect(claim).not.toHaveBeenCalled();
    expect(await (await load("/app/settings?tab=devices", { mode: "navigate" }))?.text()).toBe(shell);
    expect(await load("/app-settings", { mode: "navigate" })).toBeUndefined();
  });

  it("leaves the push script and reserved navigations to the browser even with an offline shell", async () => {
    const { load, open, dispatch, network, skipWaiting } = await harness();
    await (await open("pi-air-release-shell")).put("/app", shellResponse());
    for (const path of ["/app/_push", "/app/_push/", "/app/_push/key/", "/app/%5fpush%2fkey/", "/air-push.js"]) {
      expect(await load(path, { mode: "navigate" })).toBeUndefined();
      expect(await load(path)).toBeUndefined();
    }
    await dispatch("message", { source: { ...page, url: `${origin}/app/_push/key/` }, data: { type: "SKIP_WAITING" } });
    expect(skipWaiting).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
    expect(await (await load("/app/_push-other", { mode: "navigate" }))?.text()).toBe(shell);
  });

  it.each(["/icon.svg", "/app-icon-192.png", "/manifest.webmanifest"])("does not overwrite %s with HTML fallbacks", async url => {
    const { network, load, open } = await harness();
    await (await open("pi-air-release-shell")).put(url, new Response("previous"));
    const fallback = new Response("wrong page", { headers: { "Content-Type": "text/html" } });
    Object.defineProperty(fallback, "url", { value: origin + url });
    network.mockResolvedValueOnce(fallback);
    expect(await (await load(url))?.text()).toBe("previous");
    expect(await (await load(url))?.text()).toBe("previous");
  });

  it("only serves confirmed version caches; verification fetches, the catalog and downloads bypass them", async () => {
    const { load, open, network } = await harness();
    const cache = await open(cacheName);
    await cache.put(path, new Response("checked"));
    await expect(load(path)).rejects.toThrow("Offline");
    await cache.put(confirmedCacheKey(1), new Response("confirmed"));
    expect(await (await load(path))?.text()).toBe("checked");
    const external = downloadUrl(RELEASE_REPO, { host: 1, channel: "stable", version: "1.0.0" }, "arm64");
    const before = network.mock.calls.length;
    expect(await load(path, { cache: "no-store" })).toBeUndefined();
    expect(await load("/releases/catalog.json")).toBeUndefined();
    expect(await load("/downloads/1/stable/arm64.zip")).toBeUndefined();
    expect(await load(external, { mode: "navigate" })).toBeUndefined();
    // 即使外站路径碰巧与受管资源一致，也不应进入版本缓存处理。
    expect(await load(new URL(path, external).href)).toBeUndefined();
    expect(network.mock.calls).toHaveLength(before);
  });

  it("retrieves only frozen legacy precache assets and requires the requesting window to be alone", async () => {
    const { load, open, dispatch, clientList, skipWaiting } = await harness();
    const cache = await open("pi-air-runtime-precache");
    await cache.put("/assets/legacy.js?__WB_REVISION__=old", new Response("legacy"));
    expect(await (await load("/assets/legacy.js"))?.text()).toBe("legacy");
    const postMessage = vi.fn();
    const props = { source: page, ports: [{ postMessage }] };
    await dispatch("message", { ...props, data: { type: LEGACY_WINDOW_MESSAGE } });
    expect(clientList).toHaveBeenCalledWith({ type: "window", includeUncontrolled: true });
    expect(postMessage).toHaveBeenLastCalledWith(true);
    clientList.mockResolvedValue([page, { ...page, id: "legacy", url: `${origin}/app` }]);
    await dispatch("message", { ...props, data: { type: LEGACY_WINDOW_MESSAGE } });
    expect(postMessage).toHaveBeenLastCalledWith(false);
    const stopImmediatePropagation = vi.fn();
    await dispatch("message", { ...props, stopImmediatePropagation, data: { type: "SKIP_WAITING" } });
    expect(stopImmediatePropagation).toHaveBeenCalledOnce();
    expect(skipWaiting).not.toHaveBeenCalled();
  });

  it("requires the original sole app window again before using a one-shot activation token", async () => {
    const { dispatch, clientList, skipWaiting } = await harness();
    const postMessage = vi.fn();
    const other = { ...page, id: "other" };
    const send = (type: string, source = page, extra = {}) => dispatch("message", {
      source, ports: [{ postMessage }], data: { type, ...extra },
    });
    const token = () => postMessage.mock.lastCall?.[0];
    const activate = (value: unknown, source?: typeof page) => send(APP_WORKER_ACTIVATE, source, {
      token: value, deadline: Date.now() + APP_WORKER_RESPONSE_MS,
    });
    await send(APP_WORKER_CAPABILITIES);
    expect(token()).toEqual({ type: APP_WORKER_CAPABILITIES, media: 1 });
    clientList.mockResolvedValue([page, other]);
    await send(APP_WORKER_PREPARE);
    expect(token()).toBe(false);
    clientList.mockResolvedValue([page, { ...other, url: `${origin}/not-app` }]);
    await send(APP_WORKER_PREPARE);
    const original = token();
    expect(typeof original).toBe("string");
    await activate(original, other);
    expect(token()).toBe(false);
    clientList.mockResolvedValue([page, other]);
    await activate(original);
    expect(token()).toBe(false);
    expect(skipWaiting).not.toHaveBeenCalled();
    clientList.mockResolvedValue([page]);
    await activate(original);
    expect(token()).toBe(false);
    await send(APP_WORKER_PREPARE);
    const fresh = token();
    await activate(fresh);
    expect(token()).toBe(true);
    await activate(fresh);
    expect(token()).toBe(false);
    expect(skipWaiting).toHaveBeenCalledOnce();
  });
});
