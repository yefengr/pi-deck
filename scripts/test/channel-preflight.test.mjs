import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { PUSH_SCRIPT, SHELL_FILES } from '../lib/channel-docker-files.mjs';
import { catalogDigest } from '../lib/channel-plan.mjs';
import { preflightPromotion } from '../lib/channel-preflight.mjs';
import { checkRoot, sha256, shellFiles, shellProof, shellSummaries } from '../lib/channel-transaction-files.mjs';
import { initializePaths, pathsFor, readChannelState, switchCurrent, writeJson } from '../lib/channel-transaction-state.mjs';

const SHA = 'a'.repeat(40);
const INPUT = 'b'.repeat(64);
const IMAGE = 'c'.repeat(64);
const LEGACY = '<script src="/assets/old.js"></script><img src="/startup/dark-100x200.png">';
const legacyHtmlSha256 = sha256(LEGACY);
const siteImage = `sha256:${IMAGE}`;
const proof = text => ({ sha256: sha256(text), bytes: Buffer.byteLength(text) });
const components = ['pwa', 'relay', 'host'];

function file(path, text) {
  writeFileSync(path, text);
  chmodSync(path, 0o444);
}

function dir(path) {
  mkdirSync(path);
  chmodSync(path, 0o755);
}

function fixture(t, push = true) {
  const root = fs.realpathSync(mkdtempSync(join(tmpdir(), 'promotion-preflight-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = pathsFor(root);
  initializePaths(paths);
  const generation = join(paths.generations, '2');
  const shellDir = join(generation, 'shell');
  for (const name of [generation, shellDir, join(paths.web, 'assets'), join(paths.web, 'startup')]) dir(name);
  const shellNames = [...SHELL_FILES, ...(push ? [PUSH_SCRIPT] : [])];
  for (const name of shellNames) {
    const value = name === 'index.html' ? `<script>\nwindow.__PI_AIR_LEGACY_HTML__=${JSON.stringify(LEGACY)};\n</script>` : name;
    file(join(shellDir, name), value);
  }
  const rc2Asset = join(paths.web, 'assets', 'old.js');
  file(rc2Asset, 'old asset');
  file(join(paths.web, 'startup/dark-100x200.png'), 'old startup');

  const base = id => ({ id, input: INPUT, outer: 4 });
  const peer = id => ({ ...base(id), control: 1, session: 2 });
  const payloads = { arm64: proof('arm64'), x64: proof('x64') };
  const version = '1.0.0-rc.4';
  const first = { version: '1.0.0-rc.3', sha: 'd'.repeat(40), pwa: 1, relay: 1, host: 1 };
  const download = { host: first.host, channel: 'preview', version: first.version, sha: first.sha, ...payloads };
  const entry = id => join(paths.versions, String(id), 'index.html');
  const pwas = [1, 2].map(id => {
    dir(dirname(entry(id)));
    const contents = `entry ${id}`;
    file(entry(id), contents);
    const index = JSON.stringify({ schema: 1, build: id, files: [{ path: 'index.html', ...proof(contents) }] });
    file(join(dirname(entry(id)), 'index.json'), index);
    return { ...peer(id), cache: 1, indexSha256: sha256(index) };
  });
  const catalog = {
    schema: 1, generation: 2,
    channels: { preview: [
      { version, sha: SHA, pwa: 2, relay: 2, host: 1 }, first,
    ], stable: [] },
    builds: { pwa: pwas, relay: [1, 2].map(id => ({ ...base(id), imageSha256: String(id).repeat(64) })),
      host: [{ ...peer(1), data: 1, payloads }] },
    downloads: [download],
  };
  file(join(generation, 'catalog.json'), JSON.stringify(catalog));
  const dev = checkRoot(root);
  const summaries = () => shellSummaries(shellDir, shellFiles(shellDir, dev, { installed: true }));
  const active = { generation: catalog.generation, digest: catalogDigest(catalog), shellSha256: shellProof(summaries()) };
  const attempt = randomUUID();
  const github = { repo: 'yefengr/pi-deck', id: 2, sha: SHA, tag: `air-v${version}`, prerelease: true, download };
  const saved = { schema: 1, active, highWater: { pwa: 2, relay: 2, host: 1 }, versionWater: { preview: version },
    owned: { pwa: [1, 2], relay: [1, 2], generations: [2] }, operation: { id: attempt, candidate: active, catalog, restored: null,
      evidence: { siteImage, legacyHtmlSha256, github, gate: { repo: github.repo } },
      receipt: { status: 'success', generation: 2, channel: 'preview', sha: SHA, version, job: `job-${randomUUID()}`, attempt, github },
    } };
  writeJson(paths.state, saved);
  switchCurrent(paths, 2);
  const state = readChannelState(root);
  const plan = { changed: true, channel: 'stable', mode: 'promote', baseDigest: state.digest, generation: 3,
    sha: SHA, version: '1.0.0', highWater: state.highWater, wrapHost: true,
    components: Object.fromEntries(components.map(name => [name, { id: name === 'host' ? 1 : 2, input: INPUT, action: 'reuse' }])),
  };
  const calls = [];
  const adapter = { async preflightPromotion(args) { calls.push(args); } };
  const run = options => preflightPromotion({ root, state, siteImage, legacyHtmlSha256, plan, ...options }, adapter);
  return { root, paths, shellDir, shellNames, rc2Asset, entry, saved, plan, calls, summaries, run };
}

function replace(path, text) {
  rmSync(path);
  file(path, text);
}

test('晋升预检无需 stage 或新安装包，返回现役壳摘要，保留可选推送脚本事实', async t => {
  for (const push of [true, false]) {
    const f = fixture(t, push);
    const result = await f.run();
    assert.deepEqual(result, { shell: f.summaries(), shellSha256: f.saved.active.shellSha256 });
    assert.deepEqual(result.shell.map(([name]) => name), f.shellNames.toSorted());
    assert.equal(JSON.stringify(result).includes(f.root), false);
    assert.deepEqual(f.calls, [{ root: f.root, catalog: f.saved.operation.catalog, siteImage, legacyHtmlSha256 }]);
    assert.deepEqual(fs.readdirSync(f.root).toSorted(), ['private', 'web']);
  }
});

test('完整预检覆盖保留 PWA；复查只重验晋升来源 PWA，但两次均检查 Docker', async t => {
  const f = fixture(t);
  replace(f.entry(1), 'entry !');
  await assert.rejects(f.run(), /PWA 资源摘要/);
  assert.equal(f.calls.length, 0);
  await f.run({ recheck: true });
  assert.equal(f.calls.length, 1);
  replace(f.entry(2), 'entry !');
  await assert.rejects(f.run({ recheck: true }), /PWA 资源摘要/);
  assert.equal(f.calls.length, 1);
});

test('错误计划、站点镜像、已变壳或缺失的 RC.2 入口资源不能通过复查', async t => {
  const f = fixture(t);
  const plan = structuredClone(f.plan);
  plan.components.relay.action = 'build';
  await assert.rejects(f.run({ plan }), /晋升预检需要与现役目录匹配/);
  await assert.rejects(f.run({ siteImage: `sha256:${INPUT}` }), /站点基线已变化/);
  const html = join(f.shellDir, 'index.html');
  replace(html, '<script>not the original entry</script>');
  await assert.rejects(f.run({ recheck: true }), /现役站点壳摘要不符/);
  f.saved.active.shellSha256 = shellProof(f.summaries());
  writeJson(f.paths.state, f.saved);
  await assert.rejects(f.run({ recheck: true }), /未冻结唯一 RC.2 入口/);
  replace(html, `<script>\nwindow.__PI_AIR_LEGACY_HTML__=${JSON.stringify(LEGACY)};\n</script>`);
  f.saved.active.shellSha256 = shellProof(f.summaries());
  writeJson(f.paths.state, f.saved);
  rmSync(f.rc2Asset);
  await assert.rejects(f.run({ recheck: true }), /旧版入口引用的静态资产不完整/);
  assert.equal(f.calls.length, 0);
});

test('磁盘只够写一份壳时，不得开始晋升或完成公开前复查', async t => {
  const f = fixture(t);
  const bsize = 4096n;
  const reserve = 16n * 1024n * 1024n / bsize;
  const shellBlocks = BigInt(f.shellNames.length + 1);
  let bavail = reserve + shellBlocks;
  const method = t.mock.method(fs, 'statfsSync', () => ({ bsize, bavail, files: 200n, ffree: 180n }));
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.run(), /发布磁盘空间不足/);
    await assert.rejects(f.run({ recheck: true }), /发布磁盘空间不足/);
    assert.equal(f.calls.length, 0);
    bavail = reserve + 2n * shellBlocks;
    await f.run({ recheck: true });
    assert.equal(f.calls.length, 1);
  } finally {
    method.mock.restore();
    syncBuiltinESMExports();
  }
});
