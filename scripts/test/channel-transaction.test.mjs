import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { planChannel } from '../lib/channel-plan.mjs';
import { availablePreviews, deploymentInfo, findPreview, inspectPromotion } from '../lib/channel-remote.mjs';
import { previewEvidence, stableEvidence } from './channel-evidence-fixture.mjs';
import { listCandidates, selectPromotion } from '../lib/channel-promote-controller.mjs';
import {
  abandonChannel, channelReceipt, publishChannel, readChannelState, readDistribution, reserveChannel,
} from '../lib/channel-transaction.mjs';

const summary = data => ({ bytes: Buffer.byteLength(data), sha256: createHash('sha256').update(data).digest('hex') });
const inputs = Object.fromEntries(['pwa', 'relay', 'host'].map(key => [key, summary(key).sha256]));
const sha = 'a'.repeat(40);
const SHELL = ['index.html', 'sw.js', 'manifest.webmanifest', 'app-icon-192.png', 'app-icon-512.png', 'apple-touch-icon.png', 'icon.svg', 'logo.svg'];
const PUSH_SCRIPT = 'air-push.js';
const ARCHS = ['arm64', 'x64'];
const METHODS = ['preflight', 'prepare', 'probe', 'confirm', 'rollback', 'collect'];
const current = root => readlinkSync(join(root, 'web/current'));
const privateState = root => JSON.parse(readFileSync(join(root, 'private/state.json'), 'utf8'));

// 模拟升级前由原控制器留下的旧磁盘布局和原版摘要格式。
function legacyBaseline(root) {
  const shell = join(root, 'web/current/shell');
  rmSync(join(shell, PUSH_SCRIPT));
  const legacy = SHELL.slice().sort().map(name => {
    const { sha256, bytes } = summary(readFileSync(join(shell, name)));
    return [name, { sha256, bytes }];
  });
  const shellSha256 = summary(JSON.stringify(legacy)).sha256;
  const state = privateState(root);
  state.active.shellSha256 = shellSha256;
  state.operation.candidate.shellSha256 = shellSha256;
  writeFileSync(join(root, 'private/state.json'), JSON.stringify(state));
  return { shellSha256, legacy };
}

