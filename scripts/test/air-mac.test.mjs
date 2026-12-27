import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { prepareMac, readBundle, runInstaller } from '../install-air.mjs';

const PACKAGE = '@yefengr/pi-air';
const SDK = '@earendil-works/pi-coding-agent';
const TUI = '@earendil-works/pi-tui';
const PROVIDERS = '@yefengr/pi-provider-manager';
const WORKTREES = '@yefengr/pi-worktree';
const ENTRY = 'dist/packed/cli/main.js';
const WORKER = 'dist/packed/worker/main.js';
const RELAY = 'wss://air-relay.yefengr.cn';
const TARGET = '1.0.0-rc.10';
const ARCHIVE = `pi-air-${TARGET}.tgz`;
const LABEL = 'com.pi-air.host';
const PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const READY = { identity_ok: true, node_ok: true, node_path_ok: true, sdk_ok: true, git_ok: true, sh_ok: true };
const SHA = 'a'.repeat(40);
const bytes = 'fixture archive, not tar or registry data';
const manifest = { version: TARGET, sha: SHA, archive: ARCHIVE, digest: createHash('sha256').update(bytes).digest('hex') };
const json = (file, data) => writeFile(file, JSON.stringify(data), { mode: 0o600 });
const missing = (path) => assert.rejects(lstat(path), { code: 'ENOENT' });

async function put(path, contents, options) {
  await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  await writeFile(path, contents, { mode: 0o600, ...options });
}

async function candidateAt(stage, version, { wrongPin = false } = {}) {
  const candidate = join(stage, 'lib/node_modules', PACKAGE);
  const entry = join(candidate, ENTRY);
  const worker = join(candidate, WORKER);
  const npmBin = join(stage, 'bin');
  await put(entry, 'fake CLI', { mode: 0o755 });
  await put(worker, 'fake Worker');
  await mkdir(npmBin, { recursive: true, mode: 0o755 });
  await symlink(entry, join(npmBin, 'pi-air'));
  const dependencies = { [SDK]: '1.10.0', [PROVIDERS]: '0.2.0', [WORKTREES]: '0.5.1' };
  await json(join(candidate, 'package.json'), { name: PACKAGE, version, bin: { 'pi-air': `./${ENTRY}` }, dependencies });
  for (const [name, pin] of Object.entries(dependencies)) {
    await put(join(candidate, 'node_modules', name, 'package.json'), JSON.stringify({ name,
      version: wrongPin && name === PROVIDERS ? '0.1.0' : pin, ...(name === SDK ? { dependencies: { [TUI]: '1.10.0' } } : {}) }));
  }
  const tui = join(candidate, 'node_modules', TUI);
  await put(join(tui, 'package.json'), JSON.stringify({ name: TUI, version: '1.10.0' }));
  return { stage, candidate, entry, worker, tui };
}

