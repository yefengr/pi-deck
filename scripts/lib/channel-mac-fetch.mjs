import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, readdir, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { must, SYSTEM_PATH } from './air-mac.mjs';
import { fileSummary, SEARCH_TOOLS } from './channel-mac-format.mjs';

// 固定官方 Release 对应的完整 .tar.gz；不从下载响应或旁路校验文件获取摘要。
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
const MACH_CPU = { arm64: 0x0100000c, x64: 0x01000007 };
const ARCHIVE_LIMIT = 16 * 1024 * 1024;
const PROGRAM_LIMIT = 32 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const CDN = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const exec = promisify(execFile);

export async function nativeArch(path, arch) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const header = Buffer.alloc(8);
    if ((await file.read(header, 0, header.length, 0)).bytesRead !== header.length) return false;
    if (header.readUInt32LE(0) === 0xfeedfacf) return header.readUInt32LE(4) === MACH_CPU[arch];
    const fat = header.readUInt32BE(0);
    if (fat !== 0xcafebabe && fat !== 0xcafebabf) return false;
    const count = header.readUInt32BE(4);
    if (count > 32) return false;
    const wide = fat === 0xcafebabf;
    const entry = Buffer.alloc(wide ? 32 : 20);
    for (let i = 0; i < count; i++) {
      if ((await file.read(entry, 0, entry.length, header.length + i * entry.length)).bytesRead !== entry.length) return false;
      if (entry.readUInt32BE(0) !== MACH_CPU[arch]) continue;
      const offset = wide ? Number(entry.readBigUInt64BE(8)) : entry.readUInt32BE(8);
      if (!Number.isSafeInteger(offset) || offset < header.length + count * entry.length) return false;
      return (await file.read(header, 0, header.length, offset)).bytesRead === header.length &&
        header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === MACH_CPU[arch];
    }
    return false;
  } finally { await file.close(); }
}

async function readArchive(response, file, signal) {
  const encoding = response.headers.get('content-encoding');
  const length = response.headers.get('content-length');
  must(response.status === 200 && response.body && !response.headers.has('content-range') &&
    (encoding === null || encoding.toLowerCase() === 'identity') &&
    (length === null || (/^[1-9]\d*$/u.test(length) && Number(length) <= ARCHIVE_LIMIT)), '归档响应无效');
  const limit = length === null ? ARCHIVE_LIMIT : Number(length);
  let bytes = 0;
  for await (const chunk of Readable.fromWeb(response.body, { signal })) {
    bytes += chunk.byteLength;
    must(bytes <= limit, '归档超过大小限制');
    await file.writeFile(chunk);
  }
  must(bytes > 0 && (length === null || bytes === limit), '归档长度不符');
}

// 与 channel-download-fetch 相同的匿名跳转策略；安装端不加载协议包，也不接受部分响应。
async function download(fetch, url, file, signal) {
  const options = { method: 'GET', redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', signal,
    headers: { 'accept-encoding': 'identity' } };
  for (let hops = 0; ; hops++) {
    signal.throwIfAborted();
    const response = await fetch(url, options);
    try {
      if (!REDIRECT.has(response.status)) return await readArchive(response, file, signal);
      const location = response.headers.get('location');
      must(location && hops < MAX_REDIRECTS, '归档跳转无效');
      const target = new URL(location, url);
      must(target.protocol === 'https:' && !target.username && !target.password && !target.port && !target.hash &&
        CDN.has(target.hostname), '归档跳转超出允许的 HTTPS CDN');
      url = target.href;
    } finally {
      if (response.body && !response.body.locked) void response.body.cancel().catch(() => {});
    }
  }
}

async function unpack(dir, archive, prefix, { name, licenses }, arch, signal) {
  const members = [name, ...licenses].map(leaf => `${prefix}/${leaf}`);
  const message = '缺少程序或许可，或归档成员不是唯一普通文件';
  const tar = async (mode, names, maxBuffer) => {
    signal.throwIfAborted();
    try {
      return (await exec('/usr/bin/tar', [mode, archive, '--', ...names], { cwd: dir, signal, maxBuffer,
        encoding: 'buffer', env: { PATH: SYSTEM_PATH, TZ: 'UTC', LC_ALL: 'C' } })).stdout;
    } catch { must(false, message); }
  };
  const rows = (await tar('-tvf', members, 64 * 1024)).toString().split('\n');
  const pending = new Set(members);
  must(rows.pop() === '' && rows.every(row => row.startsWith('-') && pending.delete(members.find(member => row.endsWith(` ${member}`)))) &&
    pending.size === 0, message);
  // tar 只向 stdout 提供程序字节，不允许任何归档路径、权限或链接参与落盘。
  const bytes = await tar('-xOf', [members[0]], PROGRAM_LIMIT);
  const path = join(dir, name);
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(bytes, { signal });
    must(await nativeArch(path, arch), `程序不是 darwin-${arch}`);
    await file.chmod(0o700);
    const info = await file.stat();
    const target = await lstat(path);
    must(target.isFile() && info.nlink === 1 && target.ino === info.ino && target.dev === info.dev &&
      (target.mode & 0o7777) === 0o700, message);
  } finally { await file.close(); }
}

// 每项由调用者提供同卷私有空目录和共享时限；失败由调用者统一清理。测试用本地归档注入摘要。
export async function fetchSearch({ name, arch, dir, signal }, { fetch = globalThis.fetch, digests = SEARCH_DIGESTS } = {}) {
  signal.throwIfAborted();
  const tool = SEARCH_TOOLS.find(item => item.name === name);
  must(tool && Object.hasOwn(DARWIN_CPU, arch) && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', '搜索工具或下载环境无效');
  const info = await lstat(dir);
  must(isAbsolute(dir) && info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077) &&
    !(await readdir(dir)).length, '需要私有空目录');
  const tag = name === 'rg' ? tool.version : `v${tool.version}`;
  const repo = name === 'rg' ? 'BurntSushi/ripgrep' : 'sharkdp/fd';
  const prefix = `${name === 'rg' ? 'ripgrep' : 'fd'}-${tag}-${DARWIN_CPU[arch]}-apple-darwin`;
  const archive = join(dir, `${prefix}.tar.gz`);
  const url = `https://github.com/${repo}/releases/download/${tag}/${prefix}.tar.gz`;
  const file = await open(archive, 'wx', 0o600);
  try { await download(fetch, url, file, signal); }
  catch {
    // 网络错误可能包含带签名的 CDN URL，不向上传递原始错误或 cause。
    must(false, signal.aborted ? '归档下载超时' : '归档下载失败');
  } finally { await file.close(); }
  signal.throwIfAborted();
  must(fileSummary(archive).sha256 === digests[name]?.[arch], '官方归档 SHA-256 不符');
  await unpack(dir, archive, prefix, tool, arch, signal);
  await unlink(archive);
  signal.throwIfAborted();
}
