import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, constants, copyFileSync, createWriteStream, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { must, SYSTEM_PATH } from './air-mac.mjs';
import { fileSummary, indexFiles, INSTALL_FILES, NODE, NODE_VERSION, SEARCH_TOOLS, SITE, validateCore } from './channel-mac-format.mjs';
import { probeMac } from './channel-mac-probe.mjs';

// https://nodejs.org/dist/v24.22.3/SHASUMS256.txt，锁定 .tar.xz，不在安装时下载。
const NODE_DIGESTS = new Map([
  ['arm64', '1d64136c8a43d648d1b3bad10797a4c995b1ca032d2bde8799de43b37f058fe5'],
  ['x64', '4daeec962855c1a6e66cda398a25037319dc1bbd4a0939188b3547afbbfb6490'],
]);
// 对应官方 Release 的 darwin 归档，不使用构建机已安装的程序。
const SEARCH_DIGESTS = {
  rg: {
    arm64: '378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715',
    x64: '64811cb24e77cac3057d6c40b63ac9becf9082eedd54ca411b475b755d334882',
  },
  fd: {
    arm64: '0570263812089120bc2a5d84f9e65cd0c25e4a4d724c80075c357239c74ae904',
    x64: '50d30f13fe3d5914b14c4fff5abcbd4d0cdab4b855970a6956f4f006c17117a3',
  },
};
const DARWIN_CPU = { arm64: 'aarch64', x64: 'x86_64' };
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const STAMP = Date.UTC(2000, 0, 1) / 1000;
const CODEC = { PATH: SYSTEM_PATH, TZ: 'UTC', LC_ALL: 'C' };
const TEMPLATES = new Map([['README.md', 'channel-install.md'], ['install.command', 'channel-install.command']]);

function archive(cwd, target, names, level) {
  // 无目录项、扩展时间、uid/gid 或机器相关的额外字段。-MM 防止静默漏文件。
  execFileSync('/usr/bin/zip', ['-q', '-X', '-MM', level, target, '-@'], {
    cwd, input: `${names.join('\n')}\n`, env: CODEC, timeout: 180_000,
  });
  execFileSync('/usr/bin/unzip', ['-tqq', target], { cwd, env: CODEC, timeout: 90_000 });
}

function publish(scratch, output) {
  const src = join(scratch, 'output.zip');
  chmodSync(src, 0o600);
  const result = fileSummary(src);
  linkSync(src, output); // 临时文件与输出同卷；不覆盖已有构建。
  return result;
}

function installRuntime(app, arch, runtime, scratch) {
  const copy = join(scratch, 'node.tar.xz');
  copyFileSync(runtime, copy, constants.COPYFILE_EXCL);
  must(fileSummary(copy).sha256 === NODE_DIGESTS.get(arch), 'Node 官方归档 SHA-256 不符');
  const prefix = `node-v${NODE_VERSION}-darwin-${arch}`;
  const cwd = join(app, 'runtime');
  mkdirSync(cwd, { mode: 0o700 });
  execFileSync('/usr/bin/tar', ['-xf', copy, '--strip-components', '1', `${prefix}/LICENSE`, `${prefix}/bin/node`],
    { cwd, env: CODEC, timeout: 60_000 });
  chmodSync(join(app, NODE), 0o700);
}

async function copySearchArchive(source, target, message) {
  const info = lstatSync(source, { throwIfNoEntry: false });
  must(info?.isFile() && info.nlink === 1 && realpathSync.native(source) === source, message);
  // 沿用 copyArchive 的私有副本语义；核对和读取使用同一源描述符。
  const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    must(opened.isFile() && opened.nlink === 1 && opened.ino === info.ino && opened.dev === info.dev &&
      realpathSync.native(source) === source, message);
    await pipeline(file.createReadStream(), createWriteStream(target, { flags: 'wx', mode: 0o600 }));
  } finally { await file.close(); }
}

