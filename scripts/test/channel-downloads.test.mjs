import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import test from 'node:test';
import { downloadUrl } from '../../packages/protocol/dist/release/index.js';
import { prepareDownloads, verifyDownloads, verifyLegacyLinks } from '../lib/channel-downloads.mjs';
import { wrapMacCore } from '../lib/channel-mac-bundle.mjs';
import { fileSummary, SITE } from '../lib/channel-mac-format.mjs';
import { assembleChannel, catalogDigest, planChannel } from '../lib/channel-plan.mjs';

const repo = 'yefengr/pi-air';
const legacyRepo = 'yefengr/pi-deck';
const arches = ['arm64', 'x64'];
const first = 'a'.repeat(40);
const next = 'b'.repeat(40);
const digest = 'f'.repeat(64);
const inputs = { pwa: digest, relay: digest, host: digest };
const pair = fn => Object.fromEntries(arches.map(arch => [arch, fn(arch)]));

function zipCore(root, arch, { content = 'test-only payload', modern = true, data = 2 } = {}) {
  const cwd = mkdtempSync(join(root, 'sample-'));
  mkdirSync(join(cwd, 'app'));
  const core = { schema: 1, site: SITE, data, build: 1, arch };
  const installer = modern ? [['lib/channel-mac-search.mjs', digest]] : [];
  writeFileSync(join(cwd, 'app/files.json'), JSON.stringify({ core, installer, app: [] }));
  writeFileSync(join(cwd, 'app/bytes'), content);
  const file = join(cwd, 'core.zip');
  execFileSync('/usr/bin/zip', ['-q', '-X', '-MM', '-6', file, '-@'], { cwd, input: 'app/bytes\napp/files.json\n',
    env: { HOME: root, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TZ: 'UTC', LC_ALL: 'C' } });
  chmodSync(file, 0o600);
  return file;
}

function fixture(t, { modern = true, data = 2 } = {}) {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'channel-downloads-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const stage = join(scratch, 'stage');
  const coreDir = join(stage, 'cores', '1');
  for (const path of [stage, dirname(coreDir), coreDir]) mkdirSync(path, { mode: 0o700 });
  const samples = pair(arch => zipCore(scratch, arch, { modern, data }));
  const staged = pair(arch => {
    const output = join(coreDir, `${arch}.zip`);
    copyFileSync(samples[arch], output);
    return output;
  });
  const options = { state: null, channel: 'preview', inputs, sha: first };
  const plan = planChannel(options);
  const base = { id: 1, input: digest, outer: 4 };
  const peer = { ...base, control: 1, session: 2 };
  const builds = { host: { ...peer, data, payloads: pair(arch => fileSummary(samples[arch])) },
    pwa: { ...peer, cache: 1, indexSha256: digest }, relay: { ...base, imageSha256: digest } };
  const args = { repo, plan, state: null, builds, stage, scratch };
  const prepare = deps => prepareDownloads(args, deps);
  return { scratch, stage, coreDir, samples, staged, options, plan, builds, args, prepare };
}

function follow(f, { download }, channel, from = f.options) {
  const state = assembleChannel(from, f.plan, { builds: f.builds, download });
  const options = { state, channel, sha: channel === 'preview' ? next : first,
    ...(channel === 'preview' ? { inputs, force: 'pwa' } : { promote: '1.0.0-rc.3' }) };
  return { ...f.args, options, state, plan: planChannel(options), builds: {} };
}

// 旧渠道包已发布：直接构造历史输入，不能从新版候选入口生成格式 1。
function earlierDownload(f) {
  const { data, payloads } = f.builds.host;
  const { channel, version, sha } = f.plan;
  const files = pair(arch => join(f.scratch, `released-${arch}.zip`));
  const download = { host: 1, channel, version, sha, ...pair(arch => wrapMacCore({ source: f.samples[arch],
    expected: payloads[arch], channel, version, arch, build: 1, data, output: files[arch] })) };
  rmSync(join(f.stage, 'cores'), { recursive: true });
  return { download, files };
}

