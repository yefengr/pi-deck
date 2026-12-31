import {
  accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, realpathSync, symlinkSync, unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AIR_RELAY, SYSTEM_PATH, must, rcNumber } from './air-mac.mjs';
import { cliScript, readManifest, SEARCH_TOOLS } from './channel-mac-format.mjs';
import { HostReleaseError } from './release-host.mjs';

const LABEL = 'com.pi-air.host';
const PACKAGE = '@yefengr/pi-air';
const ENTRY = 'dist/packed/cli/main.js';
const WORKER = 'dist/packed/worker/main.js';
const RUNTIME = 'runtime/bin/node';
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
const MAX_PLIST = 64 * 1024;
const MAX_STATE = 4 * 1024 * 1024;
const MAX_PACKAGE_JSON = 1024 * 1024;
const MAX_COMMAND = 8 * 1024;
const MAX_RESERVATION = 4096;
const RESERVATION_NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(json|pending)$/u;
const HOST_EXIT_TIMEOUT = 70;
const MAX_PID = 0x7fff_ffff;
const INACTIVE = new Set(['stopped', 'failed', 'crashed']);
const PRODUCT_DIRS = ['host', 'agent', 'worktrees'];
const APP_FILES = ['runtime', 'host', 'manifest.json', 'files.json'];
const PATH_ERROR = '默认安装目录的路径、属主、权限或所在卷不符';
const TARGET_ERROR = '默认 Air 安装证据不完整或指向其他安装，请先人工核对';
const PATH_CONFLICT = '发现其他 Air 安装或 PATH 中有冲突命令，请先人工核对';
const LINK_ERROR = '无法安全使用 ~/.local/bin/pi-air，请检查同名命令、目录归属和权限；不会覆盖已有文件或链接';
const JOB_ERROR = '无法核对 Air LaunchAgent 状态或归属';
const PROCESS_ERROR = '无法核对本机进程归属';
const WRITER_ERROR = '发现其他 Pi Air 进程或程序占用本次安装目录，无法排除并发写入';
const FILE_ERROR = '无法核对 Pi Air 文件占用，请在独立终端检查后重试';
const STATE_ERROR = '无法核对既有 Host 的离线身份与登记';
const STOP_ERROR = '未确认旧 Host 已停稳，保留现有安装';
const CHANGE_ERROR = '检查期间 Air 安装或登记已变化';
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const realpath = realpathSync.native;

function ownedDirectory(ctx, path, { required = true, privateMode = false } = {}) {
  const info = stat(path);
  if (info || required) must(info?.isDirectory() && info.uid === ctx.uid && info.dev === ctx.dev &&
    realpath(path) === path && (privateMode ? (info.mode & 0o7777) === PRIVATE_DIR : !(info.mode & 0o022)), PATH_ERROR);
  return info;
}

function ownedFile(ctx, path, message, { privateMode = false, executable = false, singleLink = true } = {}) {
  const info = stat(path);
  must(info?.isFile() && info.uid === ctx.uid && info.dev === ctx.dev && (!singleLink || info.nlink === 1) && realpath(path) === path &&
    (privateMode ? (info.mode & 0o7777) === PRIVATE_FILE : !(info.mode & 0o7022)) && (!executable || (info.mode & 0o100)), message);
  return info;
}

function sameFile(a, b) {
  return ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'ctimeMs', 'mtimeMs'].every(key => a[key] === b[key]);
}

function readChecked(file, listed, limit, message) {
  must(listed.size <= limit, message);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    must(sameFile(listed, fstatSync(fd)), message);
    const bytes = Buffer.alloc(listed.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      must(count > 0, message);
      offset += count;
    }
    must(sameFile(listed, fstatSync(fd)), message);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally { closeSync(fd); }
}

function validatePaths(ctx) {
  const { home, productRoot, agents } = ctx;
  must(Number.isInteger(ctx.uid) && ctx.uid > 0 && isAbsolute(home) && !/[\p{Cc}]/u.test(home) &&
    productRoot === join(home, '.pi-air') && ctx.root === join(productRoot, 'host') && ctx.agent === join(productRoot, 'agent') &&
    ctx.command === join(productRoot, 'bin/pi-air') && agents === join(home, 'Library/LaunchAgents') &&
    ctx.plist === join(agents, `${LABEL}.plist`) && ctx.serviceLock === join(agents, `.${LABEL}.lock`), PATH_ERROR);
  ownedDirectory(ctx, home);
  for (const path of [dirname(agents), agents]) ownedDirectory(ctx, path, { required: false });
  must(!stat(ctx.serviceLock), 'Air 常驻服务有独立维护锁，请先核对，不会清理或抢锁');
}

