import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { Store } from '../dist/daemon/store.js';
import {
  DEFAULT_LABEL, installService, migrateInstalledStore, serviceStatus, startService, stopService, uninstallService,
} from '../dist/daemon/macos-service.js';

const LAUNCH_AGENTS = join('Library', 'LaunchAgents');

function fakeLaunchctl() {
  const calls = [];
  let loaded = false;
  let plistPath;
  let printCode;
  let bootoutCode;
  let bootoutLag = 0;
  let pendingPrints;
  let beforeCommand;
  return {
    calls,
    native: undefined,
    get loaded() { return loaded; },
    set loaded(value) { loaded = value; },
    set plistPath(value) { plistPath = value; },
    set printCode(value) { printCode = value; },
    set bootoutCode(value) { bootoutCode = value; },
    set bootoutLag(value) { bootoutLag = value; },
    set beforeCommand(value) { beforeCommand = value; },
    run(args) {
      calls.push([...args]);
      beforeCommand?.(args);
      if (args[0] === 'print') {
        if (printCode !== undefined) return { code: printCode, stdout: '' };
        if (pendingPrints !== undefined && pendingPrints-- === 0) { loaded = false; pendingPrints = undefined; }
        if (!loaded) return { code: 113, stdout: '' };
        const native = this.native;
        const program = native ? `\tprogram = ${native.program}\n\targuments = {\n${native.args.map(arg => `\t\t${arg}\n`).join('')}\t}\n` : '';
        const pid = native?.pid === false ? '' : '\tpid = 4242\n';
        return { code: 0, stdout: `${args[1]} = {\n\tpath = ${plistPath}\n${program}${pid}}\n` };
      }
      if (args[0] === 'bootstrap') { loaded = true; return { code: 0, stdout: '' }; }
      if (args[0] === 'bootout') {
        if (bootoutCode !== undefined) return { code: bootoutCode, stdout: '' };
        if (bootoutLag > 0) pendingPrints = bootoutLag;
        else loaded = false;
        return { code: 0, stdout: '' };
      }
      return { code: 127, stdout: '' };
    },
  };
}

function world(t, label = 'com.pi-air.host.test-a') {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'air-service-'));
  const home = join(scratch, 'home');
  const root = join(scratch, 'data');
  const agent = join(scratch, 'agent');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(agent, { mode: 0o700 });
  Store.init(root).close();
  const launchctl = fakeLaunchctl();
  launchctl.plistPath = join(home, LAUNCH_AGENTS, `${label}.plist`);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  return {
    scratch, home, root, agent, launchctl,
    target(overrides = {}) {
      return {
        root, agentDir: agent, label, dataDirExplicit: true, agentDirExplicit: true,
        deps: { home, uid: process.getuid(), platform: 'darwin', launchctl },
        ...overrides,
      };
    },
  };
}

function modeOf(path) {
  return lstatSync(path).mode & 0o7777;
}

function managedWorld(w, { isolated = true } = {}) {
  const product = isolated ? join(w.scratch, 'product') : join(w.home, '.pi-air');
  const root = join(product, 'host');
  const agentDir = join(product, 'agent');
  const execPath = join(product, 'app/runtime/bin/node');
  const cliPath = join(product, 'app/host/dist/packed/cli/main.js');
  const managedManifest = join(product, 'app/manifest.json');
  for (const path of [execPath, cliPath]) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, 'fixture', { mode: 0o700 });
  }
  mkdirSync(agentDir, { mode: 0o700 });
  Store.init(root).close();
  const site = isolated ? 'http://127.0.0.1:5000' : 'https://air.yefengr.cn';
  const core = { schema: 1, site, build: 29, data: 2, arch: process.arch };
  const putManifest = files => writeFileSync(managedManifest, JSON.stringify({ ...core, channel: 'stable', files }), { mode: 0o600 });
  putManifest('a'.repeat(64));
  const base = w.target({ root, agentDir, dataDirExplicit: isolated, agentDirExplicit: isolated });
  const world = { target: { ...base, deps: { ...base.deps, execPath, cliPath } }, managedManifest, execPath, cliPath };
  if (isolated) return world;
  const app = dirname(managedManifest);
  const contents = 'runtime/Pi Air Host.app/Contents';
  const launcher = `${contents}/MacOS/PiAirHost`;
  const header = Buffer.alloc(16);
  header.writeUInt32LE(0xfeedfacf);
  header.writeUInt32LE(process.arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
  header.writeUInt32LE(2, 12);
  const icon = Buffer.alloc(8);
  icon.write('icns');
  icon.writeUInt32BE(icon.length, 4);
  const files = new Map([
    [launcher, header], [`${contents}/Info.plist`, 'stub'], [`${contents}/Resources/PiAirHost.icns`, icon],
    [`${contents}/_CodeSignature/CodeResources`, 'stub'], ['host/dist/packed/worker/main.js', 'stub'],
    ['host/package.json', JSON.stringify({ name: '@yefengr/pi-air', piAirBuild: core.build, piAirDataFormat: core.data })],
  ]);
  for (const [name, value] of files) {
    const path = join(app, name);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, value, { mode: name === launcher ? 0o700 : 0o600 });
  }
  const digest = value => createHash('sha256').update(value).digest('hex');
  const indexPath = join(app, 'files.json');
  const index = { core: { ...core, launcher: 'mac-app-v1' }, installer: [],
    app: [...files.keys(), 'runtime/bin/node', 'host/dist/packed/cli/main.js'].sort().map(name => {
      const path = join(app, name);
      return [name, modeOf(path) === 0o700, digest(readFileSync(path))];
    }) };
  const putIndex = value => {
    const text = JSON.stringify(value);
    writeFileSync(indexPath, text, { mode: 0o600 });
    putManifest(digest(text));
  };
  putIndex(index);
  const launcherPath = join(app, launcher);
  const nodeArgs = [execPath, '--no-warnings', cliPath, 'run', '--data-dir', root, '--agent-dir', agentDir, '--managed-manifest', managedManifest];
  w.launchctl.native = { program: launcherPath, args: [launcherPath] };
  world.target.deps.processCommand = pid => {
    assert.equal(pid, 4242);
    return nodeArgs.join(' ');
  };
  return { ...world, app, contents, launcherPath, nodeArgs, index, indexPath, putIndex };
}

