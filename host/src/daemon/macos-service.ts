// macOS 登录服务：只写当前用户 LaunchAgents，绝不接管其他 root/label 的任务。
// 所有 launchctl 交互都通过可注入适配器完成，真实调用不把 stderr 带出进程。

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  constants, closeSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { userInfo } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_EXIT_TIMEOUT_MS } from '../lifecycle-timeouts.js';
import { assertServiceAirPaths } from './air-paths.js';
import { SERVICE_PATH, readRelayProxy } from './environment.js';
import { managedPaths, readManagedManifest } from './managed-manifest.js';
import { relayUrl } from './relay.js';
import { AirError, Store } from './store.js';
import { fsyncDirectory, readPrivateFile, resolveExistingRoot } from './store-files.js';

export const DEFAULT_LABEL = 'com.pi-air.host';
const TEST_LABEL_PREFIX = 'com.pi-air.host.test-';
const TEST_LABEL = new RegExp(`^${TEST_LABEL_PREFIX.replace(/\./g, '\\.')}[a-z0-9][a-z0-9-]{0,63}$`);
const LAUNCH_AGENTS = join('Library', 'LaunchAgents');
const LOG_DIR = 'logs';
const OUT_LOG = 'host.out.log';
const ERR_LOG = 'host.err.log';
const MAX_PATH_CHARS = 1024;
const MAX_PLIST_BYTES = 64 * 1024;
const PRIVATE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;
const EXIT_TIMEOUT_SECONDS = HOST_EXIT_TIMEOUT_MS / 1_000;
const PREVIOUS_EXIT_TIMEOUT_SECONDS = 20;
const BOOTOUT_WAIT_MS = HOST_EXIT_TIMEOUT_MS + 2_000;
const BOOTOUT_POLL_MS = 50;

export type LaunchctlResult = { code: number | null; stdout: string };
export type LaunchctlAdapter = { run(args: readonly string[]): LaunchctlResult };

export type ServiceDependencies = {
  uid: number;
  home: string;
  platform: NodeJS.Platform;
  execPath: string;
  cliPath: string;
  launchctl: LaunchctlAdapter;
};

export type ServiceTarget = {
  root: string;
  agentDir: string;
  label?: string;
  dataDirExplicit: boolean;
  agentDirExplicit: boolean;
  deps?: Partial<ServiceDependencies>;
};

type ServiceRoute = { relay: string; managedManifest?: never } | { relay?: never; managedManifest: string };
export type ServiceInstallOptions = ServiceTarget & ServiceRoute;

export type ServiceScope = { root: string; agentDir: string; label: string; home: string; isolated: boolean };
export type ServiceStatus = { installed: boolean; loaded: boolean; pid?: number };

function runLaunchctl(args: readonly string[]): LaunchctlResult {
  try {
    const stdout = execFileSync('/bin/launchctl', [...args], {
      encoding: 'utf8', timeout: args[0] === 'bootout' ? BOOTOUT_WAIT_MS : 5_000, maxBuffer: 256 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: SERVICE_PATH },
    });
    return { code: 0, stdout };
  } catch (error) {
    const failure = error as { status?: unknown; stdout?: unknown };
    return {
      code: typeof failure.status === 'number' ? failure.status : null,
      stdout: typeof failure.stdout === 'string' ? failure.stdout : '',
    };
  }
}

export function defaultServiceDependencies(): ServiceDependencies {
  return {
    uid: typeof process.getuid === 'function' ? process.getuid() : -1,
    home: userInfo().homedir,
    platform: process.platform,
    execPath: process.execPath,
    cliPath: fileURLToPath(new URL('../cli/main.js', import.meta.url)),
    launchctl: { run: runLaunchctl },
  };
}

function dependencies(partial: Partial<ServiceDependencies> | undefined): ServiceDependencies {
  return { ...defaultServiceDependencies(), ...partial };
}

function lstatOrNull(path: string, code: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new AirError(code);
  }
}

function validateAccountHome(home: string, uid: number): string {
  if (!isAbsolute(home) || home.includes('\0') || home.length > MAX_PATH_CHARS) throw new AirError('invalid_service_path');
  let canonical: string;
  try { canonical = realpathSync.native(home); } catch { throw new AirError('invalid_service_path'); }
  const stats = lstatOrNull(canonical, 'invalid_service_path');
  if (!stats || !stats.isDirectory() || stats.isSymbolicLink() || stats.uid !== uid) throw new AirError('invalid_service_path');
  if ((stats.mode & 0o022) !== 0) throw new AirError('invalid_service_path');
  return canonical;
}

