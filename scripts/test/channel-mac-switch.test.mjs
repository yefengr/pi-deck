import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { installMac } from '../channel-install.mjs';
import { CLI, INSTALL_FILES, NODE, NODE_VERSION, SEARCH_LICENSES, SEARCH_TOOLS, SITE, WORKER, fileSummary, indexFiles } from '../lib/channel-mac-format.mjs';
import { hasTransaction, resumeMac, switchMac } from '../lib/channel-mac-switch.mjs';
import { APP_MEMBERS, EXECUTABLE, LAUNCHER } from '../lib/channel-mac-launcher.mjs';
import { inspectTarget } from '../lib/channel-mac-target.mjs';
import { fixture, LIVE_PID, LSOF, PACKAGE, PATH, managedIndex, plistText, put } from './channel-mac-fixture.mjs';

async function installation(t, kind = 'managed', build = 3, bundleCandidate = false, priorData) {
  const f = await fixture(t, kind, priorData);
  const { ctx, app } = f;
  const dir = join(ctx.home, 'bundle');
  const source = join(dir, 'app');
  const scratch = await mkdtemp(join(ctx.home, '.pi-air-install-'));
  for (const name of [NODE, CLI, WORKER, 'host/LICENSE', 'host/Pi-LICENSE', 'runtime/LICENSE']) await put(join(source, name), `candidate ${name}`, 0o700);
  await put(join(source, 'host/package.json'), { name: PACKAGE, piAirBuild: build, piAirDataFormat: 2 });
  if (bundleCandidate) await put(join(source, 'host/fixture/fd'), 'excluded', 0o700);
  for (const path of SEARCH_LICENSES) await put(join(source, path), path);
  await put(join(dir, 'host-release.json'), { version: '1.0.0-rc.10', channel: 'preview', build, arch: process.arch });
  const core = { schema: 1, site: SITE, arch: process.arch, build, data: 2 };
  const index = join(source, 'files.json');
  const installer = await Promise.all(INSTALL_FILES.map(async name => {
    await put(join(dir, name), `fixture ${name}`);
    return [name, fileSummary(join(dir, name)).sha256];
  }));
  for (const [path, executable] of APP_MEMBERS) await put(join(source, path), path, executable ? 0o700 : 0o600);
  await put(index, { core: { ...core, launcher: LAUNCHER }, app: indexFiles(source), installer });
  const manifest = { ...core, channel: 'preview', files: fileSummary(index).sha256 };
  await put(join(source, 'manifest.json'), manifest);
  const run = ctx.run;
  const events = [];
  f.migrations = [];
  f.transaction = join(ctx.home, '.pi-air-installing');
  f.journal = join(f.transaction, 'switch.json');
  f.record = async () => JSON.parse(await readFile(f.journal, 'utf8'));
  f.running = kind !== 'new';
  Object.assign(ctx.runtime, { tty: true, uid: ctx.uid, home: () => ctx.home, node: join(source, NODE), version: `v${NODE_VERSION}` });
  f.registrations = [];
  ctx.runtime.socketStat = path => {
    assert.equal(path, join(ctx.root, 'air.sock'));
    return f.running && !f.socketMissing ? { uid: ctx.uid, isSocket: () => true } : undefined;
  };
  ctx.runtime.verifySignature = () => { if (f.badSignature) throw new Error('invalid signature'); };
  ctx.runtime.run = async (file, args, options) => {
    assert.equal(options.env.PATH, PATH);
    if (options.env.HOME === ctx.home) {
      if (file === '/usr/sbin/sysctl') return process.arch === 'arm64' ? '1' : '0';
      return ctx.run(file, args);
    }
    const staging = dirname(options.env.HOME);
    assert.ok(staging.startsWith(join(ctx.home, '.pi-air-install-')));
    if (file === '/usr/bin/codesign') { assert.equal(args.at(-1), join(staging, 'next/app', NODE)); return ''; }
    assert.equal(file, join(staging, 'next/app', NODE));
    if (f.brokenImport && args.includes(f.brokenImport)) throw new Error('import failed');
    if (args.includes('--help')) { events.push('prepared'); return 'pi-air --help'; }
    return '';
  };
  f.downloads = [];
  ctx.runtime.fetchSearch = async ({ name, dir }) => {
    f.downloads.push(name);
    await f.onDownload?.(name);
    if (f.blockedTool === name) throw new Error('macOS blocked https://example.invalid?sig=secret');
    await put(join(dir, name), `verified ${name}`, 0o700);
  };
  ctx.runtime.sleep = () => {};
  ctx.run = async (file, args) => {
    if (file === join(app, EXECUTABLE)) {
      assert.deepEqual(args, ['--register']);
      f.registrations.push({ running: f.running, events: [...events], build: JSON.parse(await readFile(join(app, 'manifest.json'))).build });
      await f.onRegistration?.();
      return '';
    }
    if (file === '/usr/bin/ditto') {
      assert.deepEqual(args.slice(0, 3), ['--extattr', '--qtn', source]);
      await cp(source, args[3], { recursive: true });
      return '';
    }
    if (file === '/bin/ps' || file === '/bin/launchctl' || file === LSOF || args[2] === 'status' && args.includes('--data-dir')) return run(file, args);
    assert.equal(args[0], '--no-warnings');
    const verb = args[2] === 'service' ? args[3] : args[2];
    if (verb === 'stop') {
      assert.equal(file, f.node);
      assert.equal(args[1], f.entry);
      events.push('stop');
      f.running = false;
      await f.onStop?.();
      if (f.unknown) { f.state.slots[0].state = 'unknown'; await f.saveState(); }
      return '{"loaded":false}';
    }
    if (args.at(-1) === 'init') {
      assert.equal(kind, 'new');
      events.push('init');
      await put(join(args[3], 'identity.json'), 'brand new');
      await put(join(args[3], 'state.json'), f.state);
      await put(join(args[3], 'lock.db'), '');
      return '{"initialized":true}';
    }
    assert.equal(file, join(app, NODE));
    assert.equal(args[1], join(app, CLI));
    if (verb === 'install') {
      events.push('install');
      const route = ['--managed-manifest', join(app, 'manifest.json')];
      assert.deepEqual(args.slice(4), route);
      if (f.failSetup === 'before') throw new Error('install');
      f.args = ['/usr/bin/env', '-i', `HOME=${ctx.home}`, `PATH=${PATH}`, file, '--no-warnings', args[1], 'run',
        '--data-dir', ctx.root, '--agent-dir', ctx.agent, ...route];
      await put(ctx.plist, plistText(ctx, [join(app, EXECUTABLE)]));
      await f.onRegistered?.();
      if (f.failSetup === 'after') throw new Error('install');
      return '{"installed":true}';
    }
    if (verb === 'migrate-store') {
      assert.equal(f.running, false);
      const record = await f.record();
      assert.equal(record.phase, 'starting');
      assert.equal(record.priorData, 1);
      assert.equal(record.identity, fileSummary(join(ctx.root, 'identity.json')).sha256);
      assert.match(record.operationId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u);
      assert.deepEqual(args.slice(2), ['migrate-store', record.operationId]);
      f.migrations.push(record.operationId);
      events.push('migrate');
      if (f.onMigration) return f.onMigration(record);
      f.state.format = 2;
      await f.saveState();
      return '{"state_format":2}';
    }
    if (verb === 'start') {
      events.push('start');
      assert.equal(f.state.format, 2);
      await f.beforeStart?.();
      f.running = true;
      if (f.ambiguousStart) throw new Error('uncertain');
      return '{"loaded":true}';
    }
    if (verb === 'doctor') return JSON.stringify({ node_ok: true, identity_ok: true, node_path_ok: true, sdk_ok: true, sh_ok: true, git_ok: false });
    if (args[2] === 'service' && verb === 'status') return JSON.stringify({ installed: true, loaded: f.running, pid: LIVE_PID });
    assert.equal(verb, 'status');
    if (hasTransaction(ctx)) {
      events.push('health');
      await f.onHealth?.();
    } else await f.onRecheck?.();
    return JSON.stringify({ host_running: f.running, host_build: f.wrongBuild ? 999 : build, state_format: f.state.format,
      relay_online: false, relay_supported: null, ...f.liveStatus });
  };
  const prior = await inspectTarget(ctx);
  const logs = [];
  const install = (ask = assert.fail, args = []) => installMac({ args, runtime: ctx.runtime, dir, ask, log: text => {
    logs.push(text);
    f.onLog?.(text);
  } });
  return Object.assign(f, { events, manifest, scratch, source, logs, install, link: join(ctx.home, '.local/bin/pi-air'),
    perform: () => switchMac(ctx, scratch, source, manifest, prior) });
}

