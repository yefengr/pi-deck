import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assembleChannel, nextVersion, planChannel, verifyChannelSource } from '../lib/channel-plan.mjs';

const sha = 'a'.repeat(40);
const digest = n => n.toString(16).padStart(64, '0');
const inputs = { pwa: digest(1), relay: digest(2), host: digest(3) };
const initial = { state: null, sha, inputs };
const asset = { sha256: digest(10), bytes: 100 };
const arch = { arm64: asset, x64: { ...asset, sha256: digest(11) } };
const peer = { control: 1, session: 2 };

function artifacts(plan) {
  const builds = {};
  for (const [name, { action, input, id }] of Object.entries(plan.components)) {
    if (action !== 'build') continue;
    const base = { id, input, outer: 4 };
    if (name === 'pwa') builds.pwa = { ...base, ...peer, cache: 1, indexSha256: digest(id + 100) };
    if (name === 'relay') builds.relay = { ...base, imageSha256: digest(id + 200) };
    if (name === 'host') builds.host = { ...base, ...peer, data: 1, payloads: arch };
  }
  const download = plan.wrapHost ? {
    host: plan.components.host.id, channel: plan.channel, version: plan.version, sha: plan.sha, ...arch,
  } : undefined;
  return { builds, download };
}

function publish(options) {
  const plan = planChannel(options);
  return assembleChannel(options, plan, artifacts(plan));
}

test('RC.2 之后从 rc.3 开始；正式发布后默认下一补丁，从 1 起号', () => {
  assert.equal(nextVersion({ channel: 'preview' }), '1.0.0-rc.3');
  assert.equal(nextVersion({ channel: 'preview', preview: '1.0.0-rc.9' }), '1.0.0-rc.10');
  assert.equal(nextVersion({ channel: 'stable' }), '1.0.0');
  assert.equal(nextVersion({ channel: 'stable', stable: '1.0.0' }), '1.0.1');
  assert.equal(nextVersion({ channel: 'preview', stable: '1.0.0' }), '1.0.1-rc.1');
  assert.equal(nextVersion({ channel: 'preview', stable: '1.2.1', bump: 'minor' }), '1.3.0-rc.1');
  assert.equal(nextVersion({ channel: 'stable', stable: '1.2.1', bump: 'major' }), '2.0.0');
  assert.throws(() => nextVersion({ channel: 'stable', stable: '1.0.0', promote: '1.0.0-rc.4' }));
  assert.throws(() => nextVersion({ channel: 'preview', promote: '1.0.0-rc.4' }));
  assert.throws(() => nextVersion({ channel: 'preview', preview: '1.0.0-rc.9007199254740991' }));
});

test('第一次发布、空发、只变 PWA 和明确重建，不改动基线', () => {
  const state = publish(initial);
  const before = structuredClone(state);
  assert.deepEqual(state.catalog.channels.preview, [{ version: '1.0.0-rc.3', sha, pwa: 1, relay: 1, host: 1 }]);
  const unchanged = planChannel({ ...initial, state, sha: 'b'.repeat(40) });
  assert.equal(unchanged.changed, false);
  assert.ok(!('version' in unchanged));
  assert.throws(() => assembleChannel({ ...initial, state }, unchanged));
  const options = { ...initial, state, sha: 'b'.repeat(40), inputs: { ...inputs, pwa: digest(4) } };
  const plan = planChannel(options);
  assert.equal(plan.mode, 'fast');
  assert.equal(plan.wrapHost, false);
  assert.deepEqual(Object.values(plan.components).map(c => c.action), ['build', 'keep', 'keep']);
  const reused = publish(options);
  assert.equal(reused.catalog.channels.preview[0].sha, options.sha);
  assert.deepEqual(reused.catalog.downloads, state.catalog.downloads);
  assert.equal(reused.catalog.downloads[0].version, '1.0.0-rc.3');
  assert.equal(reused.catalog.downloads[0].sha, sha);
  const forced = publish({ ...options, force: 'host' });
  assert.deepEqual(forced.highWater, { pwa: 2, relay: 1, host: 2 });
  assert.equal(forced.catalog.downloads.length, 2);
  assert.deepEqual(before, state);
});

test('从 rc.3 晋升不覆盖 rc.4；首次正式仅需新增渠道封装；重复晋升拒绝', () => {
  const s3 = publish(initial);
  const s4 = publish({ ...initial, state: s3, sha: 'b'.repeat(40), inputs: { ...inputs, pwa: digest(4) } });
  const options = { ...initial, state: s4, channel: 'stable', promote: '1.0.0-rc.3' };
  const plan = planChannel(options);
  assert.equal(plan.mode, 'standard');
  assert.equal(plan.wrapHost, true);
  assert.deepEqual(artifacts(plan).builds, {});
  const stable = publish(options);
  assert.deepEqual(stable.catalog.channels.stable[0], { version: '1.0.0', sha, pwa: 1, relay: 1, host: 1 });
  assert.deepEqual(stable.catalog.channels.preview, s4.catalog.channels.preview);
  assert.deepEqual(stable.catalog.downloads, [...s4.catalog.downloads, { host: 1, channel: 'stable', version: '1.0.0', sha, ...arch }]);
  assert.deepEqual(stable.highWater, s4.highWater);
  assert.throws(() => planChannel({ ...options, state: stable }));
  assert.throws(() => planChannel({ ...options, sha: 'b'.repeat(40) }));
  assert.equal(planChannel({ ...initial, state: stable, channel: 'stable' }).changed, false);
});