function fixture(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'air-channel-transaction-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

function packages(slug) {
  return Object.fromEntries(ARCHS.map(arch => [arch, summary(`zip fixture ${slug} ${arch}`)]));
}

function candidate(root, changes = {}) {
  const state = readChannelState(root);
  const stable = changes.channel === 'stable';
  const promote = stable && (changes.promote ?? state.catalog.channels.preview[0].version);
  const promoteGeneration = stable ? availablePreviews(root).rows.find(item => item.version === promote).generation : undefined;
  const options = { state, floor: readDistribution(root).floor, sha, ...(stable ? { promote } : { inputs }), ...changes };
  const plan = planChannel(options);
  const job = `job-${randomUUID()}`;
  const stage = join(root, job, 'stage');
  mkdirSync(stage, { recursive: true, mode: 0o700 });
  if (plan.components.pwa.action === 'build' && !options.promote) {
    for (const name of [...SHELL, PUSH_SCRIPT]) write(join(stage, 'shell', name), `new shell ${plan.version} ${name}`);
  } else {
    cpSync(join(root, 'web/current/shell'), join(stage, 'shell'), { recursive: true });
  }
  const builds = {};
  for (const [name, { action, input, id }] of Object.entries(plan.components)) {
    if (action !== 'build') continue;
    const base = { id, input, outer: 4 };
    const peer = { control: 1, session: 2 };
    if (name === 'pwa') {
      const dir = join(stage, 'versions', String(id));
      const files = [['index.html', `<main>${id}</main>`], ['assets/main.js', `console.log(${id});`]]
        .map(([path, data]) => { write(join(dir, path), data); return { path, ...summary(data) }; });
      const index = JSON.stringify({ schema: 1, build: id, files });
      write(join(dir, 'index.json'), index);
      builds.pwa = { ...base, ...peer, cache: 1, indexSha256: summary(index).sha256 };
    }
    if (name === 'host') builds.host = {
      ...base, ...peer, data: 1, payloads: packages(`core-${id}`),
    };
    if (name === 'relay') builds.relay = { ...base, imageSha256: summary(`relay-${id}`).sha256 };
  }
  const host = plan.components.host.id;
  const channel = plan.channel;
  const download = plan.wrapHost
    ? { host, channel, version: plan.version, sha: plan.sha, ...packages(`download-${host}-${channel}`) }
    : undefined;
  const binding = stable ? stableEvidence(root, options, plan, download, promoteGeneration) : previewEvidence(plan.sha);
  return { root, job, stage, options, plan, artifacts: { builds, download }, initialize: state === null, promoteGeneration,
    evidence: { authorized: true, githubAuthorized: true, ...binding, privateMarker: 'fixture-never-public' } };
}

function reserve(args) {
  const { plan, evidence, options, artifacts } = args;
  const reserved = reserveChannel(args);
  const download = artifacts.download ?? options.state.catalog.downloads.find(item =>
    item.host === plan.components.host.id && item.channel === plan.channel);
  evidence.github = { id: plan.generation, repo: evidence.gate.repo, sha: plan.sha, tag: `air-v${plan.version}`,
    prerelease: plan.channel === 'preview', download };
  return reserved;
}

function fake(root, hooks = {}) {
  const calls = [];
  const adapter = Object.fromEntries(METHODS.map(method => [method, async ctx => {
    calls.push(method);
    assert.equal(ctx.root, root);
    assert.equal(ctx.evidence.privateMarker, 'fixture-never-public');
    assert.ok(existsSync(join(root, '.channel-lock')));
    if (method === 'prepare' && ctx.initialize) {
      assert.equal(current(root), `generations/${ctx.plan.generation}`);
      write(join(root, 'web/assets/old.js'), '// RC.2');
      write(join(root, 'web/startup/dark-100x100.png'), 'RC.2');
    }
    await hooks[method]?.(ctx);
  }]));
  return { calls, adapter };
}

async function publish(root, changes, hooks) {
  const args = candidate(root, changes);
  reserve(args);
  const f = fake(root, hooks);
  const receipt = await publishChannel(args, f.adapter);
  return { args, receipt, calls: f.calls };
}

function checkSuccess(receipt) {
  assert.equal(receipt.status, 'success');
  assert.equal(receipt.cleanup, 'complete');
}

test('首次显式发布的顺序、证据隔离、回执与切换后读回', async t => {
  const root = fixture(t);
  assert.equal(readChannelState(root), null);
  assert.equal(channelReceipt(root, 1), null);
  const args = candidate(root);
  const other = fake(root);
  await assert.rejects(publishChannel({ ...args, initialize: false }, other.adapter), /首次发布须显式初始化/);
  assert.deepEqual(other.calls, []);
  assert.deepEqual(reserve(args), channelReceipt(root, 1));
  let accepted = false;
  args.onAccepted = () => {
    accepted = channelReceipt(root, 1).status === 'pending' && !readDistribution(root).pending;
    throw new Error('launcher disconnected');
  };
  const f = fake(root, {
    async preflight() {
      assert.ok(accepted);
      assert.equal(channelReceipt(root, 1).status, 'pending');
      assert.throws(() => abandonChannel(root, args.job), /发布锁/);
      assert.throws(() => reserveChannel(args), /发布锁/);
      assert.equal(existsSync(join(root, 'web/current')), false);
      assert.throws(() => readChannelState(root), /人工对账/);
      await assert.rejects(publishChannel(args, other.adapter), /发布锁/);
    },
    prepare() { assert.ok(existsSync(join(root, 'web/versions/1/index.html'))); },
    confirm() { assert.equal(channelReceipt(root, 1).activeGeneration, 1); },
    collect() { assert.equal(channelReceipt(root, 1).status, 'success'); },
  });
  const receipt = await publishChannel(args, f.adapter);
  checkSuccess(receipt);
  assert.deepEqual(f.calls, ['preflight', 'prepare', 'probe', 'confirm', 'collect']);
  assert.deepEqual(channelReceipt(root, 1), receipt);
  assert.equal(receipt.channel, 'preview');
  assert.equal(receipt.version, '1.0.0-rc.3');
  assert.equal(receipt.sha, sha);
  assert.deepEqual(readChannelState(root).highWater, { pwa: 1, relay: 1, host: 1 });
  assert.deepEqual(privateState(root).versionWater, { preview: '1.0.0-rc.3' });
  assert.ok(!Object.hasOwn(readChannelState(root), 'versionWater'));
  assert.equal(lstatSync(join(root, 'web/current/catalog.json')).mode & 0o777, 0o444);
  assert.equal(lstatSync(join(root, 'web/versions/1/assets/main.js')).mode & 0o777, 0o444);
  assert.deepEqual(receipt.github, args.evidence.github);
  assert.equal(receipt.job, args.job);
  for (const path of ['private/cores', 'private/wrappers', 'web/downloads']) assert.ok(!existsSync(join(root, path)));
  assert.deepEqual(privateState(root).owned, { pwa: [1], relay: [1], generations: [1] });
  await assert.rejects(publishChannel(args, other.adapter));
  assert.throws(() => abandonChannel(root, args.job));
  assert.deepEqual(other.calls, []);
  assert.equal(lstatSync(join(root, 'private/state.json')).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(root, 'web/current/catalog.json'), 'utf8').includes('fixture-never-public'));
  assert.ok(readFileSync(join(root, 'private/state.json'), 'utf8').includes('fixture-never-public'));
});

