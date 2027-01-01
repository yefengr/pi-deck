import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SYSTEM_PATH } from '../lib/air-mac.mjs';
import { CLI, NODE } from '../lib/channel-mac-format.mjs';
import { appDigest } from '../lib/channel-smoke-package.mjs';
import { withSmokeService } from '../lib/channel-smoke-service.mjs';
import { smokePromotion } from '../lib/channel-smoke.mjs';
import { buildFixture, fakeMac, fixture, put, routeHooks } from './channel-smoke-fixture.mjs';

const record = f => JSON.parse(readFileSync(f.marker));
const inactive = () => {};
function prepare({ app }) {
  put(join(app, NODE), 'fake runtime', 0o700);
  put(join(app, CLI), 'fake CLI');
  put(join(app, 'manifest.json'), '{"site":"http://127.0.0.1:9999"}');
  return appDigest(app);
}

function remember(t, f) {
  const { scope } = record(f);
  assert.match(scope.uuid, /^[a-f0-9-]{36}$/u);
  assert.equal(scope.root, join(realpathSync.native('/tmp'), `air-smoke-${scope.uuid}`));
  t.after(() => rmSync(scope.root, { recursive: true, force: true }));
  return scope;
}

function child(f, input, op) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { existsSync } from 'node:fs';
    import { fakeMac, put } from './channel-smoke-fixture.mjs';
    import { smokePromotion } from '../lib/channel-smoke.mjs';
    const [f, input, op] = JSON.parse(process.argv[1]);
    const runtime = fakeMac(f, {
      before({ action, plist }) {
        if (op === 'concurrent') process.exit(42);
        if (action !== 'service install') return;
        put(plist, '<string>--managed-manifest</string>');
        const kill = () => process.kill(process.pid, 'SIGKILL');
        if (op === 'inFlight') kill();
        // 程序先按退出状态结算 inFlight，再解析 stdout；在二者之间模拟断电。
        return { status: 0, get stdout() { kill(); } };
      },
    });
    try { await smokePromotion(input, runtime); }
    catch { process.exit(op === 'concurrent' && existsSync(f.marker) ? 0 : 1); }
    process.exit(2);`, JSON.stringify([f, input, op])], {
    cwd: fileURLToPath(new URL('.', import.meta.url)), timeout: 10_000, encoding: 'utf8',
    env: { HOME: f.dir, TMPDIR: f.dir, PATH: SYSTEM_PATH },
  });
}

async function leaveInstalled(t, f, fail = 'service uninstall') {
  const adapter = fakeMac(f, { before({ action }) { if (action === fail) return { status: 1 }; } });
  await assert.rejects(withSmokeService(f.proofDir, adapter, prepare, inactive));
  const scope = remember(t, f);
  assert.equal(existsSync(scope.plist), true);
  assert.equal(record(f).inFlight, undefined);
  return scope;
}

test('安装后 SIGKILL：系统释放互斥，下次先核账并清理原 label，再启动不同的隔离副本', async t => {
  const f = fixture(t);
  const untouched = join(f.accountHome, 'Library/LaunchAgents/com.pi-air.host.plist');
  put(untouched, 'other service');
  const input = buildFixture(f);
  const killed = child(f, input, 'settled');
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  const prior = remember(t, f);
  assert.equal(record(f).inFlight, undefined);
  assert.equal(lstatSync(f.marker).mode & 0o777, 0o600);
  assert.equal(lstatSync(f.proofDir).mode & 0o777, 0o700);
  assert.ok(existsSync(prior.plist));
  const hooks = routeHooks(input.catalog);
  const adapter = fakeMac(f, { ...hooks, before({ action, app }) {
    if (action !== 'init') return;
    assert.notEqual(app, prior.app);
    assert.ok(!existsSync(prior.root) && !existsSync(prior.plist) && !existsSync(f.marker));
  } });
  await smokePromotion(input, adapter);
  await hooks.done();
  assert.deepEqual(adapter.calls.slice(0, 5), ['service status', 'service stop', 'service uninstall', 'service status', 'init']);
  assert.equal(readFileSync(untouched, 'utf8'), 'other service');
  assert.ok(!existsSync(f.marker));
});

test('变更命令未结算即 SIGKILL 或 CLI 退出未知时不自动接管，即使互斥已释放', async t => {
  for (const op of ['inFlight', 'unknown']) {
    const f = fixture(t);
    if (op === 'inFlight') assert.equal(child(f, buildFixture(f), op).signal, 'SIGKILL');
    else {
      const adapter = fakeMac(f, { before({ action }) {
        if (action === 'service install') return { status: null, signal: 'SIGTERM' };
      } });
      await assert.rejects(withSmokeService(f.proofDir, adapter, prepare, inactive));
    }
    const prior = remember(t, f);
    assert.equal(record(f).inFlight, 'install');
    const retry = fakeMac(f);
    await assert.rejects(withSmokeService(f.proofDir, retry, prepare, inactive));
    assert.deepEqual(retry.calls, []);
    assert.ok(existsSync(prior.root) && existsSync(f.marker));
  }
});

test('进程互斥覆盖准备、服务运行及清理；并发者不能回收在用的测试服务', async t => {
  const f = fixture(t);
  const input = buildFixture(f);
  const blocked = () => assert.rejects(withSmokeService(f.proofDir, fakeMac(f), prepare, inactive), /互斥/u);
  const adapter = fakeMac(f, { before({ action }) {
    if (action === 'service uninstall') assert.equal(child(f, input, 'concurrent').status, 0);
  } });
  await withSmokeService(f.proofDir, adapter, async scope => {
    await blocked();
    return prepare(scope);
  }, async scope => {
    assert.equal(child(f, input, 'concurrent').status, 0);
    await blocked();
    assert.ok(existsSync(scope.plist));
  });
  assert.equal(existsSync(f.marker), false);
});

test('旧记录路径、label、目录身份、私有权限、软硬链接和副本内容任一不符，禁止先执行再检查', async t => {
  const f = fixture(t);
  const scope = await leaveInstalled(t, f);
  const old = record(f);
  const retry = fakeMac(f);
  async function blocked() {
    await assert.rejects(withSmokeService(f.proofDir, retry, prepare, inactive));
    assert.deepEqual(retry.calls, []);
    assert.ok(existsSync(scope.plist) && existsSync(f.marker));
  }
  for (const patch of [{ uid: scope.uid + 1 }, { label: 'com.pi-air.host' }, { uuid: '../other' },
    ...['root', 'app', 'agent', 'store', 'product', 'home', 'plist', 'serviceLock'].map(name => ({ [name]: f.dir }))]) {
    writeFileSync(f.marker, JSON.stringify({ ...old, scope: { ...scope, ...patch } }));
    await blocked();
  }
  writeFileSync(f.marker, JSON.stringify(old));
  for (const path of [scope.store, scope.agent, scope.app]) {
    renameSync(path, `${path}.old`);
    mkdirSync(path, { mode: 0o700 });
    await blocked();
    rmSync(path, { recursive: true });
    symlinkSync(`${path}.old`, path);
    await blocked();
    rmSync(path);
    renameSync(`${path}.old`, path);
  }
  const node = join(scope.app, NODE);
  for (const file of [f.marker, node, scope.plist]) {
    const mode = lstatSync(file).mode & 0o777;
    chmodSync(file, 0o644);
    await blocked();
    chmodSync(file, mode);
    linkSync(file, `${file}.link`);
    await blocked();
    rmSync(`${file}.link`);
    renameSync(file, `${file}.old`);
    symlinkSync(`${file}.old`, file);
    await blocked();
    rmSync(file);
    renameSync(`${file}.old`, file);
  }
  for (const file of [node, join(scope.app, CLI), join(scope.app, 'manifest.json')]) {
    const original = readFileSync(file);
    writeFileSync(file, 'replaced');
    await blocked();
    writeFileSync(file, original);
  }
  chmodSync(node, 0o600);
  await blocked();
  chmodSync(node, 0o700);
  mkdirSync(scope.serviceLock);
  await blocked();
  rmSync(scope.serviceLock, { recursive: true });
  await withSmokeService(f.proofDir, retry, prepare, inactive);
  assert.ok(!existsSync(scope.root) && !existsSync(f.marker));
});

test('stop/uninstall 失败留痕，仍加载或无 GUI 域不能摘标，明确恢复后才可再装', async t => {
  for (const verb of ['service stop', 'service uninstall']) {
    const f = fixture(t);
    const scope = await leaveInstalled(t, f, verb);
    for (const hooks of [{ before({ action, reply }) {
      if (action === 'service status' && !existsSync(scope.plist)) return reply({ installed: false, loaded: true });
    } }, { domain: 1 }, { print: 0 }, { print: 1 }]) {
      const blocked = fakeMac(f, hooks);
      await assert.rejects(withSmokeService(f.proofDir, blocked, prepare, inactive));
      assert.ok(!blocked.calls.includes('init') && existsSync(scope.root) && existsSync(f.marker));
    }
    const retry = fakeMac(f);
    await withSmokeService(f.proofDir, retry, prepare, inactive);
    assert.ok(!existsSync(scope.root) && !existsSync(f.marker));
    assert.deepEqual(retry.calls.slice(0, 3), ['service status', 'service status', 'init']);
  }
});

test('副本删除和摘标之间中断、测试 label 占用、锁文件被替换均停止', async t => {
  const f = fixture(t);
  const adapter = fakeMac(f, { print: 0 });
  await assert.rejects(withSmokeService(f.proofDir, adapter, prepare, inactive));
  assert.deepEqual(adapter.calls, []);
  const lock = join(f.proofDir, 'smoke.lock');
  chmodSync(lock, 0o644);
  await assert.rejects(withSmokeService(f.proofDir, fakeMac(f), prepare, inactive));
  chmodSync(lock, 0o600);
  const scope = await leaveInstalled(t, f);
  rmSync(scope.plist);
  rmSync(scope.root, { recursive: true });
  const retry = fakeMac(f);
  await assert.rejects(withSmokeService(f.proofDir, retry, prepare, inactive));
  assert.deepEqual(retry.calls, []);
  assert.equal(existsSync(f.marker), true);
});
