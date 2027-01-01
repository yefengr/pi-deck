import assert from 'node:assert/strict';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, realpath, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import test from 'node:test';
import { checkHost, historyContext, noOtherRcWriter, noOtherWriter, switchHost, switchRcHost } from '../lib/release-host.mjs';

const RELAY = 'wss://release.example.invalid/';
const VERSION = '2.0.0';
const OLD = '1.0.0';
const RC_RELAY = 'wss://air-relay.yefengr.cn';
const RC_OLD = '1.0.0-rc.9';
const RC_VERSION = '1.0.0-rc.10';
const LABEL = 'com.pi-air.host';
const PACKAGE = '@yefengr/pi-air';
const ENTRY = 'dist/packed/cli/main.js';
const PID = 501;
const NEW_PID = 502;
const DOCTOR = { identity_ok: true, node_ok: true, node_path_ok: true, sdk_ok: true, git_ok: true, sh_ok: true };
const OLD_PLIST = '<key>ExitTimeOut</key>\n<integer>20</integer>\n<key>KeepAlive</key>\n<true/>';
const NEW_PLIST = OLD_PLIST.replace('<integer>20</integer>', '<integer>70</integer>');

async function packageAt(pkg, version, piAirDataFormat) {
  const cli = join(pkg, ENTRY);
  await mkdir(dirname(cli), { recursive: true });
  await writeFile(cli, 'fake CLI, never executed');
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: PACKAGE, version, piAirDataFormat, bin: { 'pi-air': `./${ENTRY}` } }));
}

async function stagePackage(folder, version, piAirDataFormat) {
  const stage = join(folder, 'stage');
  const candidate = join(stage, 'lib', 'node_modules', PACKAGE);
  await packageAt(candidate, version, piAirDataFormat);
  await mkdir(join(stage, 'bin'));
  await symlink(relative(join(stage, 'bin'), join(candidate, ENTRY)), join(stage, 'bin', 'pi-air'));
  return { stage, candidate };
}