test('RC.3 弃发后首次初始化使用顺延的全套构建及代次，保留独立失败回执', async t => {
  const root = fixture(t);
  const first = candidate(root);
  reserveChannel(first);
  const abandoned = abandonChannel(root, first.job);
  const { receipt } = await publish(root);
  checkSuccess(receipt);
  assert.equal(receipt.version, '1.0.0-rc.4');
  assert.equal(current(root), 'generations/2');
  assert.deepEqual(readChannelState(root).highWater, { pwa: 2, relay: 2, host: 2 });
  assert.deepEqual(channelReceipt(root, 1), abandoned);
  assert.deepEqual(channelReceipt(root, 2), receipt);
});

test('拒绝过期候选；预检失败留下回执并消耗组件编号，指针不动', async t => {
  const root = fixture(t);
  const stale = candidate(root);
  checkSuccess((await publish(root)).receipt);
  await assert.rejects(publishChannel({ ...stale, initialize: false }, fake(root).adapter), /上代发布/);
  const failed = await publish(root, { force: 'pwa' }, { preflight() { throw new Error('no authorization'); } });
  assert.deepEqual(failed.calls, ['preflight']);
  assert.equal(failed.receipt.status, 'failed');
  assert.equal(failed.receipt.phase, 'preflight');
  assert.equal(channelReceipt(root, 2).status, 'failed');
  assert.equal(current(root), 'generations/1');
  assert.equal(readChannelState(root).highWater.pwa, 2);
  assert.deepEqual(readChannelState(root).versionWater, { preview: '1.0.0-rc.4' });
  assert.equal(readDistribution(root).floor.generation, 2);
  assert.equal(failed.receipt.github.tag, 'air-v1.0.0-rc.4');
  assert.equal(failed.receipt.github.download.version, '1.0.0-rc.3');
  const next = await publish(root, { force: 'pwa' });
  checkSuccess(next.receipt);
  assert.equal(next.receipt.version, '1.0.0-rc.5');
  assert.equal(next.receipt.generation, 3);
  assert.deepEqual(channelReceipt(root, 2), failed.receipt);
  assert.equal(next.args.plan.components.pwa.id, 3);
  assert.notEqual(next.receipt.attempt, failed.receipt.attempt);
  const attemptPath = join(root, 'private/receipts', `${failed.receipt.attempt}.json`);
  assert.equal(JSON.parse(readFileSync(attemptPath, 'utf8')).receipt.status, 'failed');
});

test('已有目录时两渠道互斥，弃发推进独立水位；历史晋升、复用附件及归档不串代', async t => {
  const root = fixture(t);
  const first = await publish(root);
  checkSuccess(first.receipt);
  const before = readChannelState(root);
  const stable = candidate(root, { channel: 'stable' });
  const preview = candidate(root, { force: 'host' });
  const pending = reserveChannel(preview);
  assert.throws(() => reserveChannel(stable));
  assert.throws(() => reserveChannel({ ...stable, resume: pending.job }));
  const failed = abandonChannel(root, pending.job);
  assert.deepEqual(readChannelState(root), before);
  assert.throws(() => reserveChannel(stable), /水位/);
  assert.equal(readDistribution(root).floor.highWater.host, 2);
  const promote = candidate(root, { channel: 'stable', promote: first.receipt.version });
  assert.throws(() => reserveChannel({ ...promote, promoteGeneration: 2 }));
  promote.promoteGeneration = 1;
  reserve(promote);
  const f = fake(root);
  const wrong = { ...promote.evidence, github: { ...promote.evidence.github, download: first.receipt.github.download } };
  await assert.rejects(publishChannel({ ...promote, evidence: wrong }, f.adapter), /GitHub/);
  assert.deepEqual(f.calls, []);
  checkSuccess(await publishChannel(promote, f.adapter));
  assert.deepEqual(channelReceipt(root, 2), failed);
  assert.equal(channelReceipt(root, 3).channel, 'stable');
  assert.equal(readChannelState(root).highWater.host, 2);
  const next = candidate(root, { force: 'pwa' });
  reserve(next);
  const reused = next.evidence.github.download;
  next.evidence.github.download = { ...reused, version: next.plan.version };
  await assert.rejects(publishChannel(next, f.adapter), /GitHub/);
  next.evidence.github.download = reused;
  checkSuccess(await publishChannel(next, f.adapter));
  assert.deepEqual(channelReceipt(root, 4).github.download, first.receipt.github.download);
  assert.deepEqual(channelReceipt(root, 2), failed);
});

