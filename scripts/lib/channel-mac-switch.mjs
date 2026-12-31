import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { must } from './air-mac.mjs';
import { CLI, cliScript, fileSummary, NODE, verifyApp } from './channel-mac-format.mjs';
import { probeMac } from './channel-mac-probe.mjs';
import { placeSearch, prepareSearch } from './channel-mac-search.mjs';
import { assertRecoveryIdle, assertStopped, inspectTarget } from './channel-mac-target.mjs';
import { HostReleaseError } from './release-host.mjs';

const CHANGED = '安装归属或文件已变化，保留现场，请人工核对';
const PENDING = '上次切换尚未确认。请保留 ~/.pi-air-installing，检查服务状态，不要手动启动第二个 Host';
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

function identity(ctx, root = ctx.root) {
  privateDir(ctx, root);
  const path = join(root, 'identity.json');
  const info = stat(path);
  must(info?.isFile() && info.uid === ctx.uid && info.nlink === 1 && (info.mode & 0o7777) === 0o600 && info.size <= 65536, CHANGED);
  return fileSummary(path).sha256;
}

function save(ctx, record, phase) {
  const next = `${journal(ctx)}.next`;
  writeFileSync(next, JSON.stringify({ ...record, phase }), { flag: 'wx', mode: 0o600, flush: true });
  renameSync(next, journal(ctx));
  record.phase = phase;
}

function load(ctx, manifest) {
  privateDir(ctx, transaction(ctx));
  const info = stat(journal(ctx));
  must(info?.isFile() && info.uid === ctx.uid && info.nlink === 1 && (info.mode & 0o7777) === 0o600 && info.size < 8192, PENDING);
  const record = JSON.parse(readFileSync(journal(ctx), 'utf8'));
  must(record.schema === 1 && ['new', 'rc2', 'managed'].includes(record.kind) &&
    ['swap', 'setup', 'starting', 'done'].includes(record.phase) && isDeepStrictEqual(manifest, record.manifest),
  '请用上次中断时同一架构、构建和渠道的离线包恢复');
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
  privateDir(ctx, ctx.productRoot);
  privateDir(ctx, dirname(ctx.command));
  must(identity(ctx) === record.identity && ino(appAt(ctx)) === record.newApp && ino(ctx.command) === record.newCli &&
    readFileSync(ctx.command, 'utf8') === cliScript(ctx.productRoot), CHANGED);
}

async function prepare(ctx, scratch, source, manifest, prior) {
  const next = join(scratch, 'next');
  const app = join(next, 'app');
  mkdirSync(next, { mode: 0o700 });
  mkdirSync(join(next, 'bin'), { mode: 0o700 });
  // 保留下载来源及隔离属性；授权由用户通过系统对话框完成。
  await ctx.run('/usr/bin/ditto', ['--extattr', '--qtn', source, app]);
  verifyApp(app, manifest);
  chmodSync(app, 0o700);
  for (const file of ['manifest.json', 'files.json']) chmodSync(join(app, file), 0o600);
  privateDir(ctx, app);
  await probeMac(app, manifest.arch, scratch, ctx.runtime);
  const command = join(next, 'bin/pi-air');
  writeFileSync(command, cliScript(ctx.productRoot), { flag: 'wx', mode: 0o700 });
  const record = { schema: 1, kind: prior.kind, manifest, newApp: ino(app), newCli: ino(command), newBin: ino(dirname(command)) };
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
  await assertRecoveryIdle(ctx);
  if (stat(previous) && stat(ctx.plist)) {
    owned(ctx, record);
    const service = await cliAt(ctx, appAt(ctx))('service', 'status');
    must(service.installed === true && service.loaded === false, PENDING);
    move(ctx.plist, join(dir, 'cancelled.plist'), ino(ctx.plist));
  }
  if (stat(previous)) {
    if (ino(appAt(ctx)) === record.newApp) move(appAt(ctx), join(dir, 'cancelled-app'), record.newApp);
    if (ino(ctx.command) === record.newCli) move(ctx.command, join(dir, 'cancelled-cli'), record.newCli);
    if (record.kind === 'rc2' && ino(dirname(ctx.command)) === record.newBin) rmdirSync(dirname(ctx.command));
    for (const [name, target, id] of [['previous-app', previousApp(ctx, record), record.oldApp], ['previous-cli', oldCommand(ctx, record), record.oldCli]]) {
      if (id && stat(join(dir, name))) move(join(dir, name), target, id);
    }
    move(previous, ctx.plist, record.oldPlist);
  }
  const old = await inspectTarget(ctx);
  must(old.kind === record.kind && old.loaded === false && ino(ctx.plist) === record.oldPlist && ino(old.command) === record.oldCli &&
    ino(previousApp(ctx, record)) === record.oldApp, PENDING);
  await assertStopped(ctx, old);
  rmSync(dir, { recursive: true });
}