async function fixture(t, { loaded = true, rc = false, format = 2, legacy = false } = {}) {
  const old = rc ? RC_OLD : OLD;
  const version = rc ? RC_VERSION : VERSION;
  const relay = rc ? RC_RELAY : RELAY;
  const relayUrl = new URL(relay).href;
  const home = await mkdtemp(join(await realpath(tmpdir()), 'release-host-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const productRoot = join(home, '.pi-air');
  const root = join(productRoot, 'host');
  const agent = join(productRoot, 'agent');
  const worktrees = join(productRoot, 'worktrees');
  const sessions = join(agent, 'sessions');
  const oldRoot = join(home, '.pi-deck');
  const terminalAgent = join(home, '.pi', 'agent');
  const plist = join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
  const prefix = join(home, '.nvm', 'versions', 'node', 'v24.22.3');
  const node = join(prefix, 'bin', 'node');
  const npm = join(prefix, 'bin', 'npm');
  const npmScript = join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const pkg = join(prefix, 'lib', 'node_modules', PACKAGE);
  const archive = join(home, 'candidate.tgz');
  const path = join(root, 'state.json');
  const socket = join(root, 'air.sock');
  const original = join(sessions, 'original.jsonl');
  const plistArgs = ['/usr/bin/env', '-i', `HOME=${home}`, 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', node, '--no-warnings',
    join(pkg, ENTRY), 'run', '--data-dir', root, '--agent-dir', agent, '--relay', relayUrl];
  const state = {
    format, deviceId: 'test-identity', aclRevision: 2, owners: [{ publicKey: 'test-owner' }], projects: [], operations: [],
    slots: [{ slot_id: 'a', session_id: 'b', state: 'stopped', stopRequested: true }],
  };
  await mkdir(productRoot, { mode: 0o700 });
  await mkdir(root, { mode: 0o700 });
  for (const dir of [dirname(node), dirname(npmScript), dirname(plist), sessions, worktrees, oldRoot, terminalAgent]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(agent, 'auth.json'), 'fake Air credentials', { mode: 0o600 });
  await writeFile(join(agent, 'provider-manager.json'), 'fake Air provider settings', { mode: 0o600 });
  await writeFile(join(oldRoot, 'legacy.json'), 'fake Deck marker');
  await writeFile(join(terminalAgent, 'auth.json'), 'fake Pi credentials');
  await writeFile(join(worktrees, 'worktree.txt'), 'fake worktree marker');
  await packageAt(pkg, old, legacy ? undefined : format);
  await writeFile(node, 'fake Node, never executed');
  await writeFile(npmScript, 'fake npm, never executed');
  await symlink(npmScript, npm);
  await symlink(join(pkg, ENTRY), join(prefix, 'bin', 'pi-air'));
  await writeFile(archive, 'fake archive');
  await writeFile(plist, OLD_PLIST);
  await writeFile(join(root, 'identity.json'), 'fixture identity, never print');
  await writeFile(join(root, 'worker-env.json'), '{}', { mode: 0o600 });
  await writeFile(join(root, 'lock.db'), '');
  await writeFile(path, JSON.stringify(state), { mode: 0o600 });
  await writeFile(original, 'original session content');
  if (loaded) await writeFile(socket, 'fixture socket marker');
  const f = {
    home, path, state, root, productRoot, agent, worktrees, sessions, oldRoot, terminalAgent, socket, plist, plistArgs,
    loaded, node, npm, archive, pkg,
    nowPid: loaded ? PID : undefined, ownerRunning: false, extraProcesses: [], calls: [],
    selfCommand: rc ? `${node} ${home}/Downloads/pi-air 2/install-air.mjs` : 'node release.mjs --host',
    onPrepare: async () => {}, onStop: async () => {}, onCopy: async () => {}, onInstall: async () => {}, onStart: async () => {},
    candidateVersion: version, candidateFormat: format, doctor: DOCTOR, relayOnline: true,
    stateFormatStatus: () => legacy && f.loaded && f.nowPid === PID ? undefined : state.format,
    afterStage: async () => {},
    async version() { return JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8')).version; },
    async save() { await writeFile(path, JSON.stringify(state)); },
    async releaseDirs() { return (await readdir(home)).filter((name) => name.startsWith('.pi-air-release-')); },
    async backup() {
      const dirs = await f.releaseDirs();
      assert.equal(dirs.length, 1);
      return join(home, dirs[0]);
    },
  };
  f.runtime = {
    platform: 'darwin', uid: process.getuid(), home: () => home, pid: 42,
    env: { HOME: home, PATH: '/untrusted/workspace/node_modules/.bin' },
    sleep: async () => {}, exists: (pid) => f.ownerRunning || pid === f.nowPid,
    async run(file, args, options) {
      assert.equal(options.env.HOME, home);
      assert.ok(options.cwd === home || dirname(options.cwd) === home);
      assert.doesNotMatch(options.env.PATH, /workspace/);
      if (file === '/usr/bin/plutil') {
        assert.deepEqual(args, ['-extract', 'ProgramArguments', 'json', '-o', '-', plist]);
        return JSON.stringify(plistArgs);
      }
      if (file === '/bin/ps') {
        return [`42 ${f.parent ?? 41} ${f.selfCommand}`, '41 1 zsh',
          ...(f.nowPid ? [`${f.nowPid} 1 ${f.hostCommand ?? `${node} --no-warnings ${join(pkg, ENTRY)} run --data-dir ${root}`}`] : []), ...f.extraProcesses].join('\n');
      }
      if (file === '/bin/cp') {
        assert.equal(args[0], '-cpPR');
        assert.ok(args[1].startsWith(`${home}/`) && args[2].startsWith(`${home}/.pi-air-release-`));
        assert.equal(f.loaded, false);
        f.calls.push(`backup:${basename(args[1])}`);
        await f.onCopy();
        await cp(args[1], args[2], { recursive: true, verbatimSymlinks: true });
        return '';
      }
      assert.equal(file, node);
      if (args[0] === npm) {
        for (const arg of ['install', '--global', '--offline', '--ignore-scripts', archive]) assert.ok(args.includes(arg));
        const config = name => args.find(a => a.startsWith(`--${name}config=`)).split('=')[1];
        assert.notEqual(config('user'), config('global'), 'npm 拒绝重复加载同一份配置');
        const stage = args[args.indexOf('--prefix') + 1];
        assert.ok(stage.startsWith(`${home}/.pi-air-release-`));
        f.calls.push('prepare');
        await f.onPrepare();
        f.prepared = await stagePackage(dirname(stage), f.candidateVersion, f.candidateFormat);
        await f.afterStage();
        return '';
      }
      assert.equal(args[0], '--no-warnings');
      assert.ok(args[1].startsWith(`${home}/`) && args[1].endsWith(ENTRY));
      const cmd = args.slice(2).join(' ');
      if (cmd === '--help') return 'fake CLI help';
      assert.equal(options.timeout, cmd === 'service stop' ? 90_000 : 30_000);
      if (cmd === 'service status') {
        if (await f.version() === old) assert.equal(await readFile(plist, 'utf8'), OLD_PLIST, '旧 CLI 只认领原安装格式');
        if (f.unknownStatus) {
          f.unknownStatus = false;
          return '{"installed":false}';
        }
        return JSON.stringify({ installed: true, loaded: f.loaded, ...(f.nowPid ? { pid: f.nowPid } : {}) });
      }
      if (cmd === 'status') {
        return JSON.stringify({ host_running: f.loaded, relay_online: f.loaded && f.relayOnline,
          active_workers: f.loaded ? state.slots.filter((slot) => slot.state === 'ready').length : 0,
          state_format: f.stateFormatStatus(), acl_revision: state.aclRevision, registered_slots: state.slots.length,
          unknown_slots: state.slots.filter((slot) => slot.state === 'unknown').length });
      }
      if (cmd === 'service stop') {
        f.calls.push('stop');
        f.loaded = false;
        f.nowPid = undefined;
        await rm(socket);
        await f.onStop();
        return '{"loaded":false}';
      }
      if (cmd === 'doctor') return JSON.stringify(f.doctor);
      if (cmd === `service install --relay ${relayUrl}`) {
        assert.equal(f.loaded, false);
        assert.equal(await f.version(), version);
        f.calls.push('install');
        await writeFile(plist, NEW_PLIST);
        await f.onInstall();
        return '{"installed":true}';
      }
      if (cmd === 'service start') {
        assert.equal(await readFile(plist, 'utf8'), await f.version() === old ? OLD_PLIST : NEW_PLIST);
        f.calls.push(`start:${await f.version()}`);
        f.loaded = true;
        f.nowPid = NEW_PID;
        await writeFile(socket, 'fake socket marker');
        await f.onStart();
        return '{"loaded":true}';
      }
      assert.fail(`Unexpected fake command: ${cmd}`);
    },
  };
  f.switch = (activate = async () => { f.calls.push('activate'); }) => switchHost({ archive, version: VERSION, relay, activate }, f.runtime);
  f.prepareRc = async (folder) => {
    f.calls.push('prepare-online');
    const prepared = await stagePackage(folder, f.candidateVersion, f.candidateFormat);
    f.prepared = prepared;
    await f.onPrepare();
    await f.afterStage();
    return prepared;
  };
  f.switchRc = (confirm = async () => true, overrides = {}) => switchRcHost({ archive, version, relay, node, currentVersion: old,
    prepare: f.prepareRc, confirmOfflineWindow: async () => { f.calls.push('window'); return confirm(); }, ...overrides }, f.runtime);
  return f;
}

for (const loaded of [true, false]) {
  test(`只读预检并从${loaded ? '在线零 Worker' : '已正常停止'}切换，先切远端再启动`, async (t) => {
    const f = await fixture(t, { loaded });
    assert.deepEqual(await checkHost(RELAY, f.runtime), { loaded });
    assert.deepEqual(f.calls, []);
    await f.switch(async () => {
      f.calls.push('activate');
      assert.equal(f.loaded, false);
      assert.equal(await f.version(), VERSION);
    });
    assert.deepEqual(f.calls, ['prepare', ...(loaded ? ['stop'] : []), 'backup:host', `backup:${LABEL}.plist`, 'backup:sessions',
      'backup:auth.json', 'backup:provider-manager.json', 'install', 'activate', `start:${VERSION}`]);
    const backup = await f.backup();
    assert.equal(await readFile(f.plist, 'utf8'), NEW_PLIST);
    assert.equal(await readFile(join(backup, `${LABEL}.plist`), 'utf8'), OLD_PLIST);
    assert.equal(await readFile(join(backup, 'sessions', 'original.jsonl'), 'utf8'), 'original session content');
    assert.equal(await readFile(join(backup, 'host', 'state.json'), 'utf8'), JSON.stringify(f.state));
    assert.equal(JSON.parse(await readFile(join(backup, 'package', 'package.json'), 'utf8')).version, OLD);
    assert.equal((await lstat(backup)).mode & 0o777, 0o700);
    assert.equal((await lstat(join(backup, 'agent'))).mode & 0o777, 0o700);
    assert.equal(await readFile(join(backup, 'agent', 'auth.json'), 'utf8'), 'fake Air credentials');
    assert.equal(await readFile(join(backup, 'agent', 'provider-manager.json'), 'utf8'), 'fake Air provider settings');
    assert.equal(await readFile(join(f.terminalAgent, 'auth.json'), 'utf8'), 'fake Pi credentials');
    assert.equal(await readFile(join(f.oldRoot, 'legacy.json'), 'utf8'), 'fake Deck marker');
    assert.equal(await readFile(join(f.worktrees, 'worktree.txt'), 'utf8'), 'fake worktree marker');
    assert.deepEqual((await readdir(backup)).sort(), [`${LABEL}.plist`, 'agent', 'host', 'package', 'sessions'].sort());
  });
}

for (const [name, change, reason] of [
  ['在线 Worker 即使 ready', async (f) => { f.state.slots[0].state = 'ready'; await f.save(); }, /零在线 Worker/],
  ['unknown', async (f) => { f.state.slots[0].state = 'unknown'; await f.save(); }, /未知写入者/],
  ['未结算请求', async (f) => { f.state.operations.push({ status: 'intent' }); await f.save(); }, /未结算/],
  ['工作树迁移', async (f) => { f.state.slots[0].workspaceLease = {}; await f.save(); }, /未结算/],
  ['正在传输的附件', async (f) => {
    const dir = join(f.root, 'attachments', '.reservations');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'upload'), 'fixture');
  }, /附件仍在传输/],
  ['并行 Pi', async (f) => { f.extraProcesses.push('400 1 /usr/local/bin/pi --continue'); }, /其他 Pi/],
  ['并行 Air', async (f) => { f.extraProcesses.push('400 1 /usr/local/bin/pi-air run'); }, /其他 Pi/],
  ['并行旧 Deck', async (f) => { f.extraProcesses.push('400 1 /usr/local/bin/pi-deck run'); }, /旧 Deck/],
  ['运行旧 Deck 打包 Worker', async (f) => {
    f.extraProcesses.push('400 1 /usr/local/bin/node /lib/node_modules/@yefengr/pi-deck/dist/packed/worker/main.js');
  }, /旧 Deck/],
  ['来自旧服务进程的终端', async (f) => {
    f.parent = 400;
    f.extraProcesses.push('400 1 /usr/local/bin/node /lib/node_modules/@yefengr/pi-deck/dist/packed/cli/main.js run');
  }, /旧 Deck/],
  ['调用者的上级 Host', async (f) => { f.parent = PID; }, /上级服务/],
  ['已加载但运行的是别的 CLI', async (f) => { f.hostCommand = '/workspace/node_modules/.bin/pi-air run'; }, /不是预期全局安装/],
  ['Relay 配置不符', async (f) => { f.plistArgs[13] = 'wss://other.example.invalid/'; }, /路径或 Relay/],
  ['Store 未落在 host 子目录', async (f) => { f.plistArgs[9] = f.productRoot; }, /路径或 Relay/],
  ['agent 指向旧 Pi 目录', async (f) => { f.plistArgs[11] = f.terminalAgent; }, /路径或 Relay/],
  ['产品根不是私有目录', async (f) => { await chmod(f.productRoot, 0o755); }, /属主或权限/],
  ['默认 Store 目录是旧 Deck 的链接', async (f) => {
    await rm(f.root, { recursive: true });
    await symlink(f.oldRoot, f.root);
  }, /默认规范目录/],
  ['agent 是终端 Pi 目录的链接', async (f) => {
    await rm(f.agent, { recursive: true });
    await symlink(f.terminalAgent, f.agent);
  }, /默认规范目录/],
  ['工作树路径是别名', async (f) => {
    await rm(f.worktrees, { recursive: true });
    await symlink(f.oldRoot, f.worktrees);
  }, /默认规范目录/],
  ['凭据是终端 Pi 文件的链接', async (f) => {
    const path = join(f.agent, 'auth.json');
    await rm(path);
    await symlink(join(f.terminalAgent, 'auth.json'), path);
  }, /属主独占的普通文件/],
]) {
  test(`${name}阻止预检与切换`, async (t) => {
    const f = await fixture(t);
    await change(f);
    await assert.rejects(checkHost(RELAY, f.runtime), reason);
    await assert.rejects(f.switch(), reason);
    assert.deepEqual(f.calls, []);
  });
}

test('尚无原生会话时仍备份 Air 用户配置', async t => {
  const f = await fixture(t, { loaded: false });
  await rm(f.sessions, { recursive: true });
  assert.deepEqual(await checkHost(RELAY, f.runtime), { loaded: false });
  await f.switch();
  assert.ok(!f.calls.includes('backup:sessions'));
  const backup = await f.backup();
  assert.equal(await readFile(join(backup, 'agent', 'auth.json'), 'utf8'), 'fake Air credentials');
});

test('拒绝未加载但仍有 socket 的安装，也拒绝未确认旧进程退出', async (t) => {
  const f = await fixture(t, { loaded: false });
  await writeFile(f.socket, 'stale socket fixture');
  await assert.rejects(checkHost(RELAY, f.runtime), /控制 socket/);
  await rm(f.socket);
  await rm(join(f.root, 'lock.db'));
  await assert.rejects(checkHost(RELAY, f.runtime), /登记锁缺失/);
  assert.ok(!(await readdir(f.root)).includes('lock.db'));
  assert.deepEqual(f.calls, []);
  const running = await fixture(t);
  running.onStop = async () => { running.ownerRunning = true; };
  await assert.rejects(running.switch(), /未确认旧 Host 进程/);
  assert.deepEqual(running.calls, ['prepare', 'stop']);
});

test('准备依赖后重新核对活动；候选版本错误也不停机', async (t) => {
  const f = await fixture(t);
  f.onPrepare = async () => { f.state.slots[0].state = 'ready'; await f.save(); };
  await assert.rejects(f.switch(), /零在线 Worker.*未停机/);
  assert.deepEqual(f.calls, ['prepare']);
  const wrong = await fixture(t);
  wrong.candidateVersion = '3.0.0';
  await assert.rejects(wrong.switch(), /版本或入口不符.*未停机/);
  assert.deepEqual(wrong.calls, ['prepare']);
  const uncached = await fixture(t);
  uncached.onPrepare = async () => { throw new Error('fake npm cache error'); };
  await assert.rejects(uncached.switch(), /npm 离线准备失败.*未停机/);
  assert.deepEqual(uncached.calls, ['prepare']);
});

for (const rc of [false, true]) {
  for (const [name, format, candidate, reason] of [
    ['候选无格式', 2, undefined, /缺少 piAirDataFormat/],
    ['候选格式未知', 2, 3, /数据格式证据不符/],
    ['跨格式升级', 1, 2, /自动切换只支持同格式/],
    ['跨格式降级', 2, 1, /自动切换只支持同格式/],
  ]) {
    test(`${rc ? '内部 RC' : '正式 npm'}：${name}在停机和激活前拒绝`, async t => {
      const f = await fixture(t, { rc, format, legacy: format === 1 });
      f.candidateFormat = candidate;
      await assert.rejects(rc ? f.switchRc() : f.switch(), reason);
      assert.deepEqual(f.calls, [rc ? 'prepare-online' : 'prepare']);
      assert.deepEqual(await f.releaseDirs(), []);
      assert.equal(await f.version(), rc ? RC_OLD : OLD);
      assert.equal(f.loaded, true);
    });
  }
}

test('重复声明、候选包清单链接、CLI 格式冲突及未收尾迁移凭据均拒绝', async t => {
  const duplicate = await fixture(t);
  duplicate.afterStage = async () => {
    const path = join(duplicate.prepared.candidate, 'package.json');
    const text = await readFile(path, 'utf8');
    await writeFile(path, `${text.slice(0, -1)},${String.raw`"piAirData\u0046ormat"`}:1}`);
  };
  await assert.rejects(duplicate.switch(), /数据格式证据不符.*未停机/);
  assert.deepEqual(duplicate.calls, ['prepare']);

  const linked = await fixture(t, { rc: true });
  linked.afterStage = async () => {
    const path = join(linked.prepared.candidate, 'package.json');
    await rm(path);
    await symlink(join(linked.pkg, 'package.json'), path);
  };
  await assert.rejects(linked.switchRc(), /不能独立移入.*未停机/);
  assert.deepEqual(linked.calls, ['prepare-online']);

  const conflicting = await fixture(t);
  conflicting.stateFormatStatus = () => 1;
  await assert.rejects(conflicting.switch(), /数据格式证据不符.*未停机/);
  conflicting.stateFormatStatus = () => undefined;
  await assert.rejects(conflicting.switch(), /数据格式证据不符.*未停机/);
  await writeFile(join(conflicting.root, 'state.maintenance-migration.json'), '{}');
  await assert.rejects(conflicting.switch(), /残留登记写入文件.*未停机/);
  assert.deepEqual(conflicting.calls, []);
});

test('正式候选声明在备份后漂移，恢复旧 Host 且不激活远端', async t => {
  const f = await fixture(t);
  f.onCopy = async () => {
    if (f.calls.at(-1) !== 'backup:provider-manager.json') return;
    await packageAt(f.prepared.candidate, VERSION, 1);
  };
  await assert.rejects(f.switch(), /清单已变化.*已恢复旧 Host/);
  assert.equal(await f.version(), OLD);
  assert.ok(!f.calls.includes('activate'));
});

test('activate 可能已经部分切换，错误不回滚包、不启动、不泄露细节', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.switch(async () => {
    f.calls.push('activate');
    throw new Error(`secret path ${f.home}`);
  }), (error) => {
    assert.match(error.message, /未启动 Host.*远端可能已切换/);
    assert.doesNotMatch(error.message, /secret path|release-host-test-/);
    return true;
  });
  assert.equal(f.calls.filter((call) => call === 'activate').length, 1);
  assert.ok(f.calls.every((call) => !call.startsWith('start:')));
  assert.equal(await f.version(), VERSION);
  assert.equal(f.loaded, false);
});

