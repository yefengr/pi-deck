import assert from 'node:assert/strict';
import { previewEvidence } from './channel-evidence-fixture.mjs';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { planChannel } from '../lib/channel-plan.mjs';
import { checkStage } from '../lib/channel-transaction-files.mjs';
import {
  abandonChannel, channelReceipt, publishChannel, readChannelState, readDistribution, reserveChannel,
} from '../lib/channel-transaction.mjs';

const sha = 'a'.repeat(40);
const hash = value => createHash('sha256').update(value).digest('hex');
const inputs = { pwa: hash('pwa'), relay: hash('relay'), host: hash('host') };
const artifact = value => ({ sha256: hash(value), bytes: value.length });
const pair = slug => ({ arm64: artifact(`${slug}-arm64`), x64: artifact(`${slug}-x64`) });
const jobId = () => `job-${randomUUID()}`;
const dist = root => join(root, '.channel-distribution');
const record = root => join(dist(root), 'state.json');

function fixture(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'air-channel-reservation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function candidate(root, resume, changes) {
  const job = jobId();
  const stage = join(root, job, 'stage');
  mkdirSync(stage, { recursive: true, mode: 0o700 });
  const options = { state: null, floor: readDistribution(root).floor, inputs, sha, ...changes };
  const plan = planChannel(options);
  const build = name => ({ id: plan.components[name].id, input: plan.components[name].input, outer: 4 });
  const peer = { control: 1, session: 2 };
  const builds = {
    pwa: { ...build('pwa'), ...peer, cache: 1, indexSha256: hash('index') },
    relay: { ...build('relay'), imageSha256: hash('image') },
    host: { ...build('host'), ...peer, data: 1, payloads: pair('payloads') },
  };
  const download = { host: builds.host.id, channel: plan.channel, sha: plan.sha, version: plan.version, ...pair('download') };
  const evidence = { authorized: true, githubAuthorized: true, ...previewEvidence(plan.sha), siteImage: hash('site') };
  return { root, stage, job, resume, options, plan, artifacts: { builds, download }, evidence, initialize: true };
}

function activated(args, changes) {
  const { evidence, plan, artifacts } = args;
  const github = { repo: evidence.gate.repo, tag: `air-v${plan.version}`, sha: plan.sha, id: 7, prerelease: true,
    download: artifacts.download, ...changes };
  return { ...args, evidence: { ...evidence, github } };
}

function rejectSite() {
  const calls = [];
  const adapter = Object.fromEntries(['preflight', 'prepare', 'probe', 'confirm', 'rollback', 'collect'].map(name =>
    [name, () => { calls.push(name); throw new Error('site unavailable'); }]));
  return { adapter, calls };
}