function mockSignature(t, app) {
  const calls = [];
  const output = {
    info: { CFBundleIdentifier: DEFAULT_LABEL, CFBundleExecutable: 'PiAirHost', CFBundlePackageType: 'APPL',
      CFBundleName: 'Pi Air Host', CFBundleDisplayName: 'Pi Air Host', CFBundleIconFile: 'PiAirHost.icns',
      LSBackgroundOnly: true, LSMinimumSystemVersion: '13.5', PiAirNativeInput: 'a'.repeat(64) },
    status: 0, entitlements: '',
    signature: `Identifier=${DEFAULT_LABEL}\nSignature=adhoc\nCodeDirectory v=20500 size=496 flags=0x10002(adhoc,runtime) hashes=1+7\n`,
  };
  const mock = t.mock.method(childProcess, 'spawnSync', (tool, args, options) => {
    calls.push([tool, ...args]);
    assert.equal(options.encoding, 'utf8');
    assert.deepEqual(options.env, { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' });
    if (tool === '/usr/bin/plutil') {
      assert.deepEqual(args, ['-convert', 'json', '-o', '-', join(app, 'runtime/Pi Air Host.app/Contents/Info.plist')]);
      return { status: 0, stdout: JSON.stringify(output.info), stderr: '' };
    }
    assert.equal(tool, '/usr/bin/codesign');
    const bundle = join(app, 'runtime/Pi Air Host.app');
    if (args[0] === '--verify') {
      if (args.at(-1) === join(app, 'runtime/bin/node')) {
        assert.match(args[3], /anchor apple generic.*identifier "node".*HX7739G8FX/u);
        return { status: output.nodeStatus ?? 0, stdout: '', stderr: '' };
      }
      assert.deepEqual(args, ['--verify', '--strict', '--all-architectures', bundle]);
      return { status: output.status, stdout: '', stderr: '' };
    }
    assert.deepEqual(args, ['--display', '--verbose=4', '--entitlements', '-', bundle]);
    return { status: 0, stdout: output.entitlements, stderr: output.signature };
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return { calls, output };
}

function programArgs(plist) {
  const match = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist);
  assert.ok(match, 'plist has ProgramArguments');
  return [...match[1].matchAll(/<string>([^<]*)<\/string>/g)].map((arg) => arg[1]);
}

test('install 写入自有 plist、日志和最小登录环境，且不读取终端环境', (t) => {
  const w = world(t);
  const plist = join(w.home, 'Library', 'LaunchAgents', `${w.target().label}.plist`);
  process.env.PI_AIR_SERVICE_SECRET = 'must-not-reach-plist';
  try {
    assert.deepEqual(installService({ ...w.target(), relay: 'ws://127.0.0.1:3000' }), { installed: true });
  } finally {
    delete process.env.PI_AIR_SERVICE_SECRET;
  }

  const text = readFileSync(plist, 'utf8');
  assert.match(text, /<key>Label<\/key>\s*<string>com\.pi-air\.host\.test-a<\/string>/);
  assert.match(text, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(text, /<string>--no-warnings<\/string>/);
  assert.match(text, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(text, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  assert.match(text, /<key>ExitTimeOut<\/key>\s*<integer>70<\/integer>/);
  assert.deepEqual(programArgs(text).slice(0, 4), ['/usr/bin/env', '-i', `HOME=${w.root}`, 'PATH=/usr/bin:/bin:/usr/sbin:/sbin']);
  assert.doesNotMatch(text, /EnvironmentVariables|must-not-reach-plist|HTTP_PROXY/);
  assert.match(text, new RegExp(`<string>${w.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`));
  assert.match(text, /<string>--data-dir<\/string>/);
  assert.match(text, /<string>--agent-dir<\/string>/);
  assert.match(text, /<string>--relay<\/string>/);
  assert.match(text, /<string>ws:\/\/127\.0\.0\.1:3000\/<\/string>/);

  assert.equal(modeOf(plist), 0o600);
  assert.equal(modeOf(join(w.root, 'logs')), 0o700);
  assert.equal(modeOf(join(w.root, 'logs', 'host.out.log')), 0o600);
  assert.equal(modeOf(join(w.root, 'logs', 'host.err.log')), 0o600);
  assert.equal(existsSync(join(w.root, 'worker-env.json')), false);
  assert.equal(existsSync(join(w.root, '.worker-env-notified')), false);
  assert.deepEqual(w.launchctl.calls.map(([action]) => action), ['print']);
});

test('重新安装既有自有 plist 时更新退出期限，保留身份配置且不放宽归属校验', t => {
  const w = world(t);
  const target = w.target();
  const plist = join(w.home, LAUNCH_AGENTS, `${target.label}.plist`);
  installService({ ...target, relay: 'ws://127.0.0.1:3000' });
  const current = readFileSync(plist, 'utf8');
  const previous = current.replace('<key>ExitTimeOut</key>\n  <integer>70</integer>', '<key>ExitTimeOut</key>\n  <integer>20</integer>');
  assert.notEqual(previous, current);
  const identity = readFileSync(join(w.root, 'identity.json'));
  writeFileSync(plist, previous);
  assert.deepEqual(serviceStatus(target), { installed: true, loaded: false });
  assert.equal(startService(target).loaded, true);
  assert.equal(stopService(target).loaded, false);
  assert.deepEqual(installService({ ...target, relay: 'ws://127.0.0.1:3000' }), { installed: true });
  assert.equal(readFileSync(plist, 'utf8'), current);
  assert.deepEqual(readFileSync(join(w.root, 'identity.json')), identity);
  for (const changed of [
    current.replace('<integer>70</integer>', '<integer>21</integer>'),
    previous.replace('</dict>', '<key>ExitTimeOut</key><integer>20</integer></dict>'),
    previous.replace('<key>KeepAlive</key>\n  <true/>', '<key>KeepAlive</key>\n  <false/>'),
  ]) {
    writeFileSync(plist, changed);
    assert.throws(() => installService({ ...target, relay: 'ws://127.0.0.1:3000' }), { code: 'service_owned_elsewhere' });
    assert.equal(readFileSync(plist, 'utf8'), changed);
  }
});

test('service 生命周期幂等，stop/uninstall 不删除身份、配置和日志', (t) => {
  const w = world(t);
  const target = w.target();
  const plist = join(w.home, 'Library', 'LaunchAgents', `${target.label}.plist`);

  assert.deepEqual(serviceStatus(target), { installed: false, loaded: false });
  assert.throws(() => startService(target), (error) => error.code === 'service_not_installed');

  assert.deepEqual(installService({ ...target, relay: 'ws://127.0.0.1:3000' }), { installed: true });
  const first = readFileSync(plist, 'utf8');
  assert.deepEqual(installService({ ...target, relay: 'ws://127.0.0.1:3000' }), { installed: true });
  assert.equal(readFileSync(plist, 'utf8'), first);
  assert.deepEqual(serviceStatus(target), { installed: true, loaded: false });

  assert.deepEqual(startService(target), { loaded: true });
  assert.deepEqual(serviceStatus(target), { installed: true, loaded: true, pid: 4242 });
  const bootstraps = w.launchctl.calls.filter((args) => args[0] === 'bootstrap').length;
  assert.deepEqual(startService(target), { loaded: true, pid: 4242 });
  assert.equal(w.launchctl.calls.filter((args) => args[0] === 'bootstrap').length, bootstraps);

  w.launchctl.bootoutLag = 1;
  assert.deepEqual(stopService(target), { loaded: false });
  assert.deepEqual(serviceStatus(target), { installed: true, loaded: false });
  const bootouts = w.launchctl.calls.filter((args) => args[0] === 'bootout').length;
  assert.deepEqual(stopService(target), { loaded: false });
  assert.equal(w.launchctl.calls.filter((args) => args[0] === 'bootout').length, bootouts);

  const identity = readFileSync(join(w.root, 'identity.json'));
  const legacy = join(w.root, 'worker-env.json');
  writeFileSync(legacy, 'legacy settings', { mode: 0o600 });
  assert.deepEqual(uninstallService(target), { installed: false });
  assert.equal(existsSync(plist), false);
  assert.deepEqual(readFileSync(join(w.root, 'identity.json')), identity);
  assert.equal(readFileSync(legacy, 'utf8'), 'legacy settings');
  assert.ok(existsSync(join(w.root, 'logs', 'host.out.log')));
  const calls = w.launchctl.calls.length;
  assert.deepEqual(uninstallService(target), { installed: false });
  assert.deepEqual(w.launchctl.calls.slice(calls).map(([action]) => action), ['print']);
});

test('常驻安装独立读取 Relay 代理，plist 仍只有 PATH/HOME', (t) => {
  const w = world(t);
  const legacy = join(w.root, 'worker-env.json');
  const workerEnv = JSON.stringify({ PATH: '/opt/custom/bin:/usr/bin:/bin', NODE_EXTRA_CA_CERTS: '/opt/custom/fixture.pem' });
  writeFileSync(legacy, workerEnv, { mode: 0o600 });
  const settings = join(w.root, 'settings.json');
  const config = JSON.stringify({ relay: { httpProxy: 'http://fixture:dummy-only@127.0.0.1:9' } });
  writeFileSync(settings, config, { mode: 0o600 });
  const target = w.target();
  installService({ ...target, relay: 'ws://127.0.0.1:3000' });

  assert.equal(readFileSync(legacy, 'utf8'), workerEnv);
  assert.equal(readFileSync(settings, 'utf8'), config);
  const text = readFileSync(join(w.home, 'Library', 'LaunchAgents', `${target.label}.plist`), 'utf8');
  assert.equal(programArgs(text)[3], 'PATH=/usr/bin:/bin:/usr/sbin:/sbin');
  assert.doesNotMatch(text, /PROXY|dummy-only|\/opt\/custom/);

  installService({ ...target, relay: 'ws://127.0.0.1:3000' });
  assert.equal(readFileSync(legacy, 'utf8'), workerEnv);
});

test('常驻服务注册忽略旧文件及其权限，不读取、不改写、不留提示标记', (t) => {
  const w = world(t);
  const source = join(w.scratch, 'manual-env.json');
  writeFileSync(source, 'not JSON', { mode: 0o644 });
  const legacy = join(w.root, 'worker-env.json');
  symlinkSync(source, legacy);
  assert.deepEqual(installService({ ...w.target(), relay: 'ws://127.0.0.1:3000' }), { installed: true });
  assert.equal(lstatSync(legacy).isSymbolicLink(), true);
  assert.equal(readFileSync(source, 'utf8'), 'not JSON');
  assert.equal(existsSync(join(w.root, '.worker-env-notified')), false);
});

test('自定义 root 需要显式 data/agent/label，且拒绝正式目录树和路径别名', (t) => {
  const w = world(t);
  const defaultRoot = join(w.home, '.pi-air');
  const defaultAgent = join(w.home, '.pi', 'agent');
  mkdirSync(defaultRoot, { mode: 0o700 });
  mkdirSync(defaultAgent, { recursive: true, mode: 0o700 });

  const childRoot = join(defaultRoot, 'nested');
  mkdirSync(childRoot, { mode: 0o700 });
  assert.throws(() => installService({ ...w.target({ root: childRoot }), relay: 'ws://127.0.0.1:3000' }),
    (error) => error.code === 'invalid_service_scope');

  const childAgent = join(defaultAgent, 'nested');
  mkdirSync(childAgent, { mode: 0o700 });
  assert.throws(() => installService({ ...w.target({ agentDir: childAgent }), relay: 'ws://127.0.0.1:3000' }),
    (error) => error.code === 'invalid_service_scope');

  assert.throws(() => installService({ ...w.target({ label: DEFAULT_LABEL }), relay: 'ws://127.0.0.1:3000' }),
    (error) => error.code === 'invalid_service_label');
  assert.throws(() => installService({ ...w.target({ dataDirExplicit: false }), relay: 'ws://127.0.0.1:3000' }),
    (error) => error.code === 'invalid_service_scope');
  assert.throws(() => installService({ ...w.target({ label: undefined }), relay: 'ws://127.0.0.1:3000' }),
    (error) => error.code === 'invalid_service_scope');

  const realRoot = join(w.scratch, 'real-root');
  Store.init(realRoot).close();
  const aliasRoot = join(w.scratch, 'alias-root');
  symlinkSync(realRoot, aliasRoot);
  assert.throws(() => installService({ ...w.target({ root: aliasRoot }), relay: 'ws://127.0.0.1:3000' }),
    (error) => error.code === 'invalid_service_scope');
  assert.equal(w.launchctl.calls.length, 0);
});

test('正式服务只读查询不创建目录，安装后用账户 HOME 和同级 Host/agent 启动', (t) => {
  const w = world(t, DEFAULT_LABEL);
  const product = join(w.home, '.pi-air');
  const root = join(product, 'host');
  const agentDir = join(product, 'agent');
  const target = w.target({ root, agentDir, dataDirExplicit: false, agentDirExplicit: false });
  assert.deepEqual(serviceStatus(target), { installed: false, loaded: false });
  assert.equal(existsSync(product), false);
  assert.equal(existsSync(join(w.home, 'Library')), false);
  mkdirSync(product, { mode: 0o700 });
  Store.init(root).close();
  installService({ ...target, relay: 'ws://127.0.0.1:3000' });
  const text = readFileSync(join(w.home, LAUNCH_AGENTS, `${DEFAULT_LABEL}.plist`), 'utf8');
  assert.match(text, /<key>Label<\/key>\s*<string>com\.pi-air\.host<\/string>/);
  assert.equal(programArgs(text)[2], `HOME=${w.home}`);
  assert.deepEqual(programArgs(text).slice(7), ['run', '--data-dir', root, '--agent-dir', agentDir, '--relay', 'ws://127.0.0.1:3000/']);
  assert.equal(existsSync(agentDir), false);
  assert.deepEqual(serviceStatus(w.target({ root, agentDir })), { installed: true, loaded: false });
});

test('隔离服务拒绝旧目录、三目录重叠和不安全的 worktrees 父目录', (t) => {
  const w = world(t);
  const pi = join(w.home, '.pi');
  const oldDeck = join(w.home, '.pi-deck');
  mkdirSync(pi, { mode: 0o700 });
  mkdirSync(oldDeck, { mode: 0o700 });
  const oldWorktrees = join(pi, 'worktrees');
  mkdirSync(oldWorktrees, { mode: 0o700 });
  const unsafe = join(w.scratch, 'unsafe');
  mkdirSync(unsafe, { mode: 0o700 });
  chmodSync(unsafe, 0o777);
  for (const paths of [
    { agentDir: join(w.home, 'scratch-agent') }, { agentDir: join(pi, 'scratch-agent') },
    { root: join(oldDeck, 'host') }, { root: oldWorktrees }, { root: join(w.scratch, 'worktrees') },
    { agentDir: join(w.root, 'nested') }, { agentDir: join(unsafe, 'agent') },
    { agentDir: join(realpathSync('/tmp'), 'air-test-not-in-private-parent') },
  ]) assert.throws(() => serviceStatus(w.target(paths)), { code: 'invalid_service_scope' });
  assert.equal(w.launchctl.calls.length, 0);
  assert.equal(existsSync(join(w.home, 'Library')), false);
});

test('别家 root 的 plist 不被覆盖、启动、停止或删除', (t) => {
  const w = world(t);
  const target = w.target();
  const plist = join(w.home, 'Library', 'LaunchAgents', `${target.label}.plist`);
  installService({ ...target, relay: 'ws://127.0.0.1:3000' });
  const foreign = readFileSync(plist, 'utf8').replace(w.root, join(w.scratch, 'foreign-root'));
  writeFileSync(plist, foreign, { mode: 0o600 });
  const calls = w.launchctl.calls.length;

  for (const action of [
    () => startService(target), () => stopService(target), () => uninstallService(target),
    () => installService({ ...target, relay: 'ws://127.0.0.1:3000' }),
  ]) {
    assert.throws(action, (error) => error.code === 'service_owned_elsewhere');
  }
  assert.equal(readFileSync(plist, 'utf8'), foreign);
  assert.equal(w.launchctl.calls.length, calls);
});

test('plist 符号链接和错误权限都按外来配置失败关闭', (t) => {
  const w = world(t);
  const target = w.target();
  const plist = join(w.home, 'Library', 'LaunchAgents', `${target.label}.plist`);
  installService({ ...target, relay: 'ws://127.0.0.1:3000' });
  const own = readFileSync(plist, 'utf8');
  const other = join(w.scratch, 'other.plist');
  writeFileSync(other, own, { mode: 0o600 });

  chmodSync(plist, 0o644);
  assert.throws(() => uninstallService(target), (error) => error.code === 'service_owned_elsewhere');
  assert.ok(existsSync(plist));

  chmodSync(plist, 0o600);
  rmSync(plist);
  symlinkSync(other, plist);
  assert.throws(() => serviceStatus(target), (error) => error.code === 'service_owned_elsewhere');
  assert.ok(lstatSync(plist).isSymbolicLink());
});

test('plist XML 转义特殊路径，并能重新解析为自有配置', (t) => {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'air-service-xml-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const home = join(scratch, 'home');
  mkdirSync(home, { mode: 0o700 });
  const root = join(scratch, 'host & <air> "quote" \'apos\'');
  const agent = join(scratch, 'agent & <x>');
  mkdirSync(agent, { mode: 0o700 });
  Store.init(root).close();
  const launchctl = fakeLaunchctl();
  const target = {
    root, agentDir: agent, label: 'com.pi-air.host.test-xml', dataDirExplicit: true, agentDirExplicit: true,
    deps: { home, uid: process.getuid(), platform: 'darwin', launchctl },
  };
  launchctl.plistPath = join(home, 'Library', 'LaunchAgents', `${target.label}.plist`);
  installService({ ...target, relay: 'ws://127.0.0.1:3000' });
  const text = readFileSync(join(home, 'Library', 'LaunchAgents', `${target.label}.plist`), 'utf8');
  assert.match(text, /host &amp; &lt;air&gt; &quot;quote&quot; &apos;apos&apos;/);
  assert.match(text, /agent &amp; &lt;x&gt;/);
  assert.deepEqual(serviceStatus(target), { installed: true, loaded: false });
});

test('launchctl 缺席只接受 113，其他错误码按 launchctl_failed 失败关闭', (t) => {
  const w = world(t);
  const target = w.target();
  assert.deepEqual(serviceStatus(target), { installed: false, loaded: false });
  w.launchctl.printCode = 112;
  assert.throws(() => serviceStatus(target), (error) => error.code === 'launchctl_failed');
  assert.throws(() => startService(target), (error) => error.code === 'launchctl_failed');
  assert.throws(() => stopService(target), (error) => error.code === 'launchctl_failed');
  assert.throws(() => uninstallService(target), (error) => error.code === 'launchctl_failed');
  assert.equal(w.launchctl.calls.some((args) => args[0] === 'bootstrap'), false);
});

test('已加载标签必须指向自有 plist，路径不符时不得启动或卸载', (t) => {
  const w = world(t);
  const target = w.target();
  installService({ ...target, relay: 'ws://127.0.0.1:3000' });
  w.launchctl.loaded = true;
  w.launchctl.plistPath = join(w.scratch, 'foreign.plist');
  for (const action of [() => serviceStatus(target), () => startService(target), () => stopService(target), () => uninstallService(target)]) {
    assert.throws(action, (error) => error.code === 'service_owned_elsewhere');
  }
  assert.equal(w.launchctl.calls.some((args) => args[0] === 'bootstrap' || args[0] === 'bootout'), false);
});

test('没有自有 plist 的已加载标签是孤儿，status/stop/uninstall 都失败关闭', (t) => {
  const w = world(t);
  const target = w.target();
  installService({ ...target, relay: 'ws://127.0.0.1:3000' });
  const plist = join(w.home, LAUNCH_AGENTS, `${target.label}.plist`);
  rmSync(plist);
  w.launchctl.loaded = true;
  for (const action of [
    () => serviceStatus(target), () => stopService(target), () => uninstallService(target),
    () => installService({ ...target, relay: 'ws://127.0.0.1:3000' }),
  ]) {
    assert.throws(action, (error) => error.code === 'service_owned_elsewhere');
  }
  assert.equal(w.launchctl.calls.some((args) => args[0] === 'bootout'), false);
  assert.equal(existsSync(plist), false);
});

test('bootout 失败后重新确认仍加载则 launchctl_failed，不报告已停止', (t) => {
  const w = world(t);
  const target = w.target();
  installService({ ...target, relay: 'ws://127.0.0.1:3000' });
  startService(target);
  w.launchctl.bootoutCode = 1;
  assert.throws(() => stopService(target), (error) => error.code === 'launchctl_failed');
  assert.throws(() => uninstallService(target), (error) => error.code === 'launchctl_failed');
  assert.ok(existsSync(join(w.home, LAUNCH_AGENTS, `${target.label}.plist`)));
});

test('uninstall 检查作业状态期间，并发 start 不能留下无 plist 的作业', (t) => {
  const w = world(t);
  const target = w.target();
  installService({ ...target, relay: 'ws://127.0.0.1:3000' });
  const lock = join(w.home, LAUNCH_AGENTS, `.${target.label}.lock`);
  let checked = false;
  w.launchctl.beforeCommand = ([action]) => {
    if (action !== 'print') return;
    checked = true;
    assert.equal(modeOf(lock), 0o700);
    assert.throws(() => startService(target), (error) => error.code === 'service_busy');
  };
  assert.deepEqual(uninstallService(target), { installed: false });
  assert.equal(checked, true);
  assert.equal(w.launchctl.loaded, false);
  assert.equal(existsSync(lock), false);
});

test('LaunchAgents 祖先在读取操作中只读校验，符号链接按外来配置拒绝', (t) => {
  const w = world(t);
  const target = w.target();
  const outside = join(w.scratch, 'outside-agents');
  mkdirSync(outside, { mode: 0o700 });
  mkdirSync(join(w.home, 'Library'), { mode: 0o700 });
  symlinkSync(outside, join(w.home, LAUNCH_AGENTS));
  assert.throws(() => serviceStatus(target), (error) => error.code === 'service_owned_elsewhere');
  assert.throws(() => startService(target), (error) => error.code === 'service_owned_elsewhere');
  assert.equal(existsSync(join(outside, `${target.label}.plist`)), false);
});

test('bootstrap 前重新校验日志目录和文件权限', (t) => {
  const w = world(t);
  const target = w.target();
  installService({ ...target, relay: 'ws://127.0.0.1:3000' });
  chmodSync(join(w.root, 'logs', 'host.out.log'), 0o644);
  assert.throws(() => startService(target), (error) => error.code === 'invalid_service_path');
  assert.equal(w.launchctl.calls.some((args) => args[0] === 'bootstrap'), false);
});

test('正式受管 plist 只换 ProgramArguments，保留固定 Relay 与坏包停服语义', (t) => {
  const w = world(t, DEFAULT_LABEL);
  const { target, managedManifest, launcherPath, app, nodeArgs } = managedWorld(w, { isolated: false });
  const signature = mockSignature(t, app);
  const plist = join(w.home, LAUNCH_AGENTS, `${target.label}.plist`);
  installService({ ...target, relay: 'ws://127.0.0.1:3000' });
  const old = readFileSync(plist, 'utf8');
  assert.throws(() => migrateInstalledStore(target, randomUUID()), { code: 'state_migration_invalid' });
  const identity = readFileSync(join(target.root, 'identity.json'));
  assert.deepEqual(installService({ ...target, managedManifest }), { installed: true });
  const managed = readFileSync(plist, 'utf8');
  assert.deepEqual(programArgs(managed), [launcherPath]);
  const argumentsKey = /(<key>ProgramArguments<\/key>\n  <array>\n)[\s\S]*?(  <\/array>)/u;
  assert.equal(managed, old.replace(argumentsKey, `$1    <string>${launcherPath}</string>\n$2`));
  assert.deepEqual(readFileSync(join(target.root, 'identity.json')), identity);
  const legacyArgs = [...programArgs(old).slice(0, 4), ...nodeArgs];
  for (const foreign of [
    managed.replace(argumentsKey, `$1${legacyArgs.map(arg => `    <string>${arg}</string>\n`).join('')}$2`),
    managed.replace('</array>', '  <string>--registration</string>\n  </array>'),
    managed.replace('</dict>', '<key>AssociatedBundleIdentifiers</key><array/></dict>'),
  ]) {
    writeFileSync(plist, foreign);
    assert.throws(() => serviceStatus(target), { code: 'service_owned_elsewhere' });
    assert.throws(() => migrateInstalledStore(target, randomUUID()), { code: 'service_owned_elsewhere' });
  }
  writeFileSync(plist, managed);
  assert.deepEqual(startService(target), { loaded: true, pid: 4242 });
  const checks = signature.calls.length;
  writeFileSync(managedManifest, 'bad manifest');
  assert.throws(() => startService(target), { code: 'invalid_managed_manifest' });
  assert.throws(() => installService({ ...target, managedManifest }), { code: 'invalid_managed_manifest' });
  assert.equal(readFileSync(plist, 'utf8'), managed);
  assert.deepEqual(serviceStatus(target), { installed: true, loaded: true, pid: 4242 });
  assert.deepEqual(stopService(target), { loaded: false });
  assert.deepEqual(uninstallService(target), { installed: false });
  assert.equal(signature.calls.length, checks);
});

test('正式受管作业只有限重查过渡；加载路径、实参与稳定期命令必须同时匹配', t => {
  const w = world(t, DEFAULT_LABEL);
  const { target, managedManifest, launcherPath, app, nodeArgs } = managedWorld(w, { isolated: false });
  mockSignature(t, app);
  installService({ ...target, managedManifest });
  let checks = 0;
  target.deps.processCommand = () => ++checks === 1 ? launcherPath : nodeArgs.join(' ');
  assert.deepEqual(startService(target), { loaded: true, pid: 4242 });
  assert.equal(checks, 2);
  checks = 0;
  target.deps.processCommand = () => ++checks === 1 ? undefined : nodeArgs.join(' ');
  assert.deepEqual(serviceStatus(target), { installed: true, loaded: true, pid: 4242 });
  assert.equal(checks, 2);
  const actions = [serviceStatus, stopService, uninstallService, startService];
  for (const wrong of [nodeArgs.slice(0, -1).join(' '), `${launcherPath} --register`, `${nodeArgs.join(' ')} --extra`]) {
    checks = 0;
    target.deps.processCommand = () => { checks++; return wrong; };
    for (const action of actions) assert.throws(() => action(target), { code: 'service_owned_elsewhere' });
    assert.equal(checks, actions.length, '矛盾证据不靠多次重试放行');
  }
  target.deps.processCommand = () => nodeArgs.join(' ');
  w.launchctl.native.args = [launcherPath, '--register'];
  for (const action of actions) assert.throws(() => action(target), { code: 'service_owned_elsewhere' });
  w.launchctl.native.args = [launcherPath];
  w.launchctl.native.program = nodeArgs[0];
  assert.throws(() => stopService(target), { code: 'service_owned_elsewhere' });
  w.launchctl.native.program = launcherPath;
  target.deps.processCommand = () => {
    w.launchctl.native.program = nodeArgs[0];
    return nodeArgs.join(' ');
  };
  assert.throws(() => stopService(target), { code: 'service_owned_elsewhere' });
  w.launchctl.native.program = launcherPath;
  target.deps.processCommand = () => launcherPath;
  assert.throws(() => stopService(target), { code: 'service_owned_elsewhere' });
  assert.equal(w.launchctl.calls.filter(([action]) => action === 'bootout').length, 0);
  w.launchctl.native.pid = false;
  assert.deepEqual(serviceStatus(target), { installed: true, loaded: true });
  assert.deepEqual(stopService(target), { loaded: false });
});

test('正式受管 install/start 拒绝错索引、实物、架构与签名', t => {
  const w = world(t, DEFAULT_LABEL);
  const { target, managedManifest, launcherPath, contents, app, index, indexPath, putIndex } = managedWorld(w, { isolated: false });
  const { output } = mockSignature(t, app);
  const install = () => installService({ ...target, managedManifest });
  install();
  const invalid = { code: 'invalid_managed_manifest' };
  const reject = () => {
    assert.throws(install, invalid);
    assert.throws(() => startService(target), invalid);
    assert.deepEqual(serviceStatus(target), { installed: true, loaded: false });
    assert.equal(w.launchctl.calls.some(([action]) => action === 'bootstrap'), false);
  };
  const direct = { ...index.core };
  delete direct.launcher;
  for (const core of [direct, { ...index.core, launcher: 'unknown' }, { ...index.core, arch: 'wrong' }, { ...index.core, extra: false }]) {
    putIndex({ ...index, core });
    reject();
  }
  for (const appRows of [index.app.slice(1), [...index.app, index.app[0]], [...index.app].reverse()]) {
    putIndex({ ...index, app: appRows });
    reject();
  }
  putIndex(index);
  writeFileSync(indexPath, `${JSON.stringify(index)}\n`);
  reject();
  putIndex(index);
  chmodSync(launcherPath, 0o755);
  reject();
  chmodSync(launcherPath, 0o700);
  const extra = join(app, contents, 'unexpected');
  mkdirSync(extra, { mode: 0o700 });
  reject();
  rmSync(extra, { recursive: true });
  const icon = join(app, contents, 'Resources', 'PiAirHost.icns');
  const iconBytes = readFileSync(icon);
  rmSync(icon);
  symlinkSync(launcherPath, icon);
  reject();
  rmSync(icon);
  writeFileSync(icon, iconBytes, { mode: 0o600 });
  const entry = readFileSync(launcherPath);
  const wrongArch = Buffer.from(entry);
  wrongArch.writeUInt32LE(process.arch === 'arm64' ? 0x01000007 : 0x0100000c, 4);
  writeFileSync(launcherPath, wrongArch);
  const digest = createHash('sha256').update(wrongArch).digest('hex');
  putIndex({ ...index, app: index.app.map(row => join(app, row[0]) === launcherPath ? [row[0], true, digest] : row) });
  reject();
  writeFileSync(launcherPath, entry);
  putIndex(index);
  output.status = 1;
  reject();
  output.status = 0;
  output.nodeStatus = 1;
  reject();
  output.nodeStatus = 0;
  output.entitlements = '<dict/>';
  reject();
  output.entitlements = '';
  output.signature = output.signature.replace('0x10002(adhoc,runtime)', '0x2(adhoc)');
  reject();
});

test('离线格式 1 仅同包 starting 可升级；安装和查询不升级，bootstrap 前拒绝未迁移数据', t => {
  const w = world(t, DEFAULT_LABEL);
  const { target, managedManifest, app, index, putIndex } = managedWorld(w, { isolated: false });
  mockSignature(t, app);
  const statePath = join(target.root, 'state.json');
  const identityPath = join(target.root, 'identity.json');
  const state = JSON.parse(readFileSync(statePath));
  const source = JSON.stringify({ ...state, format: 1 });
  writeFileSync(statePath, source);
  installService({ ...target, managedManifest });
  assert.equal(serviceStatus(target).loaded, false);
  assert.throws(() => startService(target), { code: 'state_migration_required' });
  assert.equal(w.launchctl.calls.some(([action]) => action === 'bootstrap'), false);
  const tx = join(w.home, '.pi-air-installing');
  mkdirSync(tx, { mode: 0o700 });
  const operationId = randomUUID();
  const identity = createHash('sha256').update(readFileSync(identityPath)).digest('hex');
  const record = { schema: 1, phase: 'starting', kind: 'managed', manifest: JSON.parse(readFileSync(managedManifest)),
    identity, operationId, priorData: 1, newApp: lstatSync(dirname(managedManifest)).ino };
  const put = fields => writeFileSync(join(tx, 'switch.json'), JSON.stringify({ ...record, ...fields }), { mode: 0o600 });
  const upgrade = () => migrateInstalledStore(target, operationId);
  put({});
  assert.throws(upgrade, { code: 'state_migration_invalid' });
  mkdirSync(join(w.home, '.pi-air-install.lock'), { mode: 0o700 });
  for (const change of [{ phase: 'setup' }, { operationId: randomUUID() }, { priorData: 2 }, { newApp: 0 },
    { manifest: { ...record.manifest, build: 31 } }, { identity: '0'.repeat(64) }]) {
    put(change);
    assert.throws(upgrade, { code: 'state_migration_invalid' });
    assert.equal(readFileSync(statePath, 'utf8'), source);
  }
  put({});
  const direct = { ...index.core };
  delete direct.launcher;
  putIndex({ ...index, core: direct });
  assert.throws(upgrade, { code: 'invalid_managed_manifest' });
  assert.equal(readFileSync(statePath, 'utf8'), source);
  putIndex(index);
  assert.deepEqual(upgrade(), { state_format: 2 });
  assert.deepEqual(upgrade(), { state_format: 2 });
  assert.equal(readFileSync(join(target.root, `state.before-format-2-${operationId}.json`), 'utf8'), source);
  assert.deepEqual(JSON.parse(readFileSync(statePath)), state);
  assert.equal(startService(target).loaded, true);
  assert.throws(upgrade, { code: 'state_migration_invalid' });
});

test('隔离受管安装拒绝双路由、外部 Node/CLI 和错误 plist 参数', (t) => {
  const w = world(t);
  const { target, managedManifest, execPath, cliPath } = managedWorld(w);
  const plist = join(w.home, LAUNCH_AGENTS, `${target.label}.plist`);
  assert.throws(() => installService({ ...target, managedManifest, relay: 'ws://127.0.0.1:3000' }), { code: 'invalid_command' });
  for (const options of [
    { managedManifest: join(w.scratch, 'wrong-manifest.json') },
    { deps: { ...target.deps, execPath: process.execPath } },
    { deps: { ...target.deps, cliPath: join(w.scratch, 'main.js') } },
  ]) assert.throws(() => installService({ ...target, managedManifest, ...options }), { code: 'invalid_managed_manifest' });
  assert.equal(w.launchctl.calls.length, 0);
  installService({ ...target, managedManifest });
  const own = readFileSync(plist, 'utf8');
  assert.equal(programArgs(own)[2], `HOME=${target.root}`);
  assert.throws(() => migrateInstalledStore(target, randomUUID()), { code: 'state_migration_invalid' });
  assert.deepEqual(startService(target), { loaded: true });
  assert.deepEqual(stopService(target), { loaded: false });
  const calls = w.launchctl.calls.length;
  for (const text of [
    own.replace(execPath, process.execPath), own.replace(cliPath, join(w.scratch, 'foreign.js')),
    own.replace(managedManifest, `${managedManifest}.other`), own.replace('<integer>70</integer>', '<integer>20</integer>'),
    own.replace('</array>', '    <string>--relay</string>\n  </array>'),
  ]) {
    assert.notEqual(text, own);
    writeFileSync(plist, text);
    assert.throws(() => stopService(target), { code: 'service_owned_elsewhere' });
    assert.throws(() => installService({ ...target, managedManifest }), { code: 'service_owned_elsewhere' });
    assert.equal(readFileSync(plist, 'utf8'), text);
  }
  assert.equal(w.launchctl.calls.length, calls);
});

test('正式目录本身是符号链接时，隔离路径仍按真实 formal 树拒绝', (t) => {
  const w = world(t);
  const realRoot = join(w.scratch, 'real-formal');
  const child = join(realRoot, 'child');
  mkdirSync(realRoot, { mode: 0o700 });
  mkdirSync(child, { mode: 0o700 });
  symlinkSync(realRoot, join(w.home, '.pi-air'));
  assert.throws(() => installService({ ...w.target({ root: child }), relay: 'ws://127.0.0.1:3000' }),
    (error) => error.code === 'invalid_service_scope');

  const realAgent = join(w.scratch, 'real-pi');
  const agentChild = join(realAgent, 'agent', 'child');
  mkdirSync(join(realAgent, 'agent'), { recursive: true, mode: 0o700 });
  mkdirSync(agentChild, { mode: 0o700 });
  symlinkSync(realAgent, join(w.home, '.pi'));
  assert.throws(() => installService({ ...w.target({ agentDir: agentChild }), relay: 'ws://127.0.0.1:3000' }),
    (error) => error.code === 'invalid_service_scope');

  const worktrees = join(w.scratch, 'worktrees');
  const deck = join(w.home, '.pi-deck');
  mkdirSync(worktrees, { mode: 0o700 });
  symlinkSync(worktrees, deck);
  assert.throws(() => serviceStatus(w.target()), { code: 'invalid_service_scope' });
  assert.equal(w.launchctl.calls.length, 0);
});
