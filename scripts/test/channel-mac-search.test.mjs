import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SYSTEM_PATH } from '../lib/air-mac.mjs';
import { fetchSearch, nativeArch } from '../lib/channel-mac-fetch.mjs';
import { fileSummary, NODE } from '../lib/channel-mac-format.mjs';
import { probeMac } from '../lib/channel-mac-probe.mjs';
import { placeSearch, prepareSearch } from '../lib/channel-mac-search.mjs';
import { fixture as managedFixture, managedIndex, put } from './channel-mac-fixture.mjs';

const TOOLS = {
  rg: { stem: 'ripgrep-15.1.0', release: 'BurntSushi/ripgrep/releases/download/15.1.0',
    members: ['rg', 'COPYING', 'LICENSE-MIT', 'UNLICENSE'] },
  fd: { stem: 'fd-v10.3.0', release: 'sharkdp/fd/releases/download/v10.3.0',
    members: ['fd', 'LICENSE-MIT', 'LICENSE-APACHE'] },
};
const CDN = 'https://release-assets.githubusercontent.com/asset?sig=private';
const SECOND = 'https://objects.githubusercontent.com/asset?sig=other';
const LIMIT = 16 * 1024 * 1024;

function thin(arch) {
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf);
  header.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
  return header;
}

function fixture(t, name = 'rg', arch = 'arm64') {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'pi-air-mac-search.'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = mkdtempSync(join(root, 'staging-'));
  const { stem, members, release } = TOOLS[name];
  const prefix = `${stem}-${arch === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin`;
  const url = `https://github.com/${release}/${prefix}.tar.gz`;
  const options = { dir, name, arch, signal: AbortSignal.timeout(30_000) };
  function pack(change = () => {}, extra = []) {
    const archive = join(root, 'fixture.tar.gz');
    const source = join(root, prefix);
    mkdirSync(source);
    for (const member of members) writeFileSync(join(source, member), member === name ? thin(arch) : `原始许可 ${member}\n`);
    writeFileSync(join(source, 'README.md'), 'not a program');
    symlinkSync('../../outside', join(source, 'other'));
    change(source);
    execFileSync('/usr/bin/tar', ['-czf', archive, prefix, ...extra.map(leaf => `${prefix}/${leaf}`)],
      { cwd: root, env: { PATH: SYSTEM_PATH, HOME: root } });
    return { bytes: readFileSync(archive), digests: { [name]: { [arch]: fileSummary(archive).sha256 } } };
  }
  return { root, dir, options, url, pack, program: join(dir, name), archive: join(dir, `${prefix}.tar.gz`) };
}

for (const arch of ['arm64', 'x64']) for (const name of Object.keys(TOOLS)) {
  test(`darwin-${arch} ${name}：固定官方地址、匿名手动跳转、核对流式归档后只留 0700 程序`, async t => {
    const f = fixture(t, name, arch);
    const { bytes, digests } = f.pack();
    const calls = [];
    let cancelled = 0;
    const fetch = async (url, opts) => {
      calls.push(url);
      assert.deepEqual(opts, { method: 'GET', redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer',
        signal: f.options.signal, headers: { 'accept-encoding': 'identity' } });
      assert.equal(lstatSync(f.archive).mode & 0o777, 0o600);
      if (calls.length < 3) return new Response(new ReadableStream({ cancel() { cancelled++; } }),
        { status: 302, headers: { location: calls.length === 1 ? CDN : SECOND, 'set-cookie': 'private=1' } });
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(bytes.subarray(0, 3));
        controller.enqueue(bytes.subarray(3));
        controller.close();
      } }), { headers: { 'content-length': String(bytes.length), 'content-encoding': 'identity' } });
    };
    await fetchSearch(f.options, { fetch, digests });
    assert.deepEqual(calls, [f.url, CDN, SECOND]);
    assert.equal(cancelled, 2);
    assert.deepEqual(readdirSync(f.dir), [name]);
    assert.deepEqual(readFileSync(f.program), thin(arch));
    const info = lstatSync(f.program);
    assert.ok(info.isFile());
    assert.equal(info.nlink, 1);
    assert.equal(info.mode & 0o7777, 0o700);
  });
}

test('非官方摘要先于解包拒绝，不从响应采用摘要', async t => {
  const f = fixture(t);
  const { bytes, digests } = f.pack(source => rmSync(join(source, 'rg')));
  await assert.rejects(fetchSearch(f.options, { fetch: async () => new Response(bytes,
    { headers: { 'x-checksum-sha256': digests.rg.arm64 } }) }), /官方归档 SHA-256 不符/u);
  assert.deepEqual(readdirSync(f.dir).map(file => join(f.dir, file)), [f.archive]);
});

