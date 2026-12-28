import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadPath, parseCatalog } from "@pi-air/protocol/release";
import { build } from "vite";

const SOURCE_BUILD = 1;
const ORIGINAL = "/app";
const INDEX = "index.json";
const MIME = {
  ".css": "text/css", ".html": "text/html", ".js": "text/javascript", ".json": "application/json",
  ".mjs": "text/javascript", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json", ".zip": "application/zip",
};
const SHELL_FILES = ["index.html", "sw.js", "manifest.webmanifest", "logo.svg", "icon.svg", "app-icon-192.png", "app-icon-512.png", "apple-touch-icon.png"];
export const LEGACY_ASSET = "/assets/rc2-channel-smoke.js";
export const LEGACY_ASSET_TEXT = "/* Frozen RC.2 asset */\n";
export const CATALOG = "/releases/catalog.json";
export const FIRST_PREVIEW = "1.0.0-rc.3";
export const NEXT_PREVIEW = "1.0.0-rc.4";
export const STABLE = "1.0.0";

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function descriptor(data) {
  return { sha256: sha256(data), bytes: data.length };
}

async function readProducts(output) {
  const dir = join(output, "versions", String(SOURCE_BUILD));
  const original = await readFile(join(dir, INDEX));
  const index = JSON.parse(original);
  assert.equal(index.schema, 1);
  assert.equal(index.build, SOURCE_BUILD);
  const files = new Map(await Promise.all(index.files.map(async ({ path, ...expected }) => {
    assert(!path.startsWith("/") && !path.split("/").some(part => ["", ".", ".."].includes(part)), `非法版本资源路径：${path}`);
    const data = await readFile(join(dir, path));
    assert.deepEqual(descriptor(data), expected, `原始构建资源不符：${path}`);
    return [path, data];
  })));
  // 保持真实入口、模块分块与模板，仅重写 Vite 构建基址并重新生成索引。
  return new Map([1, 2, 3].map(id => {
    const resources = new Map([...files].map(([path, bytes]) => [path,
      id !== SOURCE_BUILD && /\.(html|css|m?js)$/.test(path) ?
        Buffer.from(bytes.toString("utf8").replaceAll(`/versions/${SOURCE_BUILD}/`, `/versions/${id}/`)) : bytes]));
    const indexBytes = id === SOURCE_BUILD ? original : Buffer.from(`${JSON.stringify({
      schema: 1, build: id, files: [...resources].map(([path, bytes]) => ({ path, ...descriptor(bytes) })),
    })}\n`);
    resources.set(INDEX, indexBytes);
    const faultPath = [...resources.keys()].find(path => path.endsWith(".css"));
    assert(faultPath, "真实 PWA 构建应含样式文件");
    return [id, { indexSha256: sha256(indexBytes), resources, faultPath }];
  }));
}

function fixtureZip(host, channel, arch) {
  // 浏览器下载只验证正确的外层文件和公开摘要；实际安装包由独立的 macOS 冒烟负责。
  const comment = Buffer.from(`Pi Air smoke · ${host}/${channel}/${arch}`);
  const record = Buffer.alloc(22);
  record.writeUInt32LE(0x06054b50);
  record.writeUInt16LE(comment.length, 20);
  return Buffer.concat([record, comment]);
}

function product(version, id) {
  return { version, sha: sha256(version).slice(0, 40), pwa: id, relay: id, host: id };
}

function catalogFor(products, revision) {
  const preview = [product(FIRST_PREVIEW, 1)];
  if (revision > 1) preview.unshift(product(NEXT_PREVIEW, 2));
  if (revision === 3) preview.splice(0, preview.length, ...[8, 7, 6, 5, 4].map(rc => product(`1.0.0-rc.${rc}`, 2)));
  const channels = { preview, stable: revision > 1 ? [product(STABLE, 3)] : [] };
  const builds = { pwa: [], relay: [], host: [] };
  const downloads = [];
  const archives = new Map();
  for (const id of new Set(Object.values(channels).flat().map(entry => entry.pwa))) {
    const base = { id, input: sha256(`input-${id}`), outer: 4 };
    const peer = { ...base, control: 1, session: 2 };
    builds.pwa.push({ ...peer, cache: id === 2 ? 2 : 1, indexSha256: products.get(id).indexSha256 });
    builds.relay.push({ ...base, imageSha256: sha256(`relay-${id}`) });
    builds.host.push({ ...peer, data: 1, payloads: { arm64: descriptor(fixtureZip(id, "core", "arm64")), x64: descriptor(fixtureZip(id, "core", "x64")) } });
  }
  for (const [channel, entries] of Object.entries(channels)) {
    for (const host of new Set(entries.map(entry => entry.host))) {
      const entry = { host, channel };
      for (const arch of ["arm64", "x64"]) {
        const archive = fixtureZip(host, channel, arch);
        entry[arch] = descriptor(archive);
        archives.set(downloadPath(host, channel, arch), archive);
      }
      downloads.push(entry);
    }
  }
  const catalog = parseCatalog({ schema: 1, generation: revision, channels, builds, downloads });
  return { catalog, archives };
}