async function fixture(t, currentVersion) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'air-mac-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, 'pi-air 2');
  const version = 'v24.100.0';
  const prefix = join(home, '.nvm/versions/node', version);
  const node = join(prefix, 'bin/node');
  const cli = join(prefix, 'lib/node_modules', PACKAGE, ENTRY);
  const npm = join(prefix, 'lib/node_modules/npm/bin/npm-cli.js');
  const command = join(prefix, 'bin/pi-air');
  const scope = join(prefix, 'lib/node_modules/@yefengr');
  const product = join(home, '.pi-air');
  const root = join(product, 'host');
  const agent = join(product, 'agent');
  const lock = join(home, '.pi-air-install.lock');
  const plist = join(home, 'Library/LaunchAgents', `${LABEL}.plist`);
  const archive = join(dir, ARCHIVE);
  await put(join(dir, 'README.md'), 'fixture');
  for (const file of ['install.command', 'install-air.mjs', 'lib/air-mac.mjs', 'lib/release-host.mjs']) await put(join(dir, file), 'fixture');
  await writeFile(archive, bytes);
  await json(join(dir, 'manifest.json'), manifest);
  await put(node, 'fake node, never run', { mode: 0o755 });
  await put(npm, 'fake npm, never run');
  await symlink(npm, join(prefix, 'bin/npm'));
  if (currentVersion) {
    await mkdir(product, { mode: 0o700 });
    await mkdir(root, { mode: 0o700 });
    await mkdir(agent, { mode: 0o700 });
    await put(join(root, 'identity.json'), 'fake private identity');
    await put(plist, 'fake plist');
    await put(cli, 'fake installed CLI');
    await json(join(scope, 'pi-air/package.json'), { name: PACKAGE, version: currentVersion, bin: { 'pi-air': `./${ENTRY}` } });
    await symlink(cli, command);
  }
  const f = { home, dir, archive, root, node, prefix, npm, cli, scope, command, product, lock, plist,
    calls: [], messages: [], unavailable: 113, procs: `42 41 ${node} ${dir}/install-air.mjs\n41 1 zsh`,
    plistArgs: ['/usr/bin/env', '-i', `HOME=${home}`, `PATH=${PATH}`, node, '--no-warnings', cli,
      'run', '--data-dir', root, '--agent-dir', agent, '--relay', `${RELAY}/`],
    answer: async () => true, onInit: async () => {}, onPrepare: async () => {}, doctor: READY, status: { host_running: true, relay_online: true },
  };
  f.runtime = {
    uid: process.getuid(), pid: 42, platform: 'darwin', tty: true, home: () => home, version, node,
    env: { HOME: home, npm_config_registry: 'https://npm.invalid', https_proxy: 'fixture proxy' }, sleep: async () => {},
    async run(file, args, options) {
      assert.deepEqual(options.env, { HOME: home, PATH, LC_ALL: 'C' });
      assert.equal(options.cwd, home);
      if (file === '/bin/launchctl') {
        assert.equal(args[0], 'print');
        if (args[1] === `gui/${f.runtime.uid}`) return 'fake domain';
        assert.equal(args[1], `gui/${f.runtime.uid}/${LABEL}`);
        if (f.unavailable === 0) return `${args[1]} = {\r\n\tpath = ${f.jobPath ?? plist}\r\n\tstate = running\r\n}`;
        throw Object.assign(new Error('private command output'), { code: f.unavailable });
      }
      if (file === '/usr/bin/plutil') return JSON.stringify(f.plistArgs);
      if (file === '/bin/ps') return f.procs;
      assert.equal(file, node);
      assert.deepEqual(args.slice(0, 2), ['--no-warnings', cli]);
      const [a, b] = args.slice(2);
      const command = [a, b].filter(Boolean).join(' ');
      f.calls.push(command);
      if (command === 'init') { await f.onInit(); return '{"initialized":true}'; }
      if (command === 'doctor') return JSON.stringify(f.doctor);
      if (command === 'service install') {
        assert.deepEqual(args.slice(4, 7), ['--relay', RELAY, '--worker-env']);
        assert.deepEqual(JSON.parse(await readFile(args[7], 'utf8')), { PATH: `${dirname(node)}:${PATH}:/opt/homebrew/bin:/usr/local/bin` });
        return '{"installed":true}';
      }
      if (command === 'service start') return '{"loaded":true}';
      if (command === 'service status') return '{"installed":true,"loaded":true,"pid":614}';
      if (command === 'status') return JSON.stringify(f.status);
      assert.fail('unexpected mocked command');
    },
  };
  f.prepare = async ({ folder, archive: copy, version, node: receivedNode }) => {
    f.calls.push('prepare');
    assert.equal(node, receivedNode);
    assert.equal(version, TARGET);
    assert.notEqual(copy, archive);
    assert.equal((await lstat(copy)).mode & 0o777, 0o600);
    assert.equal(await readFile(copy, 'utf8'), bytes);
    await f.onPrepare();
    return candidateAt(join(folder, 'stage'), version);
  };
  f.install = (overrides = {}, args = []) => runInstaller(args, { dir, runtime: f.runtime, prepare: f.prepare,
    confirm: async (prompt) => { f.messages.push(prompt); return f.answer(prompt); }, log: line => f.messages.push(line), ...overrides });
  return f;
}