function knownEntries(directory, allowed) {
  must(readdirSync(directory).every(name => allowed.includes(name) ||
    (name === '.DS_Store' && stat(join(directory, name))?.isFile())), TARGET_ERROR);
}

function findLegacy(ctx) {
  const versions = join(ctx.home, '.nvm/versions/node');
  for (const dir of [join(ctx.home, '.nvm'), dirname(versions), versions]) {
    if (!ownedDirectory(ctx, dir, { required: false })) return undefined;
  }
  const candidates = [];
  for (const version of readdirSync(versions)) {
    if (!/^v\d+\.\d+\.\d+$/u.test(version)) continue;
    const prefix = join(versions, version);
    ownedDirectory(ctx, prefix);
    const pkg = join(prefix, 'lib/node_modules', PACKAGE);
    const command = join(prefix, 'bin/pi-air');
    if (stat(pkg) || stat(command)) candidates.push({ pkg, command, prefix, version });
  }
  must(candidates.length <= 1, PATH_CONFLICT);
  return candidates[0];
}

function inspectRc2(ctx, legacy) {
  const { pkg, command, prefix, version } = legacy;
  const node = join(prefix, 'bin/node');
  const entry = join(pkg, ENTRY);
  const minor = /^v24\.(\d+)\.\d+$/u.exec(version)?.[1];
  must(minor !== undefined && Number(minor) >= 20, TARGET_ERROR);
  for (const path of [dirname(node), join(prefix, 'lib'), join(prefix, 'lib/node_modules'), dirname(pkg), pkg,
    join(pkg, 'dist'), join(pkg, 'dist/packed'), dirname(entry), dirname(join(pkg, WORKER))]) ownedDirectory(ctx, path);
  ownedFile(ctx, node, TARGET_ERROR, { executable: true });
  ownedFile(ctx, entry, TARGET_ERROR, { executable: true });
  ownedFile(ctx, join(pkg, WORKER), TARGET_ERROR);
  const link = stat(command);
  must(link?.isSymbolicLink() && link.uid === ctx.uid && link.dev === ctx.dev && realpath(command) === entry, TARGET_ERROR);
  const packageJson = join(pkg, 'package.json');
  const installed = JSON.parse(readChecked(packageJson, ownedFile(ctx, packageJson, TARGET_ERROR), MAX_PACKAGE_JSON, TARGET_ERROR));
  must(installed?.name === PACKAGE && rcNumber(installed.version) === 2 && installed.bin?.['pi-air'] === `./${ENTRY}`, TARGET_ERROR);
  return { kind: 'rc2', node, entry, command };
}

function inspectManaged(ctx, app, bin) {
  const { command } = ctx;
  const node = join(app, RUNTIME);
  const entry = join(app, 'host', ENTRY);
  for (const path of [app, bin]) ownedDirectory(ctx, path, { privateMode: true });
  const worker = join(app, 'host', WORKER);
  for (const path of [join(app, 'runtime'), dirname(node), join(app, 'host'), join(app, 'host/dist'),
    join(app, 'host/dist/packed'), dirname(entry), dirname(worker)]) ownedDirectory(ctx, path);
  knownEntries(app, APP_FILES);
  knownEntries(bin, ['pi-air']);
  ownedFile(ctx, node, TARGET_ERROR, { executable: true });
  ownedFile(ctx, entry, TARGET_ERROR);
  ownedFile(ctx, worker, TARGET_ERROR);
  ownedFile(ctx, join(app, 'manifest.json'), TARGET_ERROR, { privateMode: true });
  ownedFile(ctx, join(app, 'files.json'), TARGET_ERROR, { privateMode: true });
  checkManagedCommand(ctx);
  return { kind: 'managed', node, entry, command, manifest: readManifest(app) };
}

function checkManagedCommand(ctx) {
  const info = ownedFile(ctx, ctx.command, TARGET_ERROR, { executable: true });
  must(readChecked(ctx.command, info, MAX_COMMAND, TARGET_ERROR) === cliScript(ctx.productRoot), TARGET_ERROR);
}

