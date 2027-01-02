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
import { assertNoOrphan, jobTarget, probeJob, readProcessCommand } from './macos-service-job.js';
import { buildServicePlist, classifyServicePlist, type ServiceRoute, type ServiceTemplate } from './macos-service-plist.js';
import { managedPaths, readManagedManifest, readNativeManagedManifest } from './managed-manifest.js';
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
  processCommand: typeof readProcessCommand;
};

export type ServiceTarget = {
  root: string;
  agentDir: string;
  label?: string;
  dataDirExplicit: boolean;
  agentDirExplicit: boolean;
  deps?: Partial<ServiceDependencies>;
};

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
    processCommand: readProcessCommand,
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

function readOwnedPlist(path: string, scope: ServiceScope, logs: { out: string; err: string }, uid: number): ServiceTemplate | undefined {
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
  const template = classifyServicePlist(text, scope, logs);
  if (!template) throw new AirError('service_owned_elsewhere');
  return template;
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
    const read = scope.isolated ? readManagedManifest : readNativeManagedManifest;
    read(scope, { execPath: deps.execPath, cliPath: deps.cliPath, managedManifest });
  }
  // 只验证现有身份和配置，不复制代理配置到 plist。
  Store.open(scope.root).close();
  readRelayProxy(scope.root);
  const agents = prepareLaunchAgents(scope.home, deps.uid, true, 'invalid_service_path');
  return withServiceLock(scope, agents, () => {
    const logs = logPaths(scope.root);
    const target = plistPath(scope);
    const existing = readOwnedPlist(target, scope, logs, deps.uid);
    if (!existing) assertNoOrphan(deps, scope);
    else if (probeJob(deps, scope, target, existing).loaded) throw new AirError('service_already_loaded');

    ensureDirectory(dirname(logs.out), deps.uid, true, 'invalid_service_path');
    prepareLogFile(logs.out, deps.uid);
    prepareLogFile(logs.err, deps.uid);

    const plist = buildServicePlist(scope, logs, route, {
      execPath: managedManifest === undefined ? resolveRegularFile(deps.execPath, true) : deps.execPath,
      cliPath: managedManifest === undefined ? resolveRegularFile(deps.cliPath, false) : deps.cliPath,
    });
    writePlistAtomically(agents, target, Buffer.from(plist, 'utf8'), scope, logs, deps.uid);
    return { installed: true };
  });
}

function statusOf(deps: ServiceDependencies, scope: ServiceScope, logs: { out: string; err: string }): ServiceStatus {
  const target = plistPath(scope);
  const template = readOwnedPlist(target, scope, logs, deps.uid);
  if (!template) {
    assertNoOrphan(deps, scope);
    return { installed: false, loaded: false };
  }
  const job = probeJob(deps, scope, target, template);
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
  operation: (scope: ServiceScope, deps: ServiceDependencies, path: string, template: ServiceTemplate) => T): T {
  const { scope, deps } = prepareTarget(target, target.deps);
  const agents = prepareLaunchAgents(scope.home, deps.uid, false, 'service_owned_elsewhere');
  const notInstalled = () => { assertNoOrphan(deps, scope); return missing(); };
  if (lstatOrNull(agents, 'service_owned_elsewhere') === null) return notInstalled();
  return withServiceLock(scope, agents, () => {
    const path = plistPath(scope);
    const template = readOwnedPlist(path, scope, logPaths(scope.root), deps.uid);
    if (!template) return notInstalled();
    return operation(scope, deps, path, template);
  });
}

/** 仅由持有安装锁的同包 starting 事务调用。不能把普通 CLI 变成任意目录的自动升级入口。 */
export function migrateInstalledStore(target: ServiceTarget, operationId: string): { state_format: 2 } {
  const invalid = 'state_migration_invalid';
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-)4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(operationId)) throw new AirError(invalid);
  return withInstalledService(target, () => { throw new AirError('service_not_installed'); }, (scope, deps, path, template) => {
    if (template.kind !== 'native-managed' || probeJob(deps, scope, path, template).loaded) throw new AirError(invalid);
    const startup = managedPaths(scope);
    const manifest = readNativeManagedManifest(scope, { ...startup, execPath: deps.execPath, cliPath: deps.cliPath });
    const check = () => {
      try {
        if (readOwnedPlist(path, scope, logPaths(scope.root), deps.uid)?.kind !== 'native-managed') throw new AirError(invalid);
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
      if (probeJob(deps, scope, path, template).loaded || !isDeepStrictEqual(check(), initial)) throw new AirError(invalid);
      store.migrateFormat({ kind: 'channel', operationId, identity: initial.identity });
      store.assertStartable();
      if (!isDeepStrictEqual(check(), initial) || store.state.format !== 2) throw new AirError(invalid);
      return { state_format: 2 as const };
    } finally { store.close(); }
  });
}

export function startService(target: ServiceTarget): { loaded: true; pid?: number } {
  return withInstalledService(target, () => { throw new AirError('service_not_installed'); }, (scope, deps, path, template) => {
    const native = template.kind === 'native-managed';
    if (native) readNativeManagedManifest(scope, managedPaths(scope));
    const current = probeJob(deps, scope, path, template);
    if (current.loaded) return { loaded: true, ...(current.pid === undefined ? {} : { pid: current.pid }) };
    const store = Store.open(scope.root);
    try { store.assertStartable(); } finally { store.close(); }
    validateLogs(scope.root, deps.uid);
    const result = deps.launchctl.run(['bootstrap', `gui/${deps.uid}`, path]);
    if (result.code === 0 && !native) return { loaded: true };
    const after = probeJob(deps, scope, path, template);
    if (!after.loaded) throw new AirError('launchctl_failed');
    return { loaded: true, ...(after.pid === undefined ? {} : { pid: after.pid }) };
  });
}

function unloadService(scope: ServiceScope, deps: ServiceDependencies, path: string, template: ServiceTemplate): void {
  if (!probeJob(deps, scope, path, template).loaded) return;
  const deadline = performance.now() + BOOTOUT_WAIT_MS;
  const result = deps.launchctl.run(['bootout', jobTarget(scope.label, deps.uid)]);
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  // bootout 可在作业收到 SIGTERM、但尚未清理 Worker 时返回；锁持续到作业实际消失。
  while (probeJob(deps, scope, path, template).loaded) {
    if (result.code !== 0 || performance.now() >= deadline) throw new AirError('launchctl_failed');
    Atomics.wait(sleep, 0, 0, BOOTOUT_POLL_MS);
  }
}

export function stopService(target: ServiceTarget): { loaded: false } {
  return withInstalledService(target, () => ({ loaded: false }), (scope, deps, path, template) => {
    unloadService(scope, deps, path, template);
    return { loaded: false };
  });
}

export function uninstallService(target: ServiceTarget): { installed: false } {
  return withInstalledService(target, () => ({ installed: false }), (scope, deps, path, template) => {
    unloadService(scope, deps, path, template);
    // 删除前最后一次验证，不能删掉从 CLI 之外被替换的外来 plist。
    if (readOwnedPlist(path, scope, logPaths(scope.root), deps.uid) !== undefined) {
      try { unlinkSync(path); fsyncDirectory(dirname(path)); }
      catch { throw new AirError('io_error'); }
    }
    return { installed: false };
  });
}
