import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync,
  rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { must } from './air-mac.mjs';
import { CLI, cliScript, NODE, verifyApp } from './channel-mac-format.mjs';
import { EXECUTABLE, LAUNCHER } from './channel-mac-launcher.mjs';
import { probeMac } from './channel-mac-probe.mjs';
import { placeSearch, prepareSearch } from './channel-mac-search.mjs';
import { assertLiveFormat, assertPreviousData, assertPreviousEntries, assertRecoveryIdle, assertStopped, identity,
  inspectTarget, installedProgram } from './channel-mac-target.mjs';
import { HostReleaseError } from './release-host.mjs';

const CHANGED = '安装归属或文件已变化，保留现场，请人工核对';
const PENDING = '上次切换尚未确认。请保留 ~/.pi-air-installing，检查服务状态，确认停稳后用同一升级包恢复，不要手动启动第二个 Host';
const FORMAT = '数据格式不兼容或无法核对。请保留现场，停稳后用原升级包恢复，勿降级。';
const OPERATION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const ino = path => stat(path)?.ino;
const appAt = ctx => join(ctx.productRoot, 'app');
const transaction = ctx => join(ctx.home, '.pi-air-installing');
const cliAt = (ctx, app) => async (...args) => JSON.parse(await ctx.run(join(app, NODE), ['--no-warnings', join(app, CLI), ...args]));
const journal = ctx => join(transaction(ctx), 'switch.json');
const cliBefore = (ctx, prior, ...args) => ctx.run(prior.node, ['--no-warnings', prior.entry, ...args]).then(JSON.parse);

function privateDir(ctx, dir) {
  const info = stat(dir);
  must(info?.isDirectory() && info.dev === ctx.dev && info.uid === ctx.uid &&
    (info.mode & 0o7777) === 0o700 && realpathSync.native(dir) === dir, CHANGED);
}

function syncDirectory(dir) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function checkUpgrade(prior, manifest) {
  const data = prior.kind === 'managed' ? prior.manifest.data : prior.kind === 'rc2' ? 1 : prior.kind === 'new' ? 2 : undefined;
  must(manifest.data === 2 && (data === 1 || data === 2), FORMAT);
  return data;
}

function save(ctx, record, phase) {
  const next = `${journal(ctx)}.${randomUUID()}.next`;
  writeFileSync(next, JSON.stringify({ ...record, phase }), { flag: 'wx', mode: 0o600, flush: true });
  renameSync(next, journal(ctx));
  record.phase = phase;
  // starting 落盘后才允许改变登记；即使目录同步失败，也不能按旧阶段回退。
  syncDirectory(transaction(ctx));
}

function load(ctx, manifest) {
  privateDir(ctx, transaction(ctx));
  const info = stat(journal(ctx));
  must(info?.isFile() && info.uid === ctx.uid && info.dev === ctx.dev && info.nlink === 1 &&
    (info.mode & 0o7777) === 0o600 && info.size < 8192, PENDING);
  const record = JSON.parse(readFileSync(journal(ctx), 'utf8'));
  must(record.schema === 1 && ['new', 'rc2', 'managed'].includes(record.kind) &&
    ['swap', 'setup', 'starting', 'done'].includes(record.phase) && isDeepStrictEqual(manifest, record.manifest),
  '请用上次中断时同一架构、构建和渠道的离线包恢复');
  must(manifest.data === 2 && typeof record.operationId === 'string' && OPERATION_ID.test(record.operationId) &&
    typeof record.identity === 'string' && /^[a-f0-9]{64}$/u.test(record.identity) && [1, 2].includes(record.priorData) &&
    (record.kind !== 'new' || record.priorData === 2) && (record.kind !== 'rc2' || record.priorData === 1) &&
    [record.oldApp, record.oldCli, record.oldPlist].every(id => record.kind === 'new' ? id === undefined : Number.isSafeInteger(id)), PENDING);
  return record;
}