/** 生产 root/agent 只能是账户主目录下的固定目录；隔离路径和标签必须同时显式给定。 */
export function resolveServiceScope(input: {
  root: string; agentDir: string; label?: string;
  dataDirExplicit: boolean; agentDirExplicit: boolean;
  home: string; uid: number;
}): ServiceScope {
  const home = validateAccountHome(input.home, input.uid);
  for (const path of [input.root, input.agentDir]) {
    if (!isAbsolute(path) || path.includes('\0') || path.length > MAX_PATH_CHARS) throw new AirError('invalid_service_scope');
  }
  if (input.dataDirExplicit !== input.agentDirExplicit) throw new AirError('invalid_service_scope');
  const root = resolve(input.root);
  const agentDir = resolve(input.agentDir);
  const isolated = assertServiceAirPaths({ root, agentDir }, home, input.uid);
  if (!isolated) {
    if (input.label !== undefined && input.label !== DEFAULT_LABEL) throw new AirError('invalid_service_label');
    return { root, agentDir, label: DEFAULT_LABEL, home, isolated: false };
  }

  if (!input.dataDirExplicit || input.label === undefined) throw new AirError('invalid_service_scope');
  if (!TEST_LABEL.test(input.label)) throw new AirError('invalid_service_label');
  return { root, agentDir, label: input.label, home, isolated: true };
}

function prepareTarget(target: ServiceTarget, partialDeps: Partial<ServiceDependencies> | undefined): { scope: ServiceScope; deps: ServiceDependencies } {
  const deps = dependencies(partialDeps);
  if (deps.platform !== 'darwin') throw new AirError('unsupported_platform');
  if (!Number.isInteger(deps.uid) || deps.uid <= 0) throw new AirError('service_requires_user');
  return { scope: resolveServiceScope({ ...target, home: deps.home, uid: deps.uid }), deps };
}

function plistPath(scope: ServiceScope): string {
  return join(scope.home, LAUNCH_AGENTS, `${scope.label}.plist`);
}

function logPaths(root: string): { out: string; err: string } {
  return { out: join(root, LOG_DIR, OUT_LOG), err: join(root, LOG_DIR, ERR_LOG) };
}

function scopeHome(scope: ServiceScope): string {
  return scope.isolated ? scope.root : scope.home;
}

function validateExistingDirectory(path: string, uid: number, exactPrivate: boolean, code: string): 'exists' | 'missing' {
  const stats = lstatOrNull(path, code);
  if (!stats) return 'missing';
  if (!stats.isDirectory() || stats.isSymbolicLink() || stats.uid !== uid) throw new AirError(code);
  if (exactPrivate ? (stats.mode & 0o7777) !== PRIVATE_DIR_MODE : (stats.mode & 0o022) !== 0) throw new AirError(code);
  return 'exists';
}

function ensureDirectory(path: string, uid: number, exactPrivate: boolean, code: string): void {
  if (validateExistingDirectory(path, uid, exactPrivate, code) === 'exists') return;
  try { mkdirSync(path, { mode: PRIVATE_DIR_MODE }); } catch { throw new AirError(code); }
  try { fsyncDirectory(dirname(path)); } catch { throw new AirError(code); }
  if (validateExistingDirectory(path, uid, exactPrivate, code) !== 'exists') throw new AirError(code);
}

function assertPrivateFile(stats: Stats, uid: number, code: string): void {
  if (!stats.isFile() || stats.isSymbolicLink() || stats.uid !== uid || stats.nlink !== 1 || (stats.mode & 0o7777) !== PRIVATE_MODE) {
    throw new AirError(code);
  }
}

function prepareLogFile(path: string, uid: number): string {
  const existing = lstatOrNull(path, 'invalid_service_path');
  if (existing) {
    assertPrivateFile(existing, uid, 'invalid_service_path');
    return path;
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, PRIVATE_MODE);
    fchmodSync(fd, PRIVATE_MODE);
    assertPrivateFile(fstatSync(fd), uid, 'invalid_service_path');
  } catch (error) {
    if (error instanceof AirError) throw error;
    throw new AirError('invalid_service_path');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return path;
}