test('不同代同 SHA 同输入仍锁定第 5 条原构建，晋升两次后查重不受当前源码或缺目标影响；滑出窗口不再可选', async t => {
  const root = fixture(t);
  const first = await publish(root);
  for (let i = 0; i < 4; i++) checkSuccess((await publish(root, { force: 'pwa' })).receipt);
  const facts = availablePreviews(root);
  assert.deepEqual(facts.rows.map(row => row.generation), [5, 4, 3, 2, 1]);
  assert.ok(listCandidates(facts, { repo: 'yefengr/pi-deck' }).every(row => row.status === '仅可 Preview' && !row.target));
  const input = { channel: 'stable', repo: 'yefengr/pi-air', sha, promoteGeneration: 1 };
  assert.throws(() => selectPromotion(input, deploymentInfo(root, 1), ''), /--target/);
  const config = { channel: 'stable', promote: first.receipt.version };
  const approved = candidate(root, config);
  const snapshot = readChannelState(root);
  assert.equal(approved.plan.components.pwa.id, 1);
  assert.equal(approved.plan.mode, 'promote');
  for (const tamper of [a => { delete a.promoteGeneration; }, a => { a.evidence.gate.promoteGeneration = 5; },
    a => { a.evidence.gate.target = '2.0.0'; }, a => { a.evidence.gate.source.builds.pwa.id = 5; },
    a => { a.evidence.gate.shellSha256 = 'a'.repeat(64); }, a => { a.evidence.proof = first.args.evidence.proof; },
    a => { delete a.evidence.smoke; }, a => { a.evidence.smoke.download.arm64.sha256 = '0'.repeat(64); },
    a => { a.plan.components.pwa.action = 'build'; }, a => { a.plan.components.pwa.id = 5; }]) {
    const bad = structuredClone(approved);
    tamper(bad);
    assert.throws(() => reserveChannel(bad));
    assert.equal(readDistribution(root).pending, undefined);
  }
  reserve(approved);
  await assert.rejects(inspectPromotion(root, 2, approved.job), /预约/);
  const bad = structuredClone(approved);
  delete bad.evidence.smoke;
  await assert.rejects(publishChannel(bad, fake(root).adapter), /冒烟/);
  const resumed = candidate(root, config);
  resumed.resume = approved.job;
  reserve(resumed);
  await assert.rejects(publishChannel(approved, fake(root).adapter), /接管/);
  checkSuccess(await publishChannel(resumed, fake(root).adapter));
  const second = await publish(root, { channel: 'stable', promote: facts.rows[3].version });
  checkSuccess(second.receipt);
  assert.equal(second.receipt.version, '1.0.1');
  assert.equal(second.args.evidence.gate.carrier.generation, 6);
  assert.equal(second.args.plan.wrapHost, false);
  assert.deepEqual(readChannelState(root).catalog.channels.preview, snapshot.catalog.channels.preview);
  assert.deepEqual(readChannelState(root).highWater, snapshot.highWater);
  const duplicate = { status: 'already-promoted', generation: 6, version: '1.0.0' };
  assert.deepEqual(selectPromotion(input, deploymentInfo(root, 1), '').promoted, duplicate);
  assert.deepEqual(availablePreviews(root).rows.at(-1).promoted, duplicate);
  const next = candidate(root, { force: 'pwa' });
  reserve(next);
  const pending = availablePreviews(root);
  assert.equal(pending.reserved.job, next.job);
  assert.equal(pending.reserved.channel, 'preview');
  const listed = listCandidates(pending, { repo: input.repo });
  assert.equal(listed[0].status, 'reserved');
  assert.deepEqual(listed.at(-1).promoted, duplicate);
  assert.equal(listCandidates(pending, { repo: 'yefengr/pi-deck' })[0].status, '仅可 Preview');
  checkSuccess(await publishChannel(next, fake(root).adapter));
  assert.throws(() => findPreview(root, 1), /窗口/);
  assert.equal(channelReceipt(root, 1).status, 'success');
  assert.equal(availablePreviews(root).rows.at(-1).generation, 2);
});