for (const [kind, mutate, extra, error = /唯一普通文件/u] of [
  ['错 CPU', source => writeFileSync(join(source, 'rg'), thin('x64')), [], /不是 darwin-arm64/u],
  ['缺许可', source => rmSync(join(source, 'LICENSE-MIT'))],
  ['缺程序', source => rmSync(join(source, 'rg'))],
  ['重复程序', undefined, ['rg']],
  ['重复许可', undefined, ['COPYING']],
  ['归档内软链', source => { rmSync(join(source, 'rg')); symlinkSync('../../outside', join(source, 'rg')); }],
  ['归档内硬链', source => { rmSync(join(source, 'LICENSE-MIT')); linkSync(join(source, 'rg'), join(source, 'LICENSE-MIT')); }],
  ['归档内目录', source => { rmSync(join(source, 'rg')); mkdirSync(join(source, 'rg')); }],
  ['归档内子路径', source => { rmSync(join(source, 'rg')); mkdirSync(join(source, 'rg')); writeFileSync(join(source, 'rg/rg'), thin('arm64')); }],
]) {
  test(`归档摘要正确也拒绝${kind}`, async t => {
    const f = fixture(t);
    const { bytes, digests } = f.pack(mutate, extra);
    await assert.rejects(fetchSearch(f.options, { fetch: async () => new Response(bytes), digests }), error);
    assert.equal(existsSync(join(f.root, 'outside')), false);
    if (existsSync(f.program)) assert.equal(lstatSync(f.program).mode & 0o111, 0);
  });
}

test('拒绝非法工具和架构、非空目录及链接；下载中目标被占用也不覆盖', async t => {
  const f = fixture(t);
  const { bytes, digests } = f.pack();
  const alias = join(f.root, 'alias');
  symlinkSync(f.dir, alias);
  let calls = 0;
  const fetch = async () => {
    calls++;
    symlinkSync('../existing', f.program);
    return new Response(bytes);
  };
  for (const override of [{ name: '../rg' }, { arch: 'toString' }, { dir: alias }, { dir: f.root }]) {
    await assert.rejects(fetchSearch({ ...f.options, ...override }, { fetch, digests }));
  }
  assert.equal(calls, 0);
  writeFileSync(join(f.root, 'existing'), 'keep');
  await assert.rejects(fetchSearch(f.options, { fetch, digests }), { code: 'EEXIST' });
  assert.equal(readFileSync(f.program, 'utf8'), 'keep');
});

test('拒绝跳转降级、非 CDN、端口、凭据、片段和过多跳转，不返回带签名 URL 的原始错误', async t => {
  for (const location of [null, '/elsewhere', 'http://objects.githubusercontent.com/x', 'https://github.com/other',
    'https://objects.githubusercontent.com:444/x', 'https://user:secret@objects.githubusercontent.com/x',
    'https://objects.githubusercontent.com.invalid/x', `${CDN}#part`, CDN]) {
    const f = fixture(t);
    let calls = 0;
    await assert.rejects(fetchSearch(f.options, { fetch: async () => {
      calls++;
      return new Response(null, { status: 307, headers: location ? { location } : {} });
    } }), /下载失败/u);
    assert.equal(calls, location === CDN ? 5 : 1);
  }
  const f = fixture(t);
  await assert.rejects(fetchSearch(f.options, { fetch: async url => {
    if (url === f.url) return Response.redirect(CDN);
    throw new Error(`network: ${url}`);
  } }), error => error.message === '归档下载失败' && !error.cause);
});

test('只接受完整响应，按实际流量限制 16 MiB，不依赖服务端声明', async t => {
  for (const [status, headers, bytes = 2] of [
    [404, {}], [206, {}], [200, { 'content-range': 'bytes 0-1/2' }], [200, { 'content-encoding': 'gzip' }],
    [200, { 'content-length': String(LIMIT + 1) }], [200, { 'content-length': '1' }], [200, { 'content-length': '3' }],
    [200, {}, LIMIT + 1], [200, {}, LIMIT],
  ]) {
    const f = fixture(t);
    const body = new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.alloc(bytes - 1));
      controller.enqueue(Buffer.alloc(1));
      controller.close();
    } });
    await assert.rejects(fetchSearch(f.options, { fetch: async () => new Response(body, { status, headers }) }),
      bytes === LIMIT ? /SHA-256/u : /下载失败/u);
    assert.ok(lstatSync(f.archive).size <= LIMIT);
    assert.equal(existsSync(f.program), false);
  }
});

test('请求阶段拒绝不安全 TLS 环境，已取消时也不发请求', async t => {
  const f = fixture(t);
  let requests = 0;
  const deps = { fetch: async () => { requests++; throw new Error('unexpected request'); } };
  await assert.rejects(fetchSearch({ ...f.options, signal: AbortSignal.abort() }, deps), { name: 'AbortError' });
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  try {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    await assert.rejects(fetchSearch(f.options, deps), /下载环境无效/u);
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
  }
  assert.equal(requests, 0);
  assert.deepEqual(readdirSync(f.dir), []);
});