// 仅在安装锁内、程序已经验包且不会再回退到旧 app 时补入口。个人目录从不覆盖或删除。
function ensureSearchTool(ctx, tool) {
  const app = join(ctx.productRoot, 'app');
  const target = join(app, tool.path);
  const bin = join(ctx.agent, 'bin');
  const entry = join(bin, tool.name);
  const expected = relative(bin, target);
  ownedDirectory(ctx, app, { privateMode: true });
  for (const path of [join(app, 'runtime'), join(app, 'runtime/search'), dirname(target)]) ownedDirectory(ctx, path);
  const executable = ownedFile(ctx, target, TARGET_ERROR, { executable: true });
  for (const dir of [ctx.agent, bin]) {
    if (ownedDirectory(ctx, dir, { required: false })) continue;
    mkdirSync(dir, { mode: PRIVATE_DIR });
    ownedDirectory(ctx, dir);
  }
  const parent = ownedDirectory(ctx, bin);
  const before = stat(entry);
  if (before?.isFile()) {
    const kept = `已保留 ~/.pi-air/agent/bin/${tool.name} 的已有文件`;
    // Pi 会优先选中已存在的文件；只检查权限，不运行个人程序。
    try { accessSync(entry, constants.X_OK); }
    catch (error) {
      if (error.code !== 'EACCES') throw error;
      return `${kept}，但当前用户没有执行权限。请核对权限，或自行移走该文件后重跑本安装包。`;
    }
    return `${kept}，未切换到随包版本。`;
  }
  if (!before) symlinkSync(expected, entry);
  const link = stat(entry);
  must(link?.isSymbolicLink() && link.uid === ctx.uid && link.dev === ctx.dev && link.nlink === 1 &&
    (!before || sameFile(before, link)) && readlinkSync(entry) === expected && realpath(entry) === target &&
    ownedDirectory(ctx, bin).ino === parent.ino && sameFile(executable, stat(target)), LINK_ERROR);
}

export function ensureSearchTools(ctx) {
  must(ctx.agent === join(ctx.productRoot, 'agent'), PATH_ERROR);
  ownedDirectory(ctx, ctx.productRoot, { privateMode: true });
  const notices = [];
  for (const tool of SEARCH_TOOLS) {
    try {
      const notice = ensureSearchTool(ctx, tool);
      if (notice) notices.push(notice);
    } catch {
      notices.push(`未能确认 ${tool.name} 入口。请检查 ~/.pi-air/agent/bin/${tool.name} 的同名冲突和目录权限，处理后可重跑本安装包。`);
    }
  }
  return notices;
}

const localCommandPath = ctx => join(ctx.home, '.local/bin/pi-air');

function localCommand(ctx, create = false) {
  const link = localCommandPath(ctx);
  const bin = dirname(link);
  try {
    for (const dir of [dirname(bin), bin]) {
      if (ownedDirectory(ctx, dir, { required: false })) continue;
      if (!create) return undefined;
      mkdirSync(dir, { mode: PRIVATE_DIR });
      ownedDirectory(ctx, dir);
    }
    if (create && !stat(link)) symlinkSync(ctx.command, link);
    const info = stat(link);
    if (!info && !create) return undefined;
    must(info?.isSymbolicLink() && info.uid === ctx.uid && info.dev === ctx.dev && info.nlink === 1, LINK_ERROR);
    // 不用 resolve 折叠任意中间路径：可能先经目录链接跳转再出现 ..。
    const target = readlinkSync(link);
    must(target === ctx.command || target === relative(bin, ctx.command), LINK_ERROR);
    return info;
  } catch { throw new HostReleaseError(LINK_ERROR); }
}

function checkPathCommands(ctx, command) {
  const link = localCommand(ctx);
  let visible = false;
  // ctx.run 使用清理后的 PATH；命令冲突必须按用户终端原来的搜索路径核对。
  for (const dir of (ctx.runtime.env.PATH ?? SYSTEM_PATH).split(':')) {
    try {
      // 交给文件系统处理目录别名后的 ..，与 shell 实际查找的条目一致。
      const info = stat(`${dir || '.'}/pi-air`);
      if (!info) continue;
      if (resolve(dir, 'pi-air') === command && realpath(dir || '.') === dirname(command)) continue;
      // PATH 可能通过 ~/bin 等目录别名访问同一条目，不放行其他位置另建的链接。
      must(link && info.dev === link.dev && info.ino === link.ino, PATH_CONFLICT);
      visible = true;
    } catch (error) { if (error.code !== 'ENOTDIR') throw error; }
  }
  return { link, visible };
}

