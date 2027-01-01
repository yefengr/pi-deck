import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { copyArchive, SYSTEM_PATH } from './air-mac.mjs';
import { checkDownloadProof } from './channel-download-fetch.mjs';
import { nativeArch } from './channel-mac-fetch.mjs';
import { CLI, fileSummary, hasReleaseMetadata, INSTALL_FILES, NODE, SEARCH_LICENSES, SEARCH_TOOLS,
  validateCore, validateRelease, WORKER } from './channel-mac-format.mjs';
import { directory, HASH, info, need, ownKeys, regular, sha256 } from './channel-transaction-files.mjs';

const CODEC = { PATH: SYSTEM_PATH, TZ: 'UTC', LC_ALL: 'C' };
const LEGACY_INSTALLER = INSTALL_FILES.filter(name => !['lib/channel-mac-search.mjs', 'lib/channel-mac-fetch.mjs'].includes(name));
const CORE_FILES = [CLI, WORKER, 'host/package.json', 'host/LICENSE', 'host/Pi-LICENSE', 'runtime/LICENSE'];
const INDEX = 'app/files.json';
const MANIFEST = 'app/manifest.json';
const RELEASE = 'host-release.json';
const MAX_INDEX = 16 * 1024 ** 2;
const MAX_MEMBER = 256 * 1024 ** 2;
const MAX_CONTENT = 2 * 1024 ** 3;
const BAD = 'Stable Host 离线包格式、清单、权限或摘要不符';
const compare = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;
const decode = bytes => new TextDecoder('utf8', { fatal: true }).decode(bytes);

function unzip(cwd, args, maxBuffer) {
  return execFileSync('/usr/bin/unzip', args, { cwd, env: CODEC, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer, timeout: 30_000 });
}

// 只接受 buildMacCore 的无目录项普通文件归档。路径来自索引，绝不让解压工具按 ZIP 路径写盘。
function listing(cwd, zip) {
  const lines = decode(unzip(cwd, ['-Z', '-l', zip], 2 * MAX_INDEX)).split('\n');
  const count = Number(/number of entries: (\d+)$/u.exec(lines[1])?.[1]);
  need(lines.length === count + 4 && count > 0, BAD);
  const seen = new Set();
  let total = 0;
  return lines.slice(2, -2).map(line => {
    const match = /^-rw([x-])------\s+\S+\s+unx\s+(\d+)\s+[bt]-\s+\d+\s+(?:stor|defN)\s+\S+\s+\S+ (.+)$/u.exec(line);
    need(match, BAD);
    const name = match[3].normalize('NFC');
    const key = name.toLowerCase();
    const size = Number(match[2]);
    total += size;
    need(size <= MAX_MEMBER && total <= MAX_CONTENT && !seen.has(key) && !/[\\:\p{Cc}\p{Cf}]/u.test(name) &&
      name.split('/').every(part => part && part !== '.' && part !== '..'), BAD);
    seen.add(key);
    return { name, size, executable: match[1] === 'x' };
  });
}

function validateApp(files, modern) {
  const entries = new Map(files);
  need(entries.get(NODE) === true && CORE_FILES.every(name => entries.has(name)) &&
    (!modern || SEARCH_LICENSES.every(name => entries.get(name) === false)), BAD);
  const runtime = new Map([[NODE, true], ['runtime/LICENSE', false]]);
  // RC.9 内置两项搜索程序及许可；RC.3～8 没有。两种旧核心都不能补入新版模块。
  if (!modern && files.some(([name]) => name.startsWith('runtime/search/'))) {
    for (const { name, licenses } of SEARCH_TOOLS) {
      const dir = `runtime/search/${name}`;
      runtime.set(`${dir}/${name}`, true);
      for (const file of licenses) runtime.set(`${dir}/${file}`, false);
    }
  }
  need([...runtime].every(([name, executable]) => entries.get(name) === executable) &&
    files.every(([name]) => name.startsWith('host/') || runtime.has(name)), BAD);
}

function packageIndex({ cwd, zip, arch, download, host, members }) {
  const read = (name, limit) => unzip(cwd, ['-p', zip, name], limit);
  const bytes = read(INDEX, MAX_INDEX);
  const index = JSON.parse(decode(bytes));
  need(ownKeys(index, ['core', 'app', 'installer']) && Array.isArray(index.app) && Array.isArray(index.installer) &&
    ownKeys(index.core, ['schema', 'site', 'arch', 'build', 'data']), BAD);
  const core = validateCore({ ...index.core, files: sha256(bytes) });
  const manifest = { ...core, channel: 'stable' };
  const wrapper = read(MANIFEST, 2047);
  need(core.data === host.data && core.arch === arch && core.build === host.id &&
    isDeepStrictEqual(JSON.parse(decode(wrapper)), manifest), BAD);
  const expected = new Map([[INDEX, [false, core.files]], [MANIFEST, [false, sha256(wrapper)]]]);
  const modern = hasReleaseMetadata(index);
  if (modern) {
    const metadata = read(RELEASE, 2047);
    validateRelease(JSON.parse(decode(metadata)), manifest, download.version);
    expected.set(RELEASE, [false, sha256(metadata)]);
  }
  const installer = modern ? INSTALL_FILES : LEGACY_INSTALLER;
  need(index.installer.length === installer.length, BAD);
  for (const [i, row] of index.installer.entries()) {
    need(Array.isArray(row) && row.length === 2 && row[0] === installer[i] && HASH.test(row[1]), BAD);
    expected.set(row[0], [row[0] === 'install.command', row[1]]);
  }
  for (const [i, row] of index.app.entries()) {
    need(Array.isArray(row) && row.length === 3 && typeof row[0] === 'string' && typeof row[1] === 'boolean' &&
      HASH.test(row[2]) && (!i || compare(index.app[i - 1], row) < 0), BAD);
    expected.set(`app/${row[0]}`, [row[1], row[2]]);
  }
  validateApp(index.app, modern);
  need(members.length === expected.size, BAD);
  for (const member of members) {
    const entry = expected.get(member.name);
    need(entry && entry[0] === member.executable, BAD);
    member.digest = entry[1];
  }
  return { manifest, modern, app: index.app };
}

// -p 顺序输出原始字节，按已核对的成员表分段；包括 installer 和末尾空文件都须逐一命中。
async function extract(cwd, zip, members) {
  const child = spawn('/usr/bin/unzip', ['-p', zip], { cwd, env: CODEC, timeout: 180_000, stdio: ['ignore', 'pipe', 'ignore'] });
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
        const st = regular(file, MAX_MEMBER);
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
  const members = listing(cwd, zip);
  const index = packageIndex({ cwd, zip, arch, download, host, members });
  await extract(cwd, zip, members);
  // 反向还原只操作独占副本；待上传 ZIP 不改字节或权限。
  execFileSync('/usr/bin/zip', ['-q', '-d', zip, MANIFEST, ...(index.modern ? [RELEASE] : [])],
    { cwd, env: CODEC, timeout: 180_000, stdio: 'ignore' });
  need(isDeepStrictEqual(fileSummary(zip), payload), BAD);
  rmSync(zip);
  for (const [name, executable] of index.app) {
    if (name === NODE || name.endsWith('.node') || executable && name.startsWith('runtime/search/')) {
      need(await nativeArch(join(cwd, 'app', name), arch), BAD);
    }
  }
  const pkg = join(cwd, 'app/host/package.json');
  const metadata = JSON.parse(readFileSync(pkg, 'utf8'));
  need(metadata.name === '@yefengr/pi-air' && metadata.piAirBuild === host.id, BAD);
  return index;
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
