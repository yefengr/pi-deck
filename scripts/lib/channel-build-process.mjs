import { execFile } from 'node:child_process';
import { chmod, copyFile, cp, lstat, mkdir, readFile, realpath, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const BUILD_PATH = [...new Set([dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin',
  '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':');
export const IMAGE_ID = /^sha256:[a-f0-9]{64}$/u;
const REVISION = 'org.opencontainers.image.revision';
const DOCKER_INPUTS = ['relay', 'packages/protocol', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', '.dockerignore'];
const DEFAULT_TIMEOUT = 5 * 60_000;

export function requireBuild(ok, message) {
  if (!ok) throw new Error(message);
}

export function buildEnv(home) {
  return {
    HOME: home, TMPDIR: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    PATH: BUILD_PATH, LC_ALL: 'C', TZ: 'UTC', CI: 'true', NODE_ENV: 'production',
    COREPACK_ENABLE_NETWORK: '0', npm_config_offline: 'true', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
  };
}

// 只带入控制端锁定的工具，不传入用户的 npmrc、Docker 上下文或登录信息。
export async function prepareBuildTools(home, { docker = false, user = homedir(), source = process.env } = {}) {
  const { packageManager } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  const version = /^pnpm@(\d+\.\d+\.\d+)$/.exec(packageManager)?.[1];
  requireBuild(version, '未锁定控制端 pnpm 版本');
  const cache = source.COREPACK_HOME || join(source.XDG_CACHE_HOME || join(user, '.cache'), 'node/corepack');
  const suffix = `v1/pnpm/${version}`;
  const installed = join(cache, suffix);
  if (await exists(installed)) {
    await cp(installed, join(home, '.cache/node/corepack', suffix), { recursive: true, force: false, errorOnExist: true });
  }
  if (docker) {
    const plugin = join(source.DOCKER_CONFIG || join(user, '.docker'), 'cli-plugins/docker-buildx');
    if (await exists(plugin)) {
      const plugins = join(home, '.docker/cli-plugins');
      await mkdir(plugins, { recursive: true, mode: 0o700 });
      await symlink(await realpath(plugin), join(plugins, 'docker-buildx'));
    }
  }
}

async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

export async function runBuildCommand(file, args, { cwd, env, timeout, maxBuffer }) {
  const { stdout } = await exec(file, args, { cwd, env, timeout, maxBuffer });
  return stdout;
}

export function runner(run, cwd, env) {
  return async (part, file, args, { where = cwd, timeout = DEFAULT_TIMEOUT, maxBuffer = 4 * 1024 * 1024 } = {}) => {
    try { return await run(file, args, { cwd: where, env, timeout, maxBuffer }); }
    catch { throw new Error(`${part}未完成，请检查选定来源和本地构建环境`); }
  };
}

export const git = (run, ...args) => run('源码核对', '/usr/bin/git', [
  '--no-replace-objects', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args,
]);

export async function checkSource(run, cwd, sha) {
  requireBuild((await git(run, 'rev-parse', '--show-toplevel')).trim() === cwd &&
    (await git(run, 'rev-parse', '--verify', 'HEAD^{commit}')).trim() === sha &&
    (await git(run, 'status', '--porcelain=v1', '--untracked-files=all')).length === 0,
  '候选必须来自干净的指定 Git 根目录与提交');
}

export function jsonResult(out, message) {
  try { return JSON.parse(out.trimEnd().split('\n').at(-1)); }
  catch { throw new Error(message); }
}

async function relayContext(run, cwd, context, sha) {
  // 只发送选定提交中 Dockerfile 需要的路径，不发送 .git、实装依赖、历史工作区输出或用户配置。
  const lines = (await git(run, 'ls-tree', '-rz', '--name-only', sha, '--', ...DOCKER_INPUTS)).split('\0');
  requireBuild(lines.pop() === '' && lines.includes('relay/Dockerfile'), '选定来源缺少 Relay Dockerfile');
  await mkdir(context, { mode: 0o700 });
  for (const path of lines) {
    const source = join(cwd, path);
    requireBuild((await lstat(source)).isFile() && await realpath(source) === source, 'Relay 构建输入不是直接的普通文件');
    const target = join(context, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(source, target);
    // 外层仍为 0700。镜像内的 COPY 会沿用本机权限，不能让发布者的 umask 锁死非 root Relay。
    await chmod(target, (await lstat(source)).mode & 0o111 ? 0o755 : 0o644);
    for (let dir = dirname(target); dir !== context; dir = dirname(dir)) await chmod(dir, 0o755);
  }
}

export async function buildRelay({ run, cwd, scratch, sha, platform, id }) {
  const context = join(scratch, 'relay-context');
  const iid = join(scratch, 'relay.iid');
  const output = join(scratch, 'relay.tar');
  await relayContext(run, cwd, context, sha);
  await run('Relay 镜像构建', 'docker', ['buildx', 'build', '--platform', platform, '--load', '--iidfile', iid,
    '--label', `${REVISION}=${sha}`, '--build-arg', `PI_AIR_RELAY_BUILD=${id}`, '-f', 'relay/Dockerfile', '.'],
  { where: context, timeout: 20 * 60_000 });
  const image = (await readFile(iid, 'utf8')).trim();
  requireBuild(IMAGE_ID.test(image) && /[1-9a-f]/u.test(image.slice(7)), '未取得不可变 Relay 镜像 ID');
  const inspect = jsonResult(await run('Relay 镜像核对', 'docker', ['image', 'inspect', '--format', '{{json .}}', image]),
    'Relay 镜像元数据无效');
  const flags = inspect?.Config?.Env;
  requireBuild(inspect?.Id === image && `${inspect.Os}/${inspect.Architecture}` === platform &&
    inspect.Config?.Labels?.[REVISION] === sha && Array.isArray(flags) &&
    flags.filter(flag => typeof flag === 'string' && flag.startsWith('PI_AIR_RELAY_BUILD=')).join() === `PI_AIR_RELAY_BUILD=${id}`,
  'Relay 镜像的平台、来源或实际构建号不匹配');
  await run('Relay 镜像非特权启动检查', 'docker', ['run', '--rm', '--pull=never', '--platform', platform,
    '--network', 'none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--entrypoint', 'node', image,
    '-e', `if (!process.getuid()) process.exit(1); import('./relay/dist/main.js').then(async ({ runCli }) => {
      await runCli();
      const response = await fetch('http://127.0.0.1:3000/health', { signal: AbortSignal.timeout(4000) });
      process.exit(response.status === 200 && await response.text() === 'OK' ? 0 : 1);
    }); setTimeout(() => process.exit(1), 10000);`], { timeout: 30_000 });
  await run('Relay 镜像归档', 'docker', ['image', 'save', '--output', output, image]);
  const file = await lstat(output);
  requireBuild(file.isFile() && file.nlink === 1 && file.size > 0, 'Relay 镜像归档为空或不是普通文件');
  return { imageSha256: image.slice(7) };
}