test('缺少或篡改归档 operation 时不凭成功摘要放行，也不能凭当前 Stable 重签首次安装证明', async t => {
  const root = fixture(t);
  const preview = await publish(root);
  const original = await publish(root, { channel: 'stable' });
  checkSuccess((await publish(root, { force: 'pwa' })).receipt);
  const next = candidate(root, { channel: 'stable' });
  const file = receipt => join(root, `private/receipts/${receipt.attempt}.json`);
  const path = file(original.receipt);
  const saved = JSON.parse(readFileSync(path));
  const missing = structuredClone(saved);
  delete missing.evidence.smoke;
  writeFileSync(path, JSON.stringify(missing));
  assert.throws(() => reserveChannel(next), /冒烟/);
  writeFileSync(path, JSON.stringify(saved));
  const incorrect = JSON.parse(readFileSync(file(preview.receipt)));
  incorrect.plan.components.pwa.id = 2;
  writeFileSync(file(preview.receipt), JSON.stringify(incorrect));
  assert.throws(() => findPreview(root, 1), /来源/);
  rmSync(file(preview.receipt));
  assert.equal(availablePreviews(root).rows.at(-1).status, 'unverified');
  assert.throws(() => findPreview(root, 1));
  assert.equal(channelReceipt(root, 1).status, 'success');
});

test('站点存在时分发记录缺失或倒退必须对账，不能按空站预留或重新初始化', async t => {
  const root = fixture(t);
  const path = join(root, '.channel-distribution/state.json');
  checkSuccess((await publish(root)).receipt);
  const stale = readFileSync(path);
  checkSuccess((await publish(root, { force: 'relay' })).receipt);
  const args = candidate(root, { force: 'pwa' });
  writeFileSync(path, stale);
  assert.throws(() => readDistribution(root), /对账/);
  assert.throws(() => reserveChannel(args), /对账/);
  rmSync(join(root, '.channel-distribution'), { recursive: true });
  assert.throws(() => readDistribution(root), /对账/);
  assert.throws(() => reserveChannel({ ...args, initialize: true }), /对账/);
  assert.equal(channelReceipt(root, 2).status, 'success');
});

test('首次固定脚本切换失败恢复旧原件原摘要，随后可以再次升级', async t => {
  const root = fixture(t);
  checkSuccess((await publish(root)).receipt);
  const { shellSha256, legacy } = legacyBaseline(root);
  const old = readChannelState(root);
  const originalShell = readFileSync(join(root, 'web/current/shell/index.html'), 'utf8');
  const failedSha = 'b'.repeat(40);
  const failed = await publish(root, { force: 'pwa', sha: failedSha }, {
    probe({ previousShell, candidateShell }) {
      assert.equal(current(root), 'generations/1');
      assert.equal(previousShell.shellSha256, shellSha256);
      assert.notEqual(candidateShell.shellSha256, shellSha256);
      assert.ok(!existsSync(join(root, 'web/current/shell', PUSH_SCRIPT)));
    },
    confirm({ candidateShell }) {
      assert.equal(current(root), 'generations/2');
      assert.equal(candidateShell.generation, 2);
      assert.ok(existsSync(join(root, 'web/current/shell', PUSH_SCRIPT)));
      throw new Error('web readback mismatched');
    },
    rollback({ restored, restoredShell }) {
      assert.equal(current(root), 'generations/3');
      assert.deepEqual(restored, { ...old.catalog, generation: 3 });
      assert.equal(restoredShell.generation, 3);
      assert.equal(restoredShell.shellSha256, shellSha256);
    },
  });
  assert.deepEqual(failed.calls, ['preflight', 'prepare', 'probe', 'confirm', 'rollback']);
  assert.equal(failed.receipt.status, 'rolled-back');
  assert.equal(failed.receipt.activeGeneration, 3);
  assert.equal(failed.receipt.version, '1.0.0-rc.4');
  assert.equal(failed.receipt.sha, failedSha);
  const recovery = { ...failed.receipt, generation: 3, attemptedGeneration: 2, version: '1.0.0-rc.3', sha };
  assert.deepEqual(channelReceipt(root, 2), failed.receipt);
  assert.deepEqual(channelReceipt(root, 3), recovery);
  assert.equal(readDistribution(root).floor.generation, 3);
  assert.deepEqual(readChannelState(root).catalog, { ...old.catalog, generation: 3 });
  assert.deepEqual(readChannelState(root).versionWater, { preview: '1.0.0-rc.4' });
  assert.deepEqual(privateState(root).versionWater, { preview: '1.0.0-rc.4' });
  assert.ok(!readFileSync(join(root, 'web/current/catalog.json'), 'utf8').includes('versionWater'));
  assert.equal(readFileSync(join(root, 'web/current/shell/index.html'), 'utf8'), originalShell);
  assert.ok(!existsSync(join(root, 'web/current/shell', PUSH_SCRIPT)));
  for (const [name, { bytes, sha256 }] of legacy) {
    const file = join(root, 'web/current/shell', name);
    assert.deepEqual(summary(readFileSync(file)), { bytes, sha256 });
    assert.equal(lstatSync(file).mode & 0o777, 0o444);
  }
  assert.ok(existsSync(join(root, 'web/versions/2/index.html')));
  const next = await publish(root, { force: 'pwa' }, {
    collect({ retired }) {
      assert.ok(retired.builds.pwa.includes(2));
      assert.ok(existsSync(join(root, 'web/versions/2/index.html')));
    },
  });
  checkSuccess(next.receipt);
  assert.equal(next.receipt.generation, 4);
  assert.equal(next.receipt.version, '1.0.0-rc.5');
  assert.equal(next.args.plan.components.pwa.id, 3);
  assert.ok(existsSync(join(root, 'web/current/shell', PUSH_SCRIPT)));
  assert.notEqual(privateState(root).active.shellSha256, shellSha256);
  assert.ok(!existsSync(join(root, 'web/versions/2')));
  assert.ok(!existsSync(join(root, 'web/generations/3')));
  assert.ok(!Object.hasOwn(readChannelState(root), 'versionWater'));
  assert.equal(channelReceipt(root, 1).status, 'success');
  assert.deepEqual(channelReceipt(root, 2), failed.receipt);
  assert.deepEqual(channelReceipt(root, 3), recovery);
});

