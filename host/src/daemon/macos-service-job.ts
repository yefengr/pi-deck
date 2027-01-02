import { execFileSync } from 'node:child_process';
import { SERVICE_PATH } from './environment.js';
import type { LaunchctlResult, ServiceDependencies, ServiceScope } from './macos-service.js';
import type { ServiceTemplate } from './macos-service-plist.js';
import { AirError } from './store-types.js';

const LAUNCHCTL_NOT_FOUND = 113;
const MAX_PID = 0x7fff_ffff;
const EXEC_WAIT_MS = 1_000;
const EXEC_POLL_MS = 50;
const OWNERSHIP = 'service_owned_elsewhere';

type Job = { loaded: boolean; pid?: number };

export function jobTarget(label: string, uid: number): string {
  return `gui/${uid}/${label}`;
}

function printJob(deps: ServiceDependencies, label: string): LaunchctlResult {
  return deps.launchctl.run(['print', jobTarget(label, deps.uid)]);
}

export function readProcessCommand(pid: number, uid: number): string | undefined {
  try {
    const row = execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'uid=,ppid=,command='], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: SERVICE_PATH, LC_ALL: 'C' }, timeout: 2_000, maxBuffer: 32 * 1024,
    });
    const match = /^[ \t]*(\d+)[ \t]+(\d+)[ \t]+(\S[^\r\n]*)\n$/u.exec(row);
    if (!match || Number(match[1]) !== uid || match[2] !== '1') throw new AirError(OWNERSHIP);
    return match[3];
  } catch (error) {
    const failure = error as { status?: unknown; stdout?: unknown };
    if (failure.status === 1 && failure.stdout === '') return undefined; // 进程已退出，回查作业而非猜测归属。
    throw new AirError(OWNERSHIP);
  }
}

function assertLaunchArguments(output: string, expected: string[]): void {
  const programs = [...output.matchAll(/^\tprogram = ([^\r\n]+)\r?$/gmu)];
  const args = [...output.matchAll(/^\targuments = \{\r?\n([\s\S]*?)^\t\}\r?$/gmu)];
  if (programs.length !== 1 || programs[0][1] !== expected[0] || args.length !== 1 ||
      args[0][1] !== expected.map(arg => `\t\t${arg}\n`).join('')) throw new AirError(OWNERSHIP);
}

function probeLaunchJob(deps: ServiceDependencies, scope: ServiceScope, path: string, template: ServiceTemplate): Job {
  const printed = printJob(deps, scope.label);
  if (printed.code === LAUNCHCTL_NOT_FOUND) return { loaded: false };
  if (printed.code !== 0) throw new AirError('launchctl_failed');
  const paths = [...printed.stdout.matchAll(/^\tpath = ([^\r\n]+)\r?$/gmu)];
  if (paths.length !== 1 || paths[0][1] !== path) throw new AirError(OWNERSHIP);
  const pids = [...printed.stdout.matchAll(/^\tpid = ([^\r\n]*)\r?$/gmu)];
  const pid = Number(pids[0]?.[1]);
  if (pids.length > 1 || (pids.length === 1 && (!/^\d+$/u.test(pids[0][1]) || pid <= 1 || pid > MAX_PID))) {
    throw new AirError(OWNERSHIP);
  }
  if (template.kind === 'native-managed') {
    if (!printed.stdout.startsWith(`${jobTarget(scope.label, deps.uid)} = {\n`)) throw new AirError(OWNERSHIP);
    assertLaunchArguments(printed.stdout, template.launchArgs);
  }
  return pids.length === 0 ? { loaded: true } : { loaded: true, pid };
}

export function probeJob(deps: ServiceDependencies, scope: ServiceScope, path: string, template: ServiceTemplate): Job {
  let current = probeLaunchJob(deps, scope, path, template);
  if (template.kind !== 'native-managed' || current.pid === undefined) return current;
  const launcher = template.launchArgs[0];
  const command = template.nodeArgs.join(' ');
  const deadline = performance.now() + EXEC_WAIT_MS;
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  while (current.pid !== undefined) {
    const actual = deps.processCommand(current.pid, deps.uid);
    if (actual !== undefined && actual !== launcher && actual !== command) throw new AirError(OWNERSHIP);
    const next = probeLaunchJob(deps, scope, path, template);
    if (actual === command && next.pid === current.pid) return next;
    if (next.pid === undefined) return next;
    // 原生入口 exec 前或 PID 正在交接可有限复查；看到其他程序/参数则立即拒绝。
    if (performance.now() >= deadline) throw new AirError(OWNERSHIP);
    Atomics.wait(sleep, 0, 0, EXEC_POLL_MS);
    current = next;
  }
  return current;
}

export function assertNoOrphan(deps: ServiceDependencies, scope: ServiceScope): void {
  const printed = printJob(deps, scope.label);
  if (printed.code === LAUNCHCTL_NOT_FOUND) return;
  if (printed.code !== 0) throw new AirError('launchctl_failed');
  // 标签已加载但磁盘没有自有 plist：禁止根据标签卸载或报告成功。
  throw new AirError(OWNERSHIP);
}
