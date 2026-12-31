import { lstatSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { macRuntime, must, SYSTEM_PATH, withInstallLock } from './lib/air-mac.mjs';
import { NODE, NODE_VERSION, verifyApp } from './lib/channel-mac-format.mjs';
import { hasTransaction, resumeMac, switchMac } from './lib/channel-mac-switch.mjs';
import { ensureLocalCommand, ensureSearchTools, inspectTarget, unlinkLocalCommand } from './lib/channel-mac-target.mjs';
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
  return { home, dev: info.dev, uid, runtime, agents, productRoot, root: join(productRoot, 'host'), agent: join(productRoot, 'agent'),
    command: join(productRoot, 'bin/pi-air'), plist: join(agents, 'com.pi-air.host.plist'), serviceLock: join(agents, '.com.pi-air.host.lock'),
    run: (file, args) => runtime.run(file, args, { cwd: home, timeout: 95_000, env: { HOME: home, PATH: SYSTEM_PATH, LC_ALL: 'C' } }) };
}

async function confirm() {
  const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const abort = new AbortController();
  reader.once('close', () => abort.abort());
  reader.once('SIGINT', () => reader.close());
  try { return (await reader.question('输入 yes 继续，其余输入取消：', { signal: abort.signal })).trim() === 'yes'; }
  catch { return false; }
  finally { reader.close(); }
}

function finishCommand(ctx, log, notices) {
  for (const notice of notices) log(notice);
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

export async function installMac({ args = [], runtime = macRuntime(), dir = BUNDLE, ask = confirm, log = console.log } = {}) {
  const unlink = args.length === 1 && args[0] === '--unlink';
  must(args.length === 0 || unlink, '用法：./install.command（安装）或 ./install.command --unlink（仅移除快捷命令）');
  const ctx = targetContext(runtime, dir);
  const source = join(dir, 'app');
  const manifest = verifyApp(source, undefined, true);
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
    if (prior?.kind === 'managed') {
      must(prior.manifest.data === manifest.data, '数据格式不兼容，请先查看对应版本的迁移说明');
      if (isDeepStrictEqual(prior.manifest, manifest)) {
        verifyApp(join(ctx.productRoot, 'app'), manifest);
        log('当前渠道与构建已安装，无需更换程序。');
        finishCommand(ctx, log, ensureSearchTools(ctx));
        return;
      }
    }
    const action = recovering ? '核对并恢复上次安装' : prior.kind === 'new' ? '初装并创建新身份' : '更换程序，保留已有身份与数据';
    log(`Pi Air Host #${manifest.build} · ${manifest.channel} · ${manifest.arch}：${action}。`);
    if (prior?.kind !== 'new') log('会正常停启服务，运行中的任务、队列和传输可能中断，不会自动续跑。请在合适的时间操作。');
    if (await ask() !== true) { log('已取消，未切换程序。'); return; }
    let result;
    if (recovering) result = await resumeMac(ctx, manifest);
    else {
      const scratch = await mkdtemp(join(ctx.home, '.pi-air-install-'));
      try { result = await switchMac(ctx, scratch, source, manifest, prior); }
      finally { await rm(scratch, { recursive: true, force: true }); }
    }
    if (result.restored) { log('已恢复旧入口。请核对原服务状态，再决定是否重新安装。'); return; }
    const relay = result.relay ? '已连接' : result.supported === false ? '该渠道已不支持当前协议，请更新 Host' : '尚未连接，将自动重试';
    log(`本机 Host 已启动，身份与构建核验通过。Relay：${relay}；Git：${result.git ? '可用' : '未检测到，使用 Git 功能前请先安装'}。`);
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