test('空站预约不建站点，弃发原子占号；重复弃发、接管、续办被拒，归档仍按原代次查询', async t => {
  const root = fixture(t);
  const args = candidate(root);
  const other = candidate(root);
  const { adapter, calls } = rejectSite();
  assert.deepEqual(readDistribution(root), {});
  await assert.rejects(publishChannel(activated(args), adapter));
  const pending = reserveChannel(args);
  assert.deepEqual(pending, { status: 'reserved', job: args.job, phase: 'reserved', generation: 1, channel: 'preview', version: '1.0.0-rc.3', sha });
  assert.deepEqual(readDistribution(root), { pending });
  assert.deepEqual(channelReceipt(root, 1), pending);
  assert.equal(channelReceipt(root, 2), null);
  assert.equal(lstatSync(dist(root)).mode & 0o777, 0o700);
  assert.equal(lstatSync(record(root)).mode & 0o777, 0o600);
  assert.throws(() => reserveChannel(other));
  assert.throws(() => reserveChannel({ ...other, resume: jobId() }));
  assert.throws(() => reserveChannel({ ...args, resume: args.job }));
  assert.throws(() => abandonChannel(root, other.job));
  rmSync(join(root, args.job), { recursive: true });
  const failed = abandonChannel(root, args.job);
  assert.deepEqual(failed, { ...pending, status: 'failed', phase: 'abandoned' });
  assert.equal(readChannelState(root), null);
  assert.deepEqual(channelReceipt(root, 1), failed);
  assert.deepEqual(readDistribution(root), { floor: { generation: 1, highWater: { pwa: 1, relay: 1, host: 1 }, versionWater: { preview: pending.version } } });
  assert.throws(() => abandonChannel(root, args.job));
  assert.throws(() => reserveChannel(other), /水位/);
  assert.throws(() => reserveChannel(candidate(root, args.job)));
  await assert.rejects(publishChannel(activated(other), adapter));
  assert.deepEqual(calls, []);
  const next = candidate(root);
  assert.equal(next.plan.version, '1.0.0-rc.4');
  assert.equal(next.plan.generation, 2);
  for (const component of Object.values(next.plan.components)) {
    assert.equal(component.id, 2);
    assert.equal(component.action, 'build');
  }
  reserveChannel(next);
  const second = abandonChannel(root, next.job);
  assert.deepEqual(channelReceipt(root, 1), failed);
  assert.deepEqual(channelReceipt(root, 2), second);
  assert.equal(channelReceipt(root, 3), null);
  assert.ok(!existsSync(join(root, 'web')) && !existsSync(join(root, 'private')));
});

test('误恢复已被归档弃发的预约时阻断同代重放', async t => {
  const root = fixture(t);
  const args = candidate(root);
  const other = candidate(root, args.job);
  reserveChannel(args);
  const before = readFileSync(record(root));
  abandonChannel(root, args.job);
  reserveChannel(candidate(root));
  writeFileSync(record(root), before);
  assert.throws(() => reserveChannel(other), /对账/);
  assert.throws(() => abandonChannel(root, args.job), /对账/);
  const { adapter, calls } = rejectSite();
  await assert.rejects(publishChannel(activated(args), adapter), /对账/);
  assert.deepEqual(calls, []);
});

test('续办只绑定稳定意图，允许旧目录清除和镜像重做，旧接管进程或异意图不能抢占', async t => {
  const root = fixture(t);
  const original = candidate(root);
  const pending = reserveChannel(original);
  const resume = original.job;
  const other = candidate(root, resume);
  for (const wrong of [
    candidate(root, resume, { sha: 'b'.repeat(40) }),
    candidate(root, resume, { inputs: { ...inputs, relay: hash('new relay') } }),
    candidate(root, resume, { bump: 'minor' }),
  ]) assert.throws(() => reserveChannel(wrong), /意图/);
  for (const mutate of [
    args => { args.evidence.gate.repo = 'yefengr/pi-air'; },
    args => { args.artifacts.builds.host.payloads = pair('changed'); },
    args => { args.artifacts.download.x64 = artifact('different'); },
  ]) {
    const wrong = structuredClone(other);
    mutate(wrong);
    assert.throws(() => reserveChannel(wrong), /意图/);
    assert.deepEqual(channelReceipt(root, 1), pending);
  }
  other.artifacts.builds.relay.imageSha256 = hash('rebuilt relay');
  other.evidence.siteImage = hash('rebuilt site');
  other.evidence.startedAt = Date.now();
  const second = reserveChannel(other);
  assert.deepEqual(second, { ...pending, job: other.job });
  assert.deepEqual(readDistribution(root), { pending: second });
  const { adapter, calls } = rejectSite();
  await assert.rejects(publishChannel(activated(original), adapter), /归属/);
  assert.throws(() => abandonChannel(root, original.job));
  assert.deepEqual(calls, []);
  rmSync(join(root, other.job), { recursive: true });
  const final = candidate(root, other.job);
  reserveChannel(final);
  const receipt = await publishChannel(activated(final), adapter);
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.phase, 'preflight');
  assert.deepEqual(calls, ['preflight']);
  assert.deepEqual(channelReceipt(root, 1), receipt);
  assert.equal(readDistribution(root).floor.generation, 1);
  assert.throws(() => readChannelState(root), /对账/);
  assert.throws(() => reserveChannel(candidate(root)), /对账/);
  // 仅模拟人工核实后隔离首发失败证据，不改结算记录。
  for (const dir of ['web', 'private']) renameSync(join(root, dir), join(root, `quarantine-${dir}`));
  const retry = candidate(root);
  assert.equal(reserveChannel(retry).version, '1.0.0-rc.4');
});