function oldCommand(ctx, record) {
  if (record.kind === 'managed') return ctx.command;
  must(record.kind === 'rc2' && /^v24\.\d+\.\d+$/u.test(record.nvm), CHANGED);
  const dir = join(ctx.home, '.nvm', 'versions', 'node', record.nvm, 'bin');
  must(realpathSync.native(dir) === dir, CHANGED);
  return join(dir, 'pi-air');
}

function previousApp(ctx, record) {
  if (record.kind === 'managed') return appAt(ctx);
  const pkg = join(dirname(oldCommand(ctx, record)), '../lib/node_modules/@yefengr/pi-air');
  must(realpathSync.native(dirname(pkg)) === dirname(pkg), CHANGED);
  return pkg;
}

function move(source, target, expected) {
  must(expected && ino(source) === expected && !stat(target), CHANGED);
  renameSync(source, target);
}

function owned(ctx, record) {
  must(isDeepStrictEqual(load(ctx, record.manifest), record), CHANGED);
  privateDir(ctx, ctx.productRoot);
  privateDir(ctx, dirname(ctx.command));
  must(identity(ctx) === record.identity && ino(appAt(ctx)) === record.newApp && ino(ctx.command) === record.newCli &&
    readFileSync(ctx.command, 'utf8') === cliScript(ctx.productRoot), CHANGED);
}

async function prepare(ctx, scratch, source, manifest, prior) {
  const priorData = checkUpgrade(prior, manifest);
  const next = join(scratch, 'next');
  const app = join(next, 'app');
  mkdirSync(next, { mode: 0o700 });
  mkdirSync(join(next, 'bin'), { mode: 0o700 });
  // 保留下载来源及隔离属性；授权由用户通过系统对话框完成。
  await ctx.run('/usr/bin/ditto', ['--extattr', '--qtn', source, app]);
  verifyApp(app, manifest, false, ctx.runtime);
  chmodSync(app, 0o700);
  for (const file of ['manifest.json', 'files.json']) chmodSync(join(app, file), 0o600);
  privateDir(ctx, app);
  must(isDeepStrictEqual(installedProgram(ctx, app), { manifest, launcher: LAUNCHER }), FORMAT);
  await probeMac(app, manifest.arch, scratch, ctx.runtime);
  const command = join(next, 'bin/pi-air');
  writeFileSync(command, cliScript(ctx.productRoot), { flag: 'wx', mode: 0o700 });
  const record = { schema: 1, kind: prior.kind, manifest, priorData, operationId: randomUUID(),
    newApp: ino(app), newCli: ino(command), newBin: ino(dirname(command)) };
  if (prior.kind === 'new') {
    const root = join(next, 'host');
    const init = await cliAt(ctx, app)('--data-dir', root, '--agent-dir', join(next, 'agent'), 'init');
    must(init.initialized === true, '初始化身份失败');
    record.identity = identity(ctx, root);
  } else {
    record.identity = identity(ctx);
    record.oldCli = ino(prior.command);
    record.oldPlist = ino(ctx.plist);
    if (prior.kind === 'rc2') record.nvm = dirname(dirname(prior.command)).split('/').at(-1);
    must(oldCommand(ctx, record) === prior.command && prior.entry === join(previousApp(ctx, record),
      record.kind === 'managed' ? CLI : 'dist/packed/cli/main.js'), CHANGED);
    record.oldApp = ino(previousApp(ctx, record));
  }
  return record;
}

function swap(ctx, record) {
  const dir = transaction(ctx);
  const next = join(dir, 'next');
  if (record.kind === 'new') {
    move(next, ctx.productRoot, ino(next));
    return;
  }
  must(identity(ctx) === record.identity, CHANGED);
  move(ctx.plist, join(dir, 'previous.plist'), record.oldPlist);
  move(oldCommand(ctx, record), join(dir, 'previous-cli'), record.oldCli);
  move(previousApp(ctx, record), join(dir, 'previous-app'), record.oldApp);
  move(join(next, 'app'), appAt(ctx), record.newApp);
  if (record.kind === 'rc2') move(join(next, 'bin'), dirname(ctx.command), record.newBin);
  else move(join(next, 'bin/pi-air'), ctx.command, record.newCli);
}

