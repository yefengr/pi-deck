import { createHash } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { downloadUrl } from '../../packages/protocol/dist/release/index.js';

// GitHub Release 的单附件必须小于 2 GiB；传输另受目录中的精确大小约束。
const ASSET_LIMIT = 2 * 1024 ** 3 - 1;
const REQUEST_TIMEOUT = 120_000;
const MAX_REDIRECTS = 4;
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const CDN = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const HASH = /^(?!0+$)[a-f0-9]{64}$/u;

class DownloadError extends Error {}

function requireDownload(ok, message) {
  if (!ok) throw new DownloadError(message);
}

export function checkDownloadProof(proof) {
  requireDownload(Number.isSafeInteger(proof?.bytes) && proof.bytes >= ZIP_MAGIC.length && proof.bytes <= ASSET_LIMIT &&
    typeof proof.sha256 === 'string' && HASH.test(proof.sha256), 'ZIP 大小或 SHA-256 记录无效');
}

function redirectTo(location, from) {
  requireDownload(location, 'GitHub 下载跳转缺少目标');
  let target;
  try { target = new URL(location, from); } catch { throw new DownloadError('GitHub 下载跳转目标无效'); }
  requireDownload(target.protocol === 'https:' && !target.username && !target.password && !target.port && !target.hash &&
    CDN.has(target.hostname), 'GitHub 下载跳转超出允许的 HTTPS CDN');
  return target.href;
}

function discard(response) {
  // 错误响应和跳转都不读正文，也不等待服务器发送完毕。
  if (response.body && !response.body.locked) void response.body.cancel().catch(() => {});
}

async function request(fetch, url, signal, range, canonical) {
  const options = { method: 'GET', redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', signal,
    headers: { 'accept-encoding': 'identity', ...(range ? { range: 'bytes=0-3' } : {}) } };
  for (let hops = 0; ; hops++) {
    signal.throwIfAborted();
    const response = await fetch(url, options);
    if (!REDIRECT.has(response.status)) return response;
    discard(response);
    requireDownload(hops < MAX_REDIRECTS, 'GitHub 下载跳转过多');
    const location = response.headers.get('location');
    // 显式旧仓检查只允许首跳到精确的规范直链，其余跳转仍只能去 CDN。
    url = hops === 0 && canonical !== undefined && location === canonical ? canonical : redirectTo(location, url);
  }
}

function responseSize(response, proof, range) {
  const partial = range && response.status === 206;
  requireDownload(response.status === 200 || partial, 'GitHub 匿名下载未返回可核验的 ZIP');
  const encoding = response.headers.get('content-encoding');
  requireDownload(encoding === null || encoding.toLowerCase() === 'identity', 'GitHub 下载不允许压缩传输');
  const expected = partial ? ZIP_MAGIC.length : proof.bytes;
  const contentRange = response.headers.get('content-range');
  requireDownload(contentRange === (partial ? `bytes 0-3/${proof.bytes}` : null), 'GitHub 下载 Content-Range 不符');
  const length = response.headers.get('content-length');
  requireDownload(length === null || length === String(expected), 'GitHub 下载 Content-Length 不符');
  return { partial, expected };
}

async function readVerified(response, proof, range, file, signal) {
  const { partial, expected } = responseSize(response, proof, range);
  requireDownload(response.body, 'GitHub 下载缺少正文');
  const hash = partial ? null : createHash('sha256');
  const magic = Buffer.alloc(ZIP_MAGIC.length);
  let bytes = 0;
  for await (const chunk of Readable.fromWeb(response.body, { signal })) {
    requireDownload(chunk.byteLength <= expected - bytes, 'GitHub 下载超出声明的字节数');
    if (bytes < magic.length) {
      magic.set(chunk.subarray(0, magic.length - bytes), bytes);
      if (bytes + chunk.byteLength >= magic.length) requireDownload(magic.equals(ZIP_MAGIC), 'GitHub 下载不是 ZIP');
    }
    bytes += chunk.byteLength;
    hash?.update(chunk);
    if (file) await file.writeFile(chunk);
  }
  requireDownload(bytes === expected && (partial || hash.digest('hex') === proof.sha256), 'GitHub 下载字节数或 SHA-256 不符');
}

// 仅允许按协议派生的入口；可选 output 必须位于调用方的私有工作目录，且不可覆盖。
export async function fetchReleaseAsset({ repo, download, arch, range = false, legacyLink = false, output },
  { fetch = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT } = {}) {
  requireDownload(legacyLink === false || (legacyLink === true && repo === 'yefengr/pi-air'), '仅改名后的仓库可以核验旧下载直链');
  const url = downloadUrl(legacyLink ? 'yefengr/pi-deck' : repo, download, arch);
  const canonical = legacyLink ? downloadUrl(repo, download, arch) : undefined;
  const proof = download[arch];
  checkDownloadProof(proof);
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let file;
  let verified = false;
  try {
    if (output !== undefined) {
      requireDownload(!range, '保存 ZIP 时必须核验完整文件');
      file = await open(output, 'wx', 0o600);
    }
    response = await request(fetch, url, signal, range, canonical);
    await readVerified(response, proof, range, file, signal);
    signal.throwIfAborted();
    verified = true;
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    // 网络异常可能带 CDN 签名参数，不能把原错误或 cause 输出。
    throw new DownloadError(signal.aborted ? 'GitHub 匿名下载超时' : 'GitHub 匿名下载失败');
  } finally {
    clearTimeout(timer);
    if (response) discard(response);
    if (file) {
      try { await file.close(); } finally { if (!verified) await rm(output, { force: true }); }
    }
  }
}