test('分发身份、权限、组装、基线和回滚代次检查先于写预约', t => {
  const root = fixture(t);
  const initial = candidate(root);
  for (const mutate of [
    args => { args.job = '../bad'; },
    args => { args.job = jobId(); },
    args => { args.resume = 'job-not-uuid'; },
    args => { args.initialize = false; },
    args => { args.evidence.authorized = false; },
    args => { args.evidence.githubAuthorized = false; },
    args => { args.evidence.gate.repo = 'someone/pi-air'; },
    args => { args.evidence.gate.channel = 'stable'; },
    args => { args.evidence.gate.sha = 'c'.repeat(40); },
    args => { args.options.floor = null; },
    args => { args.plan.generation = Number.MAX_SAFE_INTEGER; },
    args => { args.plan.wrapHost = false; },
    args => { args.artifacts.download.sha = 'c'.repeat(40); },
    args => { args.artifacts.builds.host.payloads.x64.bytes = 0; },
  ]) {
    const wrong = structuredClone(initial);
    mutate(wrong);
    assert.throws(() => reserveChannel(wrong));
  }
  chmodSync(join(root, initial.job), 0o755);
  assert.throws(() => reserveChannel(initial));
  assert.deepEqual(readDistribution(root), {});
});

test('GitHub 结果必须精确绑定当前 Release、仓库、类型及实际双架构附件；拒绝后仍保留预约', async t => {
  const root = fixture(t);
  const args = candidate(root);
  const pending = reserveChannel(args);
  const { adapter, calls } = rejectSite();
  await assert.rejects(publishChannel(args, adapter), /GitHub/);
  for (const changes of [
    { id: 0 }, { id: '1' }, { repo: 'yefengr/pi-air' }, { tag: 'air-v1.0.0-rc.4' },
    { sha: 'b'.repeat(40) }, { prerelease: false }, { token: 'forbidden' },
    { download: { ...args.artifacts.download, x64: artifact('different') } },
  ]) await assert.rejects(publishChannel(activated(args, changes), adapter), /GitHub/);
  const wrong = structuredClone(args);
  wrong.artifacts.download.arm64 = artifact('other');
  await assert.rejects(publishChannel(activated(wrong), adapter), /归属/);
  assert.deepEqual(calls, []);
  assert.deepEqual(channelReceipt(root, 1), pending);
  assert.ok(!existsSync(join(root, 'private')));
});

test('分发目录不作 stage，记录和目录权限、损坏、链接均不能放宽', t => {
  const root = fixture(t);
  const args = candidate(root);
  reserveChannel(args);
  const dir = dist(root);
  const path = record(root);
  const dev = lstatSync(root).dev;
  assert.throws(() => checkStage(root, dir, dev));
  const child = mkdirSync(join(dir, 'nested'), { recursive: true, mode: 0o700 });
  assert.throws(() => checkStage(root, child, dev));
  chmodSync(dir, 0o755);
  assert.throws(() => readDistribution(root));
  chmodSync(dir, 0o700);
  chmodSync(path, 0o644);
  assert.throws(() => readDistribution(root));
  chmodSync(path, 0o600);
  const original = JSON.parse(readFileSync(path));
  original.pending.intent.plan.generation += 1;
  writeFileSync(path, JSON.stringify(original));
  assert.throws(() => readDistribution(root));
  assert.throws(() => abandonChannel(root, args.job));
  renameSync(path, join(dir, 'previous'));
  symlinkSync('previous', path);
  assert.throws(() => readDistribution(root));
});