test('离线备份或安装失败先核对状态，再安全恢复已在线旧包', async (t) => {
  const copy = await fixture(t);
  copy.onCopy = async () => { throw new Error('fake copy error'); };
  await assert.rejects(copy.switch(), /离线备份失败.*已恢复旧 Host/);
  assert.deepEqual(copy.calls, ['prepare', 'stop', 'backup:host', `start:${OLD}`]);
  const install = await fixture(t);
  install.onInstall = async () => { throw new Error('fake install error'); };
  await assert.rejects(install.switch(), /安装新版失败.*已恢复旧 Host/);
  assert.equal(install.calls.at(-1), `start:${OLD}`);
  assert.equal(await install.version(), OLD);
  assert.equal(await readFile(install.plist, 'utf8'), OLD_PLIST, '安装写入新期限后失败，回退须还原旧服务配置');
  assert.ok(!install.calls.includes('activate'));
});

test('离线备份时退出期限被并发改动也不接受为原配置，不覆盖现场', async t => {
  const f = await fixture(t);
  f.onCopy = async () => {
    if (f.calls.at(-1) === `backup:${LABEL}.plist`) await writeFile(f.plist, NEW_PLIST);
  };
  await assert.rejects(f.switch(), /离线备份失败.*未确认旧 Host 恢复/);
  assert.equal(await readFile(f.plist, 'utf8'), NEW_PLIST);
  assert.equal(await f.version(), OLD);
  assert.ok(!f.calls.includes('install'));
  assert.ok(!f.calls.some(call => call === 'activate' || call.startsWith('start:')));
});