test('旧壳按原件复用；发布来源不得升级、降级或篡改复用壳', async t => {
  const root = fixture(t);
  checkSuccess((await publish(root)).receipt);
  const { shellSha256 } = legacyBaseline(root);
  for (const force of ['host', 'relay']) {
    checkSuccess((await publish(root, { force })).receipt);
    assert.equal(privateState(root).active.shellSha256, shellSha256);
    assert.ok(!existsSync(join(root, 'web/current/shell', PUSH_SCRIPT)));
  }
  for (const tamper of [
    dir => write(join(dir, PUSH_SCRIPT), 'unauthorized push addition'),
    dir => { const path = join(dir, 'index.html'); chmodSync(path, 0o644); write(path, 'tampered'); },
  ]) {
    const args = candidate(root, { force: 'relay' });
    tamper(join(args.stage, 'shell'));
    reserve(args);
    const f = fake(root);
    const receipt = await publishChannel(args, f.adapter);
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.phase, 'files');
    assert.deepEqual(f.calls, ['preflight']);
    assert.equal(privateState(root).active.shellSha256, shellSha256);
  }
  checkSuccess((await publish(root, { force: 'pwa' })).receipt);
  const fresh = privateState(root).active;
  const downgrade = candidate(root, { force: 'relay' });
  rmSync(join(downgrade.stage, 'shell', PUSH_SCRIPT));
  reserve(downgrade);
  assert.equal((await publishChannel(downgrade, fake(root).adapter)).phase, 'files');
  assert.deepEqual(privateState(root).active, fresh);
  const installed = join(root, 'web/current/shell', PUSH_SCRIPT);
  chmodSync(installed, 0o600);
  assert.throws(() => readChannelState(root), /权限/);
  writeFileSync(installed, 'tampered installed worker');
  chmodSync(installed, 0o444);
  assert.throws(() => readChannelState(root), /人工对账/);
});

test('回退原件在候选可见后被篡改时，不确认损坏的恢复代', async t => {
  const root = fixture(t);
  checkSuccess((await publish(root)).receipt);
  const original = privateState(root).active;
  const { receipt } = await publish(root, { force: 'pwa' }, {
    confirm() {
      const source = join(root, 'web/generations/1/shell', PUSH_SCRIPT);
      chmodSync(source, 0o644);
      writeFileSync(source, 'tampered rollback source');
      chmodSync(source, 0o444);
      throw new Error('failed candidate');
    },
    rollback() { assert.fail('不得将损坏的恢复代用于验活'); },
  });
  assert.equal(receipt.status, 'unknown');
  assert.equal(current(root), 'generations/2');
  assert.deepEqual(privateState(root).active, original);
});

