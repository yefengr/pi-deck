import { lstatSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { macRuntime, must, SYSTEM_PATH, withInstallLock } from './lib/air-mac.mjs';
import { NODE, NODE_VERSION, readRelease, verifyApp } from './lib/channel-mac-format.mjs';
import { checkSamePackage, checkUpgrade, hasTransaction, resumeMac, switchMac } from './lib/channel-mac-switch.mjs';
import { placeSearch, prepareSearch } from './lib/channel-mac-search.mjs';
import { assertLiveFormat, ensureLocalCommand, identity, inspectTarget, unlinkLocalCommand } from './lib/channel-mac-target.mjs';
import { hasManagedEnvironment, HostReleaseError, warnLegacyWorkerEnvironment } from './lib/release-host.mjs';

const BUNDLE = dirname(fileURLToPath(import.meta.url));
const UNSAFE = '仅支持普通用户在 Mac 独立终端中运行离线包。请勿在受管会话、sudo 或自定义 Pi / Node 环境下安装。';

export function targetContext(runtime, dir) {
  const { env, uid } = runtime;
  must(runtime.platform === 'darwin' && runtime.tty && uid > 0 && !hasManagedEnvironment(env) &&
    !Object.keys(env).some(key => /^(?:PI_(?:AIR|SESSION|CODING_AGENT|MANAGED)_|PI_SESSION$|PI_PACKAGE_DIR$|PI_SELF_UPDATE_COMMAND$|NODE_OPTIONS$|NODE_PATH$)/u.test(key)), UNSAFE);
  const home = runtime.home();
  const info = lstatSync(home);
  const productRoot = join(home, '.pi-air');
  must(env.HOME === home && realpathSync.native(home) === home && info.isDirectory() && info.uid === uid && !(info.mode & 0o022) &&
    realpathSync.native(dir) === dir && dir !== productRoot && !dir.startsWith(`${productRoot}/`) &&
    !dir.startsWith(`${home}/.pi-air-install`) && runtime.node === join(dir, 'app', NODE) && runtime.version === `v${NODE_VERSION}`, UNSAFE);
  const agents = join(home, 'Library/LaunchAgents');
  return { home, bundle: dir, dev: info.dev, uid, runtime, agents, productRoot, root: join(productRoot, 'host'), agent: join(productRoot, 'agent'),
    command: join(productRoot, 'bin/pi-air'), plist: join(agents, 'com.pi-air.host.plist'), serviceLock: join(agents, '.com.pi-air.host.lock'),
    run: (file, args) => runtime.run(file, args, { cwd: home, timeout: 95_000, env: { HOME: home, PATH: SYSTEM_PATH, LC_ALL: 'C' } }) };
}

const STEPS = ['检查安装环境', '准备搜索工具', '安装或升级 Pi Air Host', '启动后台服务', '验证安装结果'];
const channelName = channel => channel === 'preview' ? 'Preview' : 'Stable';

async function withScratch(ctx, use) {
  const scratch = await mkdtemp(join(ctx.home, '.pi-air-install-'));
  try { return await use(scratch); }
  finally { await rm(scratch, { recursive: true, force: true }); }
}

function finishCommand(ctx, log, notices) {
  if (notices.length) log(`可选工具警告：${notices.join(' ')}`);
  let visible;
  try { visible = ensureLocalCommand(ctx); }
  catch {
    log('未能确认快捷命令，请检查 ~/.local/bin/pi-air 的冲突和目录权限。可使用 ~/.pi-air/bin/pi-air status。');
    return;
  }
  log('命令入口：~/.local/bin/pi-air → ~/.pi-air/bin/pi-air。');
  if (visible) log('可在终端运行 pi-air status 查看状态。');
  else log('当前 PATH 未包含 ~/.local/bin。若已能运行 pi-air status，无需改动；否则可配置 export PATH="$HOME/.local/bin:$PATH"，或运行 ~/.pi-air/bin/pi-air status。');
}

export async function installMac({ args = [], runtime = macRuntime(), dir = BUNDLE, log = console.log } = {}) {
  let stage;
  function step(number, text = STEPS[number - 1]) {
    stage = text;
    log(`[${number}/${STEPS.length}] ${text}`);
  }
  if (!args.length) step(1);
  try { await runInstall({ args, runtime, dir, log, step }); }
  catch (error) {
    if (!stage) throw error;
    const reason = error instanceof HostReleaseError ? error.message : '请核对安装包和目录权限，保留现场。';
    const state = STEPS.slice(0, 2).includes(stage) ? '未切换程序。' : '请用原安装包和 service status 核对当前状态，勿重复启动。';
    throw new HostReleaseError(`${stage}失败：${reason} ${state}`);
  }
}

async function runInstall({ args, runtime, dir, log, step }) {
  const unlink = args.length === 1 && args[0] === '--unlink';
  must(args.length === 0 || unlink, '用法：./install.command（安装）或 ./install.command --unlink（仅移除快捷命令）');
  const ctx = targetContext(runtime, dir);
  Object.assign(ctx, { log, step });
  const source = join(dir, 'app');
  const manifest = verifyApp(source, undefined, true, runtime);
  const arm = (await ctx.run('/usr/sbin/sysctl', ['-in', 'hw.optional.arm64'])).trim();
  must(['0', '1', ''].includes(arm) && manifest.arch === (arm === '1' ? 'arm64' : 'x64'), '请选择匹配这台 Mac 芯片的离线包');
  await withInstallLock(ctx, async () => {
    const recovering = hasTransaction(ctx);
    if (unlink) {
      must(!recovering, '上次切换尚未完成，请先用原安装包恢复，再移除快捷命令。');
      log(unlinkLocalCommand(ctx)
        ? '已移除 ~/.local/bin/pi-air。服务和数据未变，仍可使用 ~/.pi-air/bin/pi-air。'
        : '~/.local/bin/pi-air 不存在，无需移除。');
      return;
    }
    const prior = recovering ? undefined : await inspectTarget(ctx);
    const { version } = readRelease(dir, manifest);
    const target = `${channelName(manifest.channel)} ${version} · ${manifest.arch === 'arm64' ? 'Apple 芯片' : 'Intel 芯片'}`;
    const current = prior?.kind === 'managed' ? `${channelName(prior.manifest.channel)} Host #${prior.manifest.build}` :
      prior?.kind === 'rc2' ? 'RC.2 Host' : undefined;
    log(`${current ? `当前 ${current} → ` : ''}目标 ${target}`);
    if (prior && checkUpgrade(prior, manifest) === 1) {
      log('本次将把 Host 数据格式从 1 单向升级到 2，升级后不能换回格式 1 的旧 Host。请勿用旧登记覆盖现有数据。');
    }
    if (prior?.kind === 'managed' && isDeepStrictEqual(prior.manifest, manifest)) {
      verifyApp(join(ctx.productRoot, 'app'), manifest, false, runtime);
      const original = await checkSamePackage(ctx, prior);
      log(`当前渠道与构建已安装，无需更换程序。后台服务${prior.loaded ? '已加载' : '未加载'}，保持原状。`);
      step(2);
      const notices = await withScratch(ctx, async scratch => {
        const search = await prepareSearch(ctx, scratch, prior);
        must(isDeepStrictEqual(prior, await inspectTarget(ctx)) && original === identity(ctx), '安装期间目标变化，未补齐工具');
        assertLiveFormat(ctx, prior);
        return placeSearch(ctx, scratch, { search });
      });
      finishCommand(ctx, log, notices);
      return;
    }
    if (prior?.loaded) log('升级会重启 Host，可能中断任务、队列和传输。');
    const result = recovering ? await resumeMac(ctx, manifest) :
      await withScratch(ctx, scratch => switchMac(ctx, scratch, source, manifest, prior));
    if (result.restored) throw new HostReleaseError('已恢复旧程序入口，本次升级未完成。请核对原服务状态。');
    const relay = result.relay ? '已连接' : result.supported === false ? '该渠道已不支持当前协议，请更新 Host' : '尚未连接，将自动重试';
    log(`${target}：本机 Host 已启动，身份与构建核验通过。Relay：${relay}；Git：${result.git ? '可用' : '未检测到，使用 Git 功能前请先安装'}。`);
    if (runtime.noticeTTY) warnLegacyWorkerEnvironment(ctx.root, ctx.home, runtime.writeNotice);
    finishCommand(ctx, log, result.notices);
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    await installMac({ args });
  } catch (error) {
    const fallback = args[0] === '--unlink' ? '未能确认移除快捷命令，请核对离线包和目录权限。'
      : '安装未确认完成，请核对离线包、目录权限和原服务状态，保留现场。';
    console.error(error instanceof HostReleaseError ? error.message : fallback);
    process.exitCode = 1;
  }
}