// 仅在服务确定未加载时恢复，绝不从备份覆盖用户数据。可在任意一次 rename 后重入。
async function restore(ctx, record) {
  const dir = transaction(ctx);
  const previous = join(dir, 'previous.plist');
  if (record.kind === 'new') {
    if (!stat(ctx.productRoot)) { rmSync(dir, { recursive: true }); return; }
    owned(ctx, record);
    throw new HostReleaseError(PENDING);
  }
  privateDir(ctx, ctx.productRoot);
  must(identity(ctx) === record.identity && !stat(ctx.serviceLock), CHANGED);
  await assertRecoveryIdle(ctx, record);
  const installed = stat(previous) && ino(ctx.plist);
  if (installed) {
    owned(ctx, record);
    checkCandidate(ctx, record.manifest);
    const service = await cliAt(ctx, appAt(ctx))('service', 'status');
    must(service.installed === true && service.loaded === false, PENDING);
    await assertRecoveryIdle(ctx, record);
  }
  // 任何一步 rename 都可能已完成，必须先在实际位置核对旧包，再移动入口或执行旧 CLI。
  const saved = join(dir, 'previous-app');
  const savedCli = join(dir, 'previous-cli');
  const app = previousApp(ctx, record);
  const command = oldCommand(ctx, record);
  const launcher = assertPreviousData(ctx, record, stat(saved) ? saved : app);
  const target = record.kind === 'managed' ? { kind: 'managed', launcher, node: join(app, NODE), entry: join(app, CLI) } :
    { kind: 'rc2', node: join(dirname(command), 'node'), entry: join(app, 'dist/packed/cli/main.js') };
  assertPreviousEntries(ctx, record, target, stat(savedCli) ? savedCli : command, stat(previous) ? previous : ctx.plist);
  if (stat(previous)) {
    must(ino(previous) === record.oldPlist && ino(ctx.plist) === installed, CHANGED);
    if (installed) move(ctx.plist, join(dir, 'cancelled.plist'), installed);
    if (ino(appAt(ctx)) === record.newApp) move(appAt(ctx), join(dir, 'cancelled-app'), record.newApp);
    if (ino(ctx.command) === record.newCli) move(ctx.command, join(dir, 'cancelled-cli'), record.newCli);
    if (record.kind === 'rc2' && ino(dirname(ctx.command)) === record.newBin) rmdirSync(dirname(ctx.command));
    if (stat(saved)) move(saved, app, record.oldApp);
    if (stat(savedCli)) move(savedCli, command, record.oldCli);
    move(previous, ctx.plist, record.oldPlist);
  }
  const old = await inspectTarget(ctx);
  must(old.kind === record.kind && checkUpgrade(old, record.manifest) === record.priorData && old.loaded === false &&
    ino(ctx.plist) === record.oldPlist && ino(old.command) === record.oldCli &&
    ino(previousApp(ctx, record)) === record.oldApp, PENDING);
  await assertStopped(ctx, old);
  if (launcher === LAUNCHER) await register(ctx, old.manifest);
  rmSync(dir, { recursive: true });
}

function checkCandidate(ctx, manifest) {
  must(isDeepStrictEqual(installedProgram(ctx, appAt(ctx)), { manifest, launcher: LAUNCHER }), CHANGED);
}

// 不接受调用方指定应用路径。仅在正式位置运行固定登记动作，不以成功登记代替启动或验活。
async function register(ctx, manifest) {
  checkCandidate(ctx, manifest);
  try { await ctx.run(join(appAt(ctx), EXECUTABLE), ['--register']); }
  catch { throw new HostReleaseError('无法登记 Pi Air Host。请核对系统拦截及同名应用副本，解决冲突后用原包重试。'); }
  checkCandidate(ctx, manifest);
}

