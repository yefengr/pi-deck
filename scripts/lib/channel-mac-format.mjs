import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { must } from './air-mac.mjs';

export const SITE = 'https://air.yefengr.cn';
export const NODE = 'runtime/bin/node';
export const CLI = 'host/dist/packed/cli/main.js';
export const WORKER = 'host/dist/packed/worker/main.js';
export const NODE_VERSION = '24.22.3';
export const SEARCH_TOOLS = [
  { name: 'rg', version: '15.1.0', path: 'runtime/search/rg/rg', licenses: ['COPYING', 'LICENSE-MIT', 'UNLICENSE'] },
  { name: 'fd', version: '10.3.0', path: 'runtime/search/fd/fd', licenses: ['LICENSE-MIT', 'LICENSE-APACHE'] },
];
const SEARCH_MODES = new Map(SEARCH_TOOLS.flatMap(({ path, licenses }) => [
  [path, 0o700], ...licenses.map(name => [join(dirname(path), name), 0o600]),
]));
export const INSTALL_FILES = [
  'README.md', 'install.command', 'channel-install.mjs', 'lib/air-mac.mjs', 'lib/release-host.mjs',
  'lib/channel-mac-format.mjs', 'lib/channel-mac-target.mjs', 'lib/channel-mac-probe.mjs', 'lib/channel-mac-switch.mjs',
].sort();
const BAD = '离线包文件、站点、架构或摘要不符。请核对原 ZIP 来源和 SHA-256，重新解压到空目录。';
const MAX_INDEX = 16 * 1024 * 1024;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const keys = (value, expected) => value && typeof value === 'object' && Object.keys(value).sort().join(',') === expected;

export function cliScript(productRoot) {
  must(isAbsolute(productRoot) && !/[\0\r\n]/u.test(productRoot), '安装目标路径不合法');
  const quoted = path => `'${join(productRoot, 'app', path).replaceAll("'", "'\\''")}'`;
  return `#!/bin/sh\nexec ${quoted(NODE)} --no-warnings ${quoted(CLI)} "$@"\n`;
}

function readRegular(path, consume) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    must(info.isFile() && info.nlink === 1, BAD);
    return consume(fd, info);
  } finally { closeSync(fd); }
}

export function fileSummary(path) {
  return readRegular(path, (fd, info) => {
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(Math.min(256 * 1024, info.size + 1));
    let bytes = 0;
    for (;;) {
      const count = readSync(fd, buf, 0, buf.length, null);
      if (!count) break;
      hash.update(buf.subarray(0, count));
      bytes += count;
    }
    must(bytes === info.size, BAD);
    return { sha256: hash.digest('hex'), bytes };
  });
}

export function validateCore(value) {
  must(keys(value, 'arch,build,data,files,schema,site') && value.schema === 1 && value.data === 1 &&
    Number.isSafeInteger(value.build) && value.build > 0 && value.site === SITE &&
    ['arm64', 'x64'].includes(value.arch) && digest(value.files), BAD);
  return value;
}

export function readManifest(app) {
  must(isAbsolute(app) && realpathSync.native(app) === app && lstatSync(app).isDirectory(), BAD);
  return readRegular(join(app, 'manifest.json'), (fd, info) => {
    must(info.size < 2048, BAD);
    const value = JSON.parse(readFileSync(fd, 'utf8'));
    must(keys(value, 'arch,build,channel,data,files,schema,site') && ['preview', 'stable'].includes(value.channel), BAD);
    const { channel, ...core } = value;
    validateCore(core);
    must(core.arch === process.arch, BAD);
    return { ...core, channel };
  });
}

// 只枚举实际目录，不按下载包中的路径读取。Finder 可能在解压后写入 .DS_Store。
function tree(dir, prefix, files, root = false) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const info = lstatSync(path);
    must((info.isFile() && info.nlink === 1 || info.isDirectory()) && !(info.mode & 0o7000) &&
      !/[\\\p{Cc}\p{Cf}:]/u.test(name), BAD);
    if (name === '.DS_Store' && info.isFile()) continue;
    if (root && ['files.json', 'manifest.json'].includes(name)) continue;
    if (root) must(['runtime', 'host'].includes(name) && info.isDirectory(), BAD);
    const key = `${prefix}${name.normalize('NFC')}`;
    const mode = SEARCH_MODES.get(key);
    if (mode !== undefined) must(info.isFile() && (info.mode & 0o777) === mode, BAD);
    if (info.isDirectory()) tree(path, `${key}/`, files);
    else files.push([key, Boolean(info.mode & 0o100), fileSummary(path).sha256]);
  }
}

export function indexFiles(app) {
  const files = [];
  tree(app, '', files, true);
  const unique = new Set(files.map(([key]) => key.toLowerCase()));
  const entries = new Map(files);
  const required = [CLI, WORKER, 'host/package.json', 'host/LICENSE', 'host/Pi-LICENSE', 'runtime/LICENSE', ...SEARCH_MODES.keys()];
  must(files.length === unique.size && entries.get(NODE) && required.every(key => entries.has(key)), BAD);
  return files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

export function verifyApp(app, expected, bundle = false) {
  const manifest = readManifest(app);
  must(!expected || Object.entries(expected).every(([k, v]) => manifest[k] === v), BAD);
  const bytes = readRegular(join(app, 'files.json'), (fd, info) => {
    must(info.size <= MAX_INDEX, BAD);
    return readFileSync(fd);
  });
  must(createHash('sha256').update(bytes).digest('hex') === manifest.files, BAD);
  const index = JSON.parse(bytes);
  const record = { schema: manifest.schema, site: manifest.site, build: manifest.build, data: manifest.data, arch: manifest.arch };
  must(keys(index, 'app,core,installer') && keys(index.core, 'arch,build,data,schema,site') &&
    Object.entries(record).every(([k, v]) => index.core[k] === v) &&
    JSON.stringify(index.app) === JSON.stringify(indexFiles(app)), BAD);
  if (bundle) {
    const dir = join(app, '..');
    const names = [];
    for (const name of readdirSync(dir)) {
      if (name === 'app') continue;
      if (name === '.DS_Store' && lstatSync(join(dir, name)).isFile()) continue;
      if (name !== 'lib') names.push(name);
      else {
        must(lstatSync(join(dir, name)).isDirectory(), BAD);
        for (const child of readdirSync(join(dir, name))) {
          if (child === '.DS_Store' && lstatSync(join(dir, name, child)).isFile()) continue;
          names.push(`lib/${child}`);
        }
      }
    }
    must(JSON.stringify(names.sort()) === JSON.stringify(INSTALL_FILES) &&
      JSON.stringify(index.installer) === JSON.stringify(INSTALL_FILES.map(name => [name, fileSummary(join(dir, name)).sha256])), BAD);
  }
  return manifest;
}