function checkLocalTarget(ctx) {
  ownedDirectory(ctx, ctx.home);
  ownedDirectory(ctx, ctx.productRoot, { privateMode: true });
  ownedDirectory(ctx, dirname(ctx.command), { privateMode: true });
  checkManagedCommand(ctx);
}

// 解除链接和服务注册相互独立。不从 PATH 查找删除目标，也不依赖 plist 仍存在。
export function unlinkLocalCommand(ctx) {
  const before = localCommand(ctx);
  if (!before) return false;
  checkLocalTarget(ctx);
  const current = localCommand(ctx);
  must(current && sameFile(before, current), LINK_ERROR);
  unlinkSync(localCommandPath(ctx));
  return true;
}

// 只在安装锁内、受管程序已核验成功后调用。快捷入口失败不回滚已启动的 Host。
export function ensureLocalCommand(ctx) {
  checkLocalTarget(ctx);
  const current = checkPathCommands(ctx, ctx.command);
  if (current.link) return current.visible;
  const created = localCommand(ctx, true);
  const after = checkPathCommands(ctx, ctx.command);
  must(after.link && sameFile(created, after.link), LINK_ERROR);
  return after.visible;
}

function serviceArgs(ctx, target) {
  return ['/usr/bin/env', '-i', `HOME=${ctx.home}`, `PATH=${SYSTEM_PATH}`, target.node, '--no-warnings', target.entry,
    'run', '--data-dir', ctx.root, '--agent-dir', ctx.agent,
    ...(target.kind === 'rc2' ? ['--relay', `${AIR_RELAY}/`] : ['--managed-manifest', join(ctx.productRoot, 'app/manifest.json')])];
}

function expectedPlist(ctx, args) {
  // 脚本随离线包独立运行，不能 import 待替换的 Host。逐字对齐 Host buildServicePlist，包括日志和退出期限。
  const xml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">', '<dict>', '  <key>Label</key>', `  <string>${LABEL}</string>`,
    '  <key>ProgramArguments</key>', '  <array>', ...args.map(arg => `    <string>${xml(arg)}</string>`), '  </array>',
    '  <key>RunAtLoad</key>', '  <true/>', '  <key>KeepAlive</key>', '  <true/>',
    '  <key>ThrottleInterval</key>', '  <integer>10</integer>', '  <key>ExitTimeOut</key>', `  <integer>${HOST_EXIT_TIMEOUT}</integer>`,
    '  <key>Umask</key>', '  <integer>63</integer>',
    '  <key>StandardOutPath</key>', `  <string>${xml(join(ctx.root, 'logs/host.out.log'))}</string>`,
    '  <key>StandardErrorPath</key>', `  <string>${xml(join(ctx.root, 'logs/host.err.log'))}</string>`,
    '</dict>', '</plist>', '',
  ].join('\n');
}

async function launchJob(ctx, checkDomain = false) {
  const domain = `gui/${ctx.uid}`;
  if (checkDomain) {
    try { await ctx.run('/bin/launchctl', ['print', domain]); }
    catch { throw new HostReleaseError('无法确认当前用户的 macOS 图形登录会话'); }
  }
  let output;
  try { output = await ctx.run('/bin/launchctl', ['print', `${domain}/${LABEL}`]); }
  catch (error) {
    if (error.code === 113) return { loaded: false };
    throw new HostReleaseError(JOB_ERROR);
  }
  const paths = [...output.matchAll(/^\tpath = ([^\r\n]+)\r?$/gmu)];
  const pids = [...output.matchAll(/^\tpid = ([^\r\n]+)\r?$/gmu)];
  const rawPid = pids[0]?.[1];
  const pid = Number(rawPid);
  must(paths.length === 1 && paths[0][1] === ctx.plist && (pids.length === 0 ||
    (pids.length === 1 && /^\d+$/u.test(rawPid) && Number.isInteger(pid) && pid > 1 && pid <= MAX_PID)), JOB_ERROR);
  return rawPid === undefined ? { loaded: true } : { loaded: true, pid };
}

async function processRows(ctx) {
  let output;
  try { output = await ctx.run('/bin/ps', ['-axww', '-o', 'pid=,ppid=,pgid=,command=']); }
  catch { throw new HostReleaseError(PROCESS_ERROR); }
  const rows = new Map();
  for (const line of output.trim().split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/u.exec(line);
    must(match, PROCESS_ERROR);
    const [pid, parent, group] = match.slice(1, 4).map(Number);
    must(pid > 0 && [pid, parent, group].every(id => id <= MAX_PID) && !rows.has(pid), PROCESS_ERROR);
    rows.set(pid, { pid, parent, group, command: match[4] });
  }
  return rows;
}