async function setup(ctx, record) {
  owned(ctx, record);
  await assertRecoveryIdle(ctx, record);
  await register(ctx, record.manifest);
  owned(ctx, record);
  await assertRecoveryIdle(ctx, record);
  const cli = cliAt(ctx, appAt(ctx));
  must((await cli('service', 'install', '--managed-manifest', join(appAt(ctx), 'manifest.json'))).installed === true,
    '未确认注册常驻服务');
  const installed = await inspectTarget(ctx);
  must(!installed.loaded && installed.launcher === LAUNCHER && isDeepStrictEqual(installed.manifest, record.manifest), PENDING);
  owned(ctx, record);
  await assertRecoveryIdle(ctx, record);
  save(ctx, record, 'starting');
}

// 初次启动和同包重入共用一个门禁。已加载时不迁移、不重复启动，先验收。
async function forward(ctx, record, registered = false) {
  owned(ctx, record);
  const current = await inspectTarget(ctx);
  must(current.kind === 'managed' && current.launcher === LAUNCHER && isDeepStrictEqual(current.manifest, record.manifest), PENDING);
  if (record.kind !== 'new' && record.phase === 'starting') {
    const dir = transaction(ctx);
    const launcher = assertPreviousData(ctx, record, join(dir, 'previous-app'));
    const app = previousApp(ctx, record);
    const target = record.kind === 'managed' ? { kind: 'managed', launcher, node: join(app, NODE), entry: join(app, CLI) } :
      { kind: 'rc2', node: join(dirname(oldCommand(ctx, record)), 'node'), entry: join(app, 'dist/packed/cli/main.js') };
    assertPreviousEntries(ctx, record, target, join(dir, 'previous-cli'), join(dir, 'previous.plist'));
  }
  if (!registered) await register(ctx, record.manifest);
  if (current.loaded) {
    ctx.log?.('后台服务已加载，跳过重复启动。');
    return verify(ctx, record);
  }
  const migrating = record.phase === 'starting' && record.priorData === 1;
  await assertStopped(ctx, current, migrating ? record : undefined);
  owned(ctx, record);
  const cli = cliAt(ctx, appAt(ctx));
  ctx.step?.(4);
  if (migrating) {
    ctx.log?.('正在离线升级数据格式 1 → 2；完成后不能使用格式 1 的旧 Host。');
    const result = await cli('migrate-store', record.operationId).catch(() => null);
    must(result?.state_format === 2, PENDING);
    // 凭据必须已收尾，且不能仅凭迁移命令返回值断定已经换成新登记。
    await assertStopped(ctx, current);
    owned(ctx, record);
  }
  // 首批自动恢复的 Worker 启动前就要能找到搜索工具。
  const notices = placeSearch(ctx, transaction(ctx), record);
  const start = await cli('service', 'start').catch(() => null);
  must(start?.loaded === true, PENDING);
  return verify(ctx, record, notices);
}

async function verify(ctx, record, notices) {
  ctx.step?.(5);
  const cli = cliAt(ctx, appAt(ctx));
  owned(ctx, record);
  for (let poll = 0; poll < 30; poll++) {
    const job = await cli('service', 'status');
    const socket = (ctx.runtime.socketStat ?? stat)(join(ctx.root, 'air.sock'));
    if (job.installed && job.loaded && Number.isSafeInteger(job.pid) && job.pid > 1 && socket?.isSocket() && socket.uid === ctx.uid) {
      const status = await cli('status').catch(() => null);
      if (status?.host_running === true) {
        must(status.host_build === record.manifest.build && status.state_format === 2, PENDING);
        assertLiveFormat(ctx, { kind: 'managed', manifest: record.manifest });
        const doctor = await cli('doctor');
        must(['identity_ok', 'node_ok', 'node_path_ok', 'sdk_ok', 'sh_ok'].every(key => doctor[key] === true), PENDING);
        const after = await cli('service', 'status');
        const live = await inspectTarget(ctx, { afterStart: true });
        must(after.installed === true && after.loaded === true && after.pid === job.pid && live.pid === job.pid &&
          live.launcher === LAUNCHER && isDeepStrictEqual(live.manifest, record.manifest), PENDING);
        owned(ctx, record);
        notices ??= placeSearch(ctx, transaction(ctx), record);
        save(ctx, record, 'done');
        rmSync(transaction(ctx), { recursive: true });
        return { relay: status.relay_online, supported: status.relay_supported, git: doctor.git_ok, notices };
      }
    }
    await ctx.runtime.sleep(1_000);
  }
  throw new HostReleaseError(PENDING);
}

