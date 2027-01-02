import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SYSTEM_PATH } from './air-mac.mjs';
import { CLI, coreFromIndex, hasReleaseMetadata, HOST_PACKAGE, MAX_PACKAGE_JSON, NODE,
  SEARCH_LICENSES, SEARCH_TOOLS, validateRelease, verifyPackagedHost, WORKER } from './channel-mac-format.mjs';
import { APP_MEMBERS, LAUNCHER, verifyLauncher } from './channel-mac-launcher.mjs';
import { need, sha256 } from './channel-transaction-files.mjs';

export const MAC_ZIP_ENV = { PATH: SYSTEM_PATH, TZ: 'UTC', LC_ALL: 'C' };
const MAC_MANIFEST = 'app/manifest.json';
const MAC_RELEASE = 'host-release.json';
const MAC_ARCHIVE_ERROR = '离线包文件、清单、权限或摘要不符';
const INDEX = 'app/files.json';
const MAX_INDEX = 16 * 1024 ** 2;
export const MAX_MAC_MEMBER = 256 * 1024 ** 2;
const MAX_SIGNED_MEMBER = 8 * 1024 ** 2;
const MAX_CONTENT = 2 * 1024 ** 3;
const CORE_FILES = [CLI, WORKER, HOST_PACKAGE, 'host/LICENSE', 'host/Pi-LICENSE', 'runtime/LICENSE'];
const decode = bytes => new TextDecoder('utf8', { fatal: true }).decode(bytes);
const bad = condition => need(condition, MAC_ARCHIVE_ERROR);