function targetsAir(ctx, command) {
  // ps 将参数拼成一行。保留带空格的完整路径，区分产品根和相邻的 .pi-air-install-*。
  for (let at = command.indexOf(ctx.productRoot); at >= 0; at = command.indexOf(ctx.productRoot, at + 1)) {
    const end = at + ctx.productRoot.length;
    // shell 重定向可能紧贴路径，延迟执行时文件尚未打开。
    if ((at === 0 || /[\s='":<>;&|()]/u.test(command[at - 1])) &&
      (end === command.length || /[\s/'":<>;&|()]/u.test(command[end]))) return true;
  }
  return command.includes('/pi-air/dist/') ||
    /^(?:(?:\S*\/)?node\s+(?:--no-warnings\s+)?)?(?:\S*\/)?pi-air(?=\s|$)/u.test(command);
}

function managedAncestor(ctx, command) {
  // 独立运行的 Pi 和 Deck 不阻止升级，但不能从其受管会话内执行安装器。
  return command.includes(`${ctx.productRoot}/`) || targetsAir(ctx, command) || /\/(?:pi-deck|pi-coding-agent)\/dist\//u.test(command) ||
    /^(?:(?:\S*\/)?node\s+(?:--no-warnings\s+)?)?(?:\S*\/)?(?:pi|pi-deck)(?=\s|$)/u.test(command);
}

function checkIndependent(ctx, rows, target) {
  const managedNode = join(ctx.productRoot, 'app', RUNTIME);
  must(ctx.runtime.node !== managedNode, '请在独立终端运行离线包，不得替换正在使用的 Air 程序');
  const ancestry = new Set();
  for (let pid = ctx.runtime.pid; pid > 1; pid = rows.get(pid).parent) {
    must(pid !== target?.pid && rows.has(pid) && !ancestry.has(pid), '无法确认独立终端，禁止停止上级服务');
    if (pid !== ctx.runtime.pid) must(!managedAncestor(ctx, rows.get(pid).command), '请先退出受管 Pi、Air 或 Deck 会话');
    ancestry.add(pid);
  }
  must(ancestry.has(ctx.runtime.pid), PROCESS_ERROR);
}

// 仅在停服前允许已核实的 Host 及其后代。Worker 可自成进程组，不能用组号判断归属。
function belongsToHost(rows, pid, hostPid) {
  if (hostPid === undefined) return false;
  const seen = new Set();
  while (pid > 1 && rows.has(pid) && !seen.has(pid)) {
    if (pid === hostPid) return true;
    seen.add(pid);
    pid = rows.get(pid).parent;
  }
  return false;
}

async function checkExternalWriters(ctx, rows, hostPid) {
  const allowed = pid => pid === ctx.runtime.pid || belongsToHost(rows, pid, hostPid);
  for (const row of rows.values()) {
    if (targetsAir(ctx, row.command)) must(allowed(row.pid), WRITER_ERROR);
  }
  // 不读进程环境。用当前用户的打开文件补查命令行未指明路径的写入者，不遍历数据目录。
  let output;
  try {
    output = await ctx.run('/usr/sbin/lsof', ['-nP', '-a', '-u', String(ctx.uid), '-d', '^txt,^cwd,^rtd', '-F0patn']);
  } catch { throw new HostReleaseError(FILE_ERROR); }
  must(output.endsWith('\0\n'), FILE_ERROR);
  // LC_ALL=C 下 lsof 会转义反斜杠和非 ASCII 字节；只编码已经核实的根，不解码外部文件名。
  const root = Buffer.from(ctx.productRoot).toString('latin1').replaceAll('\\', '\\\\')
    .replace(/[\x80-\xff]/gu, byte => `\\x${byte.charCodeAt(0).toString(16)}`);
  let pid;
  let sawSelf = false;
  // -F0 的字段以 NUL 结束，记录另加换行；文件名自身可能包含换行。
  for (const record of output.slice(0, -2).split('\0\n')) {
    if (/^p\d+$/u.test(record)) {
      pid = Number(record.slice(1));
      must(pid > 0 && pid <= MAX_PID, FILE_ERROR);
      if (pid === ctx.runtime.pid) sawSelf = true;
      continue;
    }
    const match = /^f[^\0]+\0(?:a([ruw ])\0)?t([^\0]+)(?:\0n([^\0]*))?$/u.exec(record);
    must(pid && match, FILE_ERROR);
    const [, access, type, path] = match;
    if (access === 'r' || (type !== 'REG' && type !== 'DIR')) continue;
    must(path, FILE_ERROR);
    if (path === root || path.startsWith(`${root}/`)) must(allowed(pid), WRITER_ERROR);
  }
  must(sawSelf, FILE_ERROR);
}

async function confirmNoWriters(ctx, prior) {
  const rows = await processRows(ctx);
  checkIndependent(ctx, rows, prior);
  // 即使组长已退出，也不能忽略其进程组内的剩余成员。Worker 组另由 Store 登记核对。
  for (const row of rows.values()) {
    if (row.pid === ctx.runtime.pid) continue;
    must(prior?.pid === undefined || ![row.pid, row.parent, row.group].includes(prior.pid), STOP_ERROR);
  }
  await checkExternalWriters(ctx, rows);
  if (prior.kind !== 'new') assertReservationOwnersGone(ctx, rows);
}

function assertReservationOwnersGone(ctx, rows) {
  const attachments = join(ctx.root, 'attachments');
  const reservations = join(attachments, '.reservations');
  if (!ownedDirectory(ctx, attachments, { required: false }) || !ownedDirectory(ctx, reservations, { required: false })) return;
  for (const name of readdirSync(reservations)) {
    const match = RESERVATION_NAME.exec(name);
    must(match, WRITER_ERROR);
    const file = join(reservations, name);
    // 初次发布会短暂硬链接 pending 和正式记录；只有正式记录授权写附件。
    const info = ownedFile(ctx, file, WRITER_ERROR, { privateMode: true, singleLink: false });
    if (match[1] === 'pending') continue;
    let record;
    try { record = JSON.parse(readChecked(file, info, MAX_RESERVATION, WRITER_ERROR)); }
    catch { throw new HostReleaseError(WRITER_ERROR); }
    // 死亡进程留下的预约只是历史账本；PID 仍存在时则无法排除其是写入者（含 PID 复用）。
    must(Number.isInteger(record?.pid) && record.pid > 1 && record.pid <= MAX_PID && !rows.has(record.pid), WRITER_ERROR);
  }
}

export async function inspectTarget(ctx, { beforeStop = false } = {}) {
  try {
    validatePaths(ctx);
    const legacy = findLegacy(ctx);
    const job = await launchJob(ctx, true);
    const { productRoot } = ctx;
    if (!stat(productRoot)) {
      must(!legacy && !stat(ctx.plist) && !job.loaded, TARGET_ERROR);
      checkPathCommands(ctx);
      return { kind: 'new' };
    }
    const app = join(productRoot, 'app');
    const bin = join(productRoot, 'bin');
    ownedDirectory(ctx, productRoot, { privateMode: true });
    knownEntries(productRoot, [...PRODUCT_DIRS, 'app', 'bin']);
    ownedDirectory(ctx, ctx.root, { privateMode: true });
    for (const name of PRODUCT_DIRS.slice(1)) ownedDirectory(ctx, join(productRoot, name), { required: false });
    ownedFile(ctx, join(ctx.root, 'identity.json'), STATE_ERROR, { privateMode: true });
    const hasManaged = Boolean(stat(app) || stat(bin));
    must(hasManaged !== Boolean(legacy), TARGET_ERROR);
    const target = hasManaged ? inspectManaged(ctx, app, bin) : inspectRc2(ctx, legacy);
    checkPathCommands(ctx, target.command);
    const args = serviceArgs(ctx, target);
    const text = readChecked(ctx.plist, ownedFile(ctx, ctx.plist, TARGET_ERROR, { privateMode: true }), MAX_PLIST, TARGET_ERROR);
    must(text === expectedPlist(ctx, args), TARGET_ERROR);
    if (job.loaded) {
      // 在线不核对动态登记、租约或上传预约；正常任务由 Host 停服时处理。
      const rows = await processRows(ctx);
      checkIndependent(ctx, rows, { ...target, ...job });
      must(job.pid === undefined || rows.get(job.pid)?.command === args.slice(4).join(' '), JOB_ERROR);
      if (beforeStop) await checkExternalWriters(ctx, rows, job.pid);
    }
    return { ...target, ...job };
  } catch (error) {
    if (error instanceof HostReleaseError) throw error;
    throw new HostReleaseError(TARGET_ERROR);
  }
}

// 中断恢复时旧程序或 plist 可能已被暂存，不能执行旧 CLI。先独立核对停服和文件登记。
export async function assertRecoveryIdle(ctx) {
  validatePaths(ctx);
  ownedDirectory(ctx, ctx.productRoot, { privateMode: true });
  ownedDirectory(ctx, ctx.root, { privateMode: true });
  must(!(await launchJob(ctx, true)).loaded, STOP_ERROR);
  await confirmNoWriters(ctx, { kind: 'managed' });
  stoppedFiles(ctx);
  inactiveState(readState(ctx));
}

function stoppedFiles(ctx) {
  must(!stat(join(ctx.root, 'air.sock')), STOP_ERROR);
  const lock = ownedFile(ctx, join(ctx.root, 'lock.db'), '既有 Host 登记锁缺失或无效', { privateMode: true });
  // 离线 status 会尝试打开既有锁；不允许借核对创建锁或触发 SQLite 日志恢复。
  must(!readdirSync(ctx.root).some(name => /^lock\.db-(?:journal|wal|shm)$/u.test(name) ||
    /^\.(?:state|identity)\.json\..+\.tmp$/u.test(name)), '存在残留登记写入文件，无法确认停稳');
  return lock;
}

function readState(ctx) {
  const path = join(ctx.root, 'state.json');
  return readChecked(path, ownedFile(ctx, path, STATE_ERROR, { privateMode: true }), MAX_STATE, STATE_ERROR);
}

function inactiveState(bytes) {
  const state = JSON.parse(bytes);
  must(state?.format === 1 && typeof state.deviceId === 'string' && state.deviceId.length > 0 &&
    Number.isSafeInteger(state.aclRevision) && state.aclRevision >= 0 &&
    [state.slots, state.owners, state.projects, state.operations].every(Array.isArray), STATE_ERROR);
  must(state.slots.every(slot => INACTIVE.has(slot?.state) && slot.workerGroup === undefined &&
    slot.runtime_instance_id === undefined && slot.workspaceLease === undefined),
  '存在未知或残留的 Worker、进程组或工作树租约，无法确认停稳');
  return state;
}

async function checkOfflineState(ctx, prior) {
  const lock = stoppedFiles(ctx);
  const bytes = readState(ctx);
  const state = inactiveState(bytes);
  // 中断的请求仍可留在幂等台账；只拒绝实际或无法排除的写入者，不要求所有请求已结算。
  let status;
  try {
    status = JSON.parse(await ctx.run(prior.node, ['--no-warnings', prior.entry, 'status',
      '--data-dir', ctx.root, '--agent-dir', ctx.agent]));
  } catch { throw new HostReleaseError(STATE_ERROR); }
  must(status?.host_running === false && status.relay_online === false && status.acl_revision === state.aclRevision &&
    status.registered_slots === state.slots.length && status.active_workers === 0 && status.unknown_slots === 0, STATE_ERROR);
  return { bytes, lock };
}

// 旧入口、程序、plist 仍在原位时调用；离线 status 必须由该安装自己的 CLI 执行。
export async function assertStopped(ctx, prior) {
  try {
    const latest = await inspectTarget(ctx);
    must(latest.loaded !== true, STOP_ERROR);
    must(latest.kind === prior.kind && (prior.kind === 'new' || (latest.node === prior.node && latest.entry === prior.entry &&
      latest.command === prior.command && isDeepStrictEqual(latest.manifest, prior.manifest))), CHANGE_ERROR);
    await confirmNoWriters(ctx, prior);
    if (prior.kind !== 'new') {
      const { bytes, lock } = await checkOfflineState(ctx, prior);
      await confirmNoWriters(ctx, prior);
      must(readState(ctx) === bytes && sameFile(lock, stoppedFiles(ctx)), CHANGE_ERROR);
    }
    must(!(await launchJob(ctx)).loaded && !stat(ctx.serviceLock), STOP_ERROR);
    if (prior.kind === 'new') must(!stat(ctx.productRoot) && !stat(ctx.plist), CHANGE_ERROR);
  } catch (error) {
    if (error instanceof HostReleaseError) throw error;
    throw new HostReleaseError(STOP_ERROR);
  }
}