// 下载校验用真实 ZIP；晋升计划与跨渠道下载另有用例，不在这里重走。
function stableFixture(f) {
  const plan = { changed: true, version: '1.0.0', channel: 'stable', sha: first, wrapHost: true,
    components: { host: { action: 'reuse', id: 1 } } };
  const { channel, version, sha } = plan;
  const files = pair(arch => join(f.scratch, `stable-${arch}.zip`));
  const payloads = pair(arch => wrapMacCore({ source: f.samples[arch], expected: f.builds.host.payloads[arch],
    channel, version, arch, build: 1, data: f.builds.host.data, output: files[arch] }));
  return { plan, files, download: { host: 1, channel, version, sha, ...payloads } };
}

function isolatedOutputs({ scratch }) {
  return readdirSync(scratch).filter(name => name.startsWith('host-downloads-'));
}

function withoutNetwork() {
  return { fetch: () => assert.fail('不得访问网络') };
}

test('新建 Host 双架构确定性封装，核心移出 SSH 候选，下载绑定本轮承载版本与 SHA', async t => {
  const f = fixture(t);
  writeFileSync(join(f.stage, 'relay.tar'), 'site payload untouched');
  const { download, files } = await f.prepare(withoutNetwork());
  assert.deepEqual(readdirSync(f.stage), ['relay.tar']);
  assert.equal(isAbsolute(files.arm64) && isAbsolute(files.x64), true);
  assert.ok(files.arm64.startsWith(`${f.scratch}/host-downloads-`));
  assert.equal(download.host, 1);
  assert.equal(download.channel, 'preview');
  assert.equal(download.version, '1.0.0-rc.3');
  assert.equal(download.sha, first);
  const state = assembleChannel(f.options, f.plan, { builds: f.builds, download });
  assert.deepEqual(state.catalog.downloads, [download]);
  assert.equal(state.catalog.builds.host[0].data, 2);
  for (const arch of arches) {
    assert.equal(lstatSync(files[arch]).mode & 0o777, 0o600);
    const expected = wrapMacCore({ source: f.samples[arch], expected: f.builds.host.payloads[arch], channel: 'preview',
      arch, build: 1, data: 2, version: download.version, output: join(f.scratch, `expected-${arch}.zip`) });
    assert.deepEqual(fileSummary(files[arch]), expected);
    assert.deepEqual(download[arch], expected);
  }
});

test('拒绝额外文件、错构建、链接、非私有目录和错摘要，不留下待发 ZIP', async t => {
  for (const [name, change, message] of [
    ['额外架构', f => writeFileSync(join(f.coreDir, 'bad.zip'), 'bad'), /正好包含/u],
    ['额外构建', f => mkdirSync(join(f.stage, 'cores', '2'), { mode: 0o700 }), /只包含/u],
    ['符号链接文件', f => { rmSync(f.staged.x64); symlinkSync(f.samples.x64, f.staged.x64); }, /普通文件/u],
    ['硬链接文件', f => { rmSync(f.staged.x64); linkSync(f.samples.x64, f.staged.x64); }, /普通文件/u],
    ['符号链接目录', f => { const path = join(f.scratch, 'moved'); renameSync(f.coreDir, path); symlinkSync(path, f.coreDir); }, /私有目录/u],
    ['泄露目录权限', f => chmodSync(f.coreDir, 0o755), /私有目录/u],
    ['泄露文件权限', f => chmodSync(f.staged.x64, 0o644), /私有普通文件/u],
    ['工作目录在待上传目录内', f => { f.args.scratch = join(f.stage, 'unexpected'); mkdirSync(f.args.scratch, { mode: 0o700 }); }, /不得位于/u],
    ['等长但摘要被篡改', f => {
      const bytes = readFileSync(f.staged.x64);
      bytes[8] ^= 1;
      writeFileSync(f.staged.x64, bytes);
    }, /核心 ZIP 与构建记录不符/u],
  ]) {
    await t.test(name, async inner => {
      const f = fixture(inner);
      change(f);
      await assert.rejects(f.prepare(withoutNetwork()), message);
      assert.deepEqual(isolatedOutputs(f), []);
    });
  }
});

