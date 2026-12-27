import { execFile } from 'node:child_process';
import { constants, createReadStream, createWriteStream, lstatSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { HostReleaseError, noOtherRcWriter } from './release-host.mjs';

export const AIR_RELAY = 'wss://air-relay.yefengr.cn';
export const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const PACKAGE = '@yefengr/pi-air';
const ENTRY = 'dist/packed/cli/main.js';
const WORKER = 'dist/packed/worker/main.js';
const SDK = '@earendil-works/pi-coding-agent';
const TUI = '@earendil-works/pi-tui';
const SDK_VERSION = '1.10.0';
const MANAGED = ['@yefengr/pi-provider-manager', '@yefengr/pi-worktree'];
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const LABEL = 'com.pi-air.host';
const npmTimeout = 300_000;
const DOCTOR = ['identity_ok', 'node_ok', 'node_path_ok', 'sdk_ok', 'git_ok', 'sh_ok'];
const BLOCKED_ENV = /^(?:PI_(?:AIR|DECK|SESSION|CODING_AGENT|MANAGED)_|PI_SESSION$|PI_PACKAGE_DIR$|PI_SELF_UPDATE_COMMAND$|NODE_OPTIONS$|NODE_PATH$)/;
const PATH_ERROR = '默认安装目录的路径、属主、权限或所在卷不符';
const STATE_ERROR = '默认 Air 安装证据不完整或指向其他安装，请先人工核对';
const exec = promisify(execFile);

export function must(ok, message) {
  if (!ok) throw new HostReleaseError(message);
}

export function rcNumber(version) {
  const match = typeof version === 'string' && /^1\.0\.0-rc\.([1-9]\d*)$/.exec(version);
  const number = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(number) ? number : NaN;
}

const stat = path => lstatSync(path, { throwIfNoEntry: false });
const realpath = realpathSync.native;
const json = async path => JSON.parse(await readFile(path, 'utf8'));

function ownedDirectory(path, uid, { required = true, dev, privateMode = false } = {}) {
  const info = stat(path);
  if (info || required) must(info?.isDirectory() && info.uid === uid && realpath(path) === path &&
    (dev === undefined || info.dev === dev) && (privateMode ? (info.mode & 0o7777) === 0o700 : (info.mode & 0o022) === 0), PATH_ERROR);
  return info;
}

function ownedFile(path, uid) {
  const info = stat(path);
  return info?.isFile() && info.uid === uid && info.nlink === 1 && !(info.mode & 0o022) && realpath(path) === path;
}

function linksTo(path, target, uid) {
  const info = stat(path);
  return info?.isSymbolicLink() && info.uid === uid && realpath(path) === target;
}

function npmScript(node, uid) {
  const bin = dirname(node);
  const script = join(dirname(bin), 'lib/node_modules/npm/bin/npm-cli.js');
  must(isAbsolute(node) && ownedFile(node, uid) && (stat(node).mode & 0o111) &&
    ownedFile(script, uid) && linksTo(join(bin, 'npm'), script, uid), '当前 Node 没有符合 nvm 布局的自带 npm');
  return script;
}

export function macRuntime() {
  return {
    platform: process.platform, uid: process.getuid?.(), env: process.env, pid: process.pid,
    node: process.execPath, version: process.version, tty: process.stdin.isTTY && process.stdout.isTTY,
    home: () => userInfo().homedir, sleep,
    async run(file, args, options) {
      return (await exec(file, args, { ...options, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })).stdout;
    },
  };
}

export function installContext(runtime) {
  must(runtime.platform === 'darwin' && runtime.uid > 0 && runtime.tty, '仅支持 Mac 独立终端中的普通用户交互安装');
  must(!Object.keys(runtime.env).some(key => BLOCKED_ENV.test(key)), '请离开受管 Air、Pi 或 Deck 会话并移除自定义 Node/Pi 环境');
  const { uid, node, version } = runtime;
  const home = runtime.home();
  const nodeVersion = /^v24\.(\d+)\.\d+$/.exec(version);
  must(nodeVersion && Number(nodeVersion[1]) >= 20, '请先用 nvm 切换至 Node 24.20+（小于 25）');
  const nvm = join(home, '.nvm');
  const versions = join(nvm, 'versions/node');
  const prefix = join(versions, version);
  const bin = join(prefix, 'bin');
  must(runtime.env.HOME === home && node === join(bin, 'node') &&
    (!('NVM_DIR' in runtime.env) || runtime.env.NVM_DIR === nvm) && (!('NVM_BIN' in runtime.env) || runtime.env.NVM_BIN === bin),
  '只支持默认账户目录内的 nvm/npm 全局安装');
  const { dev } = ownedDirectory(home, uid);
  for (const dir of [nvm, dirname(versions), versions, prefix, bin, join(prefix, 'lib'), join(prefix, 'lib/node_modules')]) {
    ownedDirectory(dir, uid, { dev });
  }
  npmScript(node, uid);
  const scope = join(prefix, 'lib/node_modules/@yefengr');
  const pkg = join(scope, 'pi-air');
  const productRoot = join(home, '.pi-air');
  const library = join(home, 'Library');
  const agents = join(library, 'LaunchAgents');
  const root = join(productRoot, 'host');
  const agent = join(productRoot, 'agent');
  const run = (file, args) => runtime.run(file, args, { env: { HOME: home, PATH: SYSTEM_PATH, LC_ALL: 'C' }, cwd: home, timeout: 30_000 });
  return { runtime, uid, home, dev, node, bin, prefix, versions, scope, pkg, productRoot, root, agent, library, agents, run,
    cli: async (...args) => JSON.parse(await run(node, ['--no-warnings', join(pkg, ENTRY), ...args])),
    plist: join(agents, `${LABEL}.plist`), serviceLock: join(agents, `.${LABEL}.lock`), command: join(bin, 'pi-air') };
}

export async function withInstallLock(ctx, use) {
  const lock = join(ctx.home, '.pi-air-install.lock');
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new HostReleaseError('已有安装锁；请先人工确认无安装进行，再处理 ~/.pi-air-install.lock，不会抢锁');
    throw error;
  }
  const owned = ownedDirectory(lock, ctx.uid, { dev: ctx.dev, privateMode: true });
  try { return await use(); }
  finally {
    const current = stat(lock);
    must(current?.isDirectory() && current.dev === owned.dev && current.ino === owned.ino && current.uid === owned.uid,
      '安装锁归属已变化，保留现场，请人工检查');
    try { await rmdir(lock); }
    catch { throw new HostReleaseError('不能清理本次空安装锁，请人工检查'); }
  }
}

