import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assembleChannel, catalogDigest, nextVersion, planChannel, verifyChannelSource } from '../lib/channel-plan.mjs';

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

function promotion(state, row = state.catalog.channels.preview[0]) {
  return { state, sha: row.sha, channel: 'stable', promote: row.version };
}

test('Preview 在 RC.2 后从 rc.3 开始；正式发布后取下一补丁，从 1 起号', () => {
  assert.equal(nextVersion({ channel: 'preview' }), '1.0.0-rc.3');
  assert.equal(nextVersion({ channel: 'preview', preview: '1.0.0-rc.9' }), '1.0.0-rc.10');
  assert.equal(nextVersion({ channel: 'preview', stable: '1.0.0' }), '1.0.1-rc.1');
  assert.equal(nextVersion({ channel: 'preview', stable: '1.2.1', bump: 'minor' }), '1.3.0-rc.1');
  assert.throws(() => nextVersion({ channel: 'preview', promote: '1.0.0-rc.4' }));
  assert.throws(() => nextVersion({ channel: 'preview', preview: '1.0.0-rc.9007199254740991' }));
});

test('Stable 必须指定 RC，优先取原号，有冲突才取正式水位下一补丁', () => {
  const options = { channel: 'stable', promote: '1.0.0-rc.4' };
  assert.equal(nextVersion(options), '1.0.0');
  assert.equal(nextVersion({ ...options, preview: '2.0.0-rc.9' }), '1.0.0');
  assert.equal(nextVersion({ ...options, stable: '1.0.0' }), '1.0.1');
  assert.equal(nextVersion({ ...options, stable: '1.0.10', promote: '1.0.9-rc.1' }), '1.0.11');
  assert.equal(nextVersion({ ...options, stable: '1.0.9', promote: '1.0.10-rc.1' }), '1.0.10');
  assert.equal(nextVersion({ ...options, stable: '1.0.2', promote: '1.1.0-rc.1' }), '1.1.0');
  for (const extra of [{ promote: undefined }, { promote: '1.0.0' }, { bump: 'minor' }, { force: 'pwa' }, { stable: '1.0.0-rc.1' }]) {
    assert.throws(() => nextVersion({ ...options, ...extra }));
  }
  assert.throws(() => nextVersion({ channel: 'stable' }), /只能从指定预发版本/u);
  assert.throws(() => nextVersion({ ...options, stable: `1.0.${Number.MAX_SAFE_INTEGER}` }), /已超出范围/u);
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

test('从 rc.3 精确晋升：即使 rc.4 的构建输入相同也不替换 ID 或更改 Preview', () => {
  const s3 = publish(initial);
  const s4 = publish({ ...initial, state: s3, sha: 'b'.repeat(40), force: 'pwa' });
  const chosen = s3.catalog.channels.preview[0];
  const options = promotion(s4, chosen);
  const plan = planChannel(options);
  assert.equal(plan.mode, 'promote');
  assert.equal(plan.wrapHost, true);
  assert.deepEqual(plan.components, {
    pwa: { action: 'reuse', id: 1, input: inputs.pwa },
    relay: { action: 'reuse', id: 1, input: inputs.relay },
    host: { action: 'reuse', id: 1, input: inputs.host },
  });
  assert.deepEqual(artifacts(plan).builds, {});
  const revisedCatalog = structuredClone(s4.catalog);
  revisedCatalog.builds.pwa[0].indexSha256 = digest(42);
  const revisedState = { ...s4, catalog: revisedCatalog, digest: catalogDigest(revisedCatalog) };
  assert.throws(() => assembleChannel(promotion(revisedState, chosen), plan, artifacts(plan)), /基线或候选已变化/u);
  const stable = publish(options);
  assert.deepEqual(stable.catalog.channels.stable[0], { ...chosen, version: '1.0.0' });
  assert.deepEqual(stable.catalog.channels.preview, s4.catalog.channels.preview);
  assert.deepEqual(stable.catalog.builds, s4.catalog.builds);
  assert.deepEqual(stable.catalog.downloads, [...s4.catalog.downloads, { host: 1, channel: 'stable', version: '1.0.0', sha, ...arch }]);
  assert.deepEqual(stable.highWater, s4.highWater);
  assert.equal(planChannel(promotion(stable, chosen)).changed, false);
  assert.throws(() => planChannel({ ...options, sha: 'b'.repeat(40) }), /窗口内找不到匹配/u);

  const follow = promotion(stable);
  const next = planChannel(follow);
  assert.equal(next.version, '1.0.1');
  assert.equal(next.wrapHost, false);
  assert.deepEqual(Object.values(next.components).map(c => [c.action, c.id]), [['reuse', 2], ['keep', 1], ['keep', 1]]);
  const carried = publish(follow);
  assert.deepEqual(carried.catalog.downloads, stable.catalog.downloads);
  assert.deepEqual(carried.highWater, stable.highWater);
  assert.throws(() => assembleChannel(follow, next, { download: stable.catalog.downloads.at(-1) }), /不可覆盖渠道安装包/u);
  assert.throws(() => assembleChannel(follow, next, { builds: { pwa: stable.catalog.builds.pwa[1] } }), /不可覆盖已有构建/u);
  assert.throws(() => assembleChannel(follow, { ...next, version: '1.0.2' }), /须重新规划/u);
  assert.throws(() => assembleChannel(follow, { ...next, mode: 'standard' }), /须重新规划/u);
});

test('Stable 只能凭本窗口进行规划和组装，不接受输入、强制构建、升版或历史记录', () => {
  const state = publish(initial);
  const options = promotion(state);
  const plan = planChannel(options);
  for (const override of [
    { state: null }, { promote: undefined }, { promote: '1.0.0' }, { inputs }, { force: 'pwa' },
    { bump: 'minor' }, { bootstrap: true }, { sourceRecord: state.catalog.channels.preview[0] },
  ]) {
    assert.throws(() => planChannel({ ...options, ...override }));
    assert.throws(() => assembleChannel({ ...options, ...override }, plan, artifacts(plan)));
  }
  assert.throws(() => planChannel({ state, channel: 'stable', sha }), /只接受当前 Preview 来源/u);
  assert.throws(() => planChannel({ ...initial, state, promote: options.promote }), /Preview 不接受晋升来源/u);
});

test('规划取各渠道记录和已曝光产品的数值最大值，后续 Preview 仍按两渠道起号', () => {
  const preview = publish(initial);
  const options = { ...initial, force: 'pwa' };
  let state = { ...preview, versionWater: { preview: '1.0.0-rc.2' } };
  assert.equal(planChannel({ ...options, state }).version, '1.0.0-rc.4');
  state = { ...preview, versionWater: { preview: '1.0.0-rc.10' } };
  assert.equal(planChannel({ ...options, state }).version, '1.0.0-rc.11');
  assert.equal(planChannel(promotion({ ...preview, versionWater: { preview: '1.2.0-rc.1' } })).version, '1.0.0');
  state = { ...state, versionWater: { ...state.versionWater, stable: '1.0.0' } };
  assert.equal(planChannel({ ...options, state }).version, '1.0.1-rc.1');
  assert.equal(planChannel(promotion(state)).version, '1.0.1');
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

test('站点与分发记录逐项取最大；空发不占号，晋升跳过已结算正式号', () => {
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
  const stableFloor = { ...floor, versionWater: { ...floor.versionWater, stable: '1.0.9' } };
  assert.equal(planChannel({ ...changed, floor: stableFloor }).version, '1.0.10-rc.1');
  const exposed = { ...state, versionWater: { ...state.versionWater, stable: '1.0.10' } };
  const promote = { ...promotion(exposed), floor: stableFloor };
  const planStable = planChannel(promote);
  assert.equal(planStable.version, '1.0.11');
  assert.equal(planStable.generation, 6);
  assert.deepEqual(assembleChannel(promote, planStable, artifacts(planStable)).highWater, planStable.highWater);
  assert.throws(() => assembleChannel({ ...promote, floor: { ...stableFloor, versionWater: { ...stableFloor.versionWater, stable: '1.0.11' } } },
    planStable, artifacts(planStable)), /基线或候选已变化/u);
  const noChange = publish(promote);
  const exhausted = { ...noChange, versionWater: { stable: `1.0.${Number.MAX_SAFE_INTEGER}` } };
  assert.deepEqual(planChannel(promotion(exhausted)), { changed: false, channel: 'stable', sha, baseDigest: noChange.digest });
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
  let state = first;
  for (let i = 2; i <= 5; i++) {
    state = publish({ ...initial, state, inputs: { ...inputs, host: digest(10 + i) } });
  }
  const oldest = state.catalog.channels.preview[4];
  assert.deepEqual(oldest, first.catalog.channels.preview[0]);
  const selected = promotion(state, oldest);
  assert.equal(planChannel(selected).components.host.id, 1);
  state = publish(selected);
  state = publish({ ...initial, state, inputs: { ...inputs, host: digest(16) } });
  assert.equal(state.catalog.channels.preview.length, 5);
  assert.throws(() => planChannel(promotion(state, oldest)), /窗口内找不到匹配/u);
  assert.throws(() => planChannel({ ...promotion(state, oldest), sourceRecord: oldest }), /只接受当前 Preview 来源/u);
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

test('Preview 保留本渠道相同输入的现用构建，即使目录另有更高 ID', () => {
  const first = publish(initial);
  const state = publish(promotion(publish({ ...initial, state: first, force: 'relay' })));
  // 已有目录可以包含两套相同输入。用不同渠道的指向构造这种基线，不走新的正式直发。
  state.catalog.channels.preview[0].relay = 1;
  state.digest = catalogDigest(state.catalog);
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
