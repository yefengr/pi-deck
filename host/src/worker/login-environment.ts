import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, createReadStream, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { sdkEnvironment, SERVICE_PATH } from '../daemon/environment.js';
import { readDirectoryIdentity } from '../daemon/supervisor-paths.js';
import { SHELL_INIT_TIMEOUT_MS } from '../lifecycle-timeouts.js';

const LIMIT = 1024 * 1024;
export type Directory = { cwd: string; dev: string; ino: string };
export class ShellInitError extends Error {
  constructor(readonly code: 'shell_init_failed' | 'shell_init_timeout' = 'shell_init_failed') { super(code); }
}

// 授权目标已是绝对路径。按用户方式 cd，保留目录钩子；仅将固定格式写入管道。
const CAPTURE = String.raw`
\cd "$1" || exit 1
[ -p "$4" ] && exec 9>"$4" || exit 1
if [ -n "$3" ]; then
  \builtin whence -w -- "$3" >&9 || \builtin type -t -- "$3" >&9 || :
fi
\builtin printf '\000' >&9 && /bin/pwd -P >&9 && \builtin printf '\000' >&9 &&
  /usr/bin/env -0 >&9 && \builtin printf '%s\000' "$2" >&9 || exit 1
`;

export function checkDirectory(target: Directory): void {
  const current = readDirectoryIdentity('.', 'stale');
  if (current.path !== target.cwd || current.dev !== target.dev || current.ino !== target.ino) throw new ShellInitError();
}

// macOS Bash 交互登录会关闭继承的额外描述符。在启动脚本之后才打开私有 FIFO，数据只经过内核管道。
export async function captureLogin(shell: string, env: NodeJS.ProcessEnv, cwd: string, command: string, signal: AbortSignal): Promise<string[]> {
  const deadline = performance.now() + SHELL_INIT_TIMEOUT_MS;
  const dir = mkdtempSync(join(tmpdir(), 'air-env-'));
  const path = join(dir, 'exports');
  try {
    execFileSync('/usr/bin/mkfifo', ['-m', '600', path], { stdio: 'ignore', env: {}, timeout: SHELL_INIT_TIMEOUT_MS });
    return await readLogin(shell, env, [cwd, randomUUID(), command, path], signal, deadline);
  } finally { rmSync(dir, { force: true, recursive: true }); }
}

function readLogin(shell: string, env: NodeJS.ProcessEnv, args: [string, string, string, string], signal: AbortSignal, deadline: number) {
  const [, nonce, , path] = args;
  const end = Buffer.from(`\0${nonce}\0`);
  return new Promise<string[]>((resolve, reject) => {
    // 避免 Shell 打开前读端即收到 EOF；Shell 退出后释放占位写端。
    const writer = openSync(path, 'r+');
    const pipe = createReadStream(path, { fd: openSync(path, 'r') });
    const child = spawn(shell, ['-ilc', CAPTURE, shell, ...args], { cwd: env.HOME, env, stdio: ['pipe', 'ignore', 'ignore'] });
    let data = Buffer.alloc(0);
    let exited = false;
    let failure: ShellInitError | undefined;
    const finish = () => {
      if (!exited || (!failure && !data.subarray(-end.length).equals(end))) return;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      child.stdin?.destroy();
      pipe.destroy();
      if (failure) reject(failure);
      else resolve(data.toString('utf8').split('\0').slice(0, -2));
    };
    const cancel = () => {
      failure ??= new ShellInitError();
      if (!exited) child.kill('SIGKILL');
      finish();
    };
    const timer = setTimeout(() => { failure = new ShellInitError('shell_init_timeout'); cancel(); }, deadline - performance.now());
    signal.addEventListener('abort', cancel, { once: true });
    const exit = (code: number | null) => {
      if (exited) return;
      exited = true;
      closeSync(writer);
      if (code !== 0) failure ??= new ShellInitError();
      finish();
    };
    child.once('error', () => exit(null));
    child.once('exit', exit);
    pipe.once('error', cancel);
    pipe.once('end', () => { if (!data.subarray(-end.length).equals(end)) cancel(); });
    pipe.on('data', (chunk: Buffer) => {
      if (data.length + chunk.length > LIMIT) return cancel();
      data = Buffer.concat([data, chunk]);
      // 后台助手可能持有管道；收到本次标记且 Shell 已成功退出即可，不依赖 EOF。
      finish();
    });
  });
}

/** 仅在真正的 Worker 或一次性本机诊断子进程内调用，结果不得通过 IPC 传递。 */
export async function initializeEnvironment(target: Directory, signal: AbortSignal, command = '') {
  try {
    signal.throwIfAborted();
    checkDirectory(target);
    const account = userInfo();
    const home = process.env.HOME!;
    const isolated = home !== account.homedir && (process.env.PI_OFFLINE === '1' || home === process.env.PI_AIR_DATA_ROOT);
    const shell = isolated ? (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash') : account.shell;
    if (!shell || !isAbsolute(shell) || !isAbsolute(home)) throw new ShellInitError();
    const base: NodeJS.ProcessEnv = { HOME: home, SHELL: shell, USER: account.username, LOGNAME: account.username, PATH: SERVICE_PATH };
    for (const key of ['TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE']) if (process.env[key]) base[key] = process.env[key];
    const [kind, path, ...entries] = await captureLogin(shell, base, target.cwd, command, signal);
    signal.throwIfAborted();
    checkDirectory(target);
    if (path !== `${target.cwd}\n`) throw new ShellInitError();
    const exported: NodeJS.ProcessEnv = Object.create(null);
    for (const entry of entries) {
      const i = entry.indexOf('=');
      if (i < 1) throw new ShellInitError();
      const key = entry.slice(0, i);
      if (/^(PI_AIR_(HOME|AGENT_DIR|DATA_ROOT|ATTACHMENT_ROOT|RELAY_URL)$|BASH_FUNC_|NODE_CHANNEL_|NODE_UNIQUE_ID$)/.test(key)) continue;
      exported[key] = entry.slice(i + 1);
    }
    const env = sdkEnvironment(exported, process.env.PI_CODING_AGENT_DIR!);
    env.HOME = home;
    for (const key of ['PI_AIR_DATA_ROOT', 'PI_AIR_ATTACHMENT_ROOT', 'PI_OFFLINE']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key];
    Object.assign(process.env, env);
    const category = kind?.trim().split(': ').at(-1);
    return { shell, category: category || 'not-found' };
  } catch (error) {
    throw error instanceof ShellInitError ? error : new ShellInitError();
  }
}
