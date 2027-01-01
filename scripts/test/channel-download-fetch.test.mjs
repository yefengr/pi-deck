import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fetchReleaseAsset } from '../lib/channel-download-fetch.mjs';

const repo = 'yefengr/pi-deck';
const bytes = Buffer.from([0x50, 0x4b, 3, 4, 5, 6, 7]);
const proof = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
const input = { repo, arch: 'arm64', download: { host: 8, version: '1.0.0-rc.3', channel: 'preview', arm64: proof } };
const href = 'https://github.com/yefengr/pi-deck/releases/download/air-v1.0.0-rc.3/pi-air-host-8-preview-darwin-arm64.zip';
const renamed = 'yefengr/pi-air';
const canonical = href.replace(repo, renamed);
const legacyInput = { ...input, repo: renamed, legacyLink: true, range: true };
const cdn = 'https://release-assets.githubusercontent.com/asset?sig=private';
const alternate = 'https://objects.githubusercontent.com/asset?sig=other';

function outputFile(t) {
  const work = mkdtempSync(join(realpathSync(tmpdir()), 'download-fetch-'));
  chmodSync(work, 0o700);
  t.after(() => rmSync(work, { recursive: true, force: true }));
  return join(work, 'asset.zip');
}

function streamOf(chunks) {
  return new ReadableStream({ start: controller => {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  } });
}

function response(body = bytes, status = 200, headers = {}) {
  return new Response(body, { status, headers });
}

test('匿名 GET 从固定入口手动跳转到允许的 CDN，流式核验后写到私有文件', async t => {
  const output = outputFile(t);
  const calls = [];
  let cancelled = 0;
  let signal;
  const fetch = async (url, opts) => {
    calls.push(url);
    signal ??= opts.signal;
    assert.equal(opts.signal, signal);
    assert.deepEqual(opts, { method: 'GET', redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer',
      signal, headers: { 'accept-encoding': 'identity' } });
    if (calls.length < 3) {
      return response(new ReadableStream({ cancel: () => { cancelled++; } }), 302, { location: calls.length === 1 ? cdn : alternate });
    }
    return response(streamOf([bytes.subarray(0, 1), bytes.subarray(1, 3), bytes.subarray(3)]), 200,
      { 'Content-Length': String(bytes.length), 'Content-Encoding': 'identity' });
  };
  await fetchReleaseAsset({ ...input, output }, { fetch });
  assert.deepEqual(calls, [href, cdn, alternate]);
  assert.equal(cancelled, 2);
  assert.equal(lstatSync(output).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(output), bytes);
  await assert.rejects(fetchReleaseAsset({ ...input, output }, { fetch }), /下载失败/u);
  assert.deepEqual(readFileSync(output), bytes, '不会覆盖或清除已有文件');
});

test('拒绝不允许的跳转、非默认端口、认证信息、降级和过多跳转', async () => {
  for (const location of [null, '\\', 'http://release-assets.githubusercontent.com/asset',
    'https://release-assets.githubusercontent.com:444/asset', 'https://user:secret@objects.githubusercontent.com/asset',
    'https://objects.githubusercontent.com.png.invalid/asset', 'https://github.com/other/file', '/other/file', `${cdn}#fragment`]) {
    let calls = 0;
    await assert.rejects(fetchReleaseAsset(input, { fetch: async url => {
      assert.equal(url, href);
      calls++;
      return response(null, 302, location === null ? {} : { location });
    } }), /跳转/u);
    assert.equal(calls, 1, String(location));
  }
  const calls = [];
  await assert.rejects(fetchReleaseAsset(input, { fetch: async url => {
    calls.push(url);
    return response(null, 307, { location: cdn });
  } }), /跳转过多/u);
  assert.deepEqual(calls, [href, cdn, cdn, cdn, cdn]);
});

test('显式旧链允许首跳到精确新仓 URL 或直接去允许的 CDN，仍为匿名 Range', async () => {
  for (const viaRename of [true, false]) {
    const calls = [];
    await fetchReleaseAsset(legacyInput, { fetch: async (url, options) => {
      calls.push(url);
      assert.equal(options.credentials, 'omit');
      assert.equal(options.headers.range, 'bytes=0-3');
      if (url === href) return response(null, 301, { location: viaRename ? canonical : cdn });
      if (url === canonical) return response(null, 302, { location: cdn });
      assert.equal(url, cdn);
      return response(bytes.subarray(0, 4), 206, { 'Content-Range': `bytes 0-3/${bytes.length}` });
    } });
    assert.deepEqual(calls, viaRename ? [href, canonical, cdn] : [href, cdn]);
  }
});

