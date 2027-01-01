import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';

export const SHA256 = /^[0-9a-f]{64}$/;
const ASSET_DIR = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const ASSET_FILE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|mjs|css|json|png|apng|svg|ico|jpe?g|webp|gif|avif|woff2?|ttf|otf|wasm)$/;
export const ROOT_ICONS = Object.freeze(['app-icon-192.png', 'app-icon-512.png', 'apple-touch-icon.png', 'icon.svg', 'logo.svg']);
export const SHELL_FILES = Object.freeze(['index.html', 'sw.js', 'manifest.webmanifest', ...ROOT_ICONS]);
export const PUSH_SCRIPT = 'air-push.js';
export const PUSH_SCOPE = '/app/_push/';
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_ASSET_BYTES = 128 * 1024 * 1024;
const MAX_FILES = 2048;

export function requireDocker(condition, message) {
  if (!condition) throw new Error(message);
}

export function validId(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function hashBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function frozenAsset(path) {
  if (typeof path !== 'string' || path.length > 512) return false;
  if (/^startup\/(?:light|dark)-[0-9]+x[0-9]+\.png$/.test(path)) return true;
  const parts = path.split('/');
  if (parts.shift() !== 'assets' || parts.length === 0 || parts.some(part => /\.map$/i.test(part))) return false;
  const name = parts.pop();
  return ASSET_FILE.test(name) && parts.every(part => ASSET_DIR.test(part));
}

export async function exists(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function directory(path) {
  requireDocker(isAbsolute(path) && (await lstat(path)).isDirectory() && await realpath(path) === path,
    '站点运行目录不是直接的本地目录');
}

async function regular(path) {
  const info = await lstat(path);
  requireDocker(info.isFile() && info.nlink === 1 && await realpath(path) === path,
    '站点文件不是直接的普通文件');
  return info;
}

export async function readBounded(path, limit) {
  const info = await regular(path);
  requireDocker(info.size <= limit, '站点文件超出验活预算');
  const bytes = await readFile(path);
  requireDocker(bytes.length === info.size, '站点文件在校验时改变');
  return bytes;
}

export async function fileProof(path) {
  const info = await regular(path);
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    size += chunk.length;
    requireDocker(size <= info.size, '站点文件在校验时增大');
    hash.update(chunk);
  }
  requireDocker(size === info.size, '站点文件在校验时改变');
  return { bytes: size, sha256: hash.digest('hex') };
}

async function syncPath(path) {
  const handle = await open(path, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

export async function atomicFile(path, bytes, mode) {
  const parent = dirname(path);
  await directory(parent);
  const temp = join(parent, `.channel-${randomUUID()}`);
  const handle = await open(temp, 'wx', mode);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.chmod(mode);
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temp, path);
    await syncPath(parent);
  } finally {
    if (await exists(temp)) await unlink(temp);
  }
}

export async function removeDockerFile(path) {
  const parent = dirname(path);
  await directory(parent);
  await regular(path);
  await unlink(path);
  await syncPath(parent);
}

export async function frozenHtml(path, digest) {
  const bytes = await readBounded(path, MAX_HTML_BYTES);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  // 与 E 的 renderShellHtml 唯一赋值一致，只解析字符串，不执行任何旧脚本。
  const captures = [...text.matchAll(/(?:^|\n)window\.__PI_AIR_LEGACY_HTML__=("(?:[^"\\\r\n]|\\.)*");\n/g)];
  requireDocker(captures.length === 1, '候选壳未冻结唯一 RC.2 入口');
  const inner = JSON.parse(captures[0][1]);
  requireDocker(hashBytes(Buffer.from(inner, 'utf8')) === digest, '候选壳内的 RC.2 入口摘要不匹配');
  return inner;
}

export function checkLegacyReferences(html, entries) {
  const references = [...html.matchAll(/\b(?:src|href)=["']\/(assets|startup)\/([^"']+)["']/gi)];
  requireDocker(references.some(([, dir]) => dir === 'assets') && references.some(([, dir]) => dir === 'startup') &&
    references.every(([, dir, file]) => entries.has(`${dir}/${file}`)), '旧版入口引用的静态资产不完整');
}

export async function legacyAssets(root, html) {
  const files = [];
  let total = 0;
  async function walk(path, depth) {
    requireDocker(depth <= 20, '旧版静态资产目录嵌套过深');
    await directory(path);
    for (const name of (await readdir(path)).sort()) {
      const full = join(path, name);
      const key = relative(root, full);
      const info = await lstat(full);
      if (info.isDirectory()) {
        requireDocker(key.startsWith('assets/') && ASSET_DIR.test(name) && !/\.map$/i.test(name), '旧版静态资产目录不受支持');
        await walk(full, depth + 1);
        continue;
      }
      requireDocker(info.isFile() && info.nlink === 1 && frozenAsset(key) && info.size <= MAX_FILE_BYTES &&
        files.length < MAX_FILES, '旧版静态资产不是受允许的普通文件');
      total += info.size;
      requireDocker(total <= MAX_ASSET_BYTES, '旧版静态资产超出验活预算');
      files.push({ path: key, ...(await fileProof(full)) });
    }
  }
  await walk(join(root, 'assets'), 0);
  await walk(join(root, 'startup'), 0);
  checkLegacyReferences(html, new Set(files.map(file => file.path)));
  return files;
}

async function publicDirectory(path) {
  await directory(path);
  await chmod(path, 0o755);
  for (const name of await readdir(path)) {
    const item = join(path, name);
    if ((await lstat(item)).isDirectory()) await publicDirectory(item);
    else {
      await regular(item);
      await chmod(item, 0o644);
      await syncPath(item);
    }
  }
  await syncPath(path);
}

export async function placeLegacyAssets(source, web) {
  for (const base of ['assets', 'startup']) {
    const target = join(web, base);
    if (await exists(target)) {
      await directory(target);
      // H 可以准备空目录，但不可覆盖任何已有旧版资产。
      await rmdir(target);
    }
    await publicDirectory(join(source, base));
    await rename(join(source, base), target);
  }
  await syncPath(source);
  await syncPath(web);
}

export async function dockerDirectory(root) {
  const path = join(root, 'private', 'channel-docker');
  await directory(dirname(path));
  if (!await exists(path)) {
    await mkdir(path, { mode: 0o700 });
    await syncPath(dirname(path));
  }
  await directory(path);
  return path;
}