test('规划取各渠道记录和已曝光产品的数值最大值，并拒绝晋升到已曝光正式版', () => {
  const preview = publish(initial);
  const options = { ...initial, force: 'pwa' };
  let state = { ...preview, versionWater: { preview: '1.0.0-rc.2' } };
  assert.equal(planChannel({ ...options, state }).version, '1.0.0-rc.4');
  state = { ...preview, versionWater: { preview: '1.0.0-rc.10' } };
  assert.equal(planChannel({ ...options, state }).version, '1.0.0-rc.11');
  assert.equal(planChannel({ ...options, channel: 'stable', state: { ...preview, versionWater: { preview: '1.2.0-rc.1' } } }).version,
    '1.2.0');
  state = { ...state, versionWater: { ...state.versionWater, stable: '1.0.0' } };
  assert.equal(planChannel({ ...options, state }).version, '1.0.1-rc.1');
  assert.equal(planChannel({ ...options, state, channel: 'stable' }).version, '1.0.1');
  assert.throws(() => planChannel({ ...options, state, channel: 'stable', promote: '1.0.0-rc.3' }), /不能重用或倒退正式版本号/);
  for (const versionWater of [null, { preview: '1.0.0' }, { stable: '1.0.0-rc.3' }, { stable: '1.0.0\n' }, { other: '1.0.0' }]) {
    assert.throws(() => planChannel({ ...options, state: { ...preview, versionWater } }), /产品版本水位无效/);
  }
});

test('空站放弃后仍重建全部组件，跳过已结算代次、版本和构建号', () => {
  const floor = { generation: 1, highWater: { pwa: 1, relay: 2, host: 3 }, versionWater: { preview: '1.0.0-rc.3' } };
  const options = { ...initial, floor };
  const plan = planChannel(options);
  assert.equal(plan.baseDigest, null);
  assert.equal(plan.generation, 2);
  assert.equal(plan.version, '1.0.0-rc.4');
  assert.deepEqual(Object.values(plan.components).map(({ action, id }) => [action, id]), [['build', 2], ['build', 3], ['build', 4]]);
  const result = assembleChannel(options, plan, artifacts(plan));
  assert.deepEqual(result.highWater, { pwa: 2, relay: 3, host: 4 });
  assert.deepEqual(floor.highWater, { pwa: 1, relay: 2, host: 3 });
  assert.throws(() => assembleChannel(initial, plan, artifacts(plan)), /基线或候选已变化/u);
});

test('站点与分发记录逐项取最大；空发不占号，已结算的正式版本不可再次晋升', () => {
  const state = { ...publish(initial), highWater: { pwa: 9, relay: 2, host: 4 }, versionWater: { preview: '1.0.0-rc.9' } };
  const floor = { generation: 5, highWater: { pwa: 8, relay: 7, host: 3 }, versionWater: { preview: '1.0.0-rc.10' } };
  const options = { ...initial, state, floor };
  assert.deepEqual(planChannel(options), { changed: false, channel: 'preview', sha, baseDigest: state.digest });
  const changed = { ...options, force: 'pwa' };
  const plan = planChannel(changed);
  assert.equal(plan.version, '1.0.0-rc.11');
  assert.equal(plan.generation, 6);
  assert.deepEqual(plan.highWater, { pwa: 9, relay: 7, host: 4 });
  const updated = assembleChannel(changed, plan, artifacts(plan));
  assert.deepEqual(updated.highWater, { pwa: 10, relay: 7, host: 4 });
  const next = planChannel({ ...changed, state: updated });
  assert.equal(next.generation, 7);
  assert.equal(next.version, '1.0.0-rc.12');
  const stableFloor = { ...floor, versionWater: { ...floor.versionWater, stable: '1.0.0' } };
  assert.equal(planChannel({ ...changed, floor: stableFloor }).version, '1.0.1-rc.1');
  assert.throws(() => planChannel({ ...options, floor: stableFloor, channel: 'stable', promote: '1.0.0-rc.3' }), /不能重用或倒退正式版本号/u);
});