test('首个 Stable 曝光失败保留正式水位；恢复与归档回执不伪造 Stable 记录', async t => {
  const root = fixture(t);
  checkSuccess((await publish(root)).receipt);
  const failed = await publish(root, { channel: 'stable' }, { confirm() { throw new Error('stable readback failed'); } });
  assert.equal(failed.receipt.status, 'rolled-back');
  assert.equal(failed.receipt.version, '1.0.0');
  const recovery = { ...failed.receipt, generation: 3, attemptedGeneration: 2, version: null, sha: null };
  assert.deepEqual(channelReceipt(root, 3), recovery);
  assert.deepEqual(readChannelState(root).versionWater, { stable: '1.0.0' });
  assert.equal(planChannel({ state: readChannelState(root), sha, channel: 'stable', promote: '1.0.0-rc.3' }).version, '1.0.1');

  const preview = await publish(root, { force: 'pwa' });
  checkSuccess(preview.receipt);
  assert.equal(preview.receipt.version, '1.0.1-rc.1');
  assert.deepEqual(readChannelState(root).versionWater, { stable: '1.0.0' });
  assert.deepEqual(channelReceipt(root, 2), failed.receipt);
  assert.deepEqual(channelReceipt(root, 3), recovery);
  const stable = await publish(root, { channel: 'stable' });
  checkSuccess(stable.receipt);
  assert.equal(stable.receipt.version, '1.0.1');
  assert.ok(!Object.hasOwn(readChannelState(root), 'versionWater'));
});

test('首次 prepare 失败恢复前序，且禁止假装空站二次初始化', async t => {
  const root = fixture(t);
  const args = candidate(root);
  reserve(args);
  const f = fake(root, {
    prepare() { throw new Error('failed to activate temporary service'); },
    rollback({ restored, previous }) { assert.equal(restored, null); assert.equal(previous, null); },
  });
  const receipt = await publishChannel(args, f.adapter);
  assert.equal(receipt.status, 'failed');
  assert.deepEqual(f.calls, ['preflight', 'prepare', 'rollback']);
  assert.deepEqual(channelReceipt(root, 1), receipt);
  assert.deepEqual(privateState(root).versionWater, { preview: '1.0.0-rc.3' });
  assert.throws(() => readChannelState(root), /人工对账/);
  await assert.rejects(publishChannel(args, f.adapter), /人工对账/);
});

test('适配器回退结果不明时不允许继续；不输出底层敏感错误', async t => {
  const root = fixture(t);
  checkSuccess((await publish(root)).receipt);
  const next = await publish(root, { force: 'relay' }, {
    probe() { throw new Error('/private/example credential'); },
    rollback() { throw new Error('Docker connection lost'); },
  });
  assert.equal(next.receipt.status, 'unknown');
  assert.equal(channelReceipt(root, 2).status, 'unknown');
  assert.doesNotMatch(JSON.stringify(next.receipt), /credential|\/private/);
  assert.equal(current(root), 'generations/1');
  assert.throws(() => readChannelState(root), /人工对账/);
});

test('损坏摘要、越界和链接不能进入 prepare；保留文件也按摘要重新检查', async t => {
  const root = fixture(t);
  checkSuccess((await publish(root)).receipt);
  for (const tamper of [
    args => write(join(args.stage, 'shell/extra.html'), 'extra'),
    args => rmSync(join(args.stage, 'shell', PUSH_SCRIPT)),
    args => write(join(args.stage, 'shell', PUSH_SCRIPT), ''),
    args => { const path = join(args.stage, 'shell/sw.js'); rmSync(path); symlinkSync('/dev/null', path); },
    args => {
      const path = join(args.stage, 'shell/sw.js'); rmSync(path); linkSync(join(args.stage, 'shell/index.html'), path);
    },
    args => write(join(args.stage, `versions/${args.plan.components.pwa.id}/assets/main.js`), 'same digest?'),
    args => {
      const id = args.plan.components.pwa.id;
      const dir = join(args.stage, 'versions');
      const outside = mkdtempSync(join(root, 'outside-'));
      write(join(outside, `${id}/index.html`), 'not authorized');
      rmSync(dir, { recursive: true });
      symlinkSync(outside, dir);
    },
  ]) {
    const args = candidate(root, { force: 'pwa' });
    reserve(args);
    tamper(args);
    const f = fake(root);
    const receipt = await publishChannel(args, f.adapter);
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.phase, 'files');
    assert.deepEqual(f.calls, ['preflight']);
    assert.equal(current(root), 'generations/1');
  }
  const asset = join(root, 'web/versions/1/assets/main.js');
  chmodSync(asset, 0o600);
  writeFileSync(asset, 'pwa fixture mutated');
  chmodSync(asset, 0o444);
  const failed = await publish(root, { force: 'relay' });
  assert.equal(failed.receipt.status, 'failed');
  assert.deepEqual(failed.calls, ['preflight']);
});