function prepareLaunchAgents(home: string, uid: number, create: boolean, code: string): string {
  const library = join(home, 'Library');
  const agents = join(home, LAUNCH_AGENTS);
  if (create) {
    ensureDirectory(library, uid, false, code);
    ensureDirectory(agents, uid, false, code);
  } else {
    validateExistingDirectory(library, uid, false, code);
    validateExistingDirectory(agents, uid, false, code);
  }
  return agents;
}

function validateLogs(root: string, uid: number): void {
  validateExistingDirectory(join(root, LOG_DIR), uid, true, 'invalid_service_path');
  for (const name of [OUT_LOG, ERR_LOG]) {
    const stats = lstatOrNull(join(root, LOG_DIR, name), 'invalid_service_path');
    if (!stats) throw new AirError('invalid_service_path');
    assertPrivateFile(stats, uid, 'invalid_service_path');
  }
}

function resolveRegularFile(path: string, executable: boolean): string {
  if (!isAbsolute(path) || path.includes('\0') || path.length > MAX_PATH_CHARS) throw new AirError('invalid_service_path');
  let canonical: string;
  try { canonical = realpathSync(path); } catch { throw new AirError('invalid_service_path'); }
  const stats = lstatOrNull(canonical, 'invalid_service_path');
  if (!stats || !stats.isFile() || stats.isSymbolicLink()) throw new AirError('invalid_service_path');
  if (executable && (stats.mode & 0o111) === 0) throw new AirError('invalid_service_path');
  if (!executable && (stats.mode & 0o444) === 0) throw new AirError('invalid_service_path');
  return canonical;
}