async function nativePrior(t) {
  const f = await installation(t, 'managed', 39, false, 2);
  const index = join(f.app, 'files.json');
  const old = JSON.parse(await readFile(index));
  const next = JSON.parse(await readFile(join(f.source, 'files.json')));
  old.core.launcher = LAUNCHER;
  old.installer = next.installer;
  for (const [name, executable] of APP_MEMBERS) {
    await put(join(f.app, name), `old ${name}`, executable ? 0o700 : 0o600);
    old.app.push([name, executable, fileSummary(join(f.app, name)).sha256]);
  }
  await put(index, old);
  await put(join(f.app, 'manifest.json'), { ...old.core, launcher: undefined, channel: 'stable', files: fileSummary(index).sha256 });
  await f.writePlist(plistText(f.ctx, [join(f.app, EXECUTABLE)]));
  return f;
}

test('原生 2 → 原生 2：旧 plist 与实际 Node 分别取证；只在最终位置登记，重开不启停', async t => {
  const f = await nativePrior(t);
  const entry = join(f.app, EXECUTABLE);
  f.hostCommand = `${entry} --register`;
  await assert.rejects(f.install(), /LaunchAgent/u);
  f.hostCommand = entry;
  await assert.rejects(f.install(), /LaunchAgent/u);
  f.hostCommand = undefined;
  f.program = f.node;
  await assert.rejects(f.install(), /LaunchAgent/u);
  f.program = entry;
  await f.writePlist(plistText(f.ctx, f.args));
  await assert.rejects(f.install());
  await f.writePlist(plistText(f.ctx, [entry]));
  assert.deepEqual(f.events, []);
  await f.install();
  assert.deepEqual(f.registrations, [{ running: false, events: ['prepared', 'stop'], build: 39 }]);
  assert.deepEqual(f.migrations, []);
  const events = [...f.events];
  f.running = false;
  await f.install();
  assert.equal(f.registrations.length, 2);
  assert.deepEqual(f.events, events);
  assert.equal(f.running, false);
});

test('登记冲突：setup 前不迁移，原生旧包复位重登，旧直启不登记', async t => {
  for (const native of [true, false]) {
    const f = native ? await nativePrior(t) : await installation(t);
    const old = await readFile(f.ctx.plist);
    f.onRegistration = () => { if (f.registrations.length === 1) throw new Error('conflict'); };
    await assert.rejects(f.install(), /无法登记.*已恢复旧程序入口/u);
    assert.deepEqual(await readFile(f.ctx.plist), old);
    assert.deepEqual(f.registrations.map(row => row.build), native ? [39, 38] : [3]);
    assert.deepEqual(f.events, ['prepared', 'stop']);
    assert.equal(hasTransaction(f.ctx), false);
  }
});

test('原生旧包恢复移动一半：按实际位置核对旧程序，按原位置认领 plist，恢复后才重登', async t => {
  const f = await nativePrior(t);
  const original = await readFile(f.ctx.plist);
  f.failSetup = 'before';
  f.onRegistration = () => mkdir(f.ctx.serviceLock);
  await assert.rejects(f.install(), /尚未确认/u);
  await rm(f.ctx.serviceLock, { recursive: true });
  f.onRegistration = undefined;
  assert.equal((await f.record()).phase, 'setup');
  await rename(f.app, join(f.transaction, 'cancelled-app'));
  await rename(f.ctx.command, join(f.transaction, 'cancelled-cli'));
  await rename(join(f.transaction, 'previous-app'), f.app);
  const plist = join(f.transaction, 'previous.plist');
  await put(plist, plistText(f.ctx, f.args));
  await assert.rejects(f.install());
  assert.equal(existsSync(f.ctx.command), false);
  assert.deepEqual(f.registrations.map(row => row.build), [39]);
  await writeFile(plist, original);
  await assert.rejects(f.install(), /已恢复旧程序入口/u);
  assert.deepEqual(await readFile(f.ctx.plist), original);
  assert.deepEqual(f.registrations.map(row => row.build), [39, 38]);
  assert.equal(f.running, false);
  assert.equal(hasTransaction(f.ctx), false);
});

test('候选应用签名异常时不停止原服务，不登记也不写切换事务', async t => {
  const f = await installation(t);
  f.badSignature = true;
  await assert.rejects(f.install(), /未切换程序/u);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.registrations, []);
  assert.equal(f.running, true);
  assert.equal(hasTransaction(f.ctx), false);
});

test('已启动但 socket 未就绪不查离线 status，starting 登记冲突保留，重入仅验活', async t => {
  const f = await nativePrior(t);
  f.socketMissing = true;
  await assert.rejects(f.install(), /尚未确认/u);
  assert.equal((await f.record()).phase, 'starting');
  assert.deepEqual(f.events, ['prepared', 'stop', 'install', 'start']);
  f.socketMissing = false;
  f.onRegistration = () => { throw new Error('conflict'); };
  await assert.rejects(f.install(), /无法登记/u);
  assert.equal((await f.record()).phase, 'starting');
  f.onRegistration = undefined;
  await f.install();
  assert.deepEqual(f.events, ['prepared', 'stop', 'install', 'start', 'health']);
  assert.deepEqual(f.registrations.map(row => row.running), [false, true, true]);
});