test('备份凭据时如果原件变化便停止切换，不回写凭据或打印内容', async t => {
  const f = await fixture(t);
  const auth = join(f.agent, 'auth.json');
  f.onCopy = async () => {
    if (f.calls.at(-1) === 'backup:auth.json') await writeFile(auth, 'changed secret credentials');
  };
  await assert.rejects(f.switch(), error => {
    assert.match(error.message, /离线备份失败.*未确认旧 Host 恢复/);
    assert.doesNotMatch(error.message, /changed secret credentials/);
    return true;
  });
  assert.equal(await readFile(auth, 'utf8'), 'changed secret credentials');
  assert.equal(await f.version(), OLD);
  assert.ok(!f.calls.some(call => call === 'install' || call === 'activate' || call.startsWith('start:')));
});

test('安装失败且授权已变化时，不覆盖登记或启动不确定版本', async (t) => {
  const f = await fixture(t);
  f.onInstall = async () => {
    f.state.aclRevision++;
    await f.save();
    throw new Error('fake install error');
  };
  await assert.rejects(f.switch(), /未确认旧 Host 恢复/);
  assert.ok(!f.calls.some((call) => call === 'activate' || call.startsWith('start:')));
  assert.equal(JSON.parse(await readFile(f.path, 'utf8')).aclRevision, 3);
});