async function launchJob(ctx) {
  const domain = `gui/${ctx.uid}`;
  try { await ctx.run('/bin/launchctl', ['print', domain]); }
  catch { throw new HostReleaseError('无法确认当前用户的 macOS 图形登录会话'); }
  try {
    return await ctx.run('/bin/launchctl', ['print', `${domain}/${LABEL}`]);
  } catch (error) {
    if (error.code === 113) return undefined;
    throw new HostReleaseError('无法核对 Air LaunchAgent 状态');
  }
}

export async function detectInstall(ctx) {
  const { uid, dev, runtime, versions, prefix, library, agents, scope, productRoot, root, agent, plist, command, pkg, node } = ctx;
  for (const dir of [library, agents, scope]) ownedDirectory(dir, uid, { required: false, dev });
  for (const entry of await readdir(versions)) {
    const other = join(versions, entry);
    if (other === prefix || !/^v\d+\.\d+\.\d+$/.test(entry)) continue;
    ownedDirectory(other, uid);
    must(!stat(join(other, 'bin/pi-air')) && !stat(join(other, 'lib/node_modules', PACKAGE)),
      '其他 nvm Node 版本下存在 Air 安装或残留，不能判断安装归属');
  }
  must(!stat(ctx.serviceLock), 'Air 常驻服务有独立维护锁，请先核对，不会清理或抢锁');
  const job = await launchJob(ctx);
  const present = [productRoot, plist, pkg, command].map(path => Boolean(stat(path)));
  if (present.every(item => !item) && job === undefined) {
    await noOtherRcWriter({ runtime, run: ctx.run });
    return { mode: 'new' };
  }
  must(present.every(Boolean), STATE_ERROR);
  ownedDirectory(productRoot, uid, { dev, privateMode: true });
  ownedDirectory(root, uid, { dev, privateMode: true });
  ownedDirectory(agent, uid, { required: false, dev });
  ownedDirectory(join(productRoot, 'worktrees'), uid, { required: false, dev });
  ownedDirectory(pkg, uid, { dev });
  const entry = join(pkg, ENTRY);
  const manifest = join(pkg, 'package.json');
  // launchctl 的已加载路径与 Host CLI 使用同一文本格式，保留路径中的空格。
  const jobPath = job === undefined ? undefined : /^\tpath = (.+)$/m.exec(job)?.[1]?.replace(/\r$/, '');
  must(ownedFile(plist, uid) && ownedFile(manifest, uid) && ownedFile(entry, uid) && linksTo(command, entry, uid) &&
    (job === undefined || jobPath === plist), STATE_ERROR);
  const args = JSON.parse(await ctx.run('/usr/bin/plutil', ['-extract', 'ProgramArguments', 'json', '-o', '-', plist]));
  const expected = ['/usr/bin/env', '-i', `HOME=${ctx.home}`, `PATH=${SYSTEM_PATH}`, node, '--no-warnings', entry,
    'run', '--data-dir', root, '--agent-dir', agent, '--relay', `${AIR_RELAY}/`];
  must(JSON.stringify(args) === JSON.stringify(expected), '现有 LaunchAgent 不属于当前 Node 或独立 Air 站点');
  const installed = await json(manifest);
  must(installed.name === PACKAGE && installed.bin?.['pi-air'] === `./${ENTRY}` && rcNumber(installed.version) >= 1,
    '现有安装不是可升级的 Pi Air 同线 RC 包');
  return { mode: 'upgrade', currentVersion: installed.version };
}

