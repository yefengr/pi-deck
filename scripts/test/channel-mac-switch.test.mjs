import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { CLI, NODE, SITE, WORKER, fileSummary, indexFiles } from '../lib/channel-mac-format.mjs';
import { hasTransaction, resumeMac, switchMac } from '../lib/channel-mac-switch.mjs';
import { inspectTarget } from '../lib/channel-mac-target.mjs';
import { fixture, LIVE_PID, LSOF, PATH, plistText, put } from './channel-mac-fixture.mjs';

async function installation(t, kind = 'managed', build = 3) {
  const f = await fixture(t, kind);
  const { ctx, app } = f;
  const source = join(ctx.home, 'bundle/app');
  const scratch = await mkdtemp(join(ctx.home, '.pi-air-install-'));
  for (const name of [NODE, CLI, WORKER, 'host/package.json', 'host/LICENSE', 'host/Pi-LICENSE', 'runtime/LICENSE']) await put(join(source, name), `candidate ${name}`, 0o700);
  const core = { schema: 1, site: SITE, arch: process.arch, build, data: 1 };
  const index = join(source, 'files.json');
  await put(index, { core, app: indexFiles(source), installer: [] });
  const manifest = { ...core, channel: 'preview', files: fileSummary(index).sha256 };
  await put(join(source, 'manifest.json'), manifest);
  const run = ctx.run;
  const events = [];
  f.running = kind !== 'new';
  ctx.runtime.run = async (file, args, options) => {
    assert.equal(options.env.PATH, PATH);
    assert.ok(options.env.HOME.startsWith(scratch));
    assert.equal(file, join(scratch, 'next/app', NODE));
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
      assert.deepEqual(args.slice(4, 6), route);
      assert.equal(args.includes('--worker-env'), kind === 'new');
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
    return JSON.stringify({ host_running: f.running, host_build: f.wrongBuild ? 999 : build, relay_online: false, relay_supported: null });
  };
  const prior = await inspectTarget(ctx);
  return Object.assign(f, { events, manifest, scratch, source, perform: () => switchMac(ctx, scratch, source, manifest, prior) });
}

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