test('两项共享一个时限，取消尚无响应的请求和已开始但停滞的响应体', async t => {
  const controller = new AbortController();
  const { signal } = controller;
  let cancelled = false;
  const request = Promise.withResolvers();
  const started = Promise.withResolvers();
  const rg = fixture(t);
  const fd = fixture(t, 'fd');
  const first = fetchSearch({ ...rg.options, signal }, { fetch: async (_, options) => {
    request.resolve();
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
  } });
  const second = fetchSearch({ ...fd.options, signal }, { fetch: async () => new Response(new ReadableStream({
    start(stream) { stream.enqueue(Buffer.from('partial')); }, pull() { started.resolve(); }, cancel() { cancelled = true; },
  })) });
  await Promise.all([request.promise, started.promise]);
  controller.abort();
  await Promise.all([assert.rejects(first, /超时/u), assert.rejects(second, /超时/u)]);
  assert.equal(cancelled, true);
  assert.equal(existsSync(rg.program) || existsSync(fd.program), false);
});

test('通用 Mach-O 必须包含目标架构对应的真实切片，偏移不得指向头部或越界', async t => {
  const f = fixture(t);
  for (const wide of [true, false]) {
    const header = Buffer.alloc(wide ? 40 : 28);
    header.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe);
    header.writeUInt32BE(1, 4);
    header.writeUInt32BE(0x0100000c, 8);
    for (const [offset, arch, valid] of [[0, 'arm64', false], [1000, 'arm64', false], [header.length, 'x64', false], [header.length, 'arm64', true]]) {
      if (wide) header.writeBigUInt64BE(BigInt(offset), 16);
      else header.writeUInt32BE(offset, 16);
      writeFileSync(f.program, Buffer.concat([header, thin(arch)]));
      assert.equal(await nativeArch(f.program, 'arm64'), valid);
    }
  }
});

for (const data of [1, 2]) test(`格式 ${data} 已装清单和 previous-app 证据均可验证旧搜索链接`, async t => {
  const { ctx, app } = await managedFixture(t, 'managed', data);
  const scratch = mkdtempSync(join(ctx.home, 'search-switch-'));
  const old = 'runtime/search/rg/rg';
  const bin = join(ctx.agent, 'bin');
  const entry = join(bin, 'rg');
  await put(join(app, old), 'old rg', 0o700);
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  symlinkSync(`../../app/${old}`, entry);
  const manifest = await managedIndex(app, 7, data, 'preview', [[old, true, fileSummary(join(app, old)).sha256]]);
  ctx.runtime.env.PATH = '';
  ctx.runtime.fetchSearch = ({ name, dir }) => put(join(dir, name), `prepared ${name}`, 0o700);
  const search = await prepareSearch(ctx, scratch, { kind: 'managed', manifest });
  assert.equal(search.rg.state, 'ready');
  assert.equal(search.rg.old.files, manifest.files);
  const oldApp = lstatSync(app).ino;
  const previous = join(scratch, 'previous-app');
  renameSync(app, previous);
  assert.deepEqual(placeSearch(ctx, scratch, { kind: 'managed', oldApp, search }), []);
  assert.equal(lstatSync(entry).isFile(), true);
  assert.equal(readFileSync(entry, 'utf8'), 'prepared rg');
  assert.equal(readFileSync(join(previous, old), 'utf8'), 'old rg');
});

test('旧搜索链接要求 files.json 核心格式与已装清单一致，不凭链接路径归属', async t => {
  const { ctx, app } = await managedFixture(t, 'managed', 1);
  const scratch = mkdtempSync(join(ctx.home, 'search-switch-'));
  const old = 'runtime/search/rg/rg';
  const bin = join(ctx.agent, 'bin');
  const entry = join(bin, 'rg');
  await put(join(app, old), 'old rg', 0o700);
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  symlinkSync(`../../app/${old}`, entry);
  const manifest = { ...await managedIndex(app, 7, 1, 'preview', [[old, true, fileSummary(join(app, old)).sha256]]), data: 2 };
  await put(join(app, 'manifest.json'), manifest);
  ctx.runtime.env.PATH = '';
  const downloads = [];
  ctx.runtime.fetchSearch = ({ name, dir }) => {
    downloads.push(name);
    return put(join(dir, name), `prepared ${name}`, 0o700);
  };
  const search = await prepareSearch(ctx, scratch, { kind: 'managed', manifest });
  assert.deepEqual(search.rg, { state: 'conflict' });
  assert.deepEqual(downloads, ['fd']);
  assert.equal(lstatSync(entry).isSymbolicLink(), true);
});

test('构建预检不再查找或执行搜索工具', async t => {
  const f = fixture(t);
  const calls = [];
  await probeMac(f.root, process.arch, f.dir, { verifySignature() {}, run(file, args) {
    calls.push(file);
    return args.includes('--help') ? 'pi-air help' : '';
  } });
  assert.equal(calls.shift(), '/usr/bin/codesign');
  assert.ok(calls.length && calls.every(file => file === join(f.root, NODE)));
  assert.deepEqual(readdirSync(f.dir), []);
});
