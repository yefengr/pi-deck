import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, constants, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { must, SYSTEM_PATH } from './air-mac.mjs';
import { CURRENT_DATA, fileSummary, hasReleaseMetadata, HOST_PACKAGE, indexFiles, INSTALL_FILES, NODE, NODE_VERSION,
  SEARCH_LICENSES, SITE, coreFromIndex, validateRelease } from './channel-mac-format.mjs';
import { verifyMacArchive } from './channel-mac-archive.mjs';
import { buildLauncher } from './channel-mac-native.mjs';
import { APP_MEMBERS, LAUNCHER, verifyLauncher } from './channel-mac-launcher.mjs';
import { probeMac } from './channel-mac-probe.mjs';

// https://nodejs.org/dist/v24.22.3/SHASUMS256.txt，锁定 .tar.xz，不在安装时下载。
const NODE_DIGESTS = new Map([
  ['arm64', '1d64136c8a43d648d1b3bad10797a4c995b1ca032d2bde8799de43b37f058fe5'],
  ['x64', '4daeec962855c1a6e66cda398a25037319dc1bbd4a0939188b3547afbbfb6490'],
]);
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
    const { stageHost } = await import('./channel-mac-deps.mjs');
    await stageHost({ repo: REPO, target: join(app, 'host'), arch });
    const pkg = join(app, HOST_PACKAGE);
    const metadata = JSON.parse(readFileSync(pkg, 'utf8'));
    must(metadata?.name === '@yefengr/pi-air' && !Object.hasOwn(metadata, 'piAirBuild') && metadata.piAirDataFormat === CURRENT_DATA,
      'Host 打包元数据或数据格式声明无效');
    chmodSync(pkg, 0o600);
    writeFileSync(pkg, JSON.stringify({ ...metadata, piAirBuild: build }));
    // Pi 的 npm 产物没有附上游许可正文。同步自 earendil-works/pi@v1.10.0 的 LICENSE。
    copyFileSync(join(REPO, 'scripts/channel-install-pi-LICENSE'), join(app, 'host/Pi-LICENSE'), constants.COPYFILE_EXCL);
    for (const path of SEARCH_LICENSES) {
      const dest = join(app, path);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      copyFileSync(join(REPO, 'scripts/channel-install-licenses', path.slice('host/licenses/'.length)), dest, constants.COPYFILE_EXCL);
      chmodSync(dest, 0o600);
    }
    buildLauncher(app, arch, scratch);
    const files = indexFiles(app);
    const core = { schema: 1, site: SITE, build, data: metadata.piAirDataFormat, arch, launcher: LAUNCHER };
    verifyLauncher(app, { core, app: files });
    await probeMac(app, arch, scratch);
    const installer = INSTALL_FILES.map(name => {
      const file = join(folder, name);
      copyFileSync(join(REPO, 'scripts', TEMPLATES.get(name) ?? name), file, constants.COPYFILE_EXCL);
      chmodSync(file, name === 'install.command' ? 0o700 : 0o600);
      return [name, fileSummary(file).sha256];
    });
    const index = join(app, 'files.json');
    writeFileSync(index, JSON.stringify({ core, app: files, installer }), { mode: 0o600, flag: 'wx' });
    const names = [...INSTALL_FILES, 'app/files.json'];
    for (const [name, executable] of files) {
      if (!APP_MEMBERS.has(name)) chmodSync(join(app, name), executable ? 0o700 : 0o600);
      names.push(`app/${name}`);
    }
    for (const name of names) utimesSync(join(folder, name), STAMP, STAMP);
    archive(folder, join(scratch, 'output.zip'), names.sort(), '-6');
    return publish(scratch, output);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

// 仅在摘要匹配的核心上追加渠道清单和新版安装器的显示信息，不执行核心代码。
export function wrapMacCore({ source, expected, build, data, arch, channel, version, output }) {
  must(isAbsolute(source) && isAbsolute(output) && ['preview', 'stable'].includes(channel), '需要绝对路径和有效的下载渠道');
  const scratch = mkdtempSync(join(dirname(output), '.wrap-'));
  try {
    const target = join(scratch, 'output.zip');
    copyFileSync(source, target, constants.COPYFILE_EXCL);
    chmodSync(target, 0o600);
    const actual = fileSummary(target);
    must(actual.sha256 === expected.sha256 && actual.bytes === expected.bytes, '核心 ZIP 与构建记录不符');
    const bytes = execFileSync('/usr/bin/unzip', ['-p', target, 'app/files.json'],
      { cwd: scratch, env: CODEC, maxBuffer: 16 * 1024 * 1024, timeout: 15_000 });
    const files = createHash('sha256').update(bytes).digest('hex');
    const index = JSON.parse(bytes);
    const { core } = index;
    must(core?.build === build && core?.arch === arch && core?.data === data, '目录构建、架构或数据格式与核心不符');
    const manifest = { ...coreFromIndex(index, files), channel };
    verifyMacArchive(target, index);
    const release = validateRelease({ version, channel, build, arch }, manifest, version);
    mkdirSync(join(scratch, 'app'), { mode: 0o700 });
    const additions = [['app/manifest.json', manifest]];
    if (hasReleaseMetadata(index)) additions.push(['host-release.json', release]);
    for (const [name, value] of additions) {
      const path = join(scratch, name);
      writeFileSync(path, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      utimesSync(path, STAMP, STAMP);
    }
    archive(scratch, target, additions.map(([name]) => name), '-0');
    return publish(scratch, output);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