for (const kind of ['new', 'rc2', 'managed']) {
  test(`${kind} 仅在切换确认后建立快捷命令，同构建保留或补齐链接，不再停启服务`, async t => {
    const f = await installation(t, kind);
    const { ctx, link } = f;
    const shell = join(ctx.home, '.zshrc');
    await put(shell, '原配置');
    const path = `${dirname(link)}-other:${ctx.runtime.env.PATH}`;
    ctx.runtime.env.PATH = path;
    f.onHealth = () => assert.equal(existsSync(dirname(link)), false);
    await f.install();
    assert.equal(existsSync(join(ctx.root, 'worker-env.json')), false);
    assert.equal(await readlink(link), ctx.command);
    for (const dir of [dirname(link), dirname(dirname(link))]) assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.match(f.logs.at(-1), /export PATH="\$HOME\/\.local\/bin:\$PATH"/u);
    if (kind === 'managed') assert.match(f.logs.at(-1), /已能运行 pi-air status，无需改动/u);
    assert.equal(ctx.runtime.env.PATH, path);
    assert.equal(await readFile(shell, 'utf8'), '原配置');
    assert.equal(existsSync(join(ctx.home, '.bash_profile')), false);
    const before = await lstat(link);
    const events = [...f.events];
    const alias = join(ctx.home, 'bin');
    await symlink(dirname(link), alias);
    ctx.runtime.env.PATH = `${alias}:${path}`;
    await f.install(assert.fail);
    assert.equal((await lstat(link)).ino, before.ino);
    assert.match(f.logs.at(-1), /运行 pi-air status/u);
    await rm(link);
    ctx.runtime.env.PATH = `${dirname(link)}:${path}`;
    await f.install(assert.fail);
    assert.equal(await readlink(link), ctx.command);
    assert.match(f.logs.at(-1), /运行 pi-air status/u);
    assert.deepEqual(f.events, events);
  });
}

for (const running of [true, false]) {
  test(`2 → 2 配套旧构建，原服务${running ? '在线' : '停机'}，不触发迁移或改登记`, async t => {
    const f = await installation(t, 'managed', 3, false, 2);
    f.running = running;
    const state = await readFile(f.statePath);
    await f.install();
    assert.deepEqual(f.migrations, []);
    assert.deepEqual(f.events, ['prepared', ...(running ? ['stop'] : []), 'install', 'start', 'health']);
    assert.deepEqual(await readFile(f.statePath), state);
    assert.doesNotMatch(f.logs.join(''), /单向升级/u);
  });

  test(`无事务同包重跑核验${running ? '在线' : '停机'}状态、真实格式与身份，不启动也不迁移`, async t => {
    const f = await installation(t);
    f.running = false;
    await f.install();
    assert.deepEqual(f.events, ['prepared', 'install', 'migrate', 'start', 'health']);
    const once = [...f.events];
    f.running = running;
    await rm(f.link);
    const key = running ? 'liveStatus' : 'status';
    for (const state_format of [1, 3, undefined]) {
      f[key] = { state_format };
      await assert.rejects(f.install(), /停稳.*恢复/u);
      assert.equal(existsSync(f.link), false);
    }
    f[key] = { state_format: 2 };
    f.state.format = 1;
    await f.saveState();
    await assert.rejects(f.install(), /数据格式/u);
    f.state.format = 2;
    await f.saveState();
    if (running) {
      f.wrongBuild = true;
      await assert.rejects(f.install(), /停稳.*恢复/u);
      f.wrongBuild = false;
    }
    const id = join(f.ctx.root, 'identity.json');
    const original = await readFile(id);
    const hook = running ? 'onRecheck' : 'onStatus';
    f[hook] = () => put(id, 'other');
    await assert.rejects(f.install(), /已变化/u);
    f[hook] = undefined;
    await writeFile(id, original);
    await f.install();
    assert.equal(await readlink(f.link), f.ctx.command);
    assert.deepEqual(f.events, once);
    assert.equal(f.running, running);
    assert.equal(hasTransaction(f.ctx), false);
  });
}

test('拒绝用旧包覆盖格式 2，拒绝接管旧安装器未完成事务', async t => {
  const f = await installation(t, 'managed', 3, false, 2);
  const legacy = { ...f.manifest, data: 1 };
  const record = { schema: 1, kind: 'managed', phase: 'starting', manifest: legacy };
  await put(f.journal, record);
  await assert.rejects(f.install(), /同一架构/u);
  assert.deepEqual(await f.record(), record);
  await rm(f.transaction, { recursive: true });
  const index = join(f.source, 'files.json');
  const files = JSON.parse(await readFile(index, 'utf8'));
  files.core.data = 1;
  await put(join(f.source, 'host/package.json'), { name: PACKAGE, piAirBuild: legacy.build });
  await put(index, { ...files, app: indexFiles(f.source) });
  await put(join(f.source, 'manifest.json'), { ...legacy, files: fileSummary(index).sha256 });
  await assert.rejects(f.install(), /摘要不符|格式/u);
  assert.deepEqual(f.events, []);
  assert.equal(f.running, true);
  assert.equal((await inspectTarget(f.ctx)).manifest.data, 2);
});

test('默认双击执行完整五步且返回前释放安装锁', async t => {
  const f = await installation(t);
  if (process.env.AIR_TEST_TERMINAL === '1') f.onLog = text => console.log(text);
  await f.install(assert.fail);
  assert.equal(existsSync(join(f.ctx.home, '.pi-air-install.lock')), false);
  assert.equal(hasTransaction(f.ctx), false);
  assert.deepEqual(f.events, ['prepared', 'stop', 'install', 'migrate', 'start', 'health']);
  assert.ok(f.logs.findIndex(text => text.includes('单向升级')) >= 0);
  assert.ok(f.logs.findIndex(text => text.includes('单向升级')) < f.logs.findIndex(text => text.includes('正在正常停止')));
});

test('渠道迁移提示只在可见入口核验成功后发出，恢复成功后保留原件并去重', async t => {
  const f = await installation(t);
  const legacy = join(f.ctx.root, 'worker-env.json');
  const marker = join(f.ctx.root, '.worker-env-notified');
  const value = { PATH: '/fixture/custom-bin', NODE_EXTRA_CA_CERTS: '/fixture/secret.pem' };
  const notices = [];
  await put(legacy, value);
  Object.assign(f.ctx.runtime, { noticeTTY: true, writeNotice: text => notices.push(text) });
  assert.equal(existsSync(marker), false);
  f.ambiguousStart = true;
  await assert.rejects(f.install(), /切换尚未确认/u);
  assert.deepEqual(notices, []);
  assert.equal(existsSync(marker), false);
  f.onHealth = () => assert.equal(existsSync(marker), false);
  await f.install();
  assert.equal(notices.length, 1);
  assert.match(notices[0], /私有 CA.*TLS 信任/u);
  assert.doesNotMatch(notices[0], /\/fixture/u);
  assert.equal(await readFile(legacy, 'utf8'), JSON.stringify(value));
  assert.equal((await stat(marker)).mode & 0o7777, 0o600);
  await f.install(assert.fail);
  assert.equal(notices.length, 1);
});

