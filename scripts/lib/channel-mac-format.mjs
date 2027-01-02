import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { must } from './air-mac.mjs';
import { APP_MEMBERS, LAUNCHER, verifyLauncher } from './channel-mac-launcher.mjs';

export const SITE = 'https://air.yefengr.cn';
export const NODE = 'runtime/bin/node';
export const CLI = 'host/dist/packed/cli/main.js';
export const WORKER = 'host/dist/packed/worker/main.js';
export const NODE_VERSION = '24.22.3';
export const CURRENT_DATA = 2;
export const HOST_PACKAGE = 'host/package.json';
export const MAX_PACKAGE_JSON = 1024 * 1024;
export const SEARCH_TOOLS = [
  { name: 'rg', version: '15.1.0', licenses: ['COPYING', 'LICENSE-MIT', 'UNLICENSE'] },
  { name: 'fd', version: '10.3.0', licenses: ['LICENSE-MIT', 'LICENSE-APACHE'] },
];
export const SEARCH_LICENSES = SEARCH_TOOLS.flatMap(({ name, licenses }) =>
  licenses.map(file => `host/licenses/search/${name}/${file}`));
const LAUNCHER_MODULE = 'lib/channel-mac-launcher.mjs';
const SEARCH_MODULE = 'lib/channel-mac-search.mjs';
export const INSTALL_FILES = [
  'README.md', 'install.command', 'channel-install.mjs', 'lib/air-mac.mjs', 'lib/release-host.mjs',
  LAUNCHER_MODULE, SEARCH_MODULE, 'lib/channel-mac-fetch.mjs',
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

export const isKnownHostData = value => value === 1 || value === CURRENT_DATA;

export function validateCore(value) {
  must(keys(value, 'arch,build,data,files,schema,site') && value.schema === 1 && isKnownHostData(value.data) &&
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

export function installerFiles(index) {
  if (index.core.launcher === LAUNCHER) return INSTALL_FILES;
  return INSTALL_FILES.filter(name => name !== LAUNCHER_MODULE && (hasReleaseMetadata(index) ||
    ![SEARCH_MODULE, 'lib/channel-mac-fetch.mjs'].includes(name)));
}

// launcher 只属于索引。七字段清单的摘要已绑定索引，不把新字段扩散到渠道目录或线上协议。
export function coreFromIndex(index, files) {
  const { schema, site, build, data, arch } = index?.core ?? {};
  const core = validateCore({ schema, site, build, data, arch, files });
  validateIndex(index, core);
  return core;
}

export function validateIndex(index, { schema, site, build, data, arch }) {
  const native = index?.core?.launcher === LAUNCHER;
  const fields = native ? 'arch,build,data,launcher,schema,site' : 'arch,build,data,schema,site';
  must(keys(index, 'app,core,installer') && keys(index.core, fields) && (!native || data === CURRENT_DATA) &&
    Object.entries({ schema, site, build, data, arch }).every(([k, v]) => index.core[k] === v) &&
    Array.isArray(index.app) && Array.isArray(index.installer) && (data === 1 || hasReleaseMetadata(index)), BAD);
  const names = installerFiles(index);
  must(index.installer.length === names.length && index.installer.every((row, i) =>
    Array.isArray(row) && row.length === 2 && row[0] === names[i] && digest(row[1])), BAD);
  const seen = new Set();
  for (const row of index.app) {
    must(Array.isArray(row) && row.length === 3 && typeof row[0] === 'string' && typeof row[1] === 'boolean' && digest(row[2]), BAD);
    const [name, executable] = row;
    const key = name.normalize('NFC').toLowerCase();
    must(!seen.has(key) && !/[\\:\p{Cc}\p{Cf}]/u.test(name) && name.split('/').every(part => part && part !== '.' && part !== '..'), BAD);
    seen.add(key);
    if (!name.startsWith('host/') && name !== NODE && name !== 'runtime/LICENSE') {
      must(native ? APP_MEMBERS.get(name) === executable : SEARCH_TOOLS.some(tool => name === `runtime/search/${tool.name}/${tool.name}` && executable ||
        tool.licenses.some(file => name === `runtime/search/${tool.name}/${file}` && !executable)), BAD);
    }
  }
  if (native) must([...APP_MEMBERS.keys()].every(name => seen.has(name.toLowerCase())), BAD);
  return index;
}

export function readVerifiedIndex(app, manifest) {
  const bytes = readRegular(join(app, 'files.json'), (fd, info) => {
    must(info.size <= MAX_INDEX, BAD);
    return readFileSync(fd);
  });
  must(createHash('sha256').update(bytes).digest('hex') === manifest.files, BAD);
  return validateIndex(JSON.parse(bytes), manifest);
}

export function verifyPackagedHost(bytes, index) {
  const rows = index.app.filter(row => Array.isArray(row) && row[0] === HOST_PACKAGE);
  must(rows.length === 1 && rows[0][2] === createHash('sha256').update(bytes).digest('hex'), BAD);
  const message = 'Host 包的构建或数据格式声明不符';
  let pkg;
  try { pkg = JSON.parse(bytes); }
  catch { throw new Error(message); }
  must(pkg?.name === '@yefengr/pi-air' && pkg.piAirBuild === index.core.build && (pkg.piAirDataFormat === index.core.data || (index.core.data === 1 && pkg.piAirDataFormat === undefined)), message);
}

// 外层显示信息不参与已安装程序的归属判断；旧核心的安装器不接受多余文件。
export function hasReleaseMetadata(index) {
  return Array.isArray(index?.installer) && index.installer.some(item => Array.isArray(item) && item[0] === SEARCH_MODULE);
}

export function validateRelease(value, manifest, version = value?.version) {
  must(keys(value, 'arch,build,channel,version') && value.version === version && typeof version === 'string' &&
    value.channel === manifest.channel && value.build === manifest.build && value.arch === manifest.arch &&
    ['preview', 'stable'].includes(value.channel), BAD);
  // 安装器不依赖协议包。与 release/version.ts 同步，拒绝前导零和超出安全整数的分段。
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.([1-9]\d*))?$/u.exec(version);
  must(match && match[0] === version && (match[4] !== undefined) === (value.channel === 'preview') &&
    match.slice(1).every(part => part === undefined || Number.isSafeInteger(Number(part))), BAD);
  return value;
}

export function readRelease(dir, manifest) {
  return readRegular(join(dir, 'host-release.json'), (fd, info) => {
    must(info.size < 2048, BAD);
    return validateRelease(JSON.parse(readFileSync(fd, 'utf8')), manifest);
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
    must(key.toLowerCase() !== 'runtime/search', BAD);
    if (SEARCH_LICENSES.includes(key)) must(info.isFile() && (info.mode & 0o777) === 0o600, BAD);
    if (info.isDirectory()) tree(path, `${key}/`, files);
    else files.push([key, Boolean(info.mode & 0o100), fileSummary(path).sha256]);
  }
}

export function indexFiles(app) {
  const files = [];
  tree(app, '', files, true);
  const unique = new Set(files.map(([key]) => key.toLowerCase()));
  const entries = new Map(files);
  const required = [CLI, WORKER, HOST_PACKAGE, 'host/LICENSE', 'host/Pi-LICENSE', 'runtime/LICENSE', ...SEARCH_LICENSES];
  must(files.length === unique.size && entries.get(NODE) && required.every(key => entries.has(key)), BAD);
  return files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

export function verifyApp(app, expected, bundle = false, runtime) {
  const manifest = readManifest(app);
  must(!expected || Object.entries(expected).every(([k, v]) => manifest[k] === v), BAD);
  if (bundle) must(manifest.data === CURRENT_DATA, '待安装包数据格式不兼容，请使用新版 Pi Air Host 安装包。');
  const index = readVerifiedIndex(app, manifest);
  if (bundle) must(index.core.launcher === LAUNCHER, '待安装包缺少正式应用入口，请使用新版 Pi Air Host 安装包。');
  must(JSON.stringify(index.app) === JSON.stringify(indexFiles(app)), BAD);
  verifyLauncher(app, index, runtime);
  {
    const pkg = readRegular(join(app, HOST_PACKAGE), (fd, info) => {
      must(info.size <= MAX_PACKAGE_JSON, BAD);
      return readFileSync(fd);
    });
    verifyPackagedHost(pkg, index);
  }
  if (bundle) {
    const dir = join(app, '..');
    readRelease(dir, manifest);
    const names = [];
    for (const name of readdirSync(dir)) {
      if (name === 'app' || name === 'host-release.json') continue;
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
