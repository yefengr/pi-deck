// Worker 进程生命周期：fork、POSIX 进程组有界清理与重启核验。
// 只向当前父进程仍跟踪的进程组发送终止信号；持久化组号仅用于存在性探测。

import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AirError } from './store.js';

import { sendToWorker } from './supervisor-ipc.js';

/** 子进程本身退出后，等待同组成员退出的宽限。 */
const KILL_GRACE_MS = 1_000;
const GROUP_POLL_MS = 25;
const FINAL_EXIT_MS = 250;
const BOOT_ID_LOOKUP_MS = 2_000;
const BOOT_ID_MAX_BYTES = 1024;
const BOOT_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const NIL_BOOT_ID = '00000000-0000-0000-0000-000000000000';
// pid_t 是有符号 32 位整数；超出范围可能被 Node 转成另一个 PID。
const MAX_PGID = 0x7fff_ffff;

export type TerminationOutcome = {
  /** 首次等待退出超时；后续仍可能在宽限期内完成清理。 */
  timedOut: boolean;
  /** 观察到了直接子进程真实退出。 */
  exited: boolean;
  /** 进程组已无成员。 */
  groupEmpty: boolean;
  /** 退出前收到并处理过 Worker 的 disposed。 */
  disposedSeen: boolean;
};

export function spawnWorker(entry: string, cwd: string, env: NodeJS.ProcessEnv, args: string[] = [],
  serialization: 'json' | 'advanced' = 'json'): ChildProcess {
  return fork(entry, args, {
    cwd,
    env,
    execArgv: [],
    serialization,
    // 独立进程组便于有界清理；父进程崩溃时 Worker 不随父退出，留给重启后的 unknown 判定。
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
}

function validBootId(bootId: string | undefined): bootId is string {
  return typeof bootId === 'string' && BOOT_ID_PATTERN.test(bootId) && bootId !== NIL_BOOT_ID;
}

export function readBootId(): string | undefined {
  try {
    let output: string;
    if (process.platform === 'darwin') {
      output = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8',
        env: { LC_ALL: 'C' },
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: BOOT_ID_LOOKUP_MS,
        maxBuffer: BOOT_ID_MAX_BYTES,
      });
    } else if (process.platform === 'linux') {
      output = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8');
    } else {
      return undefined;
    }
    const bootId = output.trim().toLowerCase();
    return validBootId(bootId) ? bootId : undefined;
  } catch {
    return undefined;
  }
}

function validGroupId(pgid: number): boolean {
  return Number.isInteger(pgid) && pgid > 1 && pgid <= MAX_PGID;
}

/** 只有明确的 ESRCH 才能排除组仍存在；权限错误等一律保守处理。 */
export function groupAlive(pid: number): boolean {
  if (!validGroupId(pid)) return true;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null | undefined)?.code !== 'ESRCH';
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // 组已消失或无权发送；结果由后续 groupAlive 观测。
  }
}

export function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const finish = (exited: boolean): void => {
      if (timer !== undefined) clearTimeout(timer);
      child.off('exit', onExit);
      resolve(exited);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
    child.once('exit', onExit);
  });
}

export async function waitForGroupGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!groupAlive(pid)) return true;
    if (Date.now() >= deadline) return false;
    await delay(GROUP_POLL_MS);
  }
}

/** 调用方必须保证登记来自同一数据根、机器与进程可见范围。 */
export async function previousGroupGone(
  previous: { bootId: string; pgid: number },
  currentBootId: string | undefined,
  timeoutMs: number,
): Promise<boolean> {
  if (!validBootId(previous.bootId) || !validBootId(currentBootId) || !validGroupId(previous.pgid)) return false;
  if (previous.bootId !== currentBootId) return true;
  if (!Number.isFinite(timeoutMs)) return false;
  return waitForGroupGone(previous.pgid, timeoutMs);
}

/**
 * 有界停止：先发 stop 等真实退出，超时向当前进程组发 SIGTERM，再超时 SIGKILL。
 * 只能证明仍被本父进程跟踪的进程组；已 setsid 脱组的外部程序无法由这里保证清理。
 */
export async function terminateWorker(params: {
  child: ChildProcess;
  pid: number;
  isDisposed: () => boolean;
  timeoutMs: number;
}): Promise<TerminationOutcome> {
  const { child, pid, isDisposed, timeoutMs } = params;
  sendToWorker(child, { type: 'stop' });
  let exited = await waitForExit(child, timeoutMs);
  const timedOut = !exited;
  // 不向已退出的组长 PID 发信号：PID/PGID 可能被复用；残余不能核对时保留 unknown。
  if (!exited && child.exitCode === null && child.signalCode === null) {
    signalGroup(pid, 'SIGTERM');
    exited = await waitForExit(child, KILL_GRACE_MS);
  }
  if (!exited && child.exitCode === null && child.signalCode === null) {
    signalGroup(pid, 'SIGKILL');
    exited = await waitForExit(child, KILL_GRACE_MS);
  }
  if (!exited) exited = await waitForExit(child, FINAL_EXIT_MS);
  if (exited) await waitForGroupGone(pid, KILL_GRACE_MS);
  return { timedOut, exited, groupEmpty: !groupAlive(pid), disposedSeen: isDisposed() };
}

/** 只返回固定原因；超时本身不推翻最终收到的清理和退出证据。 */
export function terminationFailure(outcome: TerminationOutcome) {
  if (!outcome.exited) return 'exit_unconfirmed';
  if (!outcome.groupEmpty) return 'group_unconfirmed';
  if (!outcome.disposedSeen) return outcome.timedOut ? 'stop_timeout' : 'disposed_missing';
  return undefined;
}

export type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  // 无人等待的启动阶段 promise 也不能变成 unhandled rejection。
  promise.catch(() => {});
  return { promise, resolve, reject };
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new AirError('runtime_error')), Math.max(0, timeoutMs));
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function resolveWorkerEntry(entry: string | URL | undefined): string {
  if (entry === undefined) return filePathFromModuleUrl(new URL('../worker/main.js', import.meta.url));
  if (entry instanceof URL) return filePathFromModuleUrl(entry);
  if (isAbsolute(entry)) return entry;
  return filePathFromModuleUrl(new URL(entry, import.meta.url));
}

function filePathFromModuleUrl(url: URL): string {
  if (url.protocol !== 'file:') throw new AirError('runtime_error');
  return fileURLToPath(url);
}
