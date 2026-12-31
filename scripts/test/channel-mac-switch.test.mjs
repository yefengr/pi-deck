import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { installMac } from '../channel-install.mjs';
import { CLI, INSTALL_FILES, NODE, NODE_VERSION, SITE, WORKER, fileSummary, indexFiles } from '../lib/channel-mac-format.mjs';
import { hasTransaction, resumeMac, switchMac } from '../lib/channel-mac-switch.mjs';
import { inspectTarget } from '../lib/channel-mac-target.mjs';
import { fixture, LIVE_PID, LSOF, PATH, plistText, put } from './channel-mac-fixture.mjs';

async function installation(t, kind = 'managed', build = 3) {
  const f = await fixture(t, kind);
  const { ctx, app } = f;
  const dir = join(ctx.home, 'bundle');
  const source = join(dir, 'app');
  const scratch = await mkdtemp(join(ctx.home, '.pi-air-install-'));
  for (const name of [NODE, CLI, WORKER, 'host/package.json', 'host/LICENSE', 'host/Pi-LICENSE', 'runtime/LICENSE']) await put(join(source, name), `candidate ${name}`, 0o700);
  const core = { schema: 1, site: SITE, arch: process.arch, build, data: 1 };
  const index = join(source, 'files.json');
  const installer = await Promise.all(INSTALL_FILES.map(async name => {
    await put(join(dir, name), `fixture ${name}`);
    return [name, fileSummary(join(dir, name)).sha256];
  }));
  await put(index, { core, app: indexFiles(source), installer });
  const manifest = { ...core, channel: 'preview', files: fileSummary(index).sha256 };
  await put(join(source, 'manifest.json'), manifest);
  const run = ctx.run;
  const events = [];
  f.running = kind !== 'new';
  Object.assign(ctx.runtime, { tty: true, uid: ctx.uid, home: () => ctx.home, node: join(source, NODE), version: `v${NODE_VERSION}` });
  ctx.runtime.run = async (file, args, options) => {
    assert.equal(options.env.PATH, PATH);
    if (options.env.HOME === ctx.home) {
      if (file === '/usr/sbin/sysctl') return process.arch === 'arm64' ? '1' : '0';
      return ctx.run(file, args);
    }
    const staging = dirname(options.env.HOME);
    assert.ok(staging.startsWith(join(ctx.home, '.pi-air-install-')));
    assert.equal(file, join(staging, 'next/app', NODE));
    if (f.brokenImport && args.includes(f.brokenImport)) throw new Error('import failed');
    if (args.includes('--help')) { events.push('prepared'); return 'pi-air --help'; }
    return '';
  };
  ctx.runtime.sleep = () => {};
  ctx.run = async (file, args) => {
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
      await put(ctx.plist, plistText(ctx, f.args));
      if (f.failSetup === 'after') throw new Error('install');
      return '{"installed":true}';
    }
    if (verb === 'start') {
      events.push('start');
      f.running = true;
      if (f.ambiguousStart) throw new Error('uncertain');
      return '{"loaded":true}';
    }
    if (verb === 'doctor') return JSON.stringify({ node_ok: true, identity_ok: true, node_path_ok: true, sdk_ok: true, sh_ok: true, git_ok: false });
    if (args[2] === 'service' && verb === 'status') return JSON.stringify({ installed: true, loaded: f.running, pid: LIVE_PID });
    assert.equal(verb, 'status');
    events.push('health');
    await f.onHealth?.();
    return JSON.stringify({ host_running: f.running, host_build: f.wrongBuild ? 999 : build, relay_online: false, relay_supported: null });
  };
  const prior = await inspectTarget(ctx);
  const logs = [];
  const install = (ask = () => true, args = []) => installMac({ args, runtime: ctx.runtime, dir, ask, log: text => logs.push(text) });
  return Object.assign(f, { events, manifest, scratch, source, logs, install, link: join(ctx.home, '.local/bin/pi-air'),
    perform: () => switchMac(ctx, scratch, source, manifest, prior) });
}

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

test('渠道迁移提示只在可见入口核验成功后发出，恢复成功后保留原件并去重', async t => {
  const f = await installation(t);
  const legacy = join(f.ctx.root, 'worker-env.json');
  const marker = join(f.ctx.root, '.worker-env-notified');
  const value = { PATH: '/fixture/custom-bin', NODE_EXTRA_CA_CERTS: '/fixture/secret.pem' };
  const notices = [];
  await put(legacy, value);
  Object.assign(f.ctx.runtime, { noticeTTY: true, writeNotice: text => notices.push(text) });
  await f.install(() => false);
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
  const files = [ctx.command, ctx.plist, join(ctx.root, 'identity.json'), f.statePath];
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

test('取消和回退不写快捷入口，启动结果不明时等原包核验成功再写', async t => {
  const f = await installation(t);
  const local = join(f.ctx.home, '.local');
  await f.install(() => false);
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
    assert.deepEqual(await f.perform(), { git: false, relay: false, supported: null });
    assert.deepEqual(f.events, ['prepared', kind === 'new' ? 'init' : 'stop', 'install', 'start', 'health']);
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
    assert.equal(hasTransaction(f.ctx), false);
    assert.equal((await inspectTarget(f.ctx)).kind, kind);
    assert.equal(f.running, false);
  }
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