test('渠道安装输出被重定向时不吃掉可见的迁移提示', async t => {
  const f = await installation(t);
  const legacy = join(f.ctx.root, 'worker-env.json');
  const marker = join(f.ctx.root, '.worker-env-notified');
  await put(legacy, { PATH: '/fixture/custom-bin' });
  Object.assign(f.ctx.runtime, { noticeTTY: false, writeNotice: assert.fail });
  await f.install();
  assert.equal(existsSync(marker), false);
  assert.equal(await readFile(legacy, 'utf8'), '{"PATH":"/fixture/custom-bin"}');
});

test('install.command 原样转发参数，未知选项或多余参数不会误入安装或移除', async t => {
  const f = await installation(t);
  const dir = join(f.ctx.home, 'shell');
  const script = join(dir, 'install.command');
  await put(script, await readFile(new URL('../channel-install.command', import.meta.url), 'utf8'), 0o700);
  await put(join(dir, 'channel-install.mjs'), 'fixture');
  await put(join(dir, 'app', NODE), '#!/bin/sh\nprintf "%s\\n" "$@"\n', 0o700);
  for (const args of [[], ['--unlink'], ['--unknown'], ['--unlink', 'two words'], ['--unlink', '--unlink']]) {
    const output = execFileSync(script, args, { env: { HOME: f.ctx.home, PATH }, encoding: 'utf8' });
    assert.deepEqual(output.split('\n'), ['--no-warnings', './channel-install.mjs', ...args, '']);
    if (args.length && args.join(' ') !== '--unlink') await assert.rejects(f.install(assert.fail, args), /用法/u);
  }
  assert.deepEqual(f.events, []);
});

test('--unlink 仅移除自有链接，不停止服务或更改数据，重跑安装包可补回', async t => {
  const f = await installation(t, 'new');
  const { ctx, link } = f;
  const unlink = () => f.install(assert.fail, ['--unlink']);
  await unlink();
  assert.equal(existsSync(join(ctx.home, '.local')), false);
  await f.install();
  const files = [ctx.command, ctx.plist, join(ctx.root, 'identity.json'), f.statePath, join(ctx.agent, 'bin/rg'), join(ctx.agent, 'bin/fd')];
  const snapshot = () => Promise.all(files.map(file => readFile(file)));
  const original = await snapshot();
  const events = [...f.events];
  const calls = f.calls.length;
  await unlink();
  assert.match(f.logs.at(-1), /已移除/u);
  await assert.rejects(lstat(link), { code: 'ENOENT' });
  assert.ok((await stat(dirname(link))).isDirectory());
  await unlink();
  assert.match(f.logs.at(-1), /无需移除/u);
  assert.equal(f.calls.length, calls);
  assert.equal(f.running, true);
  assert.deepEqual(await snapshot(), original);
  await f.install(assert.fail);
  assert.equal(await readlink(link), ctx.command);
  assert.deepEqual(f.events, events);
});

test('--unlink 不依赖服务注册，也不查找或移除 PATH 中其他同名命令', async t => {
  const f = await installation(t);
  f.running = false;
  await rm(f.ctx.plist);
  await mkdir(dirname(f.link), { recursive: true, mode: 0o700 });
  await symlink('../../.pi-air/bin/pi-air', f.link);
  const other = join(f.ctx.home, 'other/pi-air');
  await put(other, 'user', 0o700);
  f.ctx.runtime.env.PATH = `${dirname(other)}:${PATH}`;
  const calls = f.calls.length;
  await f.install(assert.fail, ['--unlink']);
  await assert.rejects(lstat(f.link), { code: 'ENOENT' });
  assert.equal(await readFile(other, 'utf8'), 'user');
  assert.equal(f.calls.length, calls);
  assert.equal(existsSync(f.ctx.plist), false);
});

test('--unlink 拒绝在安装锁、未完事务、原命令被替换或丢失时删除链接', async t => {
  const f = await installation(t);
  const { ctx, link } = f;
  await mkdir(dirname(link), { recursive: true, mode: 0o700 });
  await symlink(ctx.command, link);
  const reject = async pattern => {
    await assert.rejects(f.install(assert.fail, ['--unlink']), pattern);
    assert.equal(await readlink(link), ctx.command);
  };
  for (const [name, pattern] of [['.pi-air-install.lock', /已有安装锁/u], ['.pi-air-installing', /上次切换/u]]) {
    const path = join(ctx.home, name);
    await mkdir(path, { mode: 0o700 });
    await reject(pattern);
    await rm(path, { recursive: true });
  }
  await writeFile(ctx.command, 'foreign');
  await reject(/安装证据/u);
  await rm(ctx.command);
  await reject(/安装证据/u);
  assert.deepEqual(f.events, []);
});

test('已存在的相对链接可跨升级复用，其他位置的同目标链接仍是冲突', async t => {
  const f = await installation(t);
  const { ctx, link } = f;
  await mkdir(dirname(link), { recursive: true, mode: 0o755 });
  const mode = (await stat(dirname(link))).mode;
  await symlink('../../.pi-air/bin/pi-air', link);
  const before = await lstat(link);
  const other = join(ctx.home, 'other');
  await mkdir(other);
  await symlink(ctx.command, join(other, 'pi-air'));
  ctx.runtime.env.PATH = `${dirname(link)}:${other}:${PATH}`;
  await assert.rejects(f.install(assert.fail), /PATH/u);
  ctx.runtime.env.PATH = `${dirname(link)}:${PATH}`;
  await f.install();
  assert.equal((await stat(dirname(link))).mode, mode);
  assert.equal((await lstat(link)).ino, before.ino);
  assert.equal(await readlink(link), '../../.pi-air/bin/pi-air');
  assert.match(f.logs.at(-1), /运行 pi-air status/u);
});

test('快捷入口即使不在 PATH 也不覆盖文件、目录、异指断链，不经不安全的父目录写入', async t => {
  const f = await installation(t);
  const { link, ctx } = f;
  const local = join(ctx.home, '.local');
  const other = join(ctx.home, 'other');
  await mkdir(other);
  const reject = async () => {
    for (const args of [[], ['--unlink']]) {
      await assert.rejects(f.install(assert.fail, args), /~\/\.local\/bin\/pi-air.*不会覆盖/u);
    }
    assert.equal(f.running, true);
    assert.deepEqual(f.events, []);
  };
  await symlink(other, local);
  await reject();
  assert.equal(existsSync(join(other, 'bin')), false);
  await rm(local);
  await mkdir(local);
  await symlink(other, dirname(link));
  await reject();
  await rm(dirname(link));
  await mkdir(dirname(link));
  await chmod(dirname(link), 0o777);
  await reject();
  await chmod(dirname(link), 0o700);
  for (const make of [() => put(link, 'user'), () => mkdir(link), () => symlink('missing', link),
    () => symlink('x/../../../.pi-air/bin/pi-air', link)]) {
    await make();
    const before = await lstat(link);
    await reject();
    assert.equal((await lstat(link)).ino, before.ino);
    await rm(link, { recursive: true });
  }
});