test('同渠道复用不包装、不取包，沿用原承载条目；SSH 候选不得夹带核心', async t => {
  const f = fixture(t);
  const source = await f.prepare(withoutNetwork());
  const args = follow(f, source, 'preview');
  assert.equal(args.plan.wrapHost, false);
  assert.equal(args.plan.version, '1.0.0-rc.4');
  assert.deepEqual(await prepareDownloads({ ...args, verifySource: () => assert.fail() }, withoutNetwork()), { download: source.download });
  mkdirSync(join(f.stage, 'cores'), { mode: 0o700 });
  await assert.rejects(prepareDownloads(args, withoutNetwork()), /SSH 候选中携带核心/u);
});

for (const [data, modern] of [[1, false], [1, true], [2, true]]) test(`格式 ${data}${modern ? ' 带显示文件' : ''} 跨渠道校验来源，从精确核心重封`, async t => {
  const f = fixture(t, { data, modern });
  const source = earlierDownload(f);
  const args = follow(f, source, 'stable');
  assert.equal(args.plan.components.host.action, 'reuse');
  assert.equal(args.plan.wrapHost, true);
  let checked = false;
  const verifySource = async proof => {
    assert.deepEqual(proof, { repo, download: source.download });
    checked = true;
  };
  const calls = [];
  const fetch = async (url, options) => {
    assert.equal(checked, true);
    assert.equal(options.headers.range, undefined);
    const arch = arches.find(item => url === downloadUrl(repo, source.download, item));
    assert.ok(arch, url);
    calls.push(arch);
    return new Response(readFileSync(source.files[arch]));
  };
  const { download, files } = await prepareDownloads({ ...args, verifySource }, { fetch });
  assert.deepEqual(calls.sort(), arches);
  assert.deepEqual(readdirSync(f.stage), []);
  assert.deepEqual([download.channel, download.version, download.sha], ['stable', '1.0.0', first]);
  for (const arch of arches) {
    const expected = wrapMacCore({ source: f.samples[arch], expected: f.builds.host.payloads[arch], channel: 'stable',
      arch, build: 1, data, version: download.version, output: join(f.scratch, `direct-${arch}.zip`) });
    assert.deepEqual(fileSummary(files[arch]), expected);
    assert.deepEqual(download[arch], expected);
    assert.notDeepEqual(download[arch], source.download[arch]);
  }
  const { catalog } = assembleChannel(args.options, args.plan, { download });
  assert.deepEqual(catalog.downloads, [source.download, download]);
  assert.equal(catalog.builds.host[0].data, data);
});

test('跨渠道来源拒绝不取包；附件错误或 ZIP 无法恢复原核心则停止并清理', async t => {
  const f = fixture(t);
  const source = await f.prepare(withoutNetwork());
  const args = follow(f, source, 'stable');
  const before = isolatedOutputs(f);
  const deny = async () => { throw new Error('Tag mismatch'); };
  await assert.rejects(prepareDownloads({ ...args, verifySource: deny }, withoutNetwork()), /Tag mismatch/u);
  const verifySource = async () => {};
  await assert.rejects(prepareDownloads({ ...args, verifySource }, { fetch: async url => {
    if (url === downloadUrl(repo, source.download, 'arm64')) return new Response(readFileSync(source.files.arm64));
    return new Response(null, { status: 404 });
  } }), /未返回/u);
  assert.deepEqual(isolatedOutputs(f), before);

  // GitHub 外层摘要可以完全相符，但只有精确还原已知核心才允许晋升。
  const foreign = zipCore(f.scratch, 'x64', { content: 'a different core' });
  const wrapped = join(f.scratch, 'foreign.zip');
  const x64 = wrapMacCore({ source: foreign, expected: fileSummary(foreign), channel: 'preview', version: source.download.version, arch: 'x64', build: 1, data: 2, output: wrapped });
  const catalog = { ...args.state.catalog, downloads: [{ ...source.download, x64 }] };
  const state = { ...args.state, catalog, digest: catalogDigest(catalog) };
  await assert.rejects(prepareDownloads({ ...args, state, verifySource }, { fetch: async url => new Response(readFileSync(
    url === downloadUrl(repo, source.download, 'arm64') ? source.files.arm64 : wrapped,
  )) }), /无法逐字节还原核心/u);
  assert.deepEqual(isolatedOutputs(f), before);
});