test('首个 Stable 在切换前失败，已公开的附件和产品号仍然保留在失败回执中', async t => {
  const root = fixture(t);
  checkSuccess((await publish(root)).receipt);
  const stable = { channel: 'stable' };
  const first = await publish(root, stable, {
    probe() { throw new Error('candidate unavailable'); },
    rollback({ restored }) { assert.equal(restored, null); },
  });
  assert.equal(current(root), 'generations/1');
  assert.equal(first.receipt.status, 'failed');
  assert.deepEqual(first.calls, ['preflight', 'prepare', 'probe', 'rollback']);
  assert.equal(first.receipt.github.download.version, '1.0.0');
  assert.equal(readChannelState(root).catalog.downloads.length, 1);
  const next = await publish(root, stable);
  checkSuccess(next.receipt);
  assert.equal(next.receipt.version, '1.0.1');
  assert.equal(next.receipt.github.download.version, '1.0.1');
  assert.deepEqual(channelReceipt(root, 2), first.receipt);
});

test('回收按两个渠道共同引用，先调用适配器，失败不破坏已确认发布', async t => {
  const root = fixture(t);
  checkSuccess((await publish(root)).receipt);
  checkSuccess((await publish(root, { channel: 'stable' })).receipt);
  for (let i = 2; i <= 6; i++) checkSuccess((await publish(root, { force: 'pwa' })).receipt);
  const preview = join(root, 'web/versions/2');
  const stable = join(root, 'web/versions/1');
  let inspected;
  const pending = await publish(root, { force: 'pwa' }, {
    collect({ retired }) { inspected = retired; throw new Error('route removal failed'); },
  });
  assert.deepEqual(inspected, { builds: { pwa: [2], relay: [] } });
  assert.equal(pending.receipt.status, 'success');
  assert.equal(pending.receipt.cleanup, 'pending');
  assert.ok(existsSync(preview));
  const next = await publish(root, { force: 'relay' }, {
    collect({ retired }) { assert.deepEqual(retired.builds.pwa, [2, 3]); },
  });
  checkSuccess(next.receipt);
  assert.ok(!existsSync(preview));
  assert.ok(existsSync(stable));
  assert.equal(next.receipt.github.download.version, '1.0.0-rc.3');
  assert.ok(existsSync(join(root, 'web/assets/old.js')));
  assert.equal(readChannelState(root).catalog.channels.preview.length, 5);
});

test('确认时进程中断留下指针、回执和锁；不自动夺锁或把可见当作确认成功', async t => {
  const root = fixture(t);
  checkSuccess((await publish(root)).receipt);
  const args = candidate(root, { force: 'relay' });
  reserve(args);
  const module = new URL('../lib/channel-transaction.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { publishChannel } from ${JSON.stringify(module)};
    const noop = async () => {};
    await publishChannel(JSON.parse(process.argv[1]), {
      preflight: noop, prepare: noop, probe: noop, confirm: async () => process.exit(17), rollback: noop, collect: noop,
    });
  `, JSON.stringify(args)], { encoding: 'utf8', env: { HOME: root }, timeout: 10_000 });
  assert.equal(child.status, 17, child.stderr);
  assert.equal(current(root), 'generations/2');
  assert.deepEqual(privateState(root).versionWater, { preview: '1.0.0-rc.4' });
  assert.throws(() => readChannelState(root), /人工对账/);
  const receipt = channelReceipt(root, 2);
  assert.equal(receipt.status, 'unknown');
  assert.equal(receipt.phase, 'confirm');
  assert.equal(receipt.activeGeneration, 2);
  await assert.rejects(publishChannel(args, fake(root).adapter), /发布锁/);
  const pointer = join(root, 'web/current');
  rmSync(pointer);
  symlinkSync('generations/02', pointer);
  assert.equal(channelReceipt(root, 2).status, 'unknown');
  assert.throws(() => readChannelState(root), /人工对账/);
});