function unpackSearch(copy, cwd, prefix, names) {
  const members = names.map(name => `${prefix}/${name}`);
  const message = `${prefix} 缺少程序或许可，或者成员不是普通文件`;
  const tar = (args) => {
    try {
      return execFileSync('/usr/bin/tar', [...args, '--', ...members], { cwd, env: CODEC, encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
    } catch { must(false, message); }
  };
  // 先逐项检查成员类型和唯一性，拒绝归档内的链接、目录或重复成员，再提取白名单。
  const rows = tar(['-tvf', copy]).split('\n');
  const pending = new Set(members);
  must(rows.pop() === '' && rows.every(row => row.startsWith('-') && pending.delete(members.find(name => row.endsWith(` ${name}`)))) &&
    pending.size === 0, message);
  tar(['-xf', copy, '--strip-components', '1']);
  must(readdirSync(cwd).length === names.length, message);
  for (const [index, name] of names.entries()) {
    const target = join(cwd, name);
    const info = lstatSync(target, { throwIfNoEntry: false });
    must(info?.isFile() && info.nlink === 1, message);
    chmodSync(target, index === 0 ? 0o700 : 0o600);
  }
}

// 生产使用固定摘要；测试可注入本地归档的摘要，覆盖验包失败分支。
export async function stageMacSearch({ app, arch, runtime, scratch }, digests = SEARCH_DIGESTS) {
  const dir = dirname(runtime);
  must(lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && realpathSync.native(dir) === dir,
    '搜索工具归档目录必须使用实际绝对路径');
  const { nativeArch } = await import('./channel-mac-deps.mjs');
  mkdirSync(join(app, 'runtime/search'), { mode: 0o700 });
  for (const { name, version, path, licenses } of SEARCH_TOOLS) {
    const upstream = name === 'rg' ? 'ripgrep-' : 'fd-v';
    const prefix = `${upstream}${version}-${DARWIN_CPU[arch]}-apple-darwin`;
    const archive = `${prefix}.tar.gz`;
    const copy = join(scratch, archive);
    await copySearchArchive(join(dir, archive), copy, `${archive} 缺失、含路径别名或不是独立普通文件`);
    must(fileSummary(copy).sha256 === digests[name]?.[arch], `${archive} 官方归档 SHA-256 不符`);
    const cwd = dirname(join(app, path));
    mkdirSync(cwd, { mode: 0o700 });
    unpackSearch(copy, cwd, prefix, [name, ...licenses]);
    must(await nativeArch(join(app, path), arch), `${archive} 的程序不是 darwin-${arch}`);
  }
}

export async function buildMacCore({ build, arch, runtime, output }) {
  must(process.platform === 'darwin' && NODE_DIGESTS.has(arch) && isAbsolute(runtime) && isAbsolute(output) &&
    Number.isSafeInteger(build) && build > 0, '需要 Mac、目标架构、绝对路径和有效的 Host 构建编号');
  const scratch = mkdtempSync(join(dirname(output), '.core-'));
  try {
    const folder = join(scratch, 'contents');
    const app = join(folder, 'app');
    mkdirSync(app, { recursive: true, mode: 0o700 });
    mkdirSync(join(folder, 'lib'), { mode: 0o700 });
    installRuntime(app, arch, runtime, scratch);
    await stageMacSearch({ app, arch, runtime, scratch });
    const { stageHost } = await import('./channel-mac-deps.mjs');
    await stageHost({ repo: REPO, target: join(app, 'host'), arch });
    const pkg = join(app, 'host/package.json');
    const metadata = JSON.parse(readFileSync(pkg, 'utf8'));
    must(metadata.name === '@yefengr/pi-air' && !Object.hasOwn(metadata, 'piAirBuild'), 'Host 打包元数据无效');
    chmodSync(pkg, 0o600);
    writeFileSync(pkg, JSON.stringify({ ...metadata, piAirBuild: build }));
    // Pi 的 npm 产物没有附上游许可正文。同步自 earendil-works/pi@v1.10.0 的 LICENSE。
    copyFileSync(join(REPO, 'scripts/channel-install-pi-LICENSE'), join(app, 'host/Pi-LICENSE'), constants.COPYFILE_EXCL);
    const files = indexFiles(app);
    await probeMac(app, arch, scratch);
    const installer = INSTALL_FILES.map(name => {
      const file = join(folder, name);
      copyFileSync(join(REPO, 'scripts', TEMPLATES.get(name) ?? name), file, constants.COPYFILE_EXCL);
      chmodSync(file, name === 'install.command' ? 0o700 : 0o600);
      return [name, fileSummary(file).sha256];
    });
    const core = { schema: 1, site: SITE, build, data: 1, arch };
    const index = join(app, 'files.json');
    writeFileSync(index, JSON.stringify({ core, app: files, installer }), { mode: 0o600, flag: 'wx' });
    const names = [...INSTALL_FILES, 'app/files.json'];
    for (const [name, executable] of files) {
      chmodSync(join(app, name), executable ? 0o700 : 0o600);
      names.push(`app/${name}`);
    }
    for (const name of names) utimesSync(join(folder, name), STAMP, STAMP);
    archive(folder, join(scratch, 'output.zip'), names.sort(), '-6');
    return publish(scratch, output);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

// 发布侧仅操作经摘要验证的核心 ZIP，不解压、更不执行其中的代码。按渠道追加唯一的小文件。
export function wrapMacCore({ source, expected, build, arch, channel, output }) {
  must(isAbsolute(source) && isAbsolute(output) && ['preview', 'stable'].includes(channel), '需要绝对路径和有效的下载渠道');
  const scratch = mkdtempSync(join(dirname(output), '.wrap-'));
  try {
    const target = join(scratch, 'output.zip');
    copyFileSync(source, target, constants.COPYFILE_EXCL);
    // 已发布的核心为 0400；只让私有副本可写，以便晋升时追加渠道清单。
    chmodSync(target, 0o600);
    const actual = fileSummary(target);
    must(actual.sha256 === expected.sha256 && actual.bytes === expected.bytes, '核心 ZIP 与构建记录不符');
    const bytes = execFileSync('/usr/bin/unzip', ['-p', target, 'app/files.json'],
      { cwd: scratch, env: CODEC, maxBuffer: 16 * 1024 * 1024, timeout: 15_000 });
    const files = createHash('sha256').update(bytes).digest('hex');
    const { core } = JSON.parse(bytes);
    must(core.build === build && core.arch === arch && !Object.hasOwn(core, 'files'), '目标构建或架构不符');
    validateCore({ ...core, files });
    mkdirSync(join(scratch, 'app'), { mode: 0o700 });
    const manifest = join(scratch, 'app/manifest.json');
    writeFileSync(manifest, JSON.stringify({ ...core, files, channel }), { flag: 'wx', mode: 0o600 });
    utimesSync(manifest, STAMP, STAMP);
    archive(scratch, target, ['app/manifest.json'], '-0');
    return publish(scratch, output);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
