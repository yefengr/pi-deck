export const RELEASE_CACHE_PREFIX = "pi-air-release-build-";
export const RELEASE_SHELL_MESSAGE = "PI_AIR_RELEASE_SHELL";
export const LEGACY_WINDOW_MESSAGE = "PI_AIR_RELEASE_LEGACY_WINDOW";
export const ROOT_ICONS = ["app-icon-192.png", "app-icon-512.png", "apple-touch-icon.png", "icon.svg", "logo.svg"];
export const CATALOG_PATH = "/releases/catalog.json";
export const AIR_PUSH_SCRIPT = "air-push.js";
export const AIR_PUSH_SCOPE = "/app/_push/";
const ASSET = /^assets\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|mjs|css|json|png|apng|svg|ico|jpe?g|webp|gif|avif|woff2?|ttf|otf|wasm)$/;
const STARTUP = /^startup\/(?:light|dark)-[0-9]+x[0-9]+\.png$/;

export function isFrozenAsset(path: string): boolean {
  return !/\s/.test(path) && !path.split("/").some((part) => /\.map$/i.test(part)) && (ASSET.test(path) || STARTUP.test(path));
}

export function isResourcePath(path: string): boolean {
  return path === "index.html" || ROOT_ICONS.includes(path) || isFrozenAsset(path);
}

export function releaseCachePrefix(build: number): string {
  return `${RELEASE_CACHE_PREFIX}${build}-`;
}

export function versionPath(build: number, path: string): string {
  return `/versions/${build}/${path}`;
}

export function confirmedCacheKey(build: number): string {
  // 仅为 CacheStorage 内部标记，服务器不公开该地址。
  return versionPath(build, "confirmed-cache");
}

export function isPushPath(path: string): boolean {
  // 与 Nginx 对 URL 路径的解码一致，保留根前缀及其所有子路径。
  let decoded = path;
  try { decoded = decodeURIComponent(path); } catch { /* 保留原路径。 */ }
  return decoded === AIR_PUSH_SCOPE.slice(0, -1) || decoded.startsWith(AIR_PUSH_SCOPE);
}

export function isAppPath(path: string): boolean {
  return (path === "/app" || path.startsWith("/app/")) && !isPushPath(path);
}