// 从用户提供的包复制到脚本独占的目录，不跟随归档链接或覆盖已有目标。
export function copyArchive(source, target) {
  return pipeline(createReadStream(source, { flags: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK }),
    createWriteStream(target, { flags: 'wx', mode: 0o600 }));
}

async function inspectCandidate(stage, candidate, uid, dev, version) {
  const modules = join(stage, 'lib/node_modules');
  const bin = join(stage, 'bin');
  const entry = join(candidate, ENTRY);
  const worker = join(candidate, WORKER);
  for (const path of [stage, modules, bin, dirname(candidate), candidate]) ownedDirectory(path, uid, { dev });
  must((await readdir(modules)).join(',') === '@yefengr' && (await readdir(dirname(candidate))).join(',') === 'pi-air' &&
    linksTo(join(bin, 'pi-air'), entry, uid) && ownedFile(entry, uid) && (stat(entry).mode & 0o111) &&
    ownedFile(worker, uid) && ownedFile(join(candidate, 'package.json'), uid), '候选包入口或 npm 全局目录布局不符');
  const manifest = await json(join(candidate, 'package.json'));
  const deps = manifest.dependencies;
  must(manifest.name === PACKAGE && manifest.version === version && manifest.bin?.['pi-air'] === `./${ENTRY}` &&
    deps?.[SDK] === SDK_VERSION && MANAGED.every(name => typeof deps[name] === 'string'), '候选包名称、版本、入口或依赖不符');
  const nested = join(candidate, 'node_modules');
  for (const [name, pin] of Object.entries(deps)) {
    must(/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(name) && typeof pin === 'string' && EXACT_VERSION.test(pin),
      '候选包依赖必须是锁定的 registry 版本');
    const file = join(nested, name, 'package.json');
    must(ownedFile(file, uid), '候选包直接依赖未安装在可移动目录内');
    const actual = await json(file);
    must(actual.name === name && actual.version === pin, '候选包直接依赖与锁定版本不符');
  }
  const sdk = join(nested, SDK);
  const sdkTui = join(sdk, 'node_modules', TUI);
  const tui = stat(sdkTui) ? sdkTui : join(nested, TUI);
  const sdkPin = (await json(join(sdk, 'package.json'))).dependencies?.[TUI];
  must(typeof sdkPin === 'string' && EXACT_VERSION.test(sdkPin) && ownedFile(join(tui, 'package.json'), uid), '候选包缺少锁定的 Pi TUI');
  const tuiManifest = await json(join(tui, 'package.json'));
  must(tuiManifest.name === TUI && tuiManifest.version === sdkPin, '候选包 Pi TUI 版本不符');
  return { entry, worker, sdk, tui, nested };
}

// 在独立 Node 中从 Worker 目录按真实 ESM 语义解析，并加载 SDK 与当前架构的原生模块。
const PROBE = `
import { createRequire } from 'node:module';
import { lstatSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
const [candidate, sdk, tui, nested] = process.argv.slice(1);
const check = (ok) => { if (!ok) throw new Error('candidate probe failed'); };
check(process.platform === 'darwin' && ['arm64', 'x64'].includes(process.arch));
const native = join(tui, 'native/darwin/prebuilds', 'darwin-' + process.arch, 'darwin-platform.node');
check(lstatSync(native).isFile() && realpathSync.native(native) === native);
createRequire(import.meta.url)(native);
for (const [specifier, dir] of [
  ['${SDK}', sdk], ...${JSON.stringify(MANAGED)}.map(name => [name + '/managed', join(nested, name)]),
]) {
  const resolved = fileURLToPath(import.meta.resolve(specifier));
  check(resolved.startsWith(dir + sep) && lstatSync(resolved).isFile() && realpathSync.native(resolved) === resolved);
  await import(specifier);
}
check(realpathSync.native(process.cwd()).startsWith(candidate + sep));
`;