test('外层摘要即使相符也拒绝新版显示文件缺失、承载版本错误或链接，禁止跨渠道晋升', async t => {
  const f = fixture(t);
  const source = await f.prepare(withoutNetwork());
  const args = follow(f, source, 'stable');
  for (const kind of ['missing', 'changed', 'link']) {
    const path = join(f.scratch, `${kind}.zip`);
    copyFileSync(source.files.x64, path);
    const opts = { cwd: f.scratch, env: { PATH: '/usr/bin:/bin', HOME: f.scratch } };
    execFileSync('/usr/bin/zip', ['-qd', path, 'host-release.json'], opts);
    if (kind !== 'missing') {
      const metadata = join(f.scratch, 'host-release.json');
      if (kind === 'changed') writeFileSync(metadata, JSON.stringify({ version: '1.0.0-rc.10', channel: 'preview', arch: 'x64', build: 1 }));
      else symlinkSync('missing', metadata);
      execFileSync('/usr/bin/zip', ['-qy', path, 'host-release.json'], opts);
      rmSync(metadata);
    }
    const catalog = { ...args.state.catalog, downloads: [{ ...source.download, x64: fileSummary(path) }] };
    const state = { ...args.state, catalog, digest: catalogDigest(catalog) };
    await assert.rejects(prepareDownloads({ ...args, state, verifySource: async () => {} }, {
      fetch: async url => new Response(readFileSync(url.endsWith('-x64.zip') ? path : source.files.arm64)),
    }), /无法移除源渠道清单/u);
  }
});

test('新候选目录不接受格式 1，也不接受目录为 2 但核心仍为 1', async t => {
  const f = fixture(t, { data: 1 });
  await assert.rejects(f.prepare(withoutNetwork()), /目录构建的数据格式不受支持/u);
  f.builds.host.data = 2;
  await assert.rejects(f.prepare(withoutNetwork()), /无法封装/u);
  assert.deepEqual(isolatedOutputs(f), []);
});

test('历史目录格式须已知且与 ZIP 内外清单一致，附件摘要相符也不能晋升冲突记录', async t => {
  const f = fixture(t);
  const source = earlierDownload(f);
  const args = follow(f, source, 'stable');
  const stateWith = (data, download = source.download) => {
    const { builds } = args.state.catalog;
    const catalog = { ...args.state.catalog, builds: { ...builds, host: [{ ...builds.host[0], data }] }, downloads: [download] };
    return { ...args.state, catalog, digest: catalogDigest(catalog) };
  };
  const promote = (state, fetch, verifySource = async () => {}) => prepareDownloads({ ...args, state, verifySource }, { fetch });
  const served = async url => new Response(readFileSync(url.endsWith('-arm64.zip') ? source.files.arm64 : source.files.x64));
  await assert.rejects(promote(stateWith(3), withoutNetwork().fetch, () => assert.fail()), /目录构建的数据格式不受支持/u);
  await assert.rejects(promote(stateWith(1), served), /无法移除源渠道清单/u);

  // 即使外层格式改到与目录一致，内层 files.json 仍证明这不是格式 1。
  const manifest = 'app/manifest.json';
  const path = join(f.scratch, 'mismatch.zip');
  const opts = { cwd: f.scratch, env: { PATH: '/usr/bin:/bin', HOME: f.scratch } };
  copyFileSync(source.files.arm64, path);
  const outer = JSON.parse(execFileSync('/usr/bin/unzip', ['-p', path, manifest], opts));
  mkdirSync(join(f.scratch, 'app'));
  writeFileSync(join(f.scratch, manifest), JSON.stringify({ ...outer, data: 1 }));
  execFileSync('/usr/bin/zip', ['-qd', path, manifest], opts);
  execFileSync('/usr/bin/zip', ['-q', path, manifest], opts);
  await assert.rejects(promote(stateWith(1, { ...source.download, arm64: fileSummary(path) }), async url =>
    url.endsWith('-arm64.zip') ? new Response(readFileSync(path)) : served(url)), /无法移除源渠道清单/u);
  assert.deepEqual(isolatedOutputs(f), []);
});