test('默认不准旧仓改名跳转，显式模式拒绝非首跳、变体、错路径和超预算', async () => {
  await assert.rejects(fetchReleaseAsset({ ...input, legacyLink: true }, { fetch: () => assert.fail() }), /仅改名后的仓库/u);
  const rejectsFirst = async (args, entry, location) => {
    const calls = [];
    await assert.rejects(fetchReleaseAsset(args, { fetch: async url => {
      calls.push(url);
      return response(null, 301, { location });
    } }), /跳转/u);
    assert.deepEqual(calls, [entry], location);
  };
  await rejectsFirst(input, href, canonical);
  await rejectsFirst({ ...input, repo: renamed }, canonical, href);
  for (const location of [canonical.replace('github.com', 'user:pass@github.com'), canonical.replace('github.com', 'github.com:444'),
    canonical.replace('https:', 'http:'), `${canonical}?other=1`, `${canonical}#other`, `${canonical}?`, `${canonical}#`,
    canonical.replace('rc.3', 'rc.4'), canonical.replace('arm64', 'x64'), canonical.replace('pi-air/', 'other/'),
    canonical.replace('pi-air-host-8', 'pi-air-host-9'), href]) {
    await rejectsFirst(legacyInput, href, location);
  }
  for (const first of [cdn, canonical]) {
    const calls = [];
    await assert.rejects(fetchReleaseAsset(legacyInput, { fetch: async url => {
      calls.push(url);
      return response(null, 302, { location: url === href ? first : canonical });
    } }), /跳转/u);
    assert.deepEqual(calls, [href, first]);
  }
  const calls = [];
  await assert.rejects(fetchReleaseAsset(legacyInput, { fetch: async url => {
    calls.push(url);
    return response(null, 302, { location: url === href ? canonical : cdn });
  } }), /跳转过多/u);
  assert.deepEqual(calls, [href, canonical, cdn, cdn, cdn]);
});

test('Range 核对 206、总长、实际四字节及 ZIP 魔数，200 回退必须校验完整摘要', async () => {
  const range = `bytes 0-3/${bytes.length}`;
  const part = bytes.subarray(0, 4);
  const use = (body, status, headers) => fetchReleaseAsset({ ...input, range: true }, { fetch: async (url, opts) => {
    assert.equal(url, href);
    assert.deepEqual(opts.headers, { 'accept-encoding': 'identity', range: 'bytes=0-3' });
    return response(body, status, headers);
  } });
  await use(part, 206, { 'Content-Range': range, 'Content-Length': '4' });
  await use(bytes, 200);
  for (const contentRange of ['bytes 1-4/7', 'bytes 0-3/8', 'bytes 0-3/*']) {
    await assert.rejects(use(part, 206, { 'Content-Range': contentRange }), /Content-Range/u);
  }
  await assert.rejects(use(part.subarray(1), 206, { 'Content-Range': range }), /字节数/u);
  await assert.rejects(use(bytes, 206, { 'Content-Range': range }), /超出/u);
  await assert.rejects(use(Buffer.from('html'), 206, { 'Content-Range': range }), /不是 ZIP/u);
  await assert.rejects(use(Buffer.concat([part, Buffer.alloc(3)]), 200), /SHA-256/u);
  await assert.rejects(use(bytes, 200, { 'Content-Range': range }), /Content-Range/u);
  await assert.rejects(fetchReleaseAsset(input, { fetch: async () => response(part, 206, { 'Content-Range': range }) }), /未返回/u);
});

test('限制单件预算、响应长度、ZIP 和摘要；失败清除部分文件，不泄露跳转 URL', async t => {
  const output = outputFile(t);
  const extended = Buffer.concat([bytes, Buffer.alloc(1)]);
  for (const [body, status, headers, expected] of [
    [bytes, 403, {}, /未返回/u], [bytes, 200, { 'Content-Encoding': 'gzip' }, /压缩/u],
    [bytes, 200, { 'Content-Length': '8' }, /Content-Length/u], [bytes.subarray(0, 6), 200, {}, /字节数/u],
    [extended, 200, {}, /超出/u], [Buffer.alloc(bytes.length), 200, {}, /不是 ZIP/u],
    [Buffer.concat([bytes.subarray(0, 4), Buffer.alloc(3)]), 200, {}, /SHA-256/u],
  ]) {
    await assert.rejects(fetchReleaseAsset({ ...input, output }, { fetch: async () => response(body, status, headers) }), expected);
    assert.equal(existsSync(output), false);
  }
  for (const arm64 of [{ ...proof, bytes: 2 ** 31 }, { ...proof, bytes: 3 }, { ...proof, sha256: 'a'.repeat(63) }]) {
    await assert.rejects(fetchReleaseAsset({ ...input, download: { ...input.download, arm64 } }, { fetch: () => assert.fail() }), /记录无效/u);
  }
  await assert.rejects(fetchReleaseAsset({ ...input, repo: 'invalid/repo' }, { fetch: () => assert.fail() }), /Invalid release repository/u);
  await assert.rejects(fetchReleaseAsset({ ...input, output }, { fetch: async url => {
    if (url === href) return response(null, 302, { location: cdn });
    throw new Error(`Network failure: ${url}`);
  } }), error => error.message === 'GitHub 匿名下载失败' && !error.cause);
  assert.equal(existsSync(output), false);
  writeFileSync(output, 'original');
  await assert.rejects(fetchReleaseAsset({ ...input, output }, { fetch: () => assert.fail() }), /下载失败/u);
  assert.equal(readFileSync(output, 'utf8'), 'original');
});

test('请求与正文共用下载时限，正文停滞会取消并清理私有副本', async t => {
  const output = outputFile(t);
  let aborted = false;
  await assert.rejects(fetchReleaseAsset(input, {
    timeoutMs: 20,
    fetch: async (_, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => {
      aborted = true;
      reject(signal.reason);
    }, { once: true })),
  }), /下载超时/u);
  assert.equal(aborted, true);
  let cancelled = false;
  const body = new ReadableStream({ start: controller => controller.enqueue(bytes.subarray(0, 4)), cancel: () => { cancelled = true; } });
  await assert.rejects(fetchReleaseAsset({ ...input, output }, { timeoutMs: 20, fetch: async () => response(body) }), /下载超时/u);
  assert.equal(cancelled, true);
  assert.equal(existsSync(output), false);
});