const filesToCheck = ['README.md', 'install.command', 'install-air.mjs', 'lib/air-mac.mjs', 'lib/release-host.mjs'];
test('严格校验清单、目录白名单和包摘要，仅忽略普通 .DS_Store', async t => {
  const f = await fixture(t);
  await writeFile(join(f.dir, '.DS_Store'), 'fixture');
  await writeFile(join(f.dir, 'lib/.DS_Store'), 'fixture');
  assert.deepEqual(readBundle(f.dir), manifest);
  const manifestPath = join(f.dir, 'manifest.json');
  for (const wrong of [{ archive: `../${ARCHIVE}` }, { sha: SHA.toUpperCase() }, { digest: manifest.digest.toUpperCase() },
    { version: '1.0.0-rc.1' }, { version: '1.0.0-rc.9007199254740992' }, { args: [] }]) {
    await json(manifestPath, { ...manifest, ...wrong });
    assert.throws(() => readBundle(f.dir), /安装包清单/);
  }
  await json(manifestPath, manifest);
  await writeFile(f.archive, 'wrong');
  assert.throws(() => readBundle(f.dir), /SHA-256/);
  await writeFile(f.archive, bytes);
  for (const file of filesToCheck) {
    const path = join(f.dir, file);
    await rename(path, join(f.home, 'outside'));
    await symlink(join(f.home, 'outside'), path);
    assert.throws(() => readBundle(f.dir), /目录内容/);
    await rm(path);
    await rename(join(f.home, 'outside'), path);
  }
  await writeFile(join(f.dir, 'lib/unexpected.mjs'), 'fixture');
  assert.throws(() => readBundle(f.dir), /目录内容/);
  await rm(join(f.dir, 'lib/unexpected.mjs'));
  await rm(join(f.dir, '.DS_Store'));
  await symlink(f.archive, join(f.dir, '.DS_Store'));
  assert.throws(() => readBundle(f.dir), /目录内容/);
});

test('初装在确认新版站点后，创建缺失 scope、移动预检包、按顺序 init、doctor、写服务并验活', async t => {
  const f = await fixture(t);
  await missing(f.scope);
  f.answer = async prompt => { assert.match(prompt, /独立终端.*新版站点已激活并验活/); assert.deepEqual(f.calls, []); return true; };
  await f.install();
  assert.deepEqual(f.calls, ['prepare', 'init', 'doctor', 'service install', 'service start', 'service status', 'status']);
  assert.equal(await realpath(f.command), f.cli);
  assert.match(f.messages.at(-1), /project add.*pair/);
  await missing(f.lock);
  assert.ok((await readdir(f.home)).every(name => !name.startsWith('.pi-air-install-')));
});

test('不明确确认时不准备；归档确认后变化或准备中出现残留时不覆盖', async t => {
  const first = await fixture(t);
  first.answer = async () => 'yes';
  await first.install();
  assert.deepEqual(first.calls, []);
  const drift = await fixture(t);
  drift.answer = async () => { await writeFile(drift.archive, 'modified'); return true; };
  await assert.rejects(drift.install(), /SHA-256/);
  assert.deepEqual(drift.calls, []);
  await missing(drift.lock);
  const raced = await fixture(t);
  raced.onPrepare = async () => mkdir(raced.product);
  await assert.rejects(raced.install(), /未写入 Host 包.*证据不完整/);
  assert.deepEqual(raced.calls, ['prepare']);
  await missing(raced.command);
});

test('初装失败保留安装现场，不清理已创建的身份、包或链接，也不输出个人路径', async t => {
  const f = await fixture(t);
  f.onInit = async () => put(join(f.root, 'identity.json'), 'fixture identity');
  f.doctor = { ...READY, sdk_ok: false };
  await assert.rejects(f.install(), error => {
    assert.match(error.message, /doctor 未通过.*不要重复安装.*service status/);
    assert.ok(!error.message.includes(f.home));
    return true;
  });
  assert.deepEqual(f.calls, ['prepare', 'init', 'doctor']);
  assert.equal(await readFile(join(f.root, 'identity.json'), 'utf8'), 'fixture identity');
  assert.equal(await realpath(f.command), f.cli);
  await missing(f.lock);
});

test('拒绝非 Mac、root、无 TTY、受管变量、自定义 nvm 和不受支持的 Node', async t => {
  const f = await fixture(t);
  f.runtime.home = () => assert.fail('rejected input should not use the real account');
  await assert.rejects(f.install({}, ['unexpected']), /无参数/);
  for (const changed of [{ platform: 'linux' }, { uid: 0 }, { tty: false }]) {
    await assert.rejects(f.install({ runtime: { ...f.runtime, ...changed } }), /独立终端/);
  }
  for (const key of ['PI_AIR_OTHER', 'PI_DECK_TEST', 'PI_CODING_AGENT_SESSION_DIR', 'PI_SESSION_FILE',
    'PI_PACKAGE_DIR', 'PI_MANAGED_INSTALL_ROOT', 'PI_SELF_UPDATE_COMMAND', 'NODE_OPTIONS', 'NODE_PATH']) {
    await assert.rejects(f.install({ runtime: { ...f.runtime, env: { HOME: f.home, [key]: '' } } }), /受管/);
  }
  f.runtime.home = () => f.home;
  await assert.rejects(f.install({ runtime: { ...f.runtime, env: { HOME: f.home, NVM_DIR: '/other' } } }), /默认账户目录/);
  for (const version of ['v24.19.8', 'v25.0.0']) {
    await assert.rejects(f.install({ runtime: { ...f.runtime, version } }), /Node 24.20/);
  }
  await missing(f.lock);
  assert.deepEqual(f.calls, []);
});