test('回退不写快捷入口，启动结果不明时等原包核验成功再写', async t => {
  const f = await installation(t);
  const local = join(f.ctx.home, '.local');
  assert.equal(existsSync(local), false);
  f.failSetup = 'before';
  await assert.rejects(f.install(), /已恢复旧程序/u);
  assert.equal(existsSync(local), false);
  f.failSetup = undefined;
  f.ambiguousStart = true;
  await assert.rejects(f.install(), /切换尚未确认/u);
  assert.equal(existsSync(local), false);
  await f.install();
  assert.equal(await readlink(f.link), f.ctx.command);
  assert.equal(f.events.filter(event => event === 'start').length, 1);
});

test('确认启动时才出现同名文件则保留它和新 Host，不提示配置失效的 PATH', async t => {
  const f = await installation(t, 'new');
  f.onHealth = () => put(f.link, 'user');
  await f.install();
  assert.equal(await readFile(f.link, 'utf8'), 'user');
  assert.equal(f.running, true);
  assert.equal(hasTransaction(f.ctx), false);
  assert.match(f.logs.at(-1), /未能确认.*~\/\.pi-air\/bin\/pi-air status/u);
  assert.ok(!f.logs.join('').includes(f.ctx.home));
  assert.doesNotMatch(f.logs.join(''), /export PATH/u);
});

async function assertNotSwitched(f, expectedEvents) {
  assert.deepEqual(f.events, expectedEvents);
  assert.equal(await readFile(f.entry, 'utf8'), 'fixture CLI');
  assert.equal(hasTransaction(f.ctx), false);
  assert.equal(existsSync(join(f.scratch, 'switch.json')), false);
}

for (const kind of ['new', 'rc2', 'managed']) {
  test(`${kind} 本机离线、未装 Git 也能完成安装和身份核验，不因兼容降级/换渠道拒绝`, async t => {
    const f = await installation(t, kind);
    const { ctx } = f;
    if (kind !== 'new') {
      const worker = 611;
      const upload = 612;
      const file = join(ctx.root, 'attachments/upload staging');
      await put(join(ctx.agent, 'auth.json'), 'private');
      await put(join(ctx.root, 'attachments/.reservations/12345678-1234-1234-1234-123456789abc.json'), {
        pid: upload, runtimeId: 'fixture-runtime', uploadId: 'fixture-upload', remainingBytes: 4096,
      });
      f.extra = [`${worker} ${LIVE_PID} ${worker} ${f.node} ${join(dirname(f.entry), '../worker/main.js')}`,
        `${upload} ${worker} ${upload} upload-helper`];
      f.openFiles = [
        { pid: LIVE_PID, mode: 'u', type: 'REG', path: f.lockPath },
        { pid: worker, mode: 'w', type: 'REG', path: join(ctx.root, 'worker.log') },
        { pid: upload, mode: 'w', type: 'REG', path: file },
      ];
      f.onStop = () => { f.extra = []; f.openFiles = []; };
    }
    f.beforeStart = async () => {
      for (const { name } of SEARCH_TOOLS) {
        const file = join(ctx.agent, 'bin', name);
        assert.ok((await lstat(file)).isFile());
        assert.equal(await readFile(file, 'utf8'), `verified ${name}`);
      }
    };
    assert.deepEqual(await f.perform(), { git: false, relay: false, supported: null, notices: [] });
    assert.deepEqual(f.events, ['prepared', kind === 'new' ? 'init' : 'stop', 'install', ...(kind === 'new' ? [] : ['migrate']), 'start', 'health']);
    const current = await inspectTarget(ctx);
    assert.equal(current.kind, 'managed');
    assert.deepEqual(current.manifest, f.manifest);
    assert.equal(hasTransaction(ctx), false);
    if (kind === 'rc2') {
      assert.equal(existsSync(f.pkg), false);
      assert.equal(existsSync(f.command), false);
      assert.equal(existsSync(f.node), true);
    }
    if (kind !== 'new') assert.equal(await readFile(join(ctx.agent, 'auth.json'), 'utf8'), 'private');
  });
}

for (const kind of ['rc2', 'managed']) {
  test(`${kind} 停服前拒绝外部文件写入者，不按旧 Host 进程组号豁免`, async t => {
    const f = await installation(t, kind);
    f.extra = [`444 1 ${LIVE_PID} external-helper`];
    f.openFiles = [{ pid: 444, mode: 'u', type: 'REG', path: f.lockPath }];
    await assert.rejects(f.perform(), /并发写入/u);
    await assertNotSwitched(f, ['prepared']);
    assert.equal(f.running, true);
  });

  test(`${kind} 停服后重新检查文件写入者，拒绝晚到冲突且不自动重启`, async t => {
    const f = await installation(t, kind);
    f.onStop = () => {
      // 文件快照可以看到进程表快照之后才出现的写入者。
      f.openFiles = [{ pid: 444, mode: 'w', type: 'REG', path: join(f.ctx.agent, 'secret data') }];
    };
    await assert.rejects(f.perform(), /并发写入/u);
    await assertNotSwitched(f, ['prepared', 'stop']);
    assert.equal(f.running, false);
  });
}

test('停服前若文件占用无法核实，则保留原服务和程序', async t => {
  const f = await installation(t);
  f.lsofError = new Error(`${f.ctx.root}/secret`);
  await assert.rejects(f.perform(), /文件占用|进程归属/u);
  await assertNotSwitched(f, ['prepared']);
  assert.equal(f.running, true);
});

for (const [spec, message] of [
  ['@earendil-works/pi-tui', /Pi TUI JavaScript 预检未通过/u],
  ['@earendil-works/pi-coding-agent', /Pi SDK \/ 扩展 预检未通过/u],
]) {
  test(`${spec} 的 JavaScript 预检失败不停止原服务`, async t => {
    const f = await installation(t);
    f.brokenImport = spec;
    await assert.rejects(f.perform(), message);
    assert.deepEqual(f.events, []);
    assert.equal(await readFile(f.node, 'utf8'), 'fixture Node');
    assert.equal(hasTransaction(f.ctx), false);
  });
}

test('停机后出现 unknown 不换包', async t => {
  const f = await installation(t);
  f.unknown = true;
  await assert.rejects(f.perform(), /未知/u);
  assert.deepEqual(f.events, ['prepared', 'stop']);
  assert.equal(await readFile(f.node, 'utf8'), 'fixture Node');
  assert.equal(hasTransaction(f.ctx), false);
});

