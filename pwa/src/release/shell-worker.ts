import {
  confirmedCacheKey, isAppPath, isFrozenAsset, isResourcePath, LEGACY_WINDOW_MESSAGE, RELEASE_SHELL_MESSAGE,
  releaseCachePrefix, ROOT_ICONS,
} from "./resource-paths";

declare const self: ServiceWorkerGlobalScope;

const SHELL_CACHE = "pi-air-release-shell";
const WAITING_SHELL_KEY = "/pi-air-waiting-shell";
const LEGACY_PRECACHE = "pi-air-runtime-precache";
const LEGACY_STATIC = "pi-air-static";
const NO_NETWORK = new Response(null, { status: 503 });
const NETWORK_TIMEOUT_MS = 5000;

async function tryNetwork(path: string): Promise<Response> {
  const url = new URL(path, self.location.origin).href;
  const response = await fetch(url, {
    cache: "no-cache", mode: "same-origin", credentials: "omit", redirect: "error",
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  });
  if (response.status !== 200 || response.url !== url || response.redirected) throw new Error("Unavailable shell response");
  return response;
}

async function refreshShell(key = "/app"): Promise<Response> {
  const response = await tryNetwork("/app");
  // 旧站或回滚入口不能替换已缓存的独立选择器。
  if (!response.headers.get("content-type")?.startsWith("text/html") ||
      !(await response.clone().text()).includes(RELEASE_SHELL_MESSAGE)) throw new Error("Invalid shell response");
  await caches.open(SHELL_CACHE).then((cache) => cache.put(key, response.clone())).catch(() => {});
  return response;
}

async function shellNavigation(): Promise<Response> {
  try {
    return await refreshShell();
  } catch {
    return (await caches.match("/app", { cacheName: SHELL_CACHE }).catch(() => undefined)) ?? NO_NETWORK.clone();
  }
}

async function matchVersion(path: string, request: Request): Promise<Response> {
  const match = /^\/versions\/([1-9][0-9]*)\/(.+)$/.exec(path);
  if (!match) return fetch(request);
  const build = Number(match[1]);
  if (Number.isSafeInteger(build) && isResourcePath(match[2])) {
    const names = await caches.keys().catch(() => [] as string[]);
    for (const name of names.filter((key) => key.startsWith(releaseCachePrefix(build)))) {
      try {
        if (!await caches.match(confirmedCacheKey(build), { cacheName: name })) continue;
        const response = await caches.match(request, { cacheName: name });
        if (response) return response;
      } catch {
        // 缓存不可访问时仍允许同源在线启动。
      }
    }
  }
  return fetch(request);
}

async function fixedAsset(path: string, request: Request): Promise<Response> {
  try {
    const response = await tryNetwork(path);
    const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    const expected = path.endsWith(".svg") ? ["image/svg+xml"] : path.endsWith(".png") ? ["image/png"] : ["application/manifest+json", "application/json"];
    if (!type || !expected.includes(type)) throw new Error("Invalid fixed asset type");
    await (await caches.open(SHELL_CACHE)).put(path, response.clone()).catch(() => {});
    return response;
  } catch {
    return (await caches.match(path, { cacheName: SHELL_CACHE }).catch(() => undefined)) ?? legacyAsset(request);
  }
}

async function legacyAsset(request: Request): Promise<Response> {
  // Serwist 按 revision 写入 precache；只在冻结的 RC.2 路径上允许匹配该查询键。
  return (await caches.match(request, { cacheName: LEGACY_PRECACHE, ignoreSearch: true }).catch(() => undefined)) ??
    (await caches.match(request, { cacheName: LEGACY_STATIC }).catch(() => undefined)) ?? fetch(request);
}

self.addEventListener("install", (event) => {
  // waiting 安装不能覆盖 active worker 的入口；接管时才更新固定壳缓存。
  event.waitUntil(refreshShell(WAITING_SHELL_KEY));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    await refreshShell().catch(async () => {
      const cache = await caches.open(SHELL_CACHE);
      const staged = await cache.match(WAITING_SHELL_KEY);
      if (staged) await cache.put("/app", staged);
    }).catch(() => {});
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  const source = event.source;
  if (!source || !("type" in source) || source.type !== "window") return;
  const url = new URL(source.url);
  if (url.origin !== self.location.origin || !isAppPath(url.pathname)) return;
  const type: unknown = event.data?.type;
  if (type === "SKIP_WAITING") {
    event.waitUntil(self.skipWaiting());
  } else if (type === RELEASE_SHELL_MESSAGE) {
    event.ports[0]?.postMessage(true);
  } else if (type === LEGACY_WINDOW_MESSAGE) {
    event.waitUntil((async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      event.ports[0]?.postMessage(windows.length === 1 && windows[0].id === source.id);
    })());
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (request.mode === "navigate" && isAppPath(url.pathname)) {
    event.respondWith(shellNavigation());
  } else if (!url.search && !request.headers.has("range")) {
    if (url.pathname.startsWith("/versions/") && request.cache !== "no-store") event.respondWith(matchVersion(url.pathname, request));
    else if (url.pathname === "/manifest.webmanifest" || ROOT_ICONS.includes(url.pathname.slice(1))) {
      event.respondWith(fixedAsset(url.pathname, request));
    } else if (isFrozenAsset(url.pathname.slice(1))) event.respondWith(legacyAsset(request));
  }
});