for (const [label, change, message] of [
  ['产品根残留', f => mkdir(f.product), /安装证据不完整/],
  ['scope 链接', f => symlink(f.dir, f.scope), /安装目录/],
  ['scope 权限', async f => { await mkdir(f.scope); await chmod(f.scope, 0o777); }, /安装目录/],
  ['LaunchAgent 锁', f => mkdir(join(dirname(f.plist), `.${LABEL}.lock`), { recursive: true, mode: 0o700 }), /独立维护锁/],
  ['孤立 LaunchAgent', f => { f.unavailable = 0; }, /安装证据不完整/],
  ['LaunchAgent 探测失败', f => { f.unavailable = 1; }, /无法核对/],
  ['其他 nvm 版本', f => put(join(dirname(f.prefix), 'v24.20.0/bin/pi-air'), 'fixture'), /其他 nvm/],
  ['旧 Deck 仍在线', f => { f.procs += '\n81 1 /usr/local/bin/pi-deck run'; }, /旧 Deck/],
  ['上级仍是旧 Deck', f => { f.procs = f.procs.replace('41 1 zsh', '41 1 /usr/local/bin/pi-deck run'); }, /旧 Deck/],
]) {
  test(`${label}阻止新装`, async t => {
    const f = await fixture(t);
    await change(f);
    await assert.rejects(f.install(), message);
    assert.deepEqual(f.calls, []);
    await missing(f.lock);
  });
}

test('同版不交互、不重复安装，数字比较阻止 rc.11 降为 rc.10；拒绝不同 Node 或非 RC 包', async t => {
  const same = await fixture(t, TARGET);
  same.answer = () => assert.fail('same-version should not prompt');
  await same.install();
  assert.match(same.messages[0], /无需重复安装/);
  for (const [version, message] of [['1.0.0-rc.11', /不允许降级/], ['1.0.0', /不是可升级/]]) {
    const f = await fixture(t, version);
    await assert.rejects(f.install(), message);
    assert.deepEqual(f.calls, []);
  }
  const wrong = await fixture(t, '1.0.0-rc.9');
  wrong.plistArgs[4] = '/other/node';
  await assert.rejects(wrong.install(), /不属于当前 Node/);
  wrong.unavailable = 0;
  wrong.jobPath = '/other/not-the-owned.plist';
  await assert.rejects(wrong.install(), /安装证据不完整/);
});

test('锁独占；不会夺取既有锁或删除异常留下的非空锁', async t => {
  const f = await fixture(t);
  await mkdir(f.lock, { mode: 0o700 });
  await assert.rejects(f.install(), /不会抢锁/);
  assert.ok((await lstat(f.lock)).isDirectory());
  await rm(f.lock, { recursive: true });
  f.answer = async () => {
    assert.equal((await lstat(f.lock)).mode & 0o777, 0o700);
    await assert.rejects(f.install(), /已有安装锁/);
    await writeFile(join(f.lock, 'sentinel'), 'fixture');
    return false;
  };
  await assert.rejects(f.install(), /不能清理本次空安装锁/);
  assert.equal(await readFile(join(f.lock, 'sentinel'), 'utf8'), 'fixture');
});

