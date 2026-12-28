import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, constants, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, statfsSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileSummary } from './channel-mac-format.mjs';

const INDEX_LIMIT = 1024 * 1024;
const FILE_LIMIT = 32 * INDEX_LIMIT;
const BUILD_LIMIT = 128 * INDEX_LIMIT;
const DISK_RESERVE = 16 * INDEX_LIMIT;
const ICONS = ['app-icon-192.png', 'app-icon-512.png', 'apple-touch-icon.png', 'icon.svg', 'logo.svg'];
const SHELL = ['index.html', 'sw.js', 'manifest.webmanifest', ...ICONS];
const ARCHIVES = ['arm64.zip', 'x64.zip'];
// 远端不分发 PWA 源码；路径和预算与 PWA 资源索引及 Nginx 白名单保持一致。
const ASSET = /^assets\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|mjs|css|json|png|apng|svg|ico|jpe?g|webp|gif|avif|woff2?|ttf|otf|wasm)$/u;
const STARTUP = /^startup\/(?:light|dark)-[0-9]+x[0-9]+\.png$/u;
export const HASH = /^[a-f0-9]{64}$/u;
export const ID = n => Number.isSafeInteger(n) && n > 0;
export const ownKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
export const sha256 = data => createHash('sha256').update(data).digest('hex');

export function need(ok, message) {
  if (!ok) throw new Error(message);
}

export function info(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}

export function directory(path, mode) {
  const st = info(path);
  need(st?.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o7022) &&
    (mode === undefined || (st.mode & 0o777) === mode), '发布目录的类型、属主或权限不符');
  return st;
}

export function checkRoot(root) {
  need(isAbsolute(root) && root !== '/' && realpathSync.native(root) === root, '发布根目录必须为真实绝对路径');
  return directory(root, 0o700).dev;
}

export function checkStage(root, stage, dev) {
  need(isAbsolute(stage) && realpathSync.native(stage) === stage, '候选目录必须为真实绝对路径');
  const rel = relative(root, stage);
  const first = rel.split(sep)[0];
  need(rel && !isAbsolute(rel) && !['..', 'private', 'web', '.channel-lock'].includes(first) &&
    directory(stage, 0o700).dev === dev, '候选必须是发布根内的同卷独立私有目录');
}

export function regular(path, limit = Infinity) {
  const st = info(path);
  need(st?.isFile() && st.nlink === 1 && st.uid === process.getuid() && !(st.mode & 0o7022) &&
    st.size <= limit, '发布文件缺失、超限或不是自有普通文件');
  return st;
}