test('明确拒绝无效分发水位，即使无变化或有可用站点', () => {
  const state = publish(initial);
  const good = { generation: 1, highWater: { pwa: 1, relay: 1, host: 1 }, versionWater: { preview: '1.0.0-rc.3' } };
  for (const floor of [
    null, [], {}, { ...good, extra: true }, { ...good, generation: 0 }, { ...good, highWater: { pwa: 1, relay: 1 } },
    { ...good, highWater: { ...good.highWater, host: Number.MAX_SAFE_INTEGER + 1 } },
    { ...good, versionWater: { stable: '1.0.0' } }, { ...good, versionWater: { preview: '1.0.0', stable: '1.0.0' } },
    { ...good, versionWater: { ...good.versionWater, stable: undefined } },
    { ...good, versionWater: { ...good.versionWater, other: '1.0.0' } },
  ]) assert.throws(() => planChannel({ ...initial, state, floor }), /分发结算水位无效/u);
});

test('只按渠道最近五条的联合引用回收，包装独立，水位不因复用旧号回退', () => {
  const first = publish(initial);
  let state = publish({ ...initial, state: first, channel: 'stable' });
  for (let i = 2; i <= 6; i++) {
    state = publish({ ...initial, state, inputs: { ...inputs, host: digest(10 + i) } });
  }
  assert.equal(state.catalog.channels.preview.length, 5);
  assert.equal(state.catalog.builds.host.length, 6);
  assert.equal(state.catalog.downloads.some(item => item.channel === 'preview' && item.host === 1), false);
  assert.deepEqual(state.retired, { builds: { pwa: [], relay: [], host: [] } });
  const back = publish({ ...initial, state });
  assert.equal(back.catalog.channels.preview[0].host, 1);
  assert.equal(back.catalog.downloads.find(item => item.channel === 'preview' && item.host === 1).version, back.catalog.channels.preview[0].version);
  assert.deepEqual(back.retired.builds.host, [2]);
  assert.equal(back.highWater.host, 6);
  assert.equal(publish({ ...initial, state: back, force: 'host' }).highWater.host, 7);
});

test('不因其他渠道强制重建相同输入触发新版本；允许保留高于已发布的水位', () => {
  let state = publish(initial);
  state = publish({ ...initial, state, channel: 'stable', force: 'relay' });
  assert.equal(planChannel({ ...initial, state }).changed, false);
  state.highWater.relay = 10;
  assert.equal(planChannel({ ...initial, state, force: 'relay' }).components.relay.id, 11);
});

test('错来源、错误基线、被改动候选、覆盖已有、配套不符的产物均不能进入目录', () => {
  const state = publish(initial);
  const options = { ...initial, state, force: 'relay' };
  const plan = planChannel(options);
  const bad = () => artifacts(plan);
  assert.throws(() => planChannel({ ...options, state: undefined }));
  assert.throws(() => planChannel({ ...options, state: { ...state, digest: digest(42) } }));
  assert.throws(() => planChannel({ ...options, state: { ...state, highWater: { ...state.highWater, pwa: 0 } } }));
  assert.throws(() => planChannel({ ...options, channel: 'other' }));
  assert.throws(() => planChannel({ ...options, sha: 'HEAD' }));
  assert.throws(() => assembleChannel({ ...options, state: publish(options) }, plan, bad()));
  assert.throws(() => assembleChannel(options, { ...plan, generation: 42 }, bad()));
  for (const key of ['id', 'input', 'outer']) {
    const proof = bad();
    proof.builds.relay[key] = key === 'input' ? digest(1337) : 42;
    assert.throws(() => assembleChannel(options, plan, proof));
  }
  assert.throws(() => assembleChannel(options, plan, { builds: { ...bad().builds, host: state.catalog.builds.host[0] } }));
  assert.throws(() => assembleChannel(options, plan, { ...bad(), download: state.catalog.downloads[0] }));
  const first = planChannel(initial);
  const proof = artifacts(first);
  assert.throws(() => assembleChannel(initial, first, { ...proof, download: undefined }));
  for (const override of [{ version: '1.0.0-rc.2' }, { sha: 'b'.repeat(40) }, { channel: 'stable' }]) {
    assert.throws(() => assembleChannel(initial, first, { ...proof, download: { ...proof.download, ...override } }), /缺少匹配/u);
  }
});

test('历史候选必须已在主干且不早于目标渠道上一次来源，也不能传树或标签代替 commit', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'air-channel-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: {
    HOME: cwd, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  } }).trim();
  git('init', '-q', '-b', 'main');
  const tree = git('mktree');
  const base = git('commit-tree', tree, '-m', 'base');
  const candidate = git('commit-tree', tree, '-p', base, '-m', 'candidate');
  const main = git('commit-tree', tree, '-p', candidate, '-m', 'main');
  const other = git('commit-tree', tree, '-p', base, '-m', 'other');
  verifyChannelSource({ cwd, sha: candidate, main, previous: base });
  for (const invalid of [base, other, tree, 'HEAD', '0'.repeat(40)]) {
    assert.throws(() => verifyChannelSource({ cwd, sha: invalid, main, previous: candidate }));
  }
});
