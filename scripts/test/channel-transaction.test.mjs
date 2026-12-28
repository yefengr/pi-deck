import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { planChannel } from '../lib/channel-plan.mjs';
import { channelReceipt, publishChannel, readChannelState } from '../lib/channel-transaction.mjs';

const summary = data => ({ bytes: Buffer.byteLength(data), sha256: createHash('sha256').update(data).digest('hex') });
const inputs = Object.fromEntries(['pwa', 'relay', 'host'].map(key => [key, summary(key).sha256]));
const sha = 'a'.repeat(40);
const SHELL = ['index.html', 'sw.js', 'manifest.webmanifest', 'app-icon-192.png', 'app-icon-512.png', 'apple-touch-icon.png', 'icon.svg', 'logo.svg'];
const ARCHS = ['arm64', 'x64'];
const METHODS = ['preflight', 'prepare', 'probe', 'confirm', 'rollback', 'collect'];
const current = root => readlinkSync(join(root, 'web/current'));
const privateState = root => JSON.parse(readFileSync(join(root, 'private/state.json'), 'utf8'));

function fixture(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'air-channel-transaction-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

function packages(stage, path, slug) {
  return Object.fromEntries(ARCHS.map(arch => {
    // 事务按目录校验整份 ZIP 的摘要和大小；构建端负责 ZIP 内部格式。
    const data = `zip fixture ${slug} ${arch}`;
    write(join(stage, path, `${arch}.zip`), data);
    return [arch, summary(data)];
  }));
}

function candidate(root, changes = {}) {
  const state = readChannelState(root);
  const options = { state, inputs, sha, ...changes };
  const plan = planChannel(options);
  const stage = mkdtempSync(join(root, 'stage-'));
  for (const name of SHELL) write(join(stage, 'shell', name), `new shell ${plan.version} ${name}`);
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
      ...base, ...peer, data: 1, payloads: packages(stage, `cores/${id}`, `core-${id}`),
    };
    if (name === 'relay') builds.relay = { ...base, imageSha256: summary(`relay-${id}`).sha256 };
  }
  const host = plan.components.host.id;
  const channel = plan.channel;
  const download = plan.wrapHost
    ? { host, channel, ...packages(stage, `downloads/${host}/${channel}`, `download-${host}-${channel}`) }
    : undefined;
  return { root, stage, options, plan, artifacts: { builds, download }, initialize: state === null,
    evidence: { authorized: true, privateMarker: 'fixture-never-public' } };
}

function fake(root, hooks = {}) {
  const calls = [];
  const adapter = Object.fromEntries(METHODS.map(method => [method, async ctx => {
    calls.push(method);
    assert.equal(ctx.root, root);
    assert.equal(ctx.evidence.privateMarker, 'fixture-never-public');
    assert.ok(existsSync(join(root, '.channel-lock')));
    if (method === 'prepare' && ctx.initialize) {
      assert.equal(current(root), 'generations/1');
      write(join(root, 'web/assets/old.js'), '// RC.2');
      write(join(root, 'web/startup/dark-100x100.png'), 'RC.2');
    }
    await hooks[method]?.(ctx);
  }]));
  return { calls, adapter };
}

