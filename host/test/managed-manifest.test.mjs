import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { packageHostBuild } from '../dist/daemon/package-build.js';
import { managedPaths, readManagedManifest } from '../dist/daemon/managed-manifest.js';

const ERROR = { code: 'invalid_managed_manifest' };
test('固定地址同样使用安装包实际 Host 构建号，只有源码包允许省略', t => {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'air-build-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const entry = join(folder, 'dist/packed/cli/main.js');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, '');
  const metadata = join(folder, 'package.json');
  const read = () => packageHostBuild(pathToFileURL(entry).href);
  assert.equal(packageHostBuild(), 0);
  for (const value of [37, 0, -1, '37', null, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    writeFileSync(metadata, JSON.stringify({ name: '@yefengr/pi-air', piAirBuild: value }));
    if (value === 37) assert.equal(read(), 37);
    else assert.throws(read, /invalid_managed_manifest/);
  }
});

const cli = fileURLToPath(new URL('../dist/cli/main.js', import.meta.url));
const manifest = { schema: 1, site: 'https://air.yefengr.cn', channel: 'preview', build: 7, data: 2, arch: process.arch, files: 'a'.repeat(64) };

function fixture(t, isolated = true) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'air-manifest-'));
  const product = join(home, isolated ? 'fixture' : '.pi-air');
  const scope = { root: join(product, 'host'), agentDir: join(product, 'agent'), home, isolated };
  const paths = managedPaths(scope);
  for (const target of [paths.execPath, paths.cliPath]) {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, 'fixture', { mode: 0o700 });
  }
  const put = (value) => writeFileSync(paths.managedManifest, JSON.stringify(value), { mode: 0o600 });
  put(manifest);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, product, scope, paths, put, read: () => readManagedManifest(scope, paths) };
}

test('显式受管清单严格校验字段、架构、生产来源、规范 loopback 和 UTF-8 大小', (t) => {
  const w = fixture(t);
  assert.deepEqual(w.read(), manifest);
  w.put({ ...manifest, channel: 'stable', site: 'http://127.0.0.1:5000', build: Number.MAX_SAFE_INTEGER });
  assert.equal(w.read().site, 'http://127.0.0.1:5000');
  for (const fields of [
    { schema: 2 }, { data: 1 }, { data: 3 }, { build: 0 }, { build: 1.5 }, { build: 2 ** 53 }, { channel: 'dev' },
    { arch: process.arch === 'arm64' ? 'x64' : 'arm64' }, { files: 'A'.repeat(64) }, { files: undefined }, { relay: 'extra' },
    ...['http://127.0.0.1:80', 'http://127.0.0.1:5000/', 'http://127.1:5000', 'http://127.0.0.1:05000',
      'http://127.0.0.1:65536', 'http://localhost:5000', 'http://127.0.0.1:5000?query', 'http://127.0.0.1:5000\n',
      'https://air.yefengr.cn/', 'https://AIR.yefengr.cn', 'https://air.yefengr.cn:443', 'https://elsewhere.invalid'].map(site => ({ site })),
  ]) {
    w.put({ ...manifest, ...fields });
    assert.throws(w.read, ERROR, JSON.stringify(fields));
  }
  const text = JSON.stringify(manifest);
  writeFileSync(w.paths.managedManifest, text.padEnd(2047));
  assert.deepEqual(w.read(), manifest);
  writeFileSync(w.paths.managedManifest, text.padEnd(2048));
  assert.throws(w.read, ERROR);
  writeFileSync(w.paths.managedManifest, Buffer.from(text.replace(/a{64}/, '\ufffd'.repeat(64)).replaceAll('\ufffd', '\x80'), 'latin1'));
  assert.throws(w.read, ERROR);
  const production = fixture(t, false);
  production.put({ ...manifest, site: 'http://127.0.0.1:5000' });
  assert.throws(production.read, ERROR);
});

test('受管入口只接受固定私有目录、包内 Node/CLI 和 0600 独立清单', (t) => {
  const { scope, paths, product, put, read } = fixture(t);
  for (const changed of [
    { managedManifest: 'app/manifest.json' }, { managedManifest: `${product}/app/./manifest.json` },
    { execPath: process.execPath }, { cliPath: cli },
  ]) assert.throws(() => readManagedManifest(scope, { ...paths, ...changed }), ERROR);
  assert.throws(() => readManagedManifest({ ...scope, agentDir: join(product, 'profile') }, paths), ERROR);
  const app = dirname(paths.managedManifest);
  for (const [path, wrong, correct] of [
    [product, 0o755, 0o700], [app, 0o755, 0o700], [paths.execPath, 0o600, 0o700], [paths.managedManifest, 0o644, 0o600],
  ]) {
    chmodSync(path, wrong);
    assert.throws(read, ERROR);
    chmodSync(path, correct);
  }
  for (const target of [paths.execPath, paths.cliPath, paths.managedManifest, dirname(paths.execPath)]) {
    const alias = `${target}-alias`;
    renameSync(target, alias);
    symlinkSync(alias, target);
    assert.throws(read, ERROR);
    rmSync(target);
    renameSync(alias, target);
  }
  const linked = `${paths.managedManifest}.linked`;
  linkSync(paths.managedManifest, linked);
  assert.throws(read, ERROR);
  rmSync(linked);
  put(manifest);
  assert.deepEqual(read(), manifest);
});

test('受管参数作用域与 --relay 互斥，旧离线 status 不读取坏清单', (t) => {
  const { home, scope, paths } = fixture(t);
  const account = join(home, 'account');
  mkdirSync(account, { mode: 0o700 });
  const preload = join(home, 'fake-account.mjs');
  writeFileSync(preload, `import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module';
    os.userInfo = () => ({homedir: ${JSON.stringify(account)}}); syncBuiltinESMExports();`);
  const run = (...args) => spawnSync(process.execPath, ['--no-warnings', '--import', preload, cli, ...args], {
    env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', PI_OFFLINE: '1' }, encoding: 'utf8', timeout: 5_000,
  });
  const flag = ['--managed-manifest', paths.managedManifest];
  for (const args of [
    ['run', ...flag, '--relay', 'ws://127.0.0.1:4000'], ['run', ...flag, ...flag], ['status', ...flag],
    ['service', 'install', ...flag, '--relay', 'ws://127.0.0.1:4000'], ['service', 'start', ...flag],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.deepEqual(JSON.parse(result.stderr), { error: 'invalid_command' });
  }
  const data = ['--data-dir', scope.root, '--agent-dir', scope.agentDir];
  assert.equal(run('init', ...data).status, 0);
  writeFileSync(paths.managedManifest, 'bad manifest');
  const result = run('status', ...data);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { relay_online: false, host_running: false, state_format: 2, acl_revision: 0,
    active_workers: 0, unknown_slots: 0, registered_slots: 0 });
});
