import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { buildEnv, prepareBuildTools, requireBuild } from './channel-build-process.mjs';
import { run } from './release-pr.mjs';

export async function checkout(scratch, sha, install = true) {
  const home = join(scratch, 'home');
  mkdirSync(home, { mode: 0o700 });
  await prepareBuildTools(home);
  const cwd = join(scratch, 'source');
  const env = { ...buildEnv(home), GIT_ALLOW_PROTOCOL: 'file', PATH: `/opt/homebrew/opt/openssl@3/bin:${buildEnv(home).PATH}` };
  delete env.NODE_ENV;
  delete env.npm_config_offline;
  await run('git', ['--no-replace-objects', 'clone', '--quiet', '--local', '--no-hardlinks', '--no-checkout', '.', cwd], { env });
  await run('git', ['--no-replace-objects', 'checkout', '--detach', '--quiet', sha], { cwd, env });
  env.GIT_ALLOW_PROTOCOL = '';
  if (install) {
    await run('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], { cwd, env });
    await run('pnpm', ['--filter', '@pi-air/protocol', 'build'], { cwd, env });
  }
  return { home, cwd, env };
}

// 普通 Full 的终端入口负责监听，渠道保持原执行方式。任务清理前先收齐子进程。
const groups = new Set();
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
let interrupted;
export function checkVerificationInterrupted() {
  if (interrupted) throw new Error(`macOS 验证已中断（${interrupted}）`);
}

export async function withVerificationSignals(task) {
  function stop(signal) {
    interrupted ??= signal;
    for (const pid of groups) {
      try { process.kill(-pid, signal); }
      catch (error) { if (error.code !== 'ESRCH') console.error(error); }
    }
  }
  for (const signal of signals) process.on(signal, stop);
  try { return await task(); }
  finally {
    for (const signal of signals) process.off(signal, stop);
    interrupted = undefined;
  }
}

function showCommand([file, ...args], { cwd, env, fd }) {
  checkVerificationInterrupted();
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const pid = child.pid;
    if (pid) groups.add(pid);
    let failure;
    child.on('error', error => { failure = error; });
    for (const [stream, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      if (fd !== undefined) stream.on('data', data => {
        try { appendFileSync(fd, data); }
        catch (error) { failure ??= error; }
      });
      stream.pipe(output, { end: false });
    }
    child.once('close', (code, signal) => {
      groups.delete(pid);
      if (!failure && code === 0 && !interrupted) resolve();
      else {
        const detail = `退出状态：${failure?.code ?? signal ?? interrupted ?? code}`;
        const label = env.PI_AIR_VITEST_LANE ?? 'full';
        console.error(`[macOS:${label}] ${file} 失败：${detail}`);
        reject(new Error(detail));
      }
    });
  });
}

export async function prepareVerification({ scratch, sha, profile, binding, merge = false }) {
  checkVerificationInterrupted();
  const { cwd, env } = await checkout(scratch, sha, false);
  checkVerificationInterrupted();
  const version = binding.environment.at(-1);
  // 仓库外打包冒烟没有 packageManager。只在隔离 HOME 注册已复制的锁定版，禁止 Corepack 联网找默认版本。
  if (profile === 'full-macos') {
    requireBuild(/^\d+\.\d+\.\d+$/.test(version), 'pnpm 版本不明');
    await run('corepack', ['install', '-g', `pnpm@${version}`], { cwd, env });
  }
  requireBuild(await run('node', ['--version'], { cwd, env }) === process.version &&
    await run('pnpm', ['--version'], { cwd, env }) === version, '隔离 Node 或 pnpm 版本与本机验证绑定不符');
  env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), 'Library/Caches/ms-playwright');
  const git = (...args) => run('git', ['--no-replace-objects', ...args], { cwd, env });
  const check = async () => {
    checkVerificationInterrupted();
    requireBuild(await git('rev-parse', 'HEAD') === sha && !(await git('status', '--porcelain=v1', '--untracked-files=all')),
      '验证检出或提交变化');
    checkVerificationInterrupted();
  };
  if (!merge) return { cwd, env, check };

  // pnpm store path 返回版本子目录；只把其父目录传给冻结安装，不向测试传用户配置。
  const store = await run('pnpm', ['store', 'path']);
  requireBuild(isAbsolute(store) && basename(store) === 'v11', '无法核对当前 pnpm store 路径');
  const executeStep = (command, options) => showCommand(command, command[0] === 'pnpm' && command[1] === 'install' ?
    { ...options, env: { ...options.env, pnpm_config_store_dir: dirname(store) } } : options);
  const beforeStep = async step => {
    checkVerificationInterrupted();
    if (step.id === 'browser') {
      const command = ['pnpm', '--filter', 'pwa', 'exec', 'playwright', 'install', 'chromium'];
      console.log(`[macOS:browser] ${command.join(' ')}`);
      await showCommand(command, { cwd, env });
    }
    console.log(`[macOS:${step.env?.PI_AIR_VITEST_LANE ?? step.id}] ${step.command.join(' ')}`);
  };
  return { cwd, env, check, beforeStep, executeStep };
}