for (const file of ['identity.json', 'worker-env.json', 'settings.json', 'plist']) {
  test(`安装时 ${file} 发生非退出期限变化，保留现场且不启动`, async t => {
    const f = await fixture(t);
    const path = file === 'plist' ? f.plist : join(f.root, file);
    f.onInstall = async () => { await writeFile(path, 'changed configuration'); };
    await assert.rejects(f.switch(), /安装新版失败.*未确认旧 Host 恢复/);
    assert.equal(await readFile(path, 'utf8'), 'changed configuration');
    assert.ok(!f.calls.some(call => call === 'activate' || call.startsWith('start:')));
  });
}

test('离线备份允许旧环境缺失，但拒绝身份缺失和链接形式的旧环境', async t => {
  const fresh = await fixture(t);
  const legacy = 'worker-env.json';
  await rm(join(fresh.root, legacy));
  await fresh.switch();
  await assert.rejects(lstat(join(await fresh.backup(), 'host', legacy)), { code: 'ENOENT' });
  await assert.rejects(lstat(join(fresh.root, legacy)), { code: 'ENOENT' });

  const bad = await fixture(t);
  await rm(join(bad.root, legacy));
  await symlink('identity.json', join(bad.root, legacy));
  await assert.rejects(bad.switch(), /配置缺失.*未停机/u);
  await rm(join(bad.root, legacy));
  await rm(join(bad.root, 'identity.json'));
  await assert.rejects(bad.switch(), /身份.*未停机/u);
  assert.deepEqual(bad.calls, []);
});

