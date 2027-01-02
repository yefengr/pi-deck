import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { copyArchive } from './air-mac.mjs';
import { checkDownloadProof } from './channel-download-fetch.mjs';
import { MAC_ZIP_ENV, MAX_MAC_MEMBER, readMacWrapper } from './channel-mac-archive.mjs';
import { nativeArch } from './channel-mac-fetch.mjs';
import { fileSummary, HOST_PACKAGE, MAX_PACKAGE_JSON, NODE, verifyPackagedHost } from './channel-mac-format.mjs';
import { LAUNCHER, verifyLauncher } from './channel-mac-launcher.mjs';
import { directory, info, need, regular, sha256 } from './channel-transaction-files.mjs';

const BAD = 'Stable Host 离线包格式、清单、权限或摘要不符';
const compare = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;

// -p 顺序输出原始字节，按已核对的成员表分段；包括 installer 和末尾空文件都须逐一命中。
async function extract(cwd, zip, members) {
  const child = spawn('/usr/bin/unzip', ['-p', zip], { cwd, env: MAC_ZIP_ENV, timeout: 180_000, stdio: ['ignore', 'pipe', 'ignore'] });
  const done = once(child, 'close');
  const chunks = child.stdout[Symbol.asyncIterator]();
  let rest = Buffer.alloc(0);
  try {
    for (const { name, executable, size, digest } of members) {
      const bytes = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        if (!rest.length) rest = (await chunks.next()).value;
        need(rest?.length, BAD);
        const n = rest.copy(bytes, offset);
        offset += n;
        rest = rest.subarray(n);
      }
      need(sha256(bytes) === digest, BAD);
      if (!name.startsWith('app/')) continue;
      const file = join(cwd, name);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, bytes, { flag: 'wx', mode: executable ? 0o700 : 0o600 });
    }
    need(!rest.length && (await chunks.next()).done, BAD);
  } finally {
    child.stdout.destroy();
    const [code] = await done;
    need(code === 0, BAD);
  }
}

// 恢复时不依赖旧包的校验器。摘要同时覆盖全部相对路径、文件内容和执行位，拒绝空目录或别名。
export function appDigest(app) {
  const rows = [];
  const device = directory(app, 0o700).dev;
  function walk(dir, prefix) {
    const names = readdirSync(dir);
    need(names.length, BAD);
    for (const name of names) {
      const file = join(dir, name);
      const key = prefix + name.normalize('NFC');
      if (info(file)?.isDirectory()) {
        need(directory(file, 0o700).dev === device, BAD);
        walk(file, `${key}/`);
      } else {
        const st = regular(file, MAX_MAC_MEMBER);
        const mode = st.mode & 0o7777;
        need(st.dev === device && [0o600, 0o700].includes(mode), BAD);
        rows.push([key, mode === 0o700, fileSummary(file).sha256]);
      }
    }
  }
  walk(app, '');
  return sha256(JSON.stringify(rows.sort(compare)));
}

async function verifyPackage({ cwd, file, download, host, arch }) {
  const zip = join(cwd, 'package.zip');
  const payload = host.payloads[arch];
  checkDownloadProof(payload);
  checkDownloadProof(download[arch]);
  need(isAbsolute(file) && realpathSync.native(file) === file && regular(file).size === download[arch].bytes, BAD);
  await copyArchive(file, zip);
  need(isDeepStrictEqual(fileSummary(zip), download[arch]), BAD);
  const { index, manifest, members, wrapper } = readMacWrapper(zip,
    { channel: 'stable', build: host.id, data: host.data, arch, version: download.version });
  await extract(cwd, zip, members);
  // 反向还原只操作独占副本；待上传 ZIP 不改字节或权限。
  execFileSync('/usr/bin/zip', ['-q', '-d', zip, ...wrapper],
    { cwd, env: MAC_ZIP_ENV, timeout: 180_000, stdio: 'ignore' });
  need(isDeepStrictEqual(fileSummary(zip), payload), BAD);
  rmSync(zip);
  const app = join(cwd, 'app');
  if (index.core.launcher === LAUNCHER) verifyLauncher(app, index);
  for (const [name, executable] of index.app) {
    if (name === NODE || name.endsWith('.node') || executable && name.startsWith('runtime/search/')) {
      need(await nativeArch(join(app, name), arch), BAD);
    }
  }
  const pkg = join(app, HOST_PACKAGE);
  regular(pkg, MAX_PACKAGE_JSON);
  verifyPackagedHost(readFileSync(pkg), index);
  return { manifest, app: index.app };
}

export async function prepareApp(scope, { files, download, host }, site) {
  const { product, app, root } = scope;
  const other = process.arch === 'arm64' ? 'x64' : 'arm64';
  const alternate = join(root, 'alternate');
  mkdirSync(alternate, { mode: 0o700 });
  await verifyPackage({ cwd: alternate, file: files[other], download, host, arch: other });
  rmSync(alternate, { recursive: true });
  const { manifest, app: entries } = await verifyPackage({ cwd: product, file: files[process.arch], download, host, arch: process.arch });
  const bytes = JSON.stringify({ ...manifest, site });
  writeFileSync(join(app, 'manifest.json'), bytes);
  const rows = [...entries, ['manifest.json', false, sha256(bytes)], ['files.json', false, manifest.files]];
  const digest = sha256(JSON.stringify(rows.sort(compare)));
  need(appDigest(app) === digest, BAD);
  return digest;
}