for (const confirmWindow of [true, false]) {
  test(`升级仅转交事务和离线确认；用户${confirmWindow ? '明确确认' : '取消'}`, async t => {
    const f = await fixture(t, '1.0.0-rc.9');
    const folder = await mkdtemp(join(f.home, 'mock-transaction-'));
    f.unavailable = 0;
    f.answer = async prompt => prompt.includes('任务、队列') || confirmWindow;
    const cancelled = new Error('mock transaction cancelled');
    const offered = f.install({ async switchRcHost(options) {
      f.calls.push('transaction');
      assert.equal(options.currentVersion, '1.0.0-rc.9');
      assert.equal(options.version, TARGET);
      assert.equal(options.node, f.node);
      assert.equal(options.relay, RELAY);
      assert.equal('activate' in options, false);
      assert.equal(await readFile(options.archive, 'utf8'), bytes);
      const candidate = await options.prepare(folder);
      assert.deepEqual([candidate.stage, candidate.candidate], [join(folder, 'stage'), join(folder, 'stage/lib/node_modules', PACKAGE)]);
      f.calls.push('stopped');
      assert.equal(await options.confirmOfflineWindow(), confirmWindow);
      if (!confirmWindow) throw cancelled;
    } });
    if (confirmWindow) await offered; else await assert.rejects(offered, error => error === cancelled);
    assert.match(f.messages[1], /暂停新操作.*任务、队列、后台操作和传输/);
    assert.match(f.messages[2], /旧服务已停稳.*另一独立终端人工激活新版站点并验活/);
    assert.deepEqual(f.calls, ['transaction', 'prepare', 'stopped']);
    assert.equal(await readFile(join(f.root, 'identity.json'), 'utf8'), 'fake private identity');
    await missing(f.lock);
  });
}

for (const failure of [undefined, 'native', 'dependency']) {
  test(`prepareMac 在隔离环境预检，${failure ?? '返回标准目录'}`, async t => {
    const f = await fixture(t);
    const folder = await mkdtemp(join(f.home, 'prepared-'));
    const stage = join(folder, 'stage');
    const calls = [];
    const runtime = { uid: f.runtime.uid, home: () => assert.fail('prepare must not use real account'), env: f.runtime.env,
      async run(file, args, options) {
        assert.equal(file, f.node);
        const optionsHome = options.env.HOME;
        assert.equal(dirname(optionsHome), folder);
        assert.deepEqual(options.env, { HOME: optionsHome, PATH: `${dirname(f.node)}:${PATH}`, LC_ALL: 'C', TMPDIR: optionsHome });
        if (args[0] === f.npm) {
          calls.push('install');
          assert.equal(options.timeout, 300_000);
          assert.equal(options.cwd, optionsHome);
          assert.ok(args.includes('--global') && args.includes('--ignore-scripts') && !args.includes('--offline'));
          assert.equal(args[args.indexOf('--prefix') + 1], stage);
          assert.equal(args.at(-1), f.archive);
          for (const config of ['user', 'global']) {
            const path = args.find(arg => arg.startsWith(`--${config}config=`)).split('=')[1];
            assert.equal(path, join(optionsHome, `${config}.npmrc`));
            assert.equal(await readFile(path, 'utf8'), '');
          }
          await candidateAt(stage, TARGET, { wrongPin: failure === 'dependency' });
          return '';
        }
        const candidate = join(stage, 'lib/node_modules', PACKAGE);
        if (args.includes('--check')) {
          calls.push('worker');
          assert.equal(args.at(-1), join(candidate, WORKER));
          return '';
        }
        if (args.includes('--eval')) {
          calls.push('native/SDK/managed');
          assert.equal(options.cwd, dirname(join(candidate, WORKER)));
          assert.match(args[3], /darwin-platform\.node/);
          assert.match(args[3], /pi-provider-manager.*pi-worktree/);
          if (failure === 'native') throw new Error(`private native error ${options.cwd}`);
          return '';
        }
        calls.push('cli');
        assert.deepEqual(args, ['--no-warnings', join(candidate, ENTRY), '--help']);
        return 'pi-air fixture help';
      },
    };
    const prepared = prepareMac({ folder, archive: f.archive, version: TARGET, node: f.node }, runtime);
    if (failure) {
      await assert.rejects(prepared, error => {
        assert.match(error.message, failure === 'native' ? /原生组件.*预检未通过/ : /依赖与锁定版本不符/);
        assert.ok(!error.message.includes(f.home));
        return true;
      });
    } else {
      assert.deepEqual(await prepared, { stage, candidate: join(stage, 'lib/node_modules', PACKAGE) });
    }
    assert.deepEqual(calls, failure === 'dependency' ? ['install'] : ['install', 'worker', 'native/SDK/managed', ...(!failure ? ['cli'] : [])]);
    assert.deepEqual(await readdir(folder), ['stage']);
    await missing(f.product);
    await missing(f.scope);
  });
}