test('原 Mac 升级在成功启动后才提示；备份原件，取消、失败和捕获输出时不写标记', async t => {
  const legacy = 'worker-env.json';
  const marker = '.worker-env-notified';
  const config = JSON.stringify({ NODE_EXTRA_CA_CERTS: '/private/fixture-secret.pem' });
  const setup = async noticeTTY => {
    const f = await fixture(t, { rc: true });
    await writeFile(join(f.root, legacy), config);
    f.notices = [];
    Object.assign(f.runtime, { noticeTTY, writeNotice: text => f.notices.push(text) });
    f.onStart = () => assert.rejects(lstat(join(f.root, marker)), { code: 'ENOENT' });
    return f;
  };
  const success = await setup(true);
  await success.switchRc();
  assert.equal(success.notices.length, 1);
  assert.match(success.notices[0], /私有 CA.*TLS 信任/u);
  assert.doesNotMatch(success.notices[0], /fixture-secret/u);
  assert.equal(await readFile(join(await success.backup(), 'host', legacy), 'utf8'), config);
  assert.equal(await readFile(join(success.root, legacy), 'utf8'), config);
  assert.equal(await readFile(join(success.root, marker), 'utf8'), '');

  const cancelled = await setup(true);
  await assert.rejects(cancelled.switchRc(() => false), /升级已取消/u);
  const broken = await setup(true);
  broken.relayOnline = false;
  await assert.rejects(broken.switchRc(), /未确认 Host 服务及生产 Relay 恢复/u);
  const captured = await setup(false);
  await captured.switchRc();
  for (const f of [cancelled, broken, captured]) {
    assert.deepEqual(f.notices, []);
    await assert.rejects(lstat(join(f.root, marker)), { code: 'ENOENT' });
  }
});

test('新版启动后，原授权不符或 Relay 离线都不能报告切换成功', async (t) => {
  const f = await fixture(t);
  f.onStart = async () => { f.state.aclRevision++; await f.save(); };
  await assert.rejects(f.switch(), /原身份、授权或启动配置未保持.*已尝试启动新版/);
  const disconnected = await fixture(t);
  disconnected.relayOnline = false;
  await assert.rejects(disconnected.switch(), /未确认 Host 服务及生产 Relay 恢复/);
  assert.equal(disconnected.calls.at(-1), `start:${VERSION}`);
});

for (const loaded of [true, false]) {
  test(`RC 从${loaded ? '在线' : '已离线'}升级：只在确认后备份换包，不触碰远端`, async t => {
    const f = await fixture(t, { loaded, rc: true });
    // npm 依赖中的链接不解引用，链接本身参与目录摘要。
    f.onPrepare = async () => { await symlink('/missing-fixture-target', join(f.prepared.candidate, 'link')); };
    await f.switchRc(async () => {
      assert.equal(f.loaded, false);
      assert.equal(await f.version(), RC_OLD);
      assert.deepEqual(await readdir(await f.backup()), ['stage']);
      return true;
    });
    assert.deepEqual(f.calls, ['prepare-online', ...(loaded ? ['stop'] : []), 'window', 'backup:host', `backup:${LABEL}.plist`,
      'backup:sessions', 'backup:auth.json', 'backup:provider-manager.json', 'install', `start:${RC_VERSION}`]);
    assert.equal(await f.version(), RC_VERSION);
    assert.equal(await readFile(join(f.sessions, 'original.jsonl'), 'utf8'), 'original session content');
    const backup = await f.backup();
    assert.equal(JSON.parse(await readFile(join(backup, 'package', 'package.json'), 'utf8')).version, RC_OLD);
    assert.ok(!(await readdir(backup)).includes('stage'));
  });
}

test('RC 与正式、历史入口隔离；正式检测不排除安装器自身', async t => {
  const rc = await fixture(t, { rc: true });
  await assert.rejects(rc.switch(), /不是正式 Host 包/);
  await assert.rejects(checkHost(RC_RELAY, rc.runtime), /不是正式 Host 包/);
  await assert.rejects(historyContext(rc.runtime), /不是正式 Host 包/);
  assert.deepEqual(rc.calls, []);

  const formal = await fixture(t, { loaded: false });
  await assert.rejects(switchHost({ archive: formal.archive, version: RC_VERSION, relay: RELAY,
    activate: async () => assert.fail('正式入口不能激活 RC') }, formal.runtime), /候选包或版本无效/);
  formal.selfCommand = `${formal.node} ${formal.home}/Downloads/pi-air 2/install-air.mjs`;
  await assert.rejects(checkHost(RELAY, formal.runtime), /其他 Pi/);
  await assert.rejects(switchRcHost({ archive: formal.archive, version: RC_VERSION, currentVersion: RC_OLD,
    relay: RC_RELAY, node: formal.node, prepare: formal.prepareRc, confirmOfflineWindow: async () => true }, formal.runtime),
  /路径或 Relay/);
  assert.deepEqual(formal.calls, []);
});