export function hasTransaction(ctx) { return Boolean(stat(transaction(ctx))); }

export async function checkSamePackage(ctx, prior) {
  const original = identity(ctx);
  if (!prior.loaded) await assertStopped(ctx, prior);
  else {
    const status = await cliBefore(ctx, prior, 'status').catch(() => null);
    must(prior.pid && status?.host_running === true && status.host_build === prior.manifest.build && status.state_format === 2, FORMAT);
    assertLiveFormat(ctx, prior);
    must(isDeepStrictEqual(prior, await inspectTarget(ctx)), CHANGED);
  }
  must(identity(ctx) === original, CHANGED);
  await register(ctx, prior.manifest);
  must(identity(ctx) === original && isDeepStrictEqual(prior, await inspectTarget(ctx)), CHANGED);
  return original;
}

export async function resumeMac(ctx, manifest) {
  const record = load(ctx, manifest);
  ctx.step?.(3, '恢复中断的安装，核对本地事务');
  if (record.phase === 'swap' || record.phase === 'setup') {
    if (record.kind !== 'new' || !stat(ctx.productRoot)) {
      await restore(ctx, record);
      return { restored: true };
    }
    owned(ctx, record);
    verifyApp(appAt(ctx), manifest, false, ctx.runtime);
    await setup(ctx, record);
    return forward(ctx, record, true);
  }
  owned(ctx, record);
  verifyApp(appAt(ctx), manifest, false, ctx.runtime);
  return forward(ctx, record);
}

export async function switchMac(ctx, scratch, source, manifest, prior) {
  const record = await prepare(ctx, scratch, source, manifest, prior);
  ctx.step?.(2);
  record.search = await prepareSearch(ctx, scratch, prior);
  ctx.step?.(3);
  const current = await inspectTarget(ctx, { beforeStop: true });
  must(isDeepStrictEqual(current, prior) && !hasTransaction(ctx), CHANGED);
  if (prior.kind !== 'new') must(ino(previousApp(ctx, record)) === record.oldApp && ino(ctx.plist) === record.oldPlist &&
    ino(prior.command) === record.oldCli && identity(ctx) === record.identity, CHANGED);
  if (prior.loaded) {
    ctx.log?.('正在正常停止旧服务…');
    must((await cliBefore(ctx, prior, 'service', 'stop')).loaded === false, '未确认旧服务已停稳，未换包');
  }
  await assertStopped(ctx, prior);
  ctx.log?.('已确认无旧服务写入，正在安装程序并注册后台服务…');
  writeFileSync(join(scratch, 'switch.json'), JSON.stringify({ ...record, phase: 'swap' }), { flag: 'wx', mode: 0o600, flush: true });
  move(scratch, transaction(ctx), ino(scratch));
  syncDirectory(ctx.home);
  try {
    swap(ctx, record);
    save(ctx, record, 'setup');
    await setup(ctx, record);
  } catch (error) {
    const reason = error instanceof HostReleaseError ? `${error.message} ` : '';
    if (record.phase === 'starting' || record.kind === 'new') throw new HostReleaseError(reason + PENDING);
    try { await restore(ctx, record); } catch { throw new HostReleaseError(PENDING); }
    throw new HostReleaseError(`${reason}已恢复旧程序入口，本次升级未完成。服务仍停机，核对后可用原 CLI 启动。`);
  }
  return forward(ctx, record, true);
}
