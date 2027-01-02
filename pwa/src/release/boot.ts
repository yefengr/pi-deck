import { decodeCatalog, type ReleaseCatalog, type ReleaseChannel } from "@pi-air/protocol/release";
import { RELEASE_CACHE_PREFIX, releaseCachePrefix, versionPath } from "./resource-paths";
import { downloadBundle, markConfirmed, readCachedBundle, readCatalogText, type ResourceBundle } from "./resources";
import { commitSelection, holdSelection, readSelection, type Selection } from "./store";
import type { ReleaseRuntime } from "./runtime";
import { initShell, LEGACY_WINDOW_ERROR } from "./legacy";
import { APP_UPDATE_BLOCKED, APP_UPDATE_RETRY, type AppUpdateSafety } from "./worker-update-protocol";

const RESOURCE_LOCK = "pi-air-release-resources";
const CATALOG_ERROR = "无法读取有效的发布目录，请联网后重试。";
const SWITCH_ERROR = "无法切换版本。请确认网络和存储可用，并关闭其他 Pi Air 页面后重试。";
export const BOOT_ERROR = "无法打开已选版本。请检查网络和浏览器存储后重试。";
type Previous = Selection | "legacy" | null;

export function firstRelease(catalog: ReleaseCatalog) {
  const channel: ReleaseChannel = catalog.channels.stable.length ? "stable" : "preview";
  const release = catalog.channels[channel][0];
  if (!release) throw new Error(CATALOG_ERROR);
  return { channel, version: release.version };
}

export function releaseTarget(catalog: ReleaseCatalog, channel: ReleaseChannel, version: string) {
  if (channel !== "stable" && channel !== "preview") throw new Error(CATALOG_ERROR);
  const release = catalog.channels[channel].find((entry) => entry.version === version);
  const build = release && catalog.builds.pwa.find((entry) => entry.id === release.pwa);
  if (!build || !release) throw new Error(CATALOG_ERROR);
  return { channel, version, pwa: release.pwa, host: release.host, cache: build.cache, indexSha256: build.indexSha256 };
}

function catalogReader(transport: { origin: string; fetch: typeof fetch }) {
  let latest: ReleaseCatalog | null = null;
  let inFlight: Promise<ReleaseCatalog> | null = null;
  const check = () => {
    if (inFlight) return inFlight;
    inFlight = readCatalogText(transport).then((text) => {
      const catalog = decodeCatalog(text);
      if (latest && (catalog.generation < latest.generation ||
          (catalog.generation === latest.generation && JSON.stringify(catalog) !== JSON.stringify(latest)))) {
        throw new Error(CATALOG_ERROR);
      }
      // 共享给设置页与选版逻辑，但 UI 的本地修改不得改变后续保留版本判断。
      latest = catalog;
      return structuredClone(catalog);
    }).catch(() => { throw new Error(CATALOG_ERROR); }).finally(() => { inFlight = null; });
    return inFlight;
  };
  return { check };
}

async function getCacheStorage(): Promise<CacheStorage | undefined> {
  try {
    if (!window.caches) return undefined;
    await window.caches.keys();
    return window.caches;
  } catch (error) {
    if (error instanceof DOMException && ["NotSupportedError", "SecurityError"].includes(error.name)) return undefined;
    throw error;
  }
}

function verifyEntry({ html, files }: ResourceBundle, build: number): void {
  const template = document.createElement("template");
  template.innerHTML = html;
  const doc = template.content;
  const base = versionPath(build, "");
  if (!doc.querySelector("#root") || !doc.querySelector('script[type="module"][src]') || doc.querySelector("base")) {
    throw new Error(BOOT_ERROR);
  }
  for (const node of doc.querySelectorAll("[src],link[href]")) {
    const path = node.getAttribute("src") ?? node.getAttribute("href");
    if (path === "/manifest.webmanifest" && node.matches('link[rel="manifest"]')) continue;
    if (!path?.startsWith(base) || !files.has(path.slice(base.length))) throw new Error(BOOT_ERROR);
  }
}

export function writeEntry(html: string): void {
  document.open();
  document.write(html);
  document.close();
}

async function withResourceLock<T>(task: () => Promise<T>): Promise<T> {
  // 只有存储提交持有跨窗口选择锁；这里阻止回收任务碰到尚在校验的独立暂存缓存。
  return navigator.locks ? navigator.locks.request(RESOURCE_LOCK, task) : task();
}