function unzip(zip, args, maxBuffer, timeout = 30_000, env = MAC_ZIP_ENV) {
  try {
    return execFileSync('/usr/bin/unzip', [...args, zip], { cwd: dirname(zip), env, maxBuffer, timeout,
      stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { throw new Error(MAC_ARCHIVE_ERROR); }
}

// ZIP 只允许普通文件，目录由成员推导。比较路径前缀，防止大小写或规范化别名指向相同目录。
function listing(zip) {
  const st = isAbsolute(zip) && lstatSync(zip, { throwIfNoEntry: false });
  bad(st?.isFile() && st.nlink === 1 && st.size > 0);
  const lines = decode(unzip(zip, ['-Z', '-l'], 2 * MAX_INDEX, 30_000, { ...MAC_ZIP_ENV, LC_ALL: 'en_US.UTF-8' })).split('\n');
  const count = Number(/number of entries: (\d+)$/u.exec(lines[1])?.[1]);
  bad(lines.length === count + 4 && count > 0);
  const paths = new Map();
  let total = 0;
  return lines.slice(2, -2).map(line => {
    const match = /^-rw([x-])------\s+\S+\s+unx\s+(\d+)\s+[bt]-\s+\d+\s+(?:stor|defN)\s+\S+\s+\S+ (.+)$/u.exec(line);
    bad(match);
    const raw = match[3];
    const parts = raw.split('/');
    const size = Number(match[2]);
    total += size;
    // zipinfo 会把控制字符显示成 ^J 等转义，不能把显示文本误当有效路径。
    bad(size <= MAX_MAC_MEMBER && total <= MAX_CONTENT && !/[\\:\p{Cc}\p{Cf}]|\^[?@-_]/u.test(raw) &&
      parts.every(part => part && part !== '.' && part !== '..'));
    let prefix = '';
    for (const [i, part] of parts.entries()) {
      prefix += (i ? '/' : '') + part;
      const key = prefix.normalize('NFC').toLowerCase();
      const prior = paths.get(key);
      const file = i === parts.length - 1;
      bad(!prior || !file && !prior.file && prior.prefix === prefix);
      paths.set(key, { file, prefix });
    }
    return { name: raw.normalize('NFC'), raw, size, executable: match[1] === 'x' };
  });
}

function readMember(zip, member, limit) {
  bad(member && member.size <= limit);
  // 调用者只传固定成员，从未把索引提供的任意路径交给 unzip 进行模式匹配。
  let bytes;
  try {
    bytes = execFileSync('/usr/bin/unzip', ['-p', zip, member.raw], { cwd: dirname(zip), env: MAC_ZIP_ENV,
      maxBuffer: limit, timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { throw new Error(MAC_ARCHIVE_ERROR); }
  bad(bytes.length === member.size);
  return bytes;
}

export function readMacArchive(zip) {
  const members = listing(zip);
  const byName = new Map(members.map(member => [member.name, member]));
  const read = (name, limit) => {
    const member = byName.get(name);
    bad(member?.raw === name);
    return readMember(zip, member, limit);
  };
  const bytes = read(INDEX, MAX_INDEX);
  const index = JSON.parse(decode(bytes));
  const core = coreFromIndex(index, sha256(bytes));
  return { index, core, read, members, byName };
}

function validateApp(index, modern) {
  const entries = new Map(index.app);
  bad(entries.get(NODE) === true && CORE_FILES.every(name => entries.has(name)) &&
    (!modern || SEARCH_LICENSES.every(name => entries.get(name) === false)));
  const runtime = new Map([[NODE, true], ['runtime/LICENSE', false]]);
  if (index.core.launcher === LAUNCHER) for (const entry of APP_MEMBERS) runtime.set(...entry);
  // RC.9 内置两项搜索程序及许可；更早的核心没有。RC.10 起搜索许可在 host/，工具不在核心内。
  if (!modern && index.app.some(([name]) => name.startsWith('runtime/search/'))) {
    for (const { name, licenses } of SEARCH_TOOLS) {
      const dir = `runtime/search/${name}`;
      runtime.set(`${dir}/${name}`, true);
      for (const file of licenses) runtime.set(`${dir}/${file}`, false);
    }
  }
  bad([...runtime].every(([name, executable]) => entries.get(name) === executable) &&
    index.app.every(([name]) => name.startsWith('host/') || runtime.has(name)));
}

function checkMembers({ index, core, members }, additions = []) {
  const expected = new Map([[INDEX, [false, core.files]], ...additions]);
  // coreFromIndex 已校验索引布局、安装器白名单、行结构及摘要格式。
  for (const [name, digest] of index.installer) expected.set(name, [name === 'install.command', digest]);
  for (const [i, [name, executable, digest]] of index.app.entries()) {
    bad(!i || index.app[i - 1][0] < name);
    expected.set(`app/${name}`, [executable, digest]);
  }
  validateApp(index, hasReleaseMetadata(index));
  bad(members.length === expected.size);
  for (const member of members) {
    const entry = expected.get(member.name);
    bad(entry && entry[0] === member.executable);
    member.digest = entry[1];
  }
}

export function readMacWrapper(zip, { channel, build, data, arch, version }) {
  const archive = readMacArchive(zip);
  const { core, index, read } = archive;
  const manifest = { ...core, channel };
  const bytes = read(MAC_MANIFEST, 2047);
  bad(core.build === build && core.data === data && core.arch === arch && isDeepStrictEqual(JSON.parse(decode(bytes)), manifest));
  const additions = [[MAC_MANIFEST, [false, sha256(bytes)]]];
  if (hasReleaseMetadata(index)) {
    const metadata = read(MAC_RELEASE, 2047);
    validateRelease(JSON.parse(decode(metadata)), manifest, version);
    additions.push([MAC_RELEASE, [false, sha256(metadata)]]);
  }
  checkMembers(archive, additions);
  return { ...archive, manifest, wrapper: additions.map(([name]) => name) };
}

export function verifyMacArchive(zip, index) {
  const archive = readMacArchive(zip);
  bad(isDeepStrictEqual(archive.index, index));
  checkMembers(archive);
  unzip(zip, ['-tqq'], 1024 * 1024, 90_000);
  verifyPackagedHost(archive.read(`app/${HOST_PACKAGE}`, MAX_PACKAGE_JSON), index);
  if (index.core.launcher !== LAUNCHER) return;

  // 不按 ZIP 路径解压，也不启动包内程序；只按固定签名成员名重建同卷验签副本。
  const scratch = mkdtempSync(join(realpathSync.native(dirname(zip)), '.verify-launcher-'));
  try {
    const app = join(scratch, 'app');
    for (const [name, executable] of APP_MEMBERS) {
      const member = `app/${name}`;
      const bytes = archive.read(member, MAX_SIGNED_MEMBER);
      bad(sha256(bytes) === archive.byName.get(member).digest);
      const file = join(app, name);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, bytes, { flag: 'wx', mode: executable ? 0o700 : 0o600 });
    }
    verifyLauncher(app, index);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