async function publish(root, changes, hooks) {
  const args = candidate(root, changes);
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
  const f = fake(root, {
    async preflight() {
      assert.equal(channelReceipt(root, 1).status, 'pending');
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
  assert.equal(lstatSync(join(root, 'private/cores/1/arm64.zip')).mode & 0o777, 0o400);
  assert.equal(lstatSync(join(root, 'private/state.json')).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(root, 'web/current/catalog.json'), 'utf8').includes('fixture-never-public'));
  assert.ok(readFileSync(join(root, 'private/state.json'), 'utf8').includes('fixture-never-public'));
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
  assert.ok(!Object.hasOwn(readChannelState(root), 'versionWater'));
  const next = await publish(root, { force: 'pwa' });
  checkSuccess(next.receipt);
  assert.equal(next.receipt.version, failed.receipt.version);
  assert.equal(next.args.plan.components.pwa.id, 3);
  assert.notEqual(next.receipt.attempt, failed.receipt.attempt);
  const attemptPath = join(root, 'private/receipts', `${failed.receipt.attempt}.json`);
  assert.equal(JSON.parse(readFileSync(attemptPath, 'utf8')).receipt.status, 'failed');
});

test('已可见失败重发上代的内容而不重用代次，保留失败探测资源直到后续成功', async t => {
  const root = fixture(t);
  checkSuccess((await publish(root)).receipt);
  const old = readChannelState(root);
  const originalShell = readFileSync(join(root, 'web/current/shell/index.html'), 'utf8');
  const failedSha = 'b'.repeat(40);
  const failed = await publish(root, { force: 'pwa', sha: failedSha }, {
    probe() { assert.equal(current(root), 'generations/1'); },
    confirm() { assert.equal(current(root), 'generations/2'); throw new Error('web readback mismatched'); },
    rollback({ restored }) {
      assert.equal(current(root), 'generations/3');
      assert.deepEqual(restored, { ...old.catalog, generation: 3 });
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
  assert.deepEqual(readChannelState(root).catalog, { ...old.catalog, generation: 3 });
  assert.deepEqual(readChannelState(root).versionWater, { preview: '1.0.0-rc.4' });
  assert.deepEqual(privateState(root).versionWater, { preview: '1.0.0-rc.4' });
  assert.ok(!readFileSync(join(root, 'web/current/catalog.json'), 'utf8').includes('versionWater'));
  assert.equal(readFileSync(join(root, 'web/current/shell/index.html'), 'utf8'), originalShell);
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
  assert.ok(!existsSync(join(root, 'web/versions/2')));
  assert.ok(!existsSync(join(root, 'web/generations/3')));
  assert.ok(!Object.hasOwn(readChannelState(root), 'versionWater'));
  assert.equal(channelReceipt(root, 1).status, 'success');
  assert.deepEqual(channelReceipt(root, 2), failed.receipt);
  assert.deepEqual(channelReceipt(root, 3), recovery);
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
  assert.throws(() => planChannel({ state: readChannelState(root), inputs, sha, channel: 'stable', promote: '1.0.0-rc.3' }),
    /不能重用或倒退正式版本号/);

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
    tamper(args);
    const f = fake(root);
    const receipt = await publishChannel(args, f.adapter);
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.phase, 'files');
    assert.deepEqual(f.calls, ['preflight']);
    assert.equal(current(root), 'generations/1');
  }
  const zip = join(root, 'private/cores/1/x64.zip');
  chmodSync(zip, 0o600);
  writeFileSync(zip, 'core fixture mutated');
  chmodSync(zip, 0o400);
  const failed = await publish(root, { force: 'relay' });
  assert.equal(failed.receipt.status, 'failed');
  assert.deepEqual(failed.calls, ['preflight']);
});

test('已预置并探测的渠道 ZIP 路径只可重用相同字节', async t => {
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
  const args = candidate(root, stable);
  const original = first.args.artifacts.download.arm64;
  const changed = 'different immutable contents';
  write(join(args.stage, 'downloads/1/stable/arm64.zip'), changed);
  args.artifacts.download.arm64 = summary(changed);
  const rejected = await publishChannel(args, fake(root).adapter);
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.phase, 'files');
  checkSuccess((await publish(root, stable)).receipt);
  assert.deepEqual(readChannelState(root).catalog.downloads.find(row => row.channel === 'stable').arm64, original);
});

test('回收按两个渠道共同引用，先调用适配器，失败不破坏已确认发布', async t => {
  const root = fixture(t);
  checkSuccess((await publish(root)).receipt);
  checkSuccess((await publish(root, { channel: 'stable' })).receipt);
  for (let i = 2; i <= 5; i++) checkSuccess((await publish(root, { force: 'host' })).receipt);
  const preview = join(root, 'web/downloads/1/preview');
  const stable = join(root, 'web/downloads/1/stable');
  const core = join(root, 'private/cores/1');
  function inspect({ retired }) {
    assert.deepEqual(retired.downloads, [{ host: 1, channel: 'preview' }]);
    assert.deepEqual(retired.builds.host, []);
    assert.ok(existsSync(preview));
  }
  const pending = await publish(root, { force: 'host' }, {
    collect(ctx) { inspect(ctx); throw new Error('route removal failed'); },
  });
  assert.equal(pending.receipt.status, 'success');
  assert.equal(pending.receipt.cleanup, 'pending');
  assert.ok(existsSync(preview));
  const next = await publish(root, { force: 'relay' }, {
    collect({ retired }) { assert.ok(retired.downloads.some(entry => entry.host === 1 && entry.channel === 'preview')); },
  });
  checkSuccess(next.receipt);
  assert.ok(!existsSync(preview));
  assert.ok(existsSync(stable));
  assert.ok(existsSync(core));
  assert.ok(existsSync(join(root, 'web/assets/old.js')));
  assert.equal(readChannelState(root).catalog.channels.preview.length, 5);
});

test('确认时进程中断留下指针、回执和锁；不自动夺锁或把可见当作确认成功', async t => {
  const root = fixture(t);
  checkSuccess((await publish(root)).receipt);
  const args = candidate(root, { force: 'relay' });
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