function pruneAfterRender(cacheStorage: CacheStorage, selection: Selection): void {
  const prune = () => {
    if (!navigator.locks) return;
    void navigator.locks.request(RESOURCE_LOCK, { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      const current = await readSelection();
      if (!current || current === "legacy" || current.cacheName !== selection.cacheName) return;
      const keys = await cacheStorage.keys();
      const stale = keys.filter((key) => (key.startsWith(RELEASE_CACHE_PREFIX) && key !== selection.cacheName) ||
        key.startsWith("pi-air-runtime-app-") || key === "pi-air-runtime-precache" || key === "pi-air-static");
      await Promise.all(stale.map((key) => cacheStorage.delete(key)));
    }).catch(() => {});
  };
  const afterLoad = () => {
    const root = document.getElementById("root");
    if (!root) return;
    if (root.childElementCount) return prune();
    const observer = new MutationObserver(() => {
      if (!root.childElementCount) return;
      observer.disconnect();
      prune();
    });
    observer.observe(root, { childList: true });
  };
  if (document.readyState === "complete") afterLoad();
  else window.addEventListener("load", afterLoad, { once: true });
}

export function createReleaseBoot() {
  const transport = { origin: window.location.origin, fetch: window.fetch.bind(window) };
  const shell = initShell();
  const { check } = catalogReader(transport);
  let preparing = false;

  async function switchVersion(previous: Previous, channel: ReleaseChannel, version: string, safety?: AppUpdateSafety) {
    if (preparing) throw new Error(SWITCH_ERROR);
    const workers = safety ? navigator.serviceWorker : undefined;
    const controller = workers?.controller;
    const assertSafe = () => {
      if (safety && !safety.isSafe()) throw new Error(APP_UPDATE_BLOCKED);
      if (workers?.controller !== controller) throw new Error(APP_UPDATE_RETRY);
    };
    if (safety?.isHandingOff()) throw new Error(APP_UPDATE_BLOCKED);
    assertSafe();
    let endHandoff: (() => void) | null | undefined;
    let committed = false;
    preparing = true;
    try {
      return await withResourceLock(async () => {
        const target = releaseTarget(await check(), channel, version);
        const cacheName = `${releaseCachePrefix(target.pwa)}${crypto.randomUUID()}`;
        const cacheStorage = await getCacheStorage();
        try {
          const cache = await cacheStorage?.open(cacheName);
          const bundle = await downloadBundle(transport, { ...target, cacheName }, cache);
          verifyEntry(bundle, target.pwa);
          const active = await check();
          if (JSON.stringify(releaseTarget(active, channel, version)) !== JSON.stringify(target)) throw new Error(CATALOG_ERROR);
          if (previous === "legacy" && !await shell.verifyLegacyWindow()) {
            await cacheStorage?.delete(cacheName).catch(() => {});
            return false;
          }
          assertSafe();
          if (safety) {
            endHandoff = safety.begin();
            if (!endHandoff) throw new Error(APP_UPDATE_BLOCKED);
          }
          const generation = previous && previous !== "legacy" ? previous.generation + 1 : 1;
          await commitSelection(previous, { ...target, generation, cacheName }, safety && assertSafe);
          committed = true;
        } catch (error) {
          await cacheStorage?.delete(cacheName).catch(() => {});
          throw error;
        }
        assertSafe();
        window.location.reload();
        return true;
      });
    } catch (error) {
      // 已提交后旧页不再持有写租约。异常换代或重载失败时保留新选择，不能解锁旧工作区。
      if (committed && safety) {
        safety.requireReopen();
        throw new Error(APP_UPDATE_RETRY);
      }
      if (error instanceof Error && [LEGACY_WINDOW_ERROR, APP_UPDATE_BLOCKED, APP_UPDATE_RETRY].includes(error.message)) throw error;
      throw new Error(SWITCH_ERROR);
    } finally {
      if (!committed) endHandoff?.();
      preparing = false;
    }
  }

  async function bootSelection(selection: Selection) {
    if (!selection.cacheName.startsWith(releaseCachePrefix(selection.pwa))) throw new Error(BOOT_ERROR);
    // 读锁覆盖资源加载和产品整个生命周期，提交仍由 store 原子协调。
    await holdSelection(selection);
    const cacheStorage = await getCacheStorage();
    const cache = await cacheStorage?.open(selection.cacheName);
    let bundle = await (cache && readCachedBundle(cache, selection).catch(() => undefined));
    if (!bundle) bundle = await withResourceLock(() => downloadBundle(transport, selection, cache));
    verifyEntry(bundle, selection.pwa);
    if (cache) await markConfirmed(cache, selection);
    const runtime = {
      selection, offline: Boolean(cache && await shell.offlineReady()), catalog: null as ReleaseCatalog | null,
      check: async () => {
        const catalog = await check();
        runtime.catalog = catalog;
        return catalog;
      },
      guardedSelect: true,
      // 历史产品仍以两参数调用；新版在看到受支持的运行时后必须透传安全检查。
      select: async (channel: ReleaseChannel, version: string, safety?: AppUpdateSafety) => {
        await switchVersion(selection, channel, version, safety);
      },
    } satisfies ReleaseRuntime;
    Object.assign(window, { __PI_AIR_RELEASE__: runtime });
    writeEntry(bundle.html);
    if (cacheStorage) pruneAfterRender(cacheStorage, selection);

  }

  return { check, switchVersion, bootSelection };
}
