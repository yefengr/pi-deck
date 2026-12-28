import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { createPwaConfig, pwaAlias } from "../vite.config.ts";
import { isResourcePath, ROOT_ICONS, versionPath } from "../src/release/resource-paths.ts";
import { renderShellHtml } from "./channel-html.mjs";
import { STARTUP_IMAGE_DIR, startupImages } from "./startup-images.mjs";

const PWA_ROOT = fileURLToPath(new URL("../", import.meta.url));
const PUBLIC = join(PWA_ROOT, "public");
const INDEX = "index.html";
const MANIFEST = "manifest.webmanifest";
const CACHE_FORMAT = 1;
// 对齐选择器可接受的资源预算，避免生成无法在浏览器启动的成品。
const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_FILES = 2048;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_BUILD_BYTES = 128 * 1024 * 1024;
const MAX_PATH_LENGTH = 512;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function copyPublic(name, target) {
  const source = join(PUBLIC, name);
  if (!(await lstat(source)).isFile()) throw new Error(`静态资源不是普通文件：${name}`);
  await copyFile(source, join(target, name), constants.COPYFILE_EXCL);
}

async function writeProductIndex(dir, id) {
  const files = [];
  let total = 0;
  async function collect(prefix) {
    for (const name of (await readdir(join(dir, prefix))).sort()) {
      const path = `${prefix}${name}`;
      const fullPath = join(dir, path);
      const info = await lstat(fullPath);
      if (info.isDirectory()) {
        if (path !== STARTUP_IMAGE_DIR && !isResourcePath(`${path}/asset.js`)) {
          throw new Error(`版本目录不允许发布：${path}`);
        }
        await collect(`${path}/`);
        continue;
      }
      if (!info.isFile() || info.nlink !== 1 || path.length > MAX_PATH_LENGTH || !isResourcePath(path)) {
        throw new Error(`版本资源不允许发布：${path}`);
      }
      total += info.size;
      if (info.size > MAX_FILE_BYTES || total > MAX_BUILD_BYTES || files.length >= MAX_FILES) {
        throw new Error("版本资源超出选择器预算");
      }
      const data = await readFile(fullPath);
      files.push({ path, bytes: data.byteLength, sha256: sha256(data) });
    }
  }
  await collect("");
  const paths = new Set(files.map(({ path }) => path));
  if (!paths.has(INDEX)) throw new Error("版本构建缺少 index.html");
  verifyProductEntry(await readFile(join(dir, INDEX), "utf8"), id, paths);
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const bytes = Buffer.from(`${JSON.stringify({ schema: 1, build: id, files })}\n`, "utf8");
  if (bytes.byteLength > MAX_INDEX_BYTES) throw new Error("版本资源索引超出选择器预算");
  await writeFile(join(dir, "index.json"), bytes, { flag: "wx" });
  return sha256(bytes);
}

function verifyProductEntry(html, id, paths) {
  // 输入是本项目的 Vite HTML，资源引用使用模板和 Vite 生成的带引号属性。
  const base = versionPath(id, "");
  if (!/<script\b[^>]*\btype="module"[^>]*\bsrc="/i.test(html) || /<base\b/i.test(html)) {
    throw new Error("版本入口缺少 Vite 模块，或试图替换 /app 深链基址");
  }
  for (const [tag, name, href] of html.matchAll(/<(script|link)\b[^>]*?\s(?:src|href)="([^"]*)"/gi)) {
    if (name === "link" && href === `/${MANIFEST}` && /\brel="manifest"/.test(tag)) continue;
    if (!href.startsWith(base) || !paths.has(href.slice(base.length))) {
      throw new Error(`版本入口引用未受索引保护的资源：${href}`);
    }
  }
}

async function buildProduct(id, outDir) {
  const config = createPwaConfig("build", id);
  await build({
    ...config, root: PWA_ROOT, configFile: false, envDir: false, logLevel: "warn",
    build: { ...config.build, outDir, emptyOutDir: false },
  });
}

export async function buildIife(entry) {
  const result = await build({
    root: PWA_ROOT, configFile: false, envDir: false, publicDir: false, logLevel: "warn",
    resolve: { alias: pwaAlias },
    build: {
      target: "es2022", write: false,
      // IIFE 禁止拆块；Rolldown 将内联动态导入记作引用自身的块。
      lib: { entry, name: "PiAirRelease", formats: ["iife"] },
    },
  });
  const outputs = Array.isArray(result) ? result : [result];
  const [script, extra] = outputs.flatMap((out) => out.output ?? []);
  if (!script || extra || script.type !== "chunk" || !script.isEntry ||
      script.imports.length || script.dynamicImports.some((name) => name !== script.fileName) ||
      script.referencedFiles?.length || !script.code.trim()) {
    throw new Error("稳定入口必须打包为单个无外部依赖的 IIFE");
  }
  return script.code;
}

async function buildShellScript(name) {
  return buildIife(join(PWA_ROOT, "src/release", `${name}.ts`));
}

export async function buildChannel(args, { product = buildProduct, script = buildShellScript } = {}) {
  const [rawId, output, legacyPath] = args;
  const id = Number(rawId);
  if ((args.length !== 2 && args.length !== 3) || !/^[1-9][0-9]*$/.test(rawId) || !Number.isSafeInteger(id) ||
      !isAbsolute(output) || (legacyPath !== undefined && !isAbsolute(legacyPath))) {
    throw new Error("用法：node pwa/scripts/channel-build.mjs <正整数构建号> <绝对新目录> [RC.2 HTML 绝对路径]");
  }
  let legacyHtml;
  if (legacyPath !== undefined) {
    if (!(await lstat(legacyPath)).isFile()) throw new Error("RC.2 入口必须是普通 HTML 文件");
    legacyHtml = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(legacyPath));
  }
  // 不复用既有输出，失败只清理本次创建的目录。
  await mkdir(output);
  try {
    const versionDir = join(output, "versions", String(id));
    const shellDir = join(output, "shell");
    await mkdir(versionDir, { recursive: true });
    await mkdir(shellDir);
    await product(id, versionDir);
    await mkdir(join(versionDir, STARTUP_IMAGE_DIR));
    for (const name of new Set(startupImages().map(({ path }) => path))) await copyPublic(name, versionDir);
    for (const name of ROOT_ICONS) {
      await copyPublic(name, versionDir);
      await copyPublic(name, shellDir);
    }
    const indexSha256 = await writeProductIndex(versionDir, id);
    const shell = renderShellHtml(await readFile(join(PWA_ROOT, INDEX), "utf8"), await script("selector"), legacyHtml);
    await writeFile(join(shellDir, INDEX), shell, { flag: "wx" });
    await writeFile(join(shellDir, "sw.js"), await script("shell-worker"), { flag: "wx" });
    await copyPublic(MANIFEST, shellDir);
    return { id, cache: CACHE_FORMAT, indexSha256 };
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await buildChannel(process.argv.slice(2))));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
