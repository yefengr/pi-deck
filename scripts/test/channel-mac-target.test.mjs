import assert from 'node:assert/strict';
import { chmod, link, mkdir, readFile, readdir, rename, rm, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { cliScript } from '../lib/channel-mac-format.mjs';
import { assertRecoveryIdle, assertStopped, identity, inspectTarget } from '../lib/channel-mac-target.mjs';
import { HostReleaseError } from '../lib/release-host.mjs';

import { ENTRY, LIVE_PID, PACKAGE, WORKER, fixture, plistText, put } from './channel-mac-fixture.mjs';

function rejectsSafely(f, promise, expected) {
  return assert.rejects(promise, error => {
    assert.ok(error instanceof HostReleaseError);
    assert.match(error.message, expected);
    assert.ok(!error.message.includes(f.ctx.home));
    assert.ok(!error.message.includes('secret'));
    return true;
  });
}

function calledStatus(f) {
  return f.calls.some(([file, , , verb]) => file === f.node && verb === 'status');
}

test('新装只读核对固定目录、GUI 服务与写入者，不依赖 Node/npm 全局安装', async t => {
  const f = await fixture(t);
  const target = await inspectTarget(f.ctx);
  assert.deepEqual(target, { kind: 'new' });
  await assertStopped(f.ctx, target);
  assert.deepEqual(await readdir(f.ctx.home), []);
  assert.ok(!calledStatus(f));
  f.extra.push('143 1 143 /outside/pi foo');
  await assertStopped(f.ctx, target);
  f.extra.push('144 1 144 /outside/pi-air foo');
  await rejectsSafely(f, assertStopped(f.ctx, target), /并发写入/u);
  await put(join(f.ctx.productRoot, 'leftover'), '既有目录不能进入新装');
  await rejectsSafely(f, inspectTarget(f.ctx), /安装证据/u);
});

test('外部 Deck CLI、Worker 和终端 Pi 不按名称拦截，但不能指向当前 Air 程序或目录', async t => {
  const f = await fixture(t, 'managed');
  const { ctx } = f;
  const prior = await inspectTarget(ctx);
  const deck = '/outside/lib/node_modules/@yefengr/pi-deck';
  const deckRoot = join(ctx.home, '.pi-deck');
  const unrelated = [
    `143 1 143 /outside/pi-deck run --data-dir ${deckRoot}`,
    `144 1 144 /outside/node ${join(deck, ENTRY)} run --data-dir ${deckRoot}`,
    `145 144 145 /outside/node ${join(deck, WORKER)} --data-dir ${deckRoot}`,
    '146 1 146 /outside/node /outside/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js',
    `147 1 147 /outside/pi-air-helper --data-dir ${ctx.productRoot}-other/host`,
  ];
  f.extra = unrelated;
  await assertStopped(ctx, prior);
  for (const [name, command] of [
    ['RC.2 Worker 入口', `/outside/node /outside/lib/node_modules/@yefengr/pi-air/${WORKER}`],
    ['独立 Deck 显式使用 Air 数据目录', `/outside/pi-deck run --data-dir ${ctx.root}`],
    ['终端 Pi 显式使用 Air agent 目录', `/outside/pi --agent-dir ${ctx.agent}`],
    ['命令参数恰好为产品根', `/outside/helper --root=${ctx.productRoot}`],
    ['延迟重定向尚未打开文件', `/bin/sh -c sleep 5; echo x >>${ctx.root}/state.json`],
    ['重定向路径紧贴操作符', `/bin/sh -c helper 2>${ctx.productRoot}; exit`],
  ]) {
    await t.test(name, async () => {
      f.extra = [...unrelated, `148 1 148 ${command}`];
      await rejectsSafely(f, assertStopped(ctx, prior), /并发写入/u);
    });
  }
});

test('文件快照仅拦截当前产品根及其下的非只读 REG 或 DIR，恢复也重新核对', async t => {
  const f = await fixture(t, 'managed');
  const { ctx } = f;
  const prior = await inspectTarget(ctx);
  const db = join(ctx.root, 'secret data.db');
  const pid = 444;
  f.extra = [`${pid} 1 ${pid} unrelated-editor`];
  f.openFiles = [
    { pid, mode: 'r', type: 'REG', path: db },
    { pid, mode: 'r', type: 'DIR', path: ctx.productRoot },
    { pid, mode: 'u', type: 'unix', path: join(ctx.root, 'socket with spaces.sock') },
    { pid, mode: 'w', type: 'REG', path: `${ctx.productRoot}-other/host/data.db` },
    { pid: ctx.runtime.pid, mode: 'u', type: 'REG', path: db },
  ];
  await assertStopped(ctx, prior);
  const record = { priorData: 1, identity: identity(ctx) };
  await assertRecoveryIdle(ctx, record);
  const allowed = [...f.openFiles];
  for (const [name, mode, type, path] of [
    ['文件写入', 'w', 'REG', db],
    ['文件读写', 'u', 'REG', db],
    ['模式字段为空格', ' ', 'REG', db],
    ['模式字段缺失', undefined, 'REG', db],
    ['目录路径恰好为产品根', 'u', 'DIR', ctx.productRoot],
  ]) {
    await t.test(name, async () => {
      f.openFiles = [...allowed, { pid, mode, type, path }];
      await rejectsSafely(f, assertStopped(ctx, prior), /并发写入/u);
    });
  }
  await rejectsSafely(f, assertRecoveryIdle(ctx, record), /并发写入/u);
});

test('无法核实文件快照时安全失败，不泄露输出且不执行离线 CLI', async t => {
  const f = await fixture(t, 'managed');
  const prior = await inspectTarget(f.ctx);
  const validSelf = 'p42\0\nf0\0au\0tCHR\0n/dev/ttys001\0\n';
  for (const [name, output] of [
    ['空快照', ''],
    ['无安装器 PID', validSelf.replace('p42', 'p43')],
    ['文件记录未完整结束', `${validSelf}p43\0\nf3\0aw\0tREG\0n${f.ctx.root}/secret`],
  ]) {
    await t.test(name, async () => {
      f.lsofOutput = output;
      await rejectsSafely(f, assertStopped(f.ctx, prior), /文件占用|进程归属/u);
    });
  }
  f.lsofOutput = validSelf;
  for (const [name, failure] of [
    ['命令失败', { code: 1 }],
    ['命令超时', { code: null, killed: true, signal: 'SIGTERM' }],
    ['命令超过输出上限', { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }],
  ]) {
    await t.test(name, async () => {
      f.lsofError = Object.assign(new Error(`${f.ctx.root}/secret`), { stdout: validSelf, ...failure });
      await rejectsSafely(f, assertStopped(f.ctx, prior), /文件占用|进程归属/u);
    });
  }
  assert.ok(!calledStatus(f));
});

test('仅识别并交接固定 RC.2 npm 链接，停服前不检查在途 Worker、残留 socket 或 Store', async t => {
  const f = await fixture(t, 'rc2');
  f.running = true;
  f.state.slots = [{ state: 'running', workspaceLease: {}, workerGroup: { pgid: 920 } }];
  await f.saveState();
  await put(join(f.ctx.root, 'air.sock'), '残留文件');
  await rm(f.lockPath);
  f.extra = [`920 ${LIVE_PID} 920 ${f.node} ${join(f.pkg, WORKER)}`, '921 920 920 git status'];
  const target = await inspectTarget(f.ctx);
  assert.deepEqual(target, { kind: 'rc2', node: f.node, entry: f.entry, command: f.command, loaded: true, pid: LIVE_PID });
  assert.ok(!calledStatus(f));
  await rejectsSafely(f, assertStopped(f.ctx, target), /未确认旧 Host 已停稳/u);
  assert.ok(!calledStatus(f));
  f.running = false;
  f.extra = [];
  await rejectsSafely(f, assertStopped(f.ctx, target), /未确认旧 Host 已停稳/u);
  await rm(join(f.ctx.root, 'air.sock'));
  await rejectsSafely(f, assertStopped(f.ctx, target), /登记锁缺失/u);
  await put(f.lockPath, '');
  await rejectsSafely(f, assertStopped(f.ctx, target), /未知或残留/u);
  f.state.slots = [{ state: 'stopped' }];
  await f.saveState();
  const state = await readFile(f.statePath, 'utf8');
  await assertStopped(f.ctx, target);
  assert.ok(calledStatus(f));
  assert.equal(await readFile(f.statePath, 'utf8'), state);
  assert.equal(await readFile(f.lockPath, 'utf8'), '');
});

test('受管安装支持 loaded 但暂无 PID；未核实 Host PID 不豁免任何进程', async t => {
  const f = await fixture(t, 'managed');
  const installation = { kind: 'managed', manifest: f.manifest, node: f.node, entry: f.entry, command: f.command };
  assert.deepEqual(await inspectTarget(f.ctx), { ...installation, loaded: false });
  f.running = true;
  f.noPid = true;
  assert.deepEqual(await inspectTarget(f.ctx, { beforeStop: true }), { ...installation, loaded: true });
  f.extra = [`${LIVE_PID} 1 ${LIVE_PID} unverified-host`, `322 ${LIVE_PID} 322 unverified-worker`];
  f.openFiles = [{ pid: 322, mode: 'w', type: 'REG', path: f.lockPath }];
  await rejectsSafely(f, inspectTarget(f.ctx, { beforeStop: true }), /并发写入/u);
  f.extra = [`322 ${LIVE_PID} 322 /outside/pi-air run`];
  f.openFiles = [];
  await rejectsSafely(f, inspectTarget(f.ctx, { beforeStop: true }), /并发写入/u);
  f.extra = [];
  f.noPid = false;
  const target = await inspectTarget(f.ctx);
  assert.deepEqual(target, { ...installation, loaded: true, pid: LIVE_PID });
  f.running = false;
  await assertStopped(f.ctx, target);
  await put(join(f.app, 'manifest.json'), { ...f.manifest, channel: 'preview' });
  await rejectsSafely(f, assertStopped(f.ctx, target), /已变化/u);
  await rename(f.app, join(f.ctx.home, '旧程序已移动'));
  await rejectsSafely(f, assertStopped(f.ctx, target), /安装/u);
});

test('拒绝外来 label、僵持维护锁及无有效 GUI 域', async t => {
  const orphan = await fixture(t);
  orphan.running = true;
  orphan.noPid = true;
  await rejectsSafely(orphan, inspectTarget(orphan.ctx), /安装证据/u);
  const f = await fixture(t, 'managed');
  f.running = true;
  f.jobPath = join(f.ctx.home, 'other.plist');
  await rejectsSafely(f, inspectTarget(f.ctx), /LaunchAgent/u);
  f.running = false;
  f.launchExit = 5;
  await rejectsSafely(f, inspectTarget(f.ctx), /LaunchAgent/u);
  f.domain = false;
  await rejectsSafely(f, inspectTarget(f.ctx), /图形登录会话/u);
  await mkdir(f.ctx.serviceLock);
  await rejectsSafely(f, inspectTarget(f.ctx), /维护锁/u);
});

test('拒绝未知 RC、额外 nvm 安装、原始 PATH 冲突及伪造 plist', async t => {
  const f = await fixture(t, 'rc2');
  const current = { name: PACKAGE, version: '1.0.0-rc.2', bin: { 'pi-air': `./${ENTRY}` } };
  const packageFile = join(f.pkg, 'package.json');
  await put(packageFile, { ...current, version: '1.0.0-rc.3' });
  await rejectsSafely(f, inspectTarget(f.ctx), /安装证据/u);
  await put(packageFile, current);
  const other = join(f.ctx.home, '.nvm/versions/node/v24.99.0/bin/pi-air');
  await put(other, '残留命令');
  await rejectsSafely(f, inspectTarget(f.ctx), /冲突命令/u);
  await rm(other);
  const shadow = join(f.ctx.home, 'other-bin/pi-air');
  await put(shadow, '遮蔽入口', 0o755);
  f.ctx.runtime.env.PATH = `${dirname(shadow)}:${f.ctx.runtime.env.PATH}`;
  await rejectsSafely(f, inspectTarget(f.ctx), /PATH/u);
  await rm(shadow);
  await f.writePlist(plistText(f.ctx, f.args).replace('<key>KeepAlive</key>\n  <true/>', '<key>KeepAlive</key>\n  <false/>'));
  await rejectsSafely(f, inspectTarget(f.ctx), /安装证据/u);
  f.args[13] = 'wss://unrelated.invalid/';
  await f.writePlist();
  await rejectsSafely(f, inspectTarget(f.ctx), /安装证据/u);
});

test('拒绝陌生目录、受管入口与文件链接、错误权限及不兼容的数据清单', async t => {
  const f = await fixture(t, 'managed');
  await mkdir(join(f.ctx.productRoot, 'unexpected'));
  await rejectsSafely(f, inspectTarget(f.ctx), /安装证据/u);
  await rm(join(f.ctx.productRoot, 'unexpected'), { recursive: true });
  const state = join(f.app, 'manifest.json');
  await put(state, { ...f.manifest, data: 3 });
  await rejectsSafely(f, inspectTarget(f.ctx), /摘要不符/u);
  await put(state, { ...f.manifest, data: 2 });
  await rejectsSafely(f, inspectTarget(f.ctx), /安装证据|摘要不符/u);
  await put(state, f.manifest);
  await chmod(state, 0o644);
  await rejectsSafely(f, inspectTarget(f.ctx), /安装证据/u);
  await chmod(state, 0o600);
  const other = join(f.ctx.home, 'outside-node');
  await rename(f.node, other);
  await symlink(other, f.node);
  await rejectsSafely(f, inspectTarget(f.ctx), /安装证据/u);
  await rm(f.node);
  await link(other, f.node);
  await rejectsSafely(f, inspectTarget(f.ctx), /安装证据/u);
  await rm(other);
  await put(f.command, '#!/bin/sh\necho foreign\n');
  await rejectsSafely(f, inspectTarget(f.ctx), /安装证据/u);
  await put(f.command, cliScript(f.ctx.productRoot));
  const bin = dirname(f.command);
  await chmod(bin, 0o755);
  await rejectsSafely(f, inspectTarget(f.ctx), /权限/u);
});

test('拒绝替换当前上级 Host、错误 Host PID 和受管运行时本身', async t => {
  const f = await fixture(t, 'managed');
  f.running = true;
  f.parent = LIVE_PID;
  await rejectsSafely(f, inspectTarget(f.ctx), /上级服务/u);
  f.parent = 41;
  for (const command of ['/outside/pi', '/outside/pi-deck',
    '/outside/node /outside/lib/node_modules/@yefengr/pi-deck/dist/packed/worker/main.js']) {
    f.shellCommand = command;
    await rejectsSafely(f, inspectTarget(f.ctx), /受管 Pi、Air 或 Deck 会话/u);
  }
  f.shellCommand = undefined;
  f.hostCommand = 'unrelated process';
  await rejectsSafely(f, inspectTarget(f.ctx), /LaunchAgent/u);
  f.hostCommand = undefined;
  f.ctx.runtime.node = f.node;
  await rejectsSafely(f, inspectTarget(f.ctx), /正在使用的 Air 程序/u);
});

test('停服后拒绝旧 PID、孤儿进程组、受管 runtime 与 Worker、无法核对的进程表', async t => {
  const f = await fixture(t, 'managed');
  f.running = true;
  const prior = await inspectTarget(f.ctx);
  f.running = false;
  for (const leftover of [`${LIVE_PID} 1 9 unrelated-name`, `322 1 ${LIVE_PID} renamed-child`, `322 ${LIVE_PID} 9 child`]) {
    f.extra = [leftover];
    await rejectsSafely(f, assertStopped(f.ctx, prior), /未确认旧 Host 已停稳/u);
  }
  for (const leftover of [`322 1 322 ${f.node} /external/job.mjs`,
    `322 1 322 /external/other-node ${join(f.app, 'host', WORKER)}`]) {
    f.extra = [leftover];
    await rejectsSafely(f, assertStopped(f.ctx, prior), /并发写入/u);
  }
  f.processOutput = 'bad process output';
  await rejectsSafely(f, assertStopped(f.ctx, prior), /进程归属/u);
  assert.ok(!calledStatus(f));
});

test('停服后拒绝 unknown、运行态、残留组、runtime 与租约', async t => {
  const f = await fixture(t, 'managed');
  const prior = await inspectTarget(f.ctx);
  for (const slot of [{ state: 'unknown' }, { state: 'stopping' }, { state: 'stopped', workerGroup: {} },
    { state: 'stopped', runtime_instance_id: 'residual' }, { state: 'failed', workspaceLease: {} }]) {
    f.state.slots = [slot];
    await f.saveState();
    await rejectsSafely(f, assertStopped(f.ctx, prior), /未知或残留/u);
  }
  assert.ok(!calledStatus(f));
});

test('允许普通 stopped 槽位、未结算请求和旧上传预约，但预约 PID 尚存则阻断', async t => {
  const f = await fixture(t, 'managed');
  f.running = true;
  f.shellCommand = `/bin/zsh -c ${join(f.ctx.home, 'bundle/pi-air 2/install.command')} ; exit;`;
  const prior = await inspectTarget(f.ctx);
  f.state.slots = [{ state: 'stopped', stopRequested: true, workspace: { kind: 'worktree' } }];
  f.state.operations = [{ status: 'intent' }];
  await f.saveState();
  const base = join(f.ctx.root, 'attachments/.reservations');
  const record = { pid: 444, runtimeId: 'fixture-runtime', uploadId: 'fixture-upload', remainingBytes: 4096 };
  const res = join(base, '12345678-1234-1234-1234-123456789abc.json');
  await put(res, record);
  await link(res, join(base, 'fedcba98-1234-1234-1234-123456789abc.pending'));
  f.extra = ['444 1 444 writer-with-unknown-command'];
  assert.deepEqual(await inspectTarget(f.ctx, { beforeStop: true }), prior);
  f.running = false;
  await rejectsSafely(f, assertStopped(f.ctx, prior), /并发写入/u);
  assert.ok(!calledStatus(f));
  f.extra = [];
  await assertStopped(f.ctx, prior);
  assert.ok(calledStatus(f));
  assert.deepEqual(JSON.parse(await readFile(res, 'utf8')), record);
});

for (const [kind, data] of [['rc2', 1], ['managed', 1], ['managed', 2]]) {
  test(`${kind} 数据 ${data}：先核对磁盘格式再允许旧 CLI，只有已确认的旧程序可缺少 state_format`, async t => {
    const f = await fixture(t, kind, data);
    const prior = await inspectTarget(f.ctx);
    const record = { identity: identity(f.ctx), priorData: data };
    for (const format of [3 - data, 3, undefined, String(data)]) {
      f.state.format = format;
      await f.saveState();
      await rejectsSafely(f, assertStopped(f.ctx, prior), /数据格式/u);
      await rejectsSafely(f, assertRecoveryIdle(f.ctx, record), /数据格式/u);
      f.running = true;
      await rejectsSafely(f, inspectTarget(f.ctx, { beforeStop: true }), /数据格式/u);
      f.running = false;
    }
    assert.equal(calledStatus(f), false);
    f.state.format = data;
    await f.saveState();
    for (const state_format of [3 - data, 3, null, String(data), ...(data === 2 ? [undefined] : [])]) {
      f.status = { state_format };
      await rejectsSafely(f, assertStopped(f.ctx, prior), /数据格式/u);
    }
    f.status = {};
    await assertStopped(f.ctx, prior);
    f.onStatus = () => put(join(f.ctx.root, 'identity.json'), 'changed');
    await rejectsSafely(f, assertStopped(f.ctx, prior), /已变化/u);
  });
}

test('离线 status 必须匹配登记并且不能在检查期间变化或重新加载服务', async t => {
  const f = await fixture(t, 'managed');
  const prior = await inspectTarget(f.ctx);
  for (const name of ['lock.db-wal', '.state.json.132.someid.tmp', 'state.channel-migration.json', 'state.maintenance-migration.json',
    '.format-2-11111111-1111-4111-8111-111111111111.tmp', 'unknown.tmp']) {
    const file = join(f.ctx.root, name);
    await put(file, '残留写入');
    await rejectsSafely(f, assertStopped(f.ctx, prior), /残留登记写入/u);
    await rm(file);
  }
  assert.ok(!calledStatus(f));
  f.statusError = true;
  await rejectsSafely(f, assertStopped(f.ctx, prior), /离线身份与登记/u);
  f.statusError = false;
  for (const status of [{ host_running: true }, { relay_online: true }, { active_workers: 1 },
    { unknown_slots: 1 }, { acl_revision: 1 }, { registered_slots: 2 }]) {
    f.status = status;
    await rejectsSafely(f, assertStopped(f.ctx, prior), /离线身份与登记/u);
  }
  f.status = { registered_slots: 1 };
  f.onStatus = async () => { f.state.slots.push({ state: 'stopped' }); await f.saveState(); };
  await rejectsSafely(f, assertStopped(f.ctx, prior), /已变化/u);
  f.status = {};
  f.onStatus = () => { f.openFiles = [{ pid: 444, mode: 'w', type: 'REG', path: f.lockPath }]; };
  await rejectsSafely(f, assertStopped(f.ctx, prior), /并发写入/u);
  f.openFiles = [];
  f.onStatus = () => { f.running = true; f.noPid = true; };
  await rejectsSafely(f, assertStopped(f.ctx, prior), /未确认旧 Host 已停稳/u);
  assert.ok(calledStatus(f));
});