async function readShell(output) {
  const shell = new Map(await Promise.all(SHELL_FILES.map(async name => [
    `/${name}`, await readFile(join(output, "shell", name)),
  ])));
  const embedded = shell.get("/index.html").toString("utf8").match(/window\.__PI_AIR_LEGACY_HTML__=("[^\n]*");\n/);
  assert(embedded, "构建 1 的固定壳缺少 E CLI 注入的 RC.2 HTML");
  const legacy = JSON.parse(embedded[1]);
  assert.match(legacy, /\bid\s*=\s*(?:["']rc2-marker["']|rc2-marker(?=[\s>]))/);
  return { shell, legacy };
}

async function legacyWorker() {
  // 复用仓库旧入口的真实 Serwist Worker；只将构建时的预缓存清单换成隔离站点素材。
  const root = fileURLToPath(new URL("../", import.meta.url));
  const result = await build({
    root, configFile: false, envDir: false, publicDir: false, logLevel: "warn",
    define: { "process.env.NODE_ENV": '"production"' },
    build: { target: "es2022", write: false, lib: { entry: join(root, "src/app/sw.ts"), name: "PiAirLegacySmoke", formats: ["iife"] } },
  });
  const chunks = (Array.isArray(result) ? result : [result]).flatMap(row => row.output ?? []);
  assert(chunks.length === 1 && chunks[0].type === "chunk", "旧 Worker 必须是单文件");
  const code = chunks[0].code;
  const marker = "self.__SW_MANIFEST";
  assert.equal(code.split(marker).length, 2, "无法注入旧 Serwist 预缓存清单");
  return code.replace(marker, JSON.stringify([ORIGINAL, LEGACY_ASSET].map(path => ({ url: path.slice(1), revision: "rc2-smoke" }))));
}

export async function startSite(output) {
  const [products, { shell, legacy }, worker] = await Promise.all([readProducts(output), readShell(output), legacyWorker()]);
  const revisions = new Map([1, 2, 3].map(revision => [revision, catalogFor(products, revision)]));
  const state = { revision: 1, legacy: false, fault: null, catalogUnavailable: false, legacyAssetMissing: false };
  const requests = [];
  const server = createServer((request, response) => {
    if (state.networkDown) return response.destroy();
    const path = new URL(request.url, "http://127.0.0.1").pathname;
    const { catalog, archives } = revisions.get(state.revision);
    let status = 200;
    let body;
    let type = MIME[extname(path)] ?? "application/octet-stream";
    if (path === ORIGINAL || path.startsWith(`${ORIGINAL}/`)) {
      body = state.legacy ? legacy : shell.get("/index.html");
      type = MIME[".html"];
    } else if (path === "/fixture") {
      body = "<!doctype html><title>Pi Air smoke</title>";
      type = MIME[".html"];
    } else if (path === "/sw.js" && state.legacy) {
      body = worker;
    } else if (path === LEGACY_ASSET) {
      body = state.legacyAssetMissing ? undefined : LEGACY_ASSET_TEXT;
    } else if (path === CATALOG && !state.legacy) {
      if (state.catalogUnavailable) status = 503;
      else body = JSON.stringify(catalog);
    } else if (path.startsWith("/versions/")) {
      const match = /^\/versions\/([1-3])\/(.+)$/.exec(path);
      const id = match && Number(match[1]);
      if (catalog.builds.pwa.some(build => build.id === id)) {
        const { resources, faultPath } = products.get(id);
        body = resources.get(match[2]);
        if (state.fault?.id === id && match[2] === faultPath) {
          body = state.fault.mode === "404" ? undefined : Buffer.concat([Buffer.of(body[0] ^ 0x01), body.subarray(1)]);
        }
      }
    } else {
      body = archives.get(path) ?? (path === "/index.html" ? undefined : shell.get(path));
    }
    if (body === undefined && status === 200) status = 404;
    if (path === CATALOG || path.startsWith("/versions/")) requests.push({ path, status });
    response.writeHead(status, {
      "Content-Type": status === 200 ? type : "text/plain",
      "Cache-Control": "no-store",
      ...(archives.has(path) ? { "Content-Disposition": `attachment; filename="${path.split("/").at(-1)}"` } : {}),
    }).end(body ?? "");
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    state, requests,
    catalog: () => revisions.get(state.revision).catalog,
    faultPath: id => `/versions/${id}/${products.get(id).faultPath}`,
    reset: () => { Object.assign(state, { revision: 1, legacy: false, fault: null, catalogUnavailable: false, legacyAssetMissing: false }); requests.length = 0; },
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