test('新包装始终、Stable 复用默认核验整包，仅复用可选 Range，两个请求都收口', async t => {
  const f = fixture(t);
  const source = await f.prepare(withoutNetwork());
  const preview = follow(f, source, 'preview');
  const promoted = stableFixture(f);
  const reused = { ...promoted.plan, version: '1.0.1', sha: next, wrapHost: false };
  const scenarios = [
    [f.plan, source, false], [preview.plan, source, true], [promoted.plan, promoted, false], [reused, promoted, false],
    [reused, promoted, true, true], [preview.plan, source, false, false],
  ];
  for (const [plan, { download, files }, useRange, range] of scenarios) {
    const calls = [];
    const steps = [];
    const step = async (name, task) => { steps.push(name); return task(); };
    await verifyDownloads({ repo, plan, download, range, step }, { fetch: async (url, options) => {
      const arch = arches.find(item => downloadUrl(repo, download, item) === url);
      calls.push(arch);
      assert.equal(options.headers.range, useRange ? 'bytes=0-3' : undefined);
      const body = readFileSync(files[arch]);
      return useRange ? new Response(body.subarray(0, 4), { status: 206, headers: { 'Content-Range': `bytes 0-3/${body.length}` } }) :
        new Response(body);
    } });
    assert.deepEqual(calls.sort(), arches);
    assert.deepEqual(steps.sort(), arches.map(arch => `download-${arch}`));
  }
  await assert.rejects(verifyDownloads({ repo, plan: promoted.plan, download: promoted.download, range: true }, withoutNetwork()), /必须核验完整/u);
  await assert.rejects(verifyDownloads({ repo, plan: promoted.plan, download: source.download }, withoutNetwork()), /与计划渠道或构建不符/u);

  const x64InFlight = Promise.withResolvers();
  let done = false;
  const result = verifyDownloads({ repo, plan: f.plan, download: source.download }, { fetch: async url => {
    if (url.endsWith('-arm64.zip')) return new Response(null, { status: 404 });
    await x64InFlight.promise;
    return new Response(readFileSync(source.files.x64));
  } }).finally(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  x64InFlight.resolve();
  await assert.rejects(result, /未返回/u);
  assert.equal(done, true);
});

test('旧链模式保留 Preview 旧文件名双架构 Range，首次 Stable 封装按正式路径核验整包', async t => {
  const f = fixture(t);
  const preview = await f.prepare(withoutNetwork());
  const { plan, download, files } = stableFixture(f);
  const old = `https://github.com/${legacyRepo}/releases/download/`;
  const previewCalls = [];
  const steps = [];
  const step = async (name, task) => { steps.push(name); return task(); };
  await verifyLegacyLinks({ repo, download: preview.download, step }, { fetch: async (url, { headers }) => {
    const arch = arches.find(item => url === `${old}air-v1.0.0-rc.3/pi-air-host-1-preview-darwin-${item}.zip`);
    assert.ok(arch);
    previewCalls.push(arch);
    assert.equal(headers.range, 'bytes=0-3');
    const body = readFileSync(preview.files[arch]);
    return new Response(body.subarray(0, 4), { status: 206, headers: { 'Content-Range': `bytes 0-3/${body.length}` } });
  } });
  assert.deepEqual(previewCalls.sort(), arches);

  assert.deepEqual(steps.sort(), arches.map(arch => `download-legacy-${arch}`));
  steps.length = 0;
  const stableCalls = [];
  await verifyDownloads({ repo, plan, download, legacyLink: true, step }, { fetch: async (url, { headers }) => {
    const arch = arches.find(item => url === `${old}air-v1.0.0/pi-air-host-1.0.0-darwin-${item}.zip`);
    assert.ok(arch);
    stableCalls.push(arch);
    assert.equal(headers.range, undefined);
    return new Response(readFileSync(files[arch]));
  } });
  assert.deepEqual(stableCalls.sort(), arches);
  assert.deepEqual(steps.sort(), arches.map(arch => `download-legacy-${arch}`));
  await assert.rejects(verifyLegacyLinks({ repo: legacyRepo, download }, withoutNetwork()), /仅改名后的仓库/u);
});