test('RC 初装进程检查只排除自身 PID，保留祖先检查并拒绝其它安装器', async () => {
  const self = 'node /Downloads/pi-air 2/install-air.mjs';
  const runtime = { pid: 42 };
  let rows = [`42 41 ${self}`, '41 1 zsh'];
  const ctx = { runtime, run: async () => rows.join('\n') };
  assert.deepEqual(await noOtherRcWriter(ctx), [self, 'zsh']);
  await assert.rejects(noOtherWriter(ctx), /其他 Pi/);
  rows.push(`43 1 ${self}`);
  await assert.rejects(noOtherRcWriter(ctx), /其他 Pi/);
  rows = [`42 41 ${self}`];
  await assert.rejects(noOtherRcWriter(ctx), /无法确认独立终端/);
});

test('RC 仅接受固定目标、同线安全整数升版、登记 Node 和普通 tgz', async t => {
  const f = await fixture(t, { rc: true });
  const cases = [
    ...[RC_OLD, '1.0.0-rc.8', '1.0.0-rc.010', '1.0.0-rc.0', '1.0.0-rc.9007199254740992', '2.0.0-rc.10', VERSION]
      .map(version => ({ version })),
    { currentVersion: '1.0.0-rc.1' }, { currentVersion: OLD }, { relay: RELAY }, { node: '/usr/bin/node' },
    { archive: 'relative.tgz' }, { archive: join(f.home, 'linked.tgz') },
  ];
  await symlink(f.archive, cases.at(-1).archive);
  for (const input of cases) await assert.rejects(f.switchRc(undefined, input), /无效|与现有安装不符/);
  assert.deepEqual(f.calls, []);
  assert.equal(f.loaded, true);
});

for (const [kind, prepare, reason] of [
  ['位置错误', async (f, folder) => ({ ...await f.prepareRc(folder), stage: f.home }), /候选位置不符/],
  ['版本错误', async (f, folder) => { f.candidateVersion = RC_OLD; return f.prepareRc(folder); }, /名称、版本或入口不符/],
]) {
  test(`RC 准备${kind}时不停机`, async t => {
    const f = await fixture(t, { rc: true });
    await assert.rejects(f.switchRc(undefined, { prepare: folder => prepare(f, folder) }), reason);
    assert.deepEqual(f.calls, ['prepare-online']);
    assert.deepEqual(await f.releaseDirs(), []);
    assert.equal(f.loaded, true);
  });
}

for (const [name, change, reason] of [
  ['祖先是旧 Host', f => { f.parent = PID; }, /上级服务/],
  ['另一个进程也像安装器', f => { f.extraProcesses.push(`43 1 ${f.selfCommand}`); }, /其他 Pi/],
  ['同时运行 Deck Worker', f => {
    f.extraProcesses.push('43 1 /usr/local/bin/node /lib/node_modules/@yefengr/pi-deck/dist/packed/worker/main.js');
  }, /旧 Deck/],
]) {
  test(`RC ${name}仍不准停机`, async t => {
    const f = await fixture(t, { rc: true });
    change(f);
    await assert.rejects(f.switchRc(), reason);
    assert.deepEqual(f.calls, []);
  });
}

for (const [name, confirm] of [
  ['取消', async () => false], ['未明确同意', async () => 'yes'], ['异常退出', async () => { throw new Error('private fixture error'); }],
]) {
  test(`RC 维护窗口${name}：清理未用准备目录，不备份、不重启`, async t => {
    const f = await fixture(t, { rc: true });
    await assert.rejects(f.switchRc(confirm), error => {
      assert.match(error.message, /维护窗口确认失败.*未启动 Host.*未执行备份/);
      assert.doesNotMatch(error.message, /备份目录|离线备份|private fixture error/);
      return true;
    });
    assert.deepEqual(f.calls, ['prepare-online', 'stop', 'window']);
    assert.deepEqual(await f.releaseDirs(), []);
    assert.equal(await f.version(), RC_OLD);
    assert.equal(f.loaded, false);
  });
}

for (const [name, change, reason] of [
  ['登记变化', async f => { f.state.aclRevision++; await f.save(); }, /登记|状态发生变化/],
  ['全局入口内容变化但版本不变', async f => { await writeFile(join(f.pkg, ENTRY), 'changed old entry'); }, /现有 RC 安装或 Node 已变化/],
  ['plist 归属变化', async f => { f.plistArgs[13] = RELAY; }, /路径或 Relay/],
  ['旧进程退出无法确认', async f => { f.ownerRunning = true; }, /未确认旧 Host 进程/],
  ['候选入口内容变化', async f => { await writeFile(join(f.prepared.candidate, ENTRY), 'changed entry'); }, /候选内容已变化/],
  ['bin 软链接改成相同目标的绝对路径', async f => {
    const bin = join(f.prepared.stage, 'bin', 'pi-air');
    await rm(bin);
    await symlink(join(f.prepared.candidate, ENTRY), bin);
  }, /候选内容已变化/],
  ['依赖里的悬挂软链接变化', async f => { await symlink('/missing-fixture-target', join(f.prepared.candidate, 'link')); }, /候选内容已变化/],
]) {
  test(`RC 等待后${name}：不能备份换包`, async t => {
    const f = await fixture(t, { rc: true });
    await assert.rejects(f.switchRc(async () => { await change(f); return true; }), reason);
    assert.deepEqual(f.calls, ['prepare-online', 'stop', 'window']);
    assert.deepEqual(await f.releaseDirs(), []);
    assert.equal(await f.version(), RC_OLD);
    assert.equal(f.loaded, false);
  });
}