export function syncPath(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function mkdirDurable(path, mode) {
  mkdirSync(path, { mode });
  chmodSync(path, mode);
  syncPath(dirname(path));
}

export function moveDurable(source, target) {
  renameSync(source, target);
  syncPath(dirname(target));
  if (dirname(source) !== dirname(target)) syncPath(dirname(source));
}

export function writeAtomic(path, data, mode = 0o600) {
  const temp = join(dirname(path), `.write-${randomUUID()}`);
  try {
    writeFileSync(temp, data, { flag: 'wx', mode });
    chmodSync(temp, mode);
    syncPath(temp);
    moveDurable(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

function walk(path, allowed, dev, prefix = '') {
  need(directory(path).dev === dev, '发布目录不得跨卷');
  const files = new Map();
  for (const name of readdirSync(path)) {
    const file = join(path, name);
    const rel = `${prefix}${name}`;
    if (info(file)?.isDirectory()) {
      need(allowed(rel, true), '发布目录超出站点白名单');
      for (const entry of walk(file, allowed, dev, `${rel}/`)) files.set(...entry);
    } else {
      need(allowed(rel, false), '发布文件超出站点白名单');
      const st = regular(file);
      need(st.dev === dev, '发布文件不得跨卷');
      files.set(rel, st);
    }
  }
  return files;
}

function exact(files, names) {
  need(files.size === names.length && names.every(name => files.has(name)), '发布目录文件不完整');
}

function resource(path, dir) {
  if (path.length > 512 || path.split('/').some(part => /\.map$/iu.test(part))) return false;
  if (dir) return path === 'startup' || ASSET.test(`${path}/asset.js`);
  return ['index.html', 'index.json', ...ICONS].includes(path) || ASSET.test(path) || STARTUP.test(path);
}

function pwa(path, build, dev) {
  const files = walk(path, resource, dev);
  const indexPath = join(path, 'index.json');
  regular(indexPath, INDEX_LIMIT);
  const raw = readFileSync(indexPath);
  need(sha256(raw) === build.indexSha256, 'PWA 资源索引摘要不符');
  const index = JSON.parse(raw);
  need(ownKeys(index, ['schema', 'build', 'files']) && index.schema === 1 && index.build === build.id &&
    Array.isArray(index.files) && index.files.length <= 2048, 'PWA 资源索引格式不符');
  const names = new Set(['index.json']);
  let bytes = 0;
  for (const entry of index.files) {
    need(ownKeys(entry, ['path', 'bytes', 'sha256']) && typeof entry.path === 'string' &&
      resource(entry.path, false) && !names.has(entry.path) && typeof entry.sha256 === 'string' && HASH.test(entry.sha256) &&
      Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 && entry.bytes <= FILE_LIMIT &&
      files.get(entry.path)?.size === entry.bytes, 'PWA 资源索引路径或大小不符');
    names.add(entry.path);
    bytes += entry.bytes;
    need(bytes <= BUILD_LIMIT && fileSummary(join(path, entry.path)).sha256 === entry.sha256, 'PWA 资源摘要或预算不符');
  }
  need(names.has('index.html'), 'PWA 资源索引缺少入口');
  exact(files, [...names]);
  return files;
}

function zips(path, expected, dev) {
  const files = walk(path, (name, dir) => !dir && ARCHIVES.includes(name), dev);
  exact(files, ARCHIVES);
  for (const name of ARCHIVES) {
    const wanted = expected[name.slice(0, -4)];
    need(files.get(name).size === wanted.bytes && fileSummary(join(path, name)).sha256 === wanted.sha256,
      'ZIP 大小或摘要与目录不符');
  }
  return files;
}

export function shellFiles(path, dev, installed = false) {
  const files = walk(path, (name, dir) => !dir && SHELL.includes(name), dev);
  if (installed) requireModes(path, files, 0o755, 0o444);
  exact(files, SHELL);
  for (const st of files.values()) need(st.size > 0 && st.size <= FILE_LIMIT, '站点壳文件为空或超限');
  return files;
}

export function shellProof(path, files) {
  return sha256(JSON.stringify([...files.keys()].sort().map(name => [name, fileSummary(join(path, name))])));
}

export function checkLegacy(web, dev, required = false) {
  for (const name of ['assets', 'startup']) {
    const path = join(web, name);
    if (required || info(path)) walk(path, (rel, dir) => resource(`${name}/${rel}`, dir), dev);
  }
}

function requireModes(path, files, dirMode, fileMode) {
  directory(path, dirMode);
  const dirs = new Set([path]);
  for (const [name, st] of files) {
    need((st.mode & 0o777) === fileMode, '已发布文件的只读权限已改变');
    for (let dir = dirname(join(path, name)); !dirs.has(dir); dir = dirname(dir)) {
      directory(dir, dirMode);
      dirs.add(dir);
    }
  }
}

export function assetChecks(paths, stage, catalog, plan, owned, dev) {
  const entries = [];
  for (const build of catalog.builds.pwa) {
    const id = String(build.id);
    const target = join(paths.versions, id);
    const fresh = plan.components.pwa.action === 'build' && build.id === plan.components.pwa.id;
    if (fresh) need(!info(target), 'PWA 构建目录已存在，不可覆盖');
    const source = fresh ? join(stage, 'versions', id) : target;
    if (fresh) need(directory(dirname(source)).dev === dev, '候选目录不得跨卷');
    const files = pwa(source, build, dev);
    if (fresh) entries.push({ kind: 'pwa', value: build.id, source, target, files });
    else requireModes(source, files, 0o755, 0o444);
  }
  for (const build of catalog.builds.host) {
    const id = String(build.id);
    const target = join(paths.cores, id);
    const fresh = plan.components.host.action === 'build' && build.id === plan.components.host.id;
    if (fresh) need(!info(target), 'Host 核心目录已存在，不可覆盖');
    const source = fresh ? join(stage, 'cores', id) : target;
    if (fresh) need(directory(dirname(source)).dev === dev, '候选目录不得跨卷');
    const files = zips(source, build.payloads, dev);
    if (fresh) entries.push({ kind: 'host', value: build.id, source, target, files });
    else requireModes(source, files, 0o700, 0o400);
  }
  for (const { host, channel, ...expected } of catalog.downloads) {
    const pair = `${host}/${channel}`;
    const target = join(paths.downloads, pair);
    const fresh = plan.wrapHost && host === plan.components.host.id && channel === plan.channel;
    if (info(dirname(target))) need(directory(dirname(target), 0o755).dev === dev, '下载目录不得跨卷');
    const reused = fresh && owned.downloads.includes(pair) && info(target);
    need(!fresh || reused || !info(target), '渠道下载目录已存在，不可覆盖');
    const source = !fresh || reused ? target : join(stage, 'downloads', pair);
    if (source !== target) {
      for (const dir of [join(stage, 'downloads'), dirname(source)]) {
        need(directory(dir).dev === dev, '候选目录不得跨卷');
      }
    }
    const files = zips(source, expected, dev);
    if (source === target) requireModes(source, files, 0o755, 0o444);
    if (fresh) entries.push({ kind: 'downloads', value: pair, expected, source, target, files });
  }
  return entries;
}

export function checkSpace(root, entries, shells) {
  const { bsize, bavail, files: totalInodes, ffree } = statfsSync(root, { bigint: true });
  need(bsize > 0n, '无法核实发布磁盘空间');
  let blocks = 0n;
  let inodes = 0n;
  for (const files of [...entries.filter(entry => entry.source !== entry.target).map(entry => entry.files), ...shells]) {
    const dirs = new Set(['.']);
    for (const [name, st] of files) {
      blocks += (BigInt(st.size) + bsize - 1n) / bsize;
      for (let dir = dirname(name); dir !== '.'; dir = dirname(dir)) dirs.add(dir);
    }
    blocks += BigInt(dirs.size);
    inodes += BigInt(files.size + dirs.size);
  }
  need((bavail - blocks) * bsize >= BigInt(DISK_RESERVE) && (totalInodes === 0n || ffree > inodes), '发布磁盘空间不足');
}

export function copyTree(source, target, files, privateTree = false) {
  const mode = privateTree ? 0o700 : 0o755;
  mkdirDurable(target, mode);
  const dirs = new Set([target]);
  for (const name of files.keys()) {
    const dest = join(target, name);
    const branch = [];
    for (let dir = dirname(dest); !dirs.has(dir); dir = dirname(dir)) branch.unshift(dir);
    for (const dir of branch) { mkdirDurable(dir, mode); dirs.add(dir); }
    copyFileSync(join(source, name), dest, constants.COPYFILE_EXCL);
    chmodSync(dest, privateTree ? 0o400 : 0o444);
    syncPath(dest);
  }
  for (const dir of [...dirs].reverse()) syncPath(dir);
}