function interruptAt(args, target, action = 'activate') {
  const module = new URL('../lib/channel-transaction.mjs', import.meta.url).href;
  // 只在隔离子进程拦截原子替换，不为生产分发路径引入测试分支。
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { publishChannel, reserveChannel } from ${JSON.stringify(module)};
    const original = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === process.argv[2]) process.exit(19);
      original(from, to);
    };
    syncBuiltinESMExports();
    const unexpected = () => process.exit(18);
    if (process.argv[3] === 'reserve') reserveChannel(JSON.parse(process.argv[1]));
    else await publishChannel({ ...JSON.parse(process.argv[1]), onAccepted: unexpected }, {
      preflight: unexpected, prepare: unexpected, probe: unexpected, confirm: unexpected, rollback: unexpected, collect: unexpected,
    });
  `, JSON.stringify(activated(args)), target, action], { encoding: 'utf8', env: { HOME: args.root }, timeout: 10_000 });
  assert.equal(child.status, 19, child.stderr);
}

test('首笔分发和接管在落盘前中断，不留下空目录；确认遗留锁后仍可显式续办', t => {
  const root = fixture(t);
  const args = candidate(root);
  const lock = join(root, '.channel-lock');
  interruptAt(args, join(lock, '.channel-distribution/state.json'), 'reserve');
  assert.equal(existsSync(dist(root)), false);
  assert.deepEqual(readDistribution(root), {});
  assert.throws(() => reserveChannel(args), /发布锁/);
  renameSync(lock, join(root, 'isolated-reservation-lock'));
  const pending = reserveChannel(args);
  interruptAt(args, join(lock, 'private/state.json'));
  assert.equal(existsSync(join(root, 'private')), false);
  assert.equal(existsSync(join(root, 'web')), false);
  assert.deepEqual(channelReceipt(root, 1), pending);
  assert.throws(() => abandonChannel(root, args.job), /发布锁/);
  renameSync(lock, join(root, 'isolated-operation-lock'));
  const next = candidate(root, args.job);
  assert.equal(reserveChannel(next).job, next.job);
  assert.equal(abandonChannel(root, next.job).phase, 'abandoned');
});

test('未终态 operation 落盘后、清预约前崩溃：同代只认 unknown，不得接管、续办或弃发', async t => {
  const root = fixture(t);
  const args = candidate(root);
  const next = candidate(root, args.job);
  reserveChannel(args);
  interruptAt(args, record(root));
  const state = JSON.parse(readFileSync(join(root, 'private/state.json')));
  assert.equal(state.operation.receipt.status, 'pending');
  assert.deepEqual(state.versionWater, { preview: args.plan.version });
  assert.deepEqual(state.highWater, { pwa: 1, relay: 1, host: 1 });
  assert.equal(JSON.parse(readFileSync(record(root))).pending.job, args.job);
  const receipt = channelReceipt(root, 1);
  assert.equal(receipt.status, 'unknown');
  assert.equal(receipt.phase, 'preflight');
  assert.deepEqual(receipt.github, activated(args).evidence.github);
  assert.throws(() => reserveChannel(next), /发布锁/);
  assert.throws(() => abandonChannel(root, args.job), /发布锁/);
  assert.throws(() => readDistribution(root), /对账/);
  renameSync(join(root, '.channel-lock'), join(root, 'isolated-lock'));
  assert.throws(() => reserveChannel(next), /对账/);
  assert.throws(() => abandonChannel(root, args.job), /对账/);
  const { adapter, calls } = rejectSite();
  await assert.rejects(publishChannel(activated(args), adapter), /对账/);
  assert.deepEqual(calls, []);
  assert.deepEqual(channelReceipt(root, 1), receipt);
});