export function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function decodeXml(value: string): string {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

export function buildServicePlist(input: ServiceRoute & {
  label: string; execPath: string; cliPath: string; root: string; agentDir: string;
  home: string; outLog: string; errLog: string;
}): string {
  if ((input.managedManifest === undefined) === (input.relay === undefined)) throw new AirError('invalid_command');
  const routeArgs = input.managedManifest === undefined
    ? ['--relay', input.relay!] : ['--managed-manifest', input.managedManifest];
  // launchd 会继承 gui 域环境；env -i 在进入 Node 前清空继承值，不经过 shell。
  const args = [
    '/usr/bin/env', '-i', `HOME=${input.home}`, `PATH=${SERVICE_PATH}`,
    input.execPath, '--no-warnings', input.cliPath, 'run', '--data-dir', input.root,
    '--agent-dir', input.agentDir, ...routeArgs,
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(input.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map((arg) => `    <string>${escapeXml(arg)}</string>`),
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>10</integer>',
    '  <key>ExitTimeOut</key>',
    `  <integer>${EXIT_TIMEOUT_SECONDS}</integer>`,
    '  <key>Umask</key>',
    '  <integer>63</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(input.outLog)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(input.errLog)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function plistArray(text: string, key: string): string[] | undefined {
  const pattern = new RegExp(`<key>${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</key>\\s*<array>([\\s\\S]*?)</array>`);
  const match = pattern.exec(text);
  if (!match) return undefined;
  return [...match[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((entry) => decodeXml(entry[1]));
}

function isOwnedPlist(text: string, scope: ServiceScope, logs: { out: string; err: string }): boolean {
  const args = plistArray(text, 'ProgramArguments');
  if (!args || args.length !== 14) return false;
  if (args[0] !== '/usr/bin/env' || args[1] !== '-i') return false;
  if (args[2] !== `HOME=${scopeHome(scope)}` || args[3] !== `PATH=${SERVICE_PATH}`) return false;
  if (!isAbsolute(args[4]) || args[5] !== '--no-warnings' || !isAbsolute(args[6]) || args[7] !== 'run') return false;
  if (args[8] !== '--data-dir' || args[9] !== scope.root || args[10] !== '--agent-dir' || args[11] !== scope.agentDir) return false;
  const config = { ...scope, execPath: args[4], cliPath: args[6], home: scopeHome(scope), outLog: logs.out, errLog: logs.err };
  try {
    if (args[12] === '--managed-manifest') {
      const paths = managedPaths(scope);
      return args[4] === paths.execPath && args[6] === paths.cliPath && args[13] === paths.managedManifest &&
        text === buildServicePlist({ ...config, managedManifest: paths.managedManifest });
    }
    if (args[12] !== '--relay') return false;
    // 历史退出期限只属于原固定 Relay 布局，其他字段仍逐字核对。
    const expected = buildServicePlist({ ...config, relay: relayUrl(args[13]).toString() });
    return text === expected || text === expected.replace(
      `<key>ExitTimeOut</key>\n  <integer>${EXIT_TIMEOUT_SECONDS}</integer>`,
      `<key>ExitTimeOut</key>\n  <integer>${PREVIOUS_EXIT_TIMEOUT_SECONDS}</integer>`,
    );
  } catch { return false; }
}

function readOwnedPlist(path: string, scope: ServiceScope, logs: { out: string; err: string }, uid: number): string | undefined {
  const listed = lstatOrNull(path, 'service_owned_elsewhere');
  if (!listed) return undefined;
  assertPrivateFile(listed, uid, 'service_owned_elsewhere');
  if (listed.size > MAX_PLIST_BYTES) throw new AirError('service_owned_elsewhere');

  let fd: number | undefined;
  let text: string;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    assertPrivateFile(opened, uid, 'service_owned_elsewhere');
    if (opened.dev !== listed.dev || opened.ino !== listed.ino || opened.size !== listed.size || opened.size > MAX_PLIST_BYTES) {
      throw new AirError('service_owned_elsewhere');
    }
    text = readFileSync(fd, 'utf8');
    const after = fstatSync(fd);
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== Buffer.byteLength(text)) {
      throw new AirError('service_owned_elsewhere');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof AirError) throw error;
    throw new AirError('service_owned_elsewhere');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (!isOwnedPlist(text, scope, logs)) throw new AirError('service_owned_elsewhere');
  return text;
}

function writePlistAtomically(directory: string, target: string, bytes: Buffer, scope: ServiceScope, logs: { out: string; err: string }, uid: number): void {
  const temporary = join(directory, `.${basename(target)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, PRIVATE_MODE);
    fchmodSync(fd, PRIVATE_MODE);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    const written = fstatSync(fd);
    assertPrivateFile(written, uid, 'invalid_service_path');
    if (written.size !== bytes.length) throw new AirError('io_error');
    closeSync(fd);
    fd = undefined;

    // 覆盖前再次确认目标要么不存在，要么确实是本 root/label 的配置。
    if (readOwnedPlist(target, scope, logs, uid) === undefined) {
      // 首次发布不能覆盖并发出现的同名文件。
      linkSync(temporary, target);
      unlinkSync(temporary);
    } else {
      renameSync(temporary, target);
    }
    renamed = true;
    fsyncDirectory(directory);

    const placed = lstatOrNull(target, 'io_error');
    if (!placed || placed.dev !== written.dev || placed.ino !== written.ino) throw new AirError('io_error');
  } catch (error) {
    if (error instanceof AirError) throw error;
    throw new AirError('io_error');
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* 保留原始错误。 */ }
    }
    if (!renamed) {
      try { unlinkSync(temporary); } catch { /* 失败时保留原始错误。 */ }
    }
  }
}

export function installService(options: ServiceInstallOptions): { installed: true } {
  const { scope, deps } = prepareTarget(options, options.deps);
  const { relay, managedManifest } = options;
  if ((managedManifest === undefined) === (relay === undefined)) throw new AirError('invalid_command');
  const route: ServiceRoute = managedManifest === undefined ? { relay: relayUrl(relay!).toString() } : { managedManifest };
  if (managedManifest !== undefined) {
    readManagedManifest(scope, { execPath: deps.execPath, cliPath: deps.cliPath, managedManifest });
  }
  // 只验证现有身份和配置，不复制代理配置到 plist。
  Store.open(scope.root).close();
  readRelayProxy(scope.root);
  const agents = prepareLaunchAgents(scope.home, deps.uid, true, 'invalid_service_path');
  return withServiceLock(scope, agents, () => {
    const logs = logPaths(scope.root);
    const target = plistPath(scope);
    if (readOwnedPlist(target, scope, logs, deps.uid) === undefined) assertNoOrphan(deps, scope);
    else if (probeJob(deps, scope, target).loaded) throw new AirError('service_already_loaded');

    ensureDirectory(dirname(logs.out), deps.uid, true, 'invalid_service_path');
    prepareLogFile(logs.out, deps.uid);
    prepareLogFile(logs.err, deps.uid);

    const plist = buildServicePlist({
      ...scope, ...route, home: scopeHome(scope), outLog: logs.out, errLog: logs.err,
      execPath: managedManifest === undefined ? resolveRegularFile(deps.execPath, true) : deps.execPath,
      cliPath: managedManifest === undefined ? resolveRegularFile(deps.cliPath, false) : deps.cliPath,
    });
    writePlistAtomically(agents, target, Buffer.from(plist, 'utf8'), scope, logs, deps.uid);
    return { installed: true };
  });
}

function jobTarget(label: string, uid: number): string {
  return `gui/${uid}/${label}`;
}

function printJob(deps: ServiceDependencies, label: string): LaunchctlResult {
  return deps.launchctl.run(['print', jobTarget(label, deps.uid)]);
}

function jobPid(output: string): number | undefined {
  const match = /(?:^|\n)\s*pid = (\d+)\s*(?:\n|$)/.exec(output);
  if (!match) return undefined;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

function jobPath(output: string): string | undefined {
  const match = /^\tpath = (.+)$/m.exec(output);
  return match ? match[1].replace(/\r$/, '') : undefined;
}

function probeJob(deps: ServiceDependencies, scope: ServiceScope, path: string): { loaded: boolean; pid?: number } {
  const printed = printJob(deps, scope.label);
  if (printed.code === 113) return { loaded: false };
  if (printed.code !== 0) throw new AirError('launchctl_failed');
  // 已加载的标签必须指向本次安装的精确 plist，否则无法证明归属。
  if (jobPath(printed.stdout) !== path) throw new AirError('service_owned_elsewhere');
  const pid = jobPid(printed.stdout);
  return pid === undefined ? { loaded: true } : { loaded: true, pid };
}

function assertNoOrphan(deps: ServiceDependencies, scope: ServiceScope): void {
  const printed = printJob(deps, scope.label);
  if (printed.code === 113) return;
  if (printed.code !== 0) throw new AirError('launchctl_failed');
  // 标签已加载但本地没有自有 plist：没有足够证据，不能卸载或报告成功。
  throw new AirError('service_owned_elsewhere');
}

function statusOf(deps: ServiceDependencies, scope: ServiceScope, logs: { out: string; err: string }): ServiceStatus {
  const target = plistPath(scope);
  if (readOwnedPlist(target, scope, logs, deps.uid) === undefined) {
    assertNoOrphan(deps, scope);
    return { installed: false, loaded: false };
  }
  const job = probeJob(deps, scope, target);
  return job.pid === undefined
    ? { installed: true, loaded: job.loaded }
    : { installed: true, loaded: job.loaded, pid: job.pid };
}

export function serviceStatus(target: ServiceTarget): ServiceStatus {
  const { scope, deps } = prepareTarget(target, target.deps);
  prepareLaunchAgents(scope.home, deps.uid, false, 'service_owned_elsewhere');
  return statusOf(deps, scope, logPaths(scope.root));
}

function withServiceLock<T>(scope: ServiceScope, agents: string, operation: () => T): T {
  // 按 label 串行化文件与 launchd 的状态变更；异常中断留下锁时保持失败关闭。
  const lock = join(agents, `.${scope.label}.lock`);
  try { mkdirSync(lock, { mode: PRIVATE_DIR_MODE }); }
  catch (error) {
    throw new AirError((error as NodeJS.ErrnoException).code === 'EEXIST' ? 'service_busy' : 'io_error');
  }
  try { return operation(); }
  finally { rmdirSync(lock); }
}

function withInstalledService<T>(target: ServiceTarget, missing: () => T,
  operation: (scope: ServiceScope, deps: ServiceDependencies, path: string) => T): T {
  const { scope, deps } = prepareTarget(target, target.deps);
  const agents = prepareLaunchAgents(scope.home, deps.uid, false, 'service_owned_elsewhere');
  const notInstalled = () => { assertNoOrphan(deps, scope); return missing(); };
  if (lstatOrNull(agents, 'service_owned_elsewhere') === null) return notInstalled();
  return withServiceLock(scope, agents, () => {
    const path = plistPath(scope);
    if (readOwnedPlist(path, scope, logPaths(scope.root), deps.uid) === undefined) return notInstalled();
    return operation(scope, deps, path);
  });
}

/** 仅由持有安装锁的同包 starting 事务调用。不能把普通 CLI 变成任意目录的自动升级入口。 */
export function migrateInstalledStore(target: ServiceTarget, operationId: string): { state_format: 2 } {
  const invalid = 'state_migration_invalid';
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-)4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(operationId)) throw new AirError(invalid);
  return withInstalledService(target, () => { throw new AirError('service_not_installed'); }, (scope, deps, path) => {
    if (scope.isolated || scope.label !== DEFAULT_LABEL || probeJob(deps, scope, path).loaded) throw new AirError(invalid);
    const startup = managedPaths(scope);
    const plist = readOwnedPlist(path, scope, logPaths(scope.root), deps.uid);
    if (!plist || plistArray(plist, 'ProgramArguments')?.[12] !== '--managed-manifest') throw new AirError(invalid);
    const manifest = readManagedManifest(scope, { ...startup, execPath: deps.execPath, cliPath: deps.cliPath });
    const check = () => {
      try {
        const lock = join(scope.home, '.pi-air-install.lock');
        const dir = join(scope.home, '.pi-air-installing');
        if (resolveExistingRoot(lock) !== lock || resolveExistingRoot(dir) !== dir) throw new AirError(invalid);
        const record = JSON.parse(readPrivateFile(dir, 'switch.json', 8191, invalid, invalid).toString('utf8'));
        if (record.schema !== 1 || record.phase !== 'starting' || !['rc2', 'managed'].includes(record.kind) || record.priorData !== 1 ||
            record.operationId !== operationId || !isDeepStrictEqual(manifest, record.manifest) ||
            record.newApp !== lstatSync(dirname(startup.managedManifest)).ino || typeof record.identity !== 'string' ||
            !/^[a-f0-9]{64}$/.test(record.identity)) throw new AirError(invalid);
        return { identity: record.identity as string, lock: lstatSync(lock).ino, dir: lstatSync(dir).ino };
      } catch { throw new AirError(invalid); }
    };
    const initial = check();
    const store = Store.open(scope.root);
    try {
      if (probeJob(deps, scope, path).loaded || !isDeepStrictEqual(check(), initial)) throw new AirError(invalid);
      store.migrateFormat({ kind: 'channel', operationId, identity: initial.identity });
      store.assertStartable();
      if (!isDeepStrictEqual(check(), initial) || store.state.format !== 2) throw new AirError(invalid);
      return { state_format: 2 as const };
    } finally { store.close(); }
  });
}

export function startService(target: ServiceTarget): { loaded: true; pid?: number } {
  return withInstalledService(target, () => { throw new AirError('service_not_installed'); }, (scope, deps, path) => {
    const current = probeJob(deps, scope, path);
    if (current.loaded) return { loaded: true, ...(current.pid === undefined ? {} : { pid: current.pid }) };
    const store = Store.open(scope.root);
    try { store.assertStartable(); } finally { store.close(); }
    validateLogs(scope.root, deps.uid);
    const result = deps.launchctl.run(['bootstrap', `gui/${deps.uid}`, path]);
    if (result.code === 0) return { loaded: true };
    const after = probeJob(deps, scope, path);
    if (!after.loaded) throw new AirError('launchctl_failed');
    return { loaded: true, ...(after.pid === undefined ? {} : { pid: after.pid }) };
  });
}

function unloadService(scope: ServiceScope, deps: ServiceDependencies, path: string): void {
  if (!probeJob(deps, scope, path).loaded) return;
  const deadline = performance.now() + BOOTOUT_WAIT_MS;
  const result = deps.launchctl.run(['bootout', jobTarget(scope.label, deps.uid)]);
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  // bootout 可在作业收到 SIGTERM、但尚未清理 Worker 时返回；锁持续到作业实际消失。
  while (probeJob(deps, scope, path).loaded) {
    if (result.code !== 0 || performance.now() >= deadline) throw new AirError('launchctl_failed');
    Atomics.wait(sleep, 0, 0, BOOTOUT_POLL_MS);
  }
}

export function stopService(target: ServiceTarget): { loaded: false } {
  return withInstalledService(target, () => ({ loaded: false }), (scope, deps, path) => {
    unloadService(scope, deps, path);
    return { loaded: false };
  });
}

export function uninstallService(target: ServiceTarget): { installed: false } {
  return withInstalledService(target, () => ({ installed: false }), (scope, deps, path) => {
    unloadService(scope, deps, path);
    // 删除前最后一次验证，不能删掉从 CLI 之外被替换的外来 plist。
    if (readOwnedPlist(path, scope, logPaths(scope.root), deps.uid) !== undefined) {
      try { unlinkSync(path); fsyncDirectory(dirname(path)); }
      catch { throw new AirError('io_error'); }
    }
    return { installed: false };
  });
}