export async function prepareMac({ folder, archive, version, node }, runtime = macRuntime()) {
  let scratch;
  try {
    must([folder, archive, node].every(path => typeof path === 'string' && isAbsolute(path)) &&
      archive.endsWith('.tgz') && stat(archive)?.isFile() && rcNumber(version) >= 2, '准备路径、候选归档或版本无效');
    const { uid } = runtime;
    const { dev } = ownedDirectory(folder, uid, { privateMode: true });
    const npm = npmScript(node, uid);
    const stage = join(folder, 'stage');
    const candidate = join(stage, 'lib/node_modules', PACKAGE);
    await mkdir(stage, { mode: 0o700 });
    scratch = await mkdtemp(join(folder, '.npm-'));
    const userConfig = join(scratch, 'user.npmrc');
    const globalConfig = join(scratch, 'global.npmrc');
    for (const path of [userConfig, globalConfig]) await writeFile(path, '', { flag: 'wx', mode: 0o600 });
    const env = { HOME: scratch, PATH: `${dirname(node)}:${SYSTEM_PATH}`, LC_ALL: 'C', TMPDIR: scratch };
    const run = (args, cwd, timeout) => runtime.run(node, args, { env, cwd, timeout });
    try {
      await run([npm, 'install', '--global', '--prefix', stage, '--ignore-scripts', '--no-audit', '--no-fund',
        '--no-update-notifier', '--logs-max=0', '--include=optional', `--cache=${join(scratch, 'cache')}`,
        `--userconfig=${userConfig}`, `--globalconfig=${globalConfig}`, archive], scratch, npmTimeout);
    } catch { throw new HostReleaseError('在线准备依赖失败，请检查网络与当前 nvm 自带 npm'); }
    const { entry, worker, sdk, tui, nested } = await inspectCandidate(stage, candidate, uid, dev, version);
    try {
      await run(['--no-warnings', '--check', worker], stage, 30_000);
      await run(['--no-warnings', '--input-type=module', '--eval', PROBE, candidate, sdk, tui, nested], dirname(worker), 30_000);
      must((await run(['--no-warnings', entry, '--help'], stage, 30_000)).startsWith('pi-air '), '候选 CLI 预检未通过');
    } catch { throw new HostReleaseError('候选 Worker、SDK、Pi TUI 原生组件、内置扩展或 CLI 预检未通过'); }
    return { stage, candidate };
  } catch (error) {
    if (error instanceof HostReleaseError) throw error;
    throw new HostReleaseError('无法准备或校验候选包，未切换现有安装');
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

export async function installFirst(ctx, folder, prepared) {
  let changing = false;
  try {
    const { stage, candidate } = prepared;
    const workerEnv = join(folder, 'worker-env.json');
    await writeFile(workerEnv, JSON.stringify({ PATH: `${ctx.bin}:${SYSTEM_PATH}:/opt/homebrew/bin:/usr/local/bin` }),
      { flag: 'wx', mode: 0o600 });
    must((await detectInstall(ctx)).mode === 'new', '准备期间出现现有 Air 安装，未改动目标');
    const { uid, dev, scope, pkg, command, runtime, cli } = ctx;
    if (!stat(scope)) await mkdir(scope, { mode: 0o755 });
    ownedDirectory(scope, uid, { dev });
    ownedDirectory(stage, uid, { dev });
    ownedDirectory(candidate, uid, { dev });
    must(!stat(command), STATE_ERROR);
    // 先排他创建目标，再同卷移动完整候选目录；不覆盖既有包。
    await mkdir(pkg, { mode: 0o700 });
    changing = true;
    await rename(candidate, pkg);
    await symlink(join(pkg, ENTRY), command);
    must((await cli('init')).initialized === true, '未确认完成身份初始化');
    const doctor = await cli('doctor');
    must(DOCTOR.every(key => doctor[key] === true), 'Host doctor 未通过');
    must((await cli('service', 'install', '--relay', AIR_RELAY, '--worker-env', workerEnv)).installed === true, '未确认安装常驻服务');
    must((await cli('service', 'start')).loaded === true, '未确认启动常驻服务');
    for (let poll = 0; poll < 30; poll++) {
      const job = await cli('service', 'status');
      if (job.installed === true && job.loaded === true && Number.isSafeInteger(job.pid) && job.pid > 1) {
        const status = await cli('status').catch(() => null); // 等待控制 socket 就绪。
        if (status?.host_running === true && status.relay_online === true) return;
      }
      await runtime.sleep(1_000);
    }
    throw new HostReleaseError('未确认 Host 和独立 Relay 在线');
  } catch (error) {
    const detail = error instanceof HostReleaseError ? `：${error.message}` : '';
    throw new HostReleaseError(changing ? `初装未确认完成${detail}；保留现场，不要重复安装。请依次检查 pi-air service status、pi-air status 和 pi-air doctor。`
      : `初装未写入 Host 包${detail}；请核对环境后再试`);
  }
}