for (const kind of ['rc2', 'managed']) test(`${kind} 注册失败时恢复原程序、入口和 plist，保留停机`, async t => {
  for (const timing of ['before', 'after']) {
    const f = await installation(t, kind);
    const paths = [f.command, f.entry, f.ctx.plist];
    const snapshot = () => Promise.all(paths.map(async p => (await stat(p)).ino));
    const original = await snapshot();
    f.failSetup = timing;
    await assert.rejects(f.perform(), /已恢复旧程序/u);
    assert.deepEqual(await snapshot(), original);
    assert.equal(existsSync(join(f.ctx.agent, 'bin')), false);
    assert.equal(hasTransaction(f.ctx), false);
    assert.equal((await inspectTarget(f.ctx)).kind, kind);
    assert.equal(f.running, false);
  }
});

for (const name of ['rg', 'fd']) test(`${name} 下载受阻只警告，不阻止另一工具及五步升级`, async t => {
  const f = await installation(t);
  f.blockedTool = name;
  f.onDownload = () => assert.deepEqual(f.events, ['prepared']);
  await f.install(assert.fail);
  assert.deepEqual(f.logs.filter(line => line.startsWith('[')), ['[1/5] 检查安装环境', '[2/5] 准备搜索工具',
    '[3/5] 安装或升级 Pi Air Host', '[4/5] 启动后台服务', '[5/5] 验证安装结果']);
  assert.match(f.logs.join(''), /当前 Stable Host #38 → 目标 Preview 1.0.0-rc.10.*可选工具警告/u);
  assert.doesNotMatch(f.logs.join(''), /yes|secret|example.invalid/u);
  assert.equal(f.running, true);
  assert.equal(existsSync(join(f.ctx.agent, 'bin', name)), false);
  assert.ok(existsSync(join(f.ctx.agent, 'bin', name === 'fd' ? 'rg' : 'fd')));
  f.blockedTool = undefined;
  f.onDownload = undefined;
  await f.install();
  assert.deepEqual(f.downloads, ['rg', 'fd', name]);
  assert.equal(f.events.filter(event => event === 'start').length, 1);
});

test('已有搜索工具只按执行权限提示，升级和同包重跑均不执行、不替换、不改权限', async t => {
  const f = await installation(t, 'managed');
  const bin = join(f.ctx.agent, 'bin');
  const marker = join(f.ctx.home, 'called');
  const script = `#!/bin/sh\n: > '${marker}'\n`;
  const rg = join(bin, 'rg');
  const fd = join(bin, 'fd');
  await put(rg, script, 0o600);
  await put(fd, script, 0o700);
  const originals = await Promise.all([lstat(rg), lstat(fd)]);
  for (const rerun of [false, true]) {
    f.logs.length = 0;
    if (rerun) await f.install(assert.fail);
    else await f.install();
    assert.deepEqual(f.downloads, []);
    assert.match(f.logs.join('\n'), /已保留 ~\/\.pi-air\/agent\/bin\/rg .*没有执行权限.*重跑/u);
    assert.match(f.logs.join('\n'), /已保留 ~\/\.pi-air\/agent\/bin\/fd .*跳过下载/u);
    assert.equal(f.logs.join('').includes(f.ctx.home), false);
    for (const [index, file] of [rg, fd].entries()) {
      const current = await lstat(file);
      assert.equal(current.ino, originals[index].ino);
      assert.equal(current.mode, originals[index].mode);
      assert.equal(await readFile(file, 'utf8'), script);
    }
    assert.equal(existsSync(marker), false);
  }
  assert.equal(f.events.filter(event => event === 'start').length, 1);
});

test('同包重跑只补缺项，保留个人文件、非目标链接和目录，损坏的 app 不允许补链', async t => {
  const f = await installation(t);
  const bin = join(f.ctx.agent, 'bin');
  const rg = join(bin, 'rg');
  const fd = join(bin, 'fd');
  await put(rg, 'personal');
  const personal = await lstat(rg);
  await f.install();
  assert.equal(await readFile(rg, 'utf8'), 'personal');
  assert.equal((await lstat(rg)).mode, personal.mode);
  assert.match(f.logs.join('\n'), /已保留 .*bin\/rg/u);
  assert.equal(await readFile(fd, 'utf8'), 'verified fd');
  const events = [...f.events];
  await rm(fd);
  await f.install(assert.fail);
  const original = await lstat(fd);
  await rm(rg);
  for (const create of [() => symlink('missing', rg), () => mkdir(rg), () => symlink(fd, rg)]) {
    await create();
    const before = await lstat(rg);
    f.logs.length = 0;
    await f.install(assert.fail);
    assert.match(f.logs.join(''), /未能确认 rg/u);
    assert.equal((await lstat(rg)).ino, before.ino);
    assert.equal((await lstat(fd)).ino, original.ino);
    await rm(rg, { recursive: true });
  }
  await rm(join(f.app, SEARCH_LICENSES[0]));
  await assert.rejects(f.install(assert.fail), /摘要不符/u);
  await assert.rejects(lstat(rg), { code: 'ENOENT' });
  assert.deepEqual(f.events, events);
});

test('不跟随被替换的 agent/bin，不阻止 Host 安装，修复目录后同包可补齐', async t => {
  const f = await installation(t);
  const bin = join(f.ctx.agent, 'bin');
  const outside = join(f.ctx.home, 'outside');
  await mkdir(outside);
  await mkdir(f.ctx.agent);
  await symlink(outside, bin);
  await f.install();
  assert.equal(f.running, true);
  assert.equal(f.logs.filter(line => line.startsWith('警告：未能确认')).length, 2);
  assert.equal(f.logs.join('').includes(f.ctx.home), false);
  for (const name of ['rg', 'fd']) await assert.rejects(lstat(join(outside, name)), { code: 'ENOENT' });
  await rm(bin);
  await mkdir(bin);
  await chmod(bin, 0o777);
  await f.install(assert.fail);
  await assert.rejects(lstat(join(bin, 'rg')), { code: 'ENOENT' });
  await chmod(bin, 0o700);
  await f.install(assert.fail);
  for (const name of ['rg', 'fd']) assert.ok(existsSync(join(bin, name)));
  assert.equal(f.events.filter(event => event === 'start').length, 1);
});

async function oldSearch(f) {
  const app = f.app;
  const rows = [];
  for (const { name } of SEARCH_TOOLS) {
    const path = `runtime/search/${name}/${name}`;
    await put(join(app, path), `old ${name}`, 0o700);
    rows.push([path, true, fileSummary(join(app, path)).sha256]);
    await mkdir(join(f.ctx.agent, 'bin'), { recursive: true, mode: 0o700 });
    await symlink(`../../app/${path}`, join(f.ctx.agent, 'bin', name));
  }
  await managedIndex(app, 7, 1, 'preview', rows);
}

test('#7 停稳前保留旧链接，starting 后缺网也移走可证实的断链，启动应答丢失不再下载', async t => {
  const f = await installation(t);
  await oldSearch(f);
  const bin = join(f.ctx.agent, 'bin');
  f.onStop = async () => assert.equal(await readFile(join(bin, 'rg'), 'utf8'), 'old rg');
  f.blockedTool = 'fd';
  f.ambiguousStart = true;
  await assert.rejects(f.install(), /切换尚未确认/u);
  assert.equal(await readFile(join(bin, 'rg'), 'utf8'), 'verified rg');
  await assert.rejects(lstat(join(bin, 'fd')), { code: 'ENOENT' });
  const transaction = join(f.ctx.home, '.pi-air-installing');
  assert.equal(await readFile(join(transaction, 'previous-app/runtime/search/rg/rg'), 'utf8'), 'old rg');
  await rm(join(bin, 'rg')); // 模拟移除旧链后、实体落位前中断。
  await f.install();
  assert.equal(await readFile(join(bin, 'rg'), 'utf8'), 'verified rg');
  assert.deepEqual(f.downloads, ['rg', 'fd']);
  assert.equal(f.events.filter(event => event === 'start').length, 1);
});

test('#7 链接或目标晚到变化时不迁移，回退到 setup 保留旧入口且恢复结果非零', async t => {
  for (const point of ['link', 'target', 'setup']) {
    const f = await installation(t);
    await oldSearch(f);
    const entry = join(f.ctx.agent, 'bin/rg');
    const before = await readlink(entry);
    f.onStop = async () => {
      if (point === 'link') { await rm(entry); await symlink(before, entry); }
      if (point === 'target') await writeFile(join(f.app, 'runtime/search/rg/rg'), 'changed');
    };
    if (point === 'setup') {
      f.failSetup = 'after';
      f.onRegistered = () => mkdir(f.ctx.serviceLock);
      await assert.rejects(f.install(), /切换尚未确认/u);
      await rm(f.ctx.serviceLock, { recursive: true });
      await assert.rejects(f.install(), /已恢复旧程序入口，本次升级未完成/u);
      assert.equal(f.running, false);
      assert.equal(await readFile(entry, 'utf8'), 'old rg');
    } else {
      await f.install();
      assert.match(f.logs.join(''), /未能确认 rg/u);
      assert.equal(await readFile(join(f.ctx.agent, 'bin/fd'), 'utf8'), 'verified fd');
    }
    assert.equal(await readlink(entry), before);
  }
});

test('#6 升级时识别绝对 PATH，排除包内、终端 Pi、相对路径及旧 app；晚到文件不覆盖', async t => {
  const f = await installation(t, 'managed', 3, true);
  await managedIndex(f.app, 6, 1, 'preview');
  const { home, agent, runtime } = f.ctx;
  const bin = join(home, 'brew/bin');
  await put(join(bin, 'rg'), 'user', 0o700);
  const dirs = [join(home, '.pi/agent/bin'), join(f.app, 'runtime/bin')];
  for (const dir of dirs) await put(join(dir, 'fd'), 'excluded', 0o700);
  runtime.env.PATH = [bin, ...dirs, join(f.source, 'host/fixture'), '.', PATH].join(':');
  f.onStop = () => put(join(agent, 'bin/fd'), 'sdk', 0o700);
  await f.install();
  assert.match(f.logs.join(''), /当前 Preview Host #6 → 目标 Preview 1.0.0-rc.10/u);
  assert.deepEqual(f.downloads, ['fd']);
  assert.equal(await readFile(join(agent, 'bin/fd'), 'utf8'), 'sdk');
  assert.equal(existsSync(join(agent, 'bin/rg')), false);
});

test('并发双击时拒绝第二次；同包重跑遇到 SDK 下载暂存让行', async t => {
  const f = await installation(t);
  const { promise, resolve } = Promise.withResolvers();
  const wait = Promise.withResolvers();
  f.onDownload = () => { resolve(); return wait.promise; };
  const first = f.install();
  await promise;
  try { await assert.rejects(f.install(), /已有安装锁/u); } finally { wait.resolve(); }
  await first;
  const bin = join(f.ctx.agent, 'bin');
  await rm(join(bin, 'rg'));
  await put(join(bin, 'ripgrep-15.1.0-aarch64-apple-darwin.tar.gz'), 'in progress');
  await f.install();
  assert.equal(existsSync(join(bin, 'rg')), false);
  assert.equal(f.events.filter(event => event === 'start').length, 1);
});

for (const kind of ['rc2', 'managed']) {
  test(`${kind} 恢复 setup 前磁盘已升级或旧包证据不符，原地保留 previous 且不执行旧 CLI`, async t => {
    const f = await installation(t, kind);
    f.failSetup = 'after';
    f.onRegistered = async () => { f.state.format = 2; await f.saveState(); };
    await assert.rejects(f.install(), /切换尚未确认/u);
    const record = await f.record();
    assert.equal(record.phase, 'setup');
    assert.equal(record.priorData, 1);
    const previous = join(f.transaction, 'previous-app');
    const files = [f.app, f.ctx.command, f.ctx.plist, previous, join(f.transaction, 'previous-cli'), join(f.transaction, 'previous.plist')];
    const snapshot = () => Promise.all(files.map(async file => (await lstat(file)).ino));
    const original = await snapshot();
    const calls = () => f.calls.filter(args => args.includes('status')).length;
    assert.equal(calls(), 1);
    await assert.rejects(f.install(), /数据格式/u);
    f.state.format = 1;
    await f.saveState();
    const proof = join(previous, kind === 'rc2' ? 'package.json' : 'manifest.json');
    const bytes = await readFile(proof);
    await put(proof, { ...JSON.parse(bytes), ...(kind === 'rc2' ? { piAirDataFormat: 2 } : { data: 2 }) });
    await assert.rejects(f.install(), /失败/u);
    assert.deepEqual(await snapshot(), original);
    assert.equal(calls(), 1);
    await writeFile(proof, bytes);
    await assert.rejects(f.install(), /已恢复旧程序入口/u);
    assert.equal(hasTransaction(f.ctx), false);
    assert.equal(f.running, false);
    assert.equal(calls(), 2);
  });
}

// 在模拟的 Host CLI 边界保留各中断点会出现的磁盘证据，安装器本身不能清理或合成登记。
async function interruptMigration(f, point) {
  const digest = text => createHash('sha256').update(text).digest('hex');
  const before = await readFile(f.statePath, 'utf8');
  const after = JSON.stringify({ ...f.state, format: 2 });
  const receipt = join(f.ctx.root, 'state.channel-migration.json');
  let backup, temporary;
  f.onMigration = async ({ operationId, identity }) => {
    assert.equal(existsSync(join(f.ctx.home, '.pi-air-install.lock')), true);
    backup = join(f.ctx.root, `state.before-format-2-${operationId}.json`);
    temporary = join(f.ctx.root, `.format-2-${operationId}.tmp`);
    await put(receipt, { schema: 1, kind: 'channel', operationId, identity, source: digest(before), target: digest(after) });
    await put(backup, before);
    if (point === 'rename' || point === 'cleanup') {
      f.state.format = 2;
      await f.saveState();
      if (point === 'cleanup') await rm(receipt);
    } else await put(temporary, point === 'create' ? '' : point === 'partial' ? after.slice(0, 7) : after);
    throw new Error('interrupted');
  };
  await assert.rejects(f.install(), /切换尚未确认/u);
  const record = await f.record();
  assert.equal(record.phase, 'starting');
  assert.equal(f.running, false);
  assert.equal(f.events.includes('start'), false);
  assert.deepEqual(f.migrations, [record.operationId]);
  assert.equal(await readFile(backup, 'utf8'), before);
  const inode = (await lstat(backup)).ino;
  const committed = f.state.format === 2;
  const stateInfo = await lstat(f.statePath);
  f.onMigration = async current => {
    assert.deepEqual(current, record);
    assert.equal((await lstat(backup)).ino, inode);
    assert.equal(await readFile(backup, 'utf8'), before);
    if (!committed) {
      assert.equal(await readFile(f.statePath, 'utf8'), before);
      assert.ok(after.startsWith(await readFile(temporary, 'utf8')));
      await rm(temporary);
      f.state.format = 2;
      await f.saveState();
    } else assert.equal((await lstat(f.statePath)).mtimeMs, stateInfo.mtimeMs);
    if (point !== 'cleanup') await rm(receipt);
    return '{"state_format":2}';
  };
  return { receipt, backup, temporary, record, before, after };
}

for (const point of ['create', 'partial', 'fsync', 'rename', 'cleanup']) {
  test(`迁移在 ${point} 中断后，同包独占重入原操作，核实备份和登记后只启动一次`, async t => {
    const f = await installation(t);
    const { backup, before, after, record } = await interruptMigration(f, point);
    await f.install();
    assert.equal(await readFile(backup, 'utf8'), before);
    assert.equal(await readFile(f.statePath, 'utf8'), after);
    assert.deepEqual(f.migrations, [record.operationId, record.operationId]);
    assert.deepEqual(f.events.slice(-3), ['migrate', 'start', 'health']);
    assert.equal(hasTransaction(f.ctx), false);
    assert.equal(f.running, true);
  });
}

test('只有本事务匹配的私有凭据、源备份和唯一专用临时件可以重入，其他残留不清理', async t => {
  const f = await installation(t);
  const { receipt, backup, temporary, record, before } = await interruptMigration(f, 'partial');
  const bytes = await readFile(receipt);
  const partial = await readFile(temporary);
  const reject = async () => {
    await assert.rejects(f.install(), /失败/u);
    assert.deepEqual(f.migrations, [record.operationId]);
    assert.deepEqual(await readFile(temporary), partial);
    assert.equal(f.running, false);
    assert.equal(hasTransaction(f.ctx), true);
  };
  for (const name of ['lock.db-journal', '.state.json.123.someid.tmp', 'state.maintenance-migration.json', '.format-2-other.tmp', 'unknown.tmp']) {
    const file = join(f.ctx.root, name);
    await put(file, 'foreign');
    await reject();
    assert.equal(await readFile(file, 'utf8'), 'foreign');
    await rm(file);
  }
  await rm(receipt);
  await reject();
  for (const changes of [{ kind: 'maintenance' }, { operationId: 'other' }, { identity: '0'.repeat(64) }, { source: '0'.repeat(64) }]) {
    await put(receipt, { ...JSON.parse(bytes), ...changes });
    await reject();
  }
  await writeFile(receipt, bytes);
  await put(backup, 'wrong');
  await reject();
  await put(backup, before);
  for (const file of [receipt, temporary, backup]) {
    await chmod(file, 0o644);
    await reject();
    await chmod(file, 0o600);
  }
  for (const changes of [{ priorData: 2 }, { priorData: 3 }, { operationId: undefined }, { operationId: 'xxxx' }, { phase: 'done' }]) {
    await put(f.journal, { ...record, ...changes });
    await reject();
  }
  await put(f.journal, record);
  f.status = { state_format: 2 };
  await reject();
  f.status = {};
  await f.install();
  assert.equal(hasTransaction(f.ctx), false);
});

test('迁移返回值不能替代磁盘核验，已加载时只核实，不迁移、不重复启动', async t => {
  const f = await installation(t);
  f.onMigration = () => '{"state_format":2}';
  await assert.rejects(f.install(), /数据格式/u);
  assert.equal(f.events.includes('start'), false);
  f.running = true;
  await assert.rejects(f.install(), /停稳.*恢复/u);
  f.liveStatus = { state_format: 2 };
  await assert.rejects(f.install(), /数据格式/u);
  assert.equal(f.migrations.length, 1);
  assert.equal(hasTransaction(f.ctx), true);
  f.running = false;
  f.onMigration = undefined;
  await f.install();
  assert.equal(f.migrations.length, 2);
  assert.equal(f.events.filter(event => event === 'start').length, 1);
});

for (const phase of ['starting', 'done']) test(`${phase} 中断恢复仅补缺项，启动前仍核对停稳`, async t => {
  const f = await installation(t);
  const { ctx } = f;
  const fd = join(ctx.agent, 'bin/fd');
  const rg = join(ctx.agent, 'bin/rg');
  f.ambiguousStart = true;
  await assert.rejects(f.perform(), /切换尚未确认/u);
  const prior = await lstat(rg);
  await rm(fd);
  const journal = join(ctx.home, '.pi-air-installing/switch.json');
  if (phase === 'starting') {
    f.running = false;
    f.ambiguousStart = false;
    f.unknown = false;
    f.openFiles = [{ pid: 444, mode: 'w', type: 'REG', path: f.lockPath }];
    await assert.rejects(resumeMac(ctx, f.manifest), /并发写入/u);
    await assert.rejects(lstat(fd), { code: 'ENOENT' });
    f.openFiles = [];
    f.beforeStart = () => assert.ok(existsSync(fd));
  } else {
    await writeFile(journal, JSON.stringify({ ...JSON.parse(await readFile(journal, 'utf8')), phase }));
  }
  await f.install();
  assert.equal(hasTransaction(ctx), false);
  assert.ok(existsSync(fd));
  assert.equal((await lstat(rg)).ino, prior.ino);
  assert.equal(f.events.filter(event => event === 'start').length, phase === 'done' ? 1 : 2);
});

test('启动应答丢失或构建不匹配后只核对实际状态，不重复启动；身份变化禁止收尾', async t => {
  const f = await installation(t, 'managed', 38);
  f.ambiguousStart = true;
  await assert.rejects(f.perform(), /切换尚未确认/u);
  assert.equal(hasTransaction(f.ctx), true);
  await assert.rejects(resumeMac(f.ctx, { ...f.manifest, channel: 'stable' }), /同一架构/u);
  f.wrongBuild = true;
  await assert.rejects(resumeMac(f.ctx, f.manifest), /切换尚未确认/u);
  f.wrongBuild = false;
  const path = join(f.ctx.root, 'identity.json');
  const bytes = await readFile(path);
  await writeFile(path, 'changed');
  await assert.rejects(resumeMac(f.ctx, f.manifest), /已变化/u);
  await writeFile(path, bytes);
  await resumeMac(f.ctx, f.manifest);
  assert.equal(hasTransaction(f.ctx), false);
  assert.equal(f.events.filter(e => e === 'start').length, 1);
});