for (const [name, change, reason] of [
  ['候选', async f => { await writeFile(join(f.prepared.candidate, ENTRY), 'changed during backup'); }, /候选内容已变化/],
  ['现有安装', async f => { await writeFile(join(f.pkg, ENTRY), 'changed during backup'); }, /现有 RC 安装或 Node 已变化/],
  ['登记', async f => { f.state.aclRevision++; await f.save(); }, /状态发生变化/],
]) {
  test(`RC 备份期间${name}漂移：保留备份和旧包，不启动`, async t => {
    const f = await fixture(t, { rc: true });
    f.onCopy = async () => { if (f.calls.at(-1) === 'backup:provider-manager.json') await change(f); };
    await assert.rejects(f.switchRc(), error => {
      assert.match(error.message, reason);
      assert.match(error.message, /换包前复查失败.*离线备份：/);
      return true;
    });
    assert.equal(await f.version(), RC_OLD);
    assert.equal(f.loaded, false);
    assert.ok(!f.calls.includes('install'));
    assert.equal(await readFile(join(await f.backup(), 'host', 'identity.json'), 'utf8'), 'fixture identity, never print');
  });
}

test('RC 停机、备份或安装失败都不重启旧版；安全时仅恢复原包与 plist', async t => {
  const stop = await fixture(t, { rc: true });
  stop.onStop = async () => { stop.ownerRunning = true; };
  await assert.rejects(stop.switchRc(), /未确认旧 Host 进程.*未执行备份/);
  assert.deepEqual(stop.calls, ['prepare-online', 'stop']);
  const copy = await fixture(t, { rc: true });
  copy.onCopy = async () => { throw new Error('fixture backup interruption'); };
  await assert.rejects(copy.switchRc(), /未启动 Host.*未核验的备份目录/);
  assert.deepEqual(copy.calls, ['prepare-online', 'stop', 'window', 'backup:host']);
  const install = await fixture(t, { rc: true });
  install.onInstall = async () => { throw new Error('fixture install interruption'); };
  await assert.rejects(install.switchRc(), /已恢复旧包和 LaunchAgent.*未启动 Host/);
  assert.equal(await install.version(), RC_OLD);
  assert.equal(await readFile(install.plist, 'utf8'), OLD_PLIST);
  assert.equal(install.loaded, false);
  assert.equal(install.calls.at(-1), 'install');
});

test('RC 安装后离线不明时不回退，重新读取即使可能恢复也不尝试', async t => {
  const f = await fixture(t, { rc: true });
  f.onInstall = async () => { f.unknownStatus = true; };
  await assert.rejects(f.switchRc(), /无法确认自有 LaunchAgent 状态.*未启动 Host/);
  assert.equal(await f.version(), RC_VERSION);
  assert.equal(f.calls.at(-1), 'install');
  assert.ok((await readdir(await f.backup())).includes('package'));
});

test('RC 启动尝试已发生，即使随后确认离线也不回退', async t => {
  const f = await fixture(t, { loaded: false, rc: true });
  f.onStart = async () => {
    f.loaded = false;
    f.nowPid = undefined;
    await rm(f.socket);
    throw new Error('fixture start interruption');
  };
  await assert.rejects(f.switchRc(), /已尝试启动新版.*不自动回退.*离线备份/);
  assert.equal(await f.version(), RC_VERSION);
  assert.equal(await readFile(f.plist, 'utf8'), NEW_PLIST);
  assert.equal(f.calls.at(-1), `start:${RC_VERSION}`);
  assert.ok((await readdir(await f.backup())).includes('package'));
});

test('历史维护读取本机已有的安装和 Relay，不改变生产切换的目标或 unknown 检查', async t => {
  const f = await fixture(t, { loaded: false });
  f.plistArgs[13] = 'wss://local.example.invalid/';
  const ctx = await historyContext(f.runtime);
  assert.equal(ctx.relay, f.plistArgs[13]);
  assert.equal(ctx.node, f.node);
  assert.equal(ctx.root, f.root);
  assert.equal(ctx.agent, f.agent);
  assert.equal(ctx.sessions, f.sessions);
  assert.equal(ctx.version, OLD);
  assert.deepEqual(f.calls, []);
  await assert.rejects(checkHost(RELAY, f.runtime), /Relay/);
  await assert.rejects(checkHost(undefined, f.runtime), /Relay/);
  f.state.slots[0].state = 'unknown';
  await f.save();
  await assert.rejects(checkHost(ctx.relay, f.runtime), /未知写入者/);
  f.plistArgs[13] = 'wss://user:secret@example.invalid/';
  await assert.rejects(historyContext(f.runtime), /无凭据/);
});

test('非 macOS，或存在旧 Deck、Air 或 Pi 会话环境变量时，不搜索账户目录', async () => {
  const keys = ['PI_SESSION_ID', 'PI_SESSION_FILE', 'PI_CODING_AGENT_DIR', 'PI_AIR_HOME', 'PI_AIR_AGENT_DIR',
    'PI_AIR_DATA_ROOT', 'PI_AIR_ATTACHMENT_ROOT', 'PI_DECK_HOME', 'PI_DECK_AGENT_DIR', 'PI_DECK_DATA_ROOT', 'PI_DECK_ATTACHMENT_ROOT'];
  for (const input of [{ platform: 'linux', env: {} }, ...keys.map(key => ({ platform: 'darwin', env: { [key]: '' } }))]) {
    const runtime = { ...input, uid: 1000, home: () => assert.fail('unexpected home lookup') };
    await assert.rejects(checkHost(RELAY, runtime), /仅支持 Mac/);
    await assert.rejects(historyContext(runtime), /仅支持 Mac/);
  }
});
