import { CATALOG_PATH, confirmedCacheKey, isResourcePath, versionPath } from "./resource-paths";

const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_CATALOG_BYTES = 128 * 1024;
const MAX_FILES = 2048;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_BUILD_BYTES = 128 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const SHA256 = /^[0-9a-f]{64}$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const INVALID_RESOURCES = "版本资源不完整或校验失败。";
const INDEX_HTML = "index.html";
const INDEX_JSON = "index.json";
const SCRIPT_MIME = ["text/javascript", "application/javascript"];
const MIME_BY_EXT: Record<string, readonly string[]> = {
  html: ["text/html"], json: ["application/json"], js: SCRIPT_MIME, mjs: SCRIPT_MIME,
  css: ["text/css"], png: ["image/png"], apng: ["image/apng", "image/png"], svg: ["image/svg+xml"],
  ico: ["image/x-icon", "image/vnd.microsoft.icon"], jpg: ["image/jpeg"], jpeg: ["image/jpeg"],
  gif: ["image/gif"], webp: ["image/webp"], avif: ["image/avif"],
  woff: ["font/woff", "application/font-woff", "application/octet-stream"],
  woff2: ["font/woff2", "application/font-woff2", "application/octet-stream"],
  ttf: ["font/ttf", "application/x-font-ttf", "application/octet-stream"],
  otf: ["font/otf", "application/x-font-opentype", "application/octet-stream"], wasm: ["application/wasm"],
};

type FileRecord = { path: string; bytes: number; sha256: string };
type ResourceIndex = { schema: 1; build: number; files: FileRecord[] };
export type ResourceBuild = { pwa: number; cacheName: string; indexSha256: string };
export type ResourceBundle = { html: string; files: ReadonlySet<string> };

type Transport = {
  origin: string;
  fetch: (url: string, options: RequestInit) => Promise<Response>;
};

function invalid(): never {
  throw new Error(INVALID_RESOURCES);
}

function hasFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
}

export function decodeResourceIndex(text: string, build: number): ResourceIndex {
  const value: unknown = JSON.parse(text);
  if (!Number.isSafeInteger(build) || build <= 0 || !hasFields(value, ["schema", "build", "files"]) ||
      value.schema !== 1 || value.build !== build || !Array.isArray(value.files) || value.files.length > MAX_FILES) invalid();
  const paths = new Set<string>();
  const files: FileRecord[] = [];
  let total = 0;
  for (const entry of value.files as unknown[]) {
    if (!hasFields(entry, ["path", "bytes", "sha256"]) ||
        typeof entry.path !== "string" || entry.path.length > 512 || !isResourcePath(entry.path) || paths.has(entry.path) ||
        typeof entry.bytes !== "number" || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || entry.bytes > MAX_FILE_BYTES ||
        typeof entry.sha256 !== "string" || entry.sha256.length !== 64 || !SHA256.test(entry.sha256)) invalid();
    paths.add(entry.path);
    total += entry.bytes;
    if (total > MAX_BUILD_BYTES) invalid();
    files.push({ path: entry.path, bytes: entry.bytes, sha256: entry.sha256 });
  }
  if (!paths.has(INDEX_HTML)) invalid();
  return { schema: 1, build, files };
}

async function readData(response: Response, maxBytes: number, exactBytes?: number): Promise<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  const reader = response.body?.getReader();
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          void reader.cancel().catch(() => {});
          invalid();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (exactBytes !== undefined && size !== exactBytes) invalid();
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output.buffer;
}

async function readResource(response: Response | undefined, path: string, limit: number, entry?: FileRecord) {
  const contentType = response?.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const mime = MIME_BY_EXT[path.slice(path.lastIndexOf(".") + 1)];
  if (!response || response.status !== 200 || response.redirected || !contentType || !mime?.includes(contentType) ||
      response.type === "opaque" || response.type === "opaqueredirect" || response.headers.has("content-range")) invalid();
  const bytes = await readData(response, limit, entry?.bytes);
  return { bytes, contentType };
}

async function verifyDigest(bytes: ArrayBuffer, digest: string): Promise<void> {
  const actual = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (Array.from(actual, (value) => value.toString(16).padStart(2, "0")).join("") !== digest) invalid();
}

async function readNetwork(transport: Transport, path: string, limit: number, entry?: FileRecord) {
  const url = new URL(path, transport.origin).href;
  const response = await transport.fetch(url, {
    cache: "no-store", credentials: "omit", mode: "same-origin", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.url !== url) invalid();
  return readResource(response, path, limit, entry);
}

export async function readCatalogText(transport: Transport): Promise<string> {
  return UTF8.decode((await readNetwork(transport, CATALOG_PATH, MAX_CATALOG_BYTES)).bytes);
}

async function verifyBundle(
  build: ResourceBuild,
  get: (path: string, limit: number, entry?: FileRecord) => ReturnType<typeof readResource>,
  put?: (path: string, response: Response) => Promise<void>,
): Promise<ResourceBundle> {
  const index = await get(INDEX_JSON, MAX_INDEX_BYTES);
  await verifyDigest(index.bytes, build.indexSha256);
  const { files } = decodeResourceIndex(UTF8.decode(index.bytes), build.pwa);
  await put?.(INDEX_JSON, new Response(index.bytes, { headers: { "Content-Type": index.contentType } }));
  let html = "";
  // 限制同时读取和摘要的资源数，避免大量启动图拖累浏览器请求队列。
  const batchSize = 6;
  for (let offset = 0; offset < files.length; offset += batchSize) {
    const results = await Promise.allSettled(files.slice(offset, offset + batchSize).map(async (file) => {
      const data = await get(file.path, file.bytes, file);
      await verifyDigest(data.bytes, file.sha256);
      if (file.path === INDEX_HTML) html = UTF8.decode(data.bytes);
      await put?.(file.path, new Response(data.bytes, { headers: { "Content-Type": data.contentType } }));
    }));
    if (results.some((result) => result.status === "rejected")) invalid();
  }
  if (!html) invalid();
  return { html, files: new Set(files.map(({ path }) => path)) };
}

export async function downloadBundle(transport: Transport, build: ResourceBuild, cache?: Cache): Promise<ResourceBundle> {
  const pathFor = (name: string) => versionPath(build.pwa, name);
  return verifyBundle(build, (path, limit, entry) => readNetwork(transport, pathFor(path), limit, entry),
    cache ? (path, response) => cache.put(pathFor(path), response) : undefined);
}

export async function readCachedBundle(cache: Cache, build: ResourceBuild): Promise<ResourceBundle> {
  return verifyBundle(build, async (path, limit, entry) => readResource(await cache.match(versionPath(build.pwa, path)), path, limit, entry));
}

export async function markConfirmed(cache: Cache, build: ResourceBuild): Promise<void> {
  await cache.put(confirmedCacheKey(build.pwa), new Response(build.indexSha256));
}