async function setup(ctx, record) {
  owned(ctx, record);
  const cli = cliAt(ctx, appAt(ctx));
  must((await cli('service', 'install', '--managed-manifest', join(appAt(ctx), 'manifest.json'))).installed === true,
    '未确认注册常驻服务');
  save(ctx, record, 'starting');
  // starting 之后只向前恢复，首批自动恢复的 Worker 启动前就要能找到搜索工具。
  const notices = placeSearch(ctx, transaction(ctx), record);
  ctx.step?.(4);
  must((await cli('service', 'start')).loaded === true, PENDING);
  return notices;
}

async function verify(ctx, record, notices) {
  ctx.step?.(5);
  const cli = cliAt(ctx, appAt(ctx));
  owned(ctx, record);
  for (let poll = 0; poll < 30; poll++) {
    const job = await cli('service', 'status');
    if (job.installed && job.loaded && Number.isSafeInteger(job.pid) && job.pid > 1) {
      const status = await cli('status').catch(() => null);
      if (status?.host_running === true) {
        must(status.host_build === record.manifest.build, PENDING);
        const doctor = await cli('doctor');
        must(['identity_ok', 'node_ok', 'node_path_ok', 'sdk_ok', 'sh_ok'].every(key => doctor[key] === true), PENDING);
        const after = await cli('service', 'status');
        must(after.loaded && after.pid === job.pid && identity(ctx) === record.identity, PENDING);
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

export async function resumeMac(ctx, manifest) {
  const record = load(ctx, manifest);
  ctx.step?.(3, '恢复中断的安装，核对本地事务');
  if (record.phase === 'swap' || record.phase === 'setup') {
    if (record.kind !== 'new' || !stat(ctx.productRoot)) {
      await restore(ctx, record);
      return { restored: true };
    }
    owned(ctx, record);
    verifyApp(appAt(ctx), manifest);
    await assertRecoveryIdle(ctx);
    const notices = await setup(ctx, record);
    return verify(ctx, record, notices);
  }
  owned(ctx, record);
  verifyApp(appAt(ctx), manifest);
  const current = await inspectTarget(ctx);
  must(current.kind === 'managed' && isDeepStrictEqual(current.manifest, manifest), PENDING);
  if (!current.loaded) await assertStopped(ctx, current);
  const notices = placeSearch(ctx, transaction(ctx), record);
  if (!current.loaded) {
    ctx.step?.(4);
    must((await cliAt(ctx, appAt(ctx))('service', 'start')).loaded === true, PENDING);
  } else ctx.log?.('后台服务已加载，跳过重复启动。');
  return verify(ctx, record, notices);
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
  let notices;
  try {
    swap(ctx, record);
    save(ctx, record, 'setup');
    notices = await setup(ctx, record);
  } catch {
    if (record.phase === 'starting' || record.kind === 'new') throw new HostReleaseError(PENDING);
    try { await restore(ctx, record); } catch { throw new HostReleaseError(PENDING); }
    throw new HostReleaseError('已恢复旧程序入口，本次升级未完成。服务仍停机，核对后可用原 CLI 启动。');
  }
  return verify(ctx, record, notices);
}
