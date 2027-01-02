import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, createReadStream, fchmodSync, fstatSync, lstatSync, openSync, readSync,
  realpathSync, writeSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';

const exec = promisify(execFile);
const LABEL = 'com.pi-air.host';
const PACKAGE = '@yefengr/pi-air';
const ENTRY = 'dist/packed/cli/main.js';
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const RC_VERSION = /^1\.0\.0-rc\.([1-9]\d*)$/;
const RC_RELAY = 'wss://air-relay.yefengr.cn';
const INACTIVE = new Set(['stopped', 'failed', 'crashed']);
const WAIT_POLLS = 60;
const EXPECT_IDLE = '自动切换只接受零在线 Worker；请暂停新操作，等待回收，或在独立终端确认空闲后正常执行 pi-air service stop';
const LEGACY_WORKER_ENV = 'worker-env.json';
const LEGACY_WORKER_ENV_MARKER = '.worker-env-notified';
const LEGACY_WORKER_ENV_LIMIT = 16 * 1024;
const LEGACY_PATH_SUFFIX = `:${SYSTEM_PATH}:/opt/homebrew/bin:/usr/local/bin`;
const LEGACY_WORKER_ENV_NOTICE = 'Pi Air 已保留 worker-env.json，但不再用它配置 Worker。请核对登录 Shell 导出的 PATH。'
  + '依赖私有 CA 的模型连接可能失效：登录 Shell 的 NODE_EXTRA_CA_CERTS 可供后续 Node 子进程使用，'
  + '但不会改变已启动 Worker 的 TLS 信任。请核对模型连接和证书信任设置，不要关闭证书校验。';
const CONFIG_FILES = ['identity.json', LEGACY_WORKER_ENV, 'settings.json'];
const PACKAGE_MANIFEST_LIMIT = 1024 * 1024;
const STATE_LIMIT = 4 * 1024 * 1024;
const DATA_FORMATS = new Set([1, 2]);
const FORMAT_EVIDENCE = 'Host 包、状态回执或磁盘登记的数据格式证据不符';
// 与 Host Store 启动/迁移门禁识别同一类残件，不把原件备份当作登记。
export const FORMAT_RESIDUE = /^(?:lock\.db-|\.?format-|\.?state\..*migration)|\.tmp$/iu;
// 仅备份已知的 Air 用户配置与凭据；会话独立备份，不复制扩展安装目录或工作树。
const AGENT_CONFIG_FILES = ['settings.json', 'auth.json', 'models.json', 'models-store.json', 'provider-manager.json',
  'trust.json', 'mcp.json', 'mcp-auth.json'];
const HOST_ENV_KEYS = ['PI_SESSION_ID', 'PI_SESSION_FILE', 'PI_CODING_AGENT_DIR',
  'PI_AIR_DATA_ROOT', 'PI_AIR_ATTACHMENT_ROOT', 'PI_AIR_HOME', 'PI_AIR_AGENT_DIR'];

export class HostReleaseError extends Error {}
function requireHost(value, message) {
  if (!value) throw new HostReleaseError(message);
}

function runtimeDefaults() {
  return {
    platform: process.platform, uid: process.getuid?.(), env: process.env, pid: process.pid,
    noticeTTY: process.stdout.isTTY && process.stderr.isTTY,
    home: () => userInfo().homedir,
    sleep: delay,
    exists(pid) {
      try { process.kill(pid, 0); return true; }
      catch (error) { return error.code !== 'ESRCH'; }
    },
    async run(file, args, options) {
      const { stdout } = await exec(file, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
      return stdout;
    },
  };
}

async function stat(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function hash(path) {
  const digest = createHash('sha256');
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  for await (const chunk of createReadStream(path, { flags })) digest.update(chunk);
  return digest.digest('hex');
}

async function defaultDirectory(path) {
  const st = await stat(path);
  if (!st) return defaultDirectory(dirname(path));
  requireHost(st.isDirectory() && await realpath(path) === path, '数据不在默认规范目录');
}

export function hasManagedEnvironment(env) {
  // 旧 Deck 会话同样不得绕过独立终端约束；这里不使用旧变量解析目录。
  return HOST_ENV_KEYS.some(key => key in env) || Object.keys(env).some(key => key.startsWith('PI_DECK_'));
}

// 历史维护只在本机运行，不要求具备部署配置。发布入口仍须显式传入预期 Relay。
const INSTALLED_RELAY = Symbol('installed relay');
export function historyContext(runtime = runtimeDefaults()) {
  return context(INSTALLED_RELAY, runtime);
}

// 与随工具打包的真实 Host 版本核对，不从 PATH、当前目录或命令行接收版本。
export async function historyFormatContext(tool, runtime = runtimeDefaults()) {
  requireHost(typeof tool.version === 'string' && VERSION.test(tool.version) && tool.piAirDataFormat === 2,
    '格式维护只接受对应正式 Host 版本的工具，内部 RC 不适用');
  const ctx = await context(INSTALLED_RELAY, runtime, false, true);
  const manifest = await packageEvidence(ctx, ctx.pkg, ctx.version);
  requireHost(ctx.version === tool.version && manifest.format === tool.piAirDataFormat,
    '格式维护工具与已安装的正式 Host 版本或数据格式不符');
  const entry = join(ctx.pkg, ENTRY);
  const info = await stat(entry);
  requireHost(info?.isFile() && info.uid === runtime.uid && info.nlink === 1 && (info.mode & 0o7022) === 0,
    '已安装正式 Host 的入口归属或权限不符');
  const digest = await hash(entry);
  requireHost(isDeepStrictEqual(fileStamp(await lstat(entry)), fileStamp(info)), '核对期间正式 Host 入口已经变化');
  return { ...ctx, installationProof: [ctx.pkg, ctx.node, manifest.digest, digest] };
}

function rcNumber(version) {
  const number = typeof version === 'string' && Number(RC_VERSION.exec(version)?.[1]);
  return Number.isSafeInteger(number) ? number : 0;
}

async function context(relay, runtime, rc = false, strictFormat = false) {
  requireHost(runtime.platform === 'darwin' && runtime.uid > 0 && !hasManagedEnvironment(runtime.env),
    '仅支持 Mac 独立终端中的默认用户 LaunchAgent');
  const home = runtime.home();
  requireHost(runtime.env.HOME === home && await realpath(home) === home, '不是默认账户主目录');
  // 与正式 LaunchAgent 一致；维护工具不接受临时或自定义目录。
  const productRoot = join(home, '.pi-air');
  const root = join(productRoot, 'host');
  const agent = join(productRoot, 'agent');
  const sessions = join(agent, 'sessions');
  const plist = join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
  const run = (file, args, { timeout = 8_000, cwd = home, path = SYSTEM_PATH } = {}) =>
    runtime.run(file, args, { cwd, timeout, env: { HOME: home, PATH: path, LC_ALL: 'C' } });
  requireHost((await stat(plist))?.isFile() && await realpath(plist) === plist, '没有合法的默认 LaunchAgent');
  const args = JSON.parse(await run('/usr/bin/plutil', ['-extract', 'ProgramArguments', 'json', '-o', '-', plist]));
  if (relay === INSTALLED_RELAY) relay = args?.[13];
  const url = typeof relay === 'string' ? URL.parse(relay) : null;
  requireHost(url?.protocol === 'wss:' && url.pathname === '/' && !url.username &&
    !url.password && !/[?#]/.test(relay), '生产 Relay 必须是无凭据的根路径 WSS URL');
  const node = args?.[4];
  const nvm = join(home, '.nvm', 'versions', 'node');
  requireHost(typeof node === 'string' && /^v\d+\.\d+\.\d+\/bin\/node$/.test(relative(nvm, node)), '只支持 nvm/npm 全局 Host');
  const bin = dirname(node);
  const prefix = dirname(bin);
  const pkg = join(prefix, 'lib', 'node_modules', PACKAGE);
  const npm = join(bin, 'npm');
  const entry = join(pkg, ENTRY);
  requireHost(JSON.stringify(args) === JSON.stringify(['/usr/bin/env', '-i', `HOME=${home}`, `PATH=${SYSTEM_PATH}`,
    node, '--no-warnings', entry, 'run', '--data-dir', root, '--agent-dir', agent, '--relay', url.href]),
  '已有 LaunchAgent 路径或 Relay 与生产目标不符');
  const product = await stat(productRoot);
  requireHost(product?.isDirectory() && product.uid === runtime.uid && (product.mode & 0o7777) === 0o700,
    'Air 产品根目录属主或权限无效');
  await defaultDirectory(root);
  await defaultDirectory(sessions);
  await defaultDirectory(join(productRoot, 'worktrees'));
  // 跟随已有 LaunchAgent，而不是使用 pnpm 或工作区插入 PATH 的 Node/npm/CLI。
  requireHost(await realpath(node) === node && await realpath(pkg) === pkg && await realpath(entry) === entry &&
    await realpath(join(bin, 'pi-air')) === entry && await realpath(npm) === join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js') &&
    (await lstat(home)).dev === (await lstat(dirname(pkg))).dev, '已有 npm 全局安装无法安全换包');
  const manifestPath = join(pkg, 'package.json');
  if (rc) requireHost((await stat(manifestPath))?.isFile() && (await stat(entry))?.isFile(), '现有 RC 包清单或入口无效');
  const manifest = strictFormat ? await packageEvidence({ runtime }, pkg) : JSON.parse(await readFile(manifestPath, 'utf8'));
  requireHost((strictFormat || manifest.name === PACKAGE) && typeof manifest.version === 'string' &&
    (rc ? rcNumber(manifest.version) : VERSION.test(manifest.version)),
    rc ? '现有安装不是同线 RC Host 包' : '现有安装不是正式 Host 包');
  const installation = rc && await Promise.all([node, npm, join(bin, 'pi-air'), pkg, manifestPath, entry].map(async (path) => {
    const { dev, ino, mode, ctimeMs } = await lstat(path);
    return [dev, ino, mode, ctimeMs];
  }));
  // service stop 包含 70 秒正常停机、bootout 观测和 CLI/launchctl 回包余量。
  const cli = async (dir, ...args) => JSON.parse(await run(node, ['--no-warnings', join(dir, ENTRY), ...args], {
    timeout: args[0] === 'service' && args[1] === 'stop' ? 90_000 : 30_000,
  }));
  return { runtime, home, root, agent, sessions, plist, node, bin, npm, pkg, run, cli, relay: url.href, version: manifest.version,
    ...(rc ? { installation } : {}) };
}

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fff_ffff;
}

export async function noOtherWriter(ctx, hostPid) {
  return scanWriters(ctx, hostPid);
}

export async function noOtherRcWriter(ctx) {
  return scanWriters(ctx, undefined, true);
}

async function scanWriters(ctx, hostPid, rc = false) {
  const rows = (await ctx.run('/bin/ps', ['-axww', '-o', 'pid=,ppid=,command='])).trim().split('\n').map((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    requireHost(row, '无法核对本机进程归属');
    return { pid: Number(row[1]), parent: Number(row[2]), command: row[3] };
  });
  const parents = new Map(rows.map(({ pid, parent }) => [pid, parent]));
  const ancestry = new Set();
  for (let pid = ctx.runtime.pid; pid > 1; pid = parents.get(pid)) {
    requireHost(pid !== hostPid && parents.has(pid) && !ancestry.has(pid), '无法确认独立终端，禁止停止上级服务');
    ancestry.add(pid);
  }
  if (hostPid) requireHost(rows.some((row) => row.pid === hostPid &&
    row.command.startsWith(`${ctx.node} --no-warnings ${join(ctx.pkg, ENTRY)} run `)), '运行中的 Host 进程不是预期全局安装');
  for (const row of rows) {
    // 解压目录可能叫 pi-air 2；只在 RC 安装事务中排除安装器自身，不排除其祖先。
    if (row.pid === hostPid || (rc && row.pid === ctx.runtime.pid)) continue;
    requireHost(!(hostPid && row.parent === hostPid) &&
      !/(?:^|\s)(?:\S*\/)?(?:pi|pi-air|pi-deck)(?=\s|$)|\/(?:pi-air|pi-deck|pi-coding-agent)\/dist\//.test(row.command),
    '发现其他 Pi、Air、旧 Deck 或 Host 子进程，无法排除并发写入');
  }
  return rows.map(row => row.command);
}

export async function noUploads(ctx) {
  const attachments = join(ctx.root, 'attachments');
  const path = join(attachments, '.reservations');
  const base = await stat(attachments);
  const reservations = await stat(path);
  requireHost((!base || base.isDirectory()) && (!reservations || (reservations.isDirectory() && !(await readdir(path)).length)),
    '附件仍在传输或无法核对附件状态');
}

// 两种安装包都只包含固定文件，脚本提示留在共同的入口依赖中；与 Host 侧判定保持一致。
function privateLegacyFile(info, uid) {
  return info?.isFile() && info.uid === uid && info.nlink === 1 && (info.mode & 0o7777) === 0o600;
}

function readLegacyWorkerEnvironment(path, uid) {
  const listed = lstatSync(path, { throwIfNoEntry: false });
  if (!privateLegacyFile(listed, uid) || listed.size > LEGACY_WORKER_ENV_LIMIT) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!privateLegacyFile(info, uid) || info.dev !== listed.dev || info.ino !== listed.ino || info.size > LEGACY_WORKER_ENV_LIMIT) return;
    const bytes = Buffer.allocUnsafe(LEGACY_WORKER_ENV_LIMIT + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) return bytes.toString('utf8', 0, length);
      length += count;
    }
  } finally { closeSync(fd); }
}

function originalNvmNode(bin, home, uid) {
  const nvm = join(home, '.nvm');
  const version = /^v24\.(\d+)\.\d+\/bin$/u.exec(relative(join(nvm, 'versions/node'), bin));
  if (!version || Number(version[1]) < 20) return false;
  try {
    for (const dir of [nvm, join(nvm, 'versions'), join(nvm, 'versions/node'), dirname(bin), bin]) {
      const info = lstatSync(dir);
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o022) !== 0) return false;
    }
    const node = join(bin, 'node');
    const info = lstatSync(node);
    return info.isFile() && info.uid === uid && info.nlink === 1 && (info.mode & 0o022) === 0 &&
      (info.mode & 0o111) !== 0 && realpathSync.native(node) === node;
  } catch { return false; }
}

function originalWorkerEnvironment(text, root, home, uid) {
  // JSON.parse 会合并重复键；只有确实只含一对字符串的对象才可能是原模板。
  const match = /^[ \t\r\n]*\{[ \t\r\n]*("(?:[^"\\]|\\.)*")[ \t\r\n]*:[ \t\r\n]*("(?:[^"\\]|\\.)*")[ \t\r\n]*\}[ \t\r\n]*$/u.exec(text);
  if (!match || match[0] !== text) return false;
  let path;
  try {
    if (JSON.parse(match[1]) !== 'PATH') return false;
    path = JSON.parse(match[2]);
  } catch { return false; }
  if (path === SYSTEM_PATH) return true;
  if (root !== join(home, '.pi-air/host') || !path.endsWith(LEGACY_PATH_SUFFIX)) return false;
  const bin = path.slice(0, -LEGACY_PATH_SUFFIX.length);
  return bin === join(dirname(root), 'app/runtime/bin') || originalNvmNode(bin, home, uid);
}

function writeLegacyNotice(text) {
  const bytes = Buffer.from(`${text}\n`);
  if (writeSync(process.stderr.fd, bytes) !== bytes.length) throw new Error('未确认提示已写入');
}

export function warnLegacyWorkerEnvironment(root, home, emit = writeLegacyNotice) {
  try {
    const uid = process.getuid?.();
    const dir = lstatSync(root);
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o7777) !== 0o700 || realpathSync.native(root) !== root) return;
    const marker = join(root, LEGACY_WORKER_ENV_MARKER);
    const noted = lstatSync(marker, { throwIfNoEntry: false });
    if (privateLegacyFile(noted, uid) && noted.size === 0) return;
    const text = readLegacyWorkerEnvironment(join(root, LEGACY_WORKER_ENV), uid);
    if (text === undefined || originalWorkerEnvironment(text, root, home, uid)) return;
    emit(LEGACY_WORKER_ENV_NOTICE);
    const fd = openSync(marker, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
  } catch { /* 本机提示和去重均不得影响已核验的安装结果。 */ }
}

async function config({ root, plist }) {
  const hashes = await Promise.all(CONFIG_FILES.map(async (file) => {
    const path = join(root, file);
    const st = await stat(path);
    if (!st && file !== 'identity.json') return null;
    requireHost(st?.isFile(), '身份或现有配置缺失');
    return hash(path);
  }));
  // 归属由 CLI 严格核验；退出期限随 service install 更新，其余 plist 字节仍须保持。
  const plistText = (await readFile(plist, 'utf8')).replace(
    /(<key>ExitTimeOut<\/key>\s*<integer>)\d+(<\/integer>)/, '$1$2',
  );
  const plistHash = createHash('sha256').update(plistText).digest('hex');
  return JSON.stringify([plistHash, ...hashes]);
}

async function readAgentHashes(agent, uid) {
  await defaultDirectory(agent);
  return Object.fromEntries(await Promise.all(AGENT_CONFIG_FILES.map(async (file) => {
    const path = join(agent, file);
    const st = await stat(path);
    if (!st) return [file, null];
    requireHost(st.isFile() && st.uid === uid && st.nlink === 1, 'Air 用户配置不是属主独占的普通文件');
    return [file, await hash(path)];
  })));
}

function fileStamp(info) {
  return [info.dev, info.ino, info.mode, info.uid, info.nlink, info.size, info.ctimeMs, info.mtimeMs];
}

async function checkedText(path, uid, limit, message, privateMode = false) {
  const valid = info => info?.isFile() && info.uid === uid && info.nlink === 1 && info.size <= limit &&
    (privateMode ? (info.mode & 0o7777) === 0o600 : (info.mode & 0o7022) === 0);
  const listed = await stat(path);
  requireHost(valid(listed) && await realpath(path) === path, message);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    requireHost(isDeepStrictEqual(fileStamp(opened), fileStamp(listed)), message);
    const bytes = Buffer.alloc(opened.size);
    for (let at = 0; at < bytes.length;) {
      const count = readSync(fd, bytes, at, bytes.length - at, null);
      requireHost(count > 0, message);
      at += count;
    }
    requireHost(isDeepStrictEqual(fileStamp(fstatSync(fd)), fileStamp(opened)), message);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally { closeSync(fd); }
}

function formatField(text, json, key, message) {
  // JSON.parse 会覆盖重复字段。只核对顶层声明，包括 JSON 转义书写的同名字段。
  let depth = 0;
  let count = 0;
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/gsu)) {
    const value = token[0];
    if (value === '{' || value === '[') depth++;
    else if (value === '}' || value === ']') depth--;
    else if (depth === 1 && JSON.parse(value) === key && /^[ \t\r\n]*:/u.test(text.slice(token.index + value.length))) count++;
  }
  requireHost(count <= 1 && (count === 0 || DATA_FORMATS.has(json[key])), message);
  return json[key];
}

async function packageEvidence(ctx, pkg, version, label = '现有') {
  const text = await checkedText(join(pkg, 'package.json'), ctx.runtime.uid, PACKAGE_MANIFEST_LIMIT,
    `${label} Host 包清单的归属或路径不符`);
  const manifest = JSON.parse(text);
  requireHost(manifest?.name === PACKAGE && (version === undefined || (manifest.version === version &&
    manifest.bin?.['pi-air'] === `./${ENTRY}`)), `${label}包名称、版本或入口不符`);
  return { version: manifest.version, format: formatField(text, manifest, 'piAirDataFormat', FORMAT_EVIDENCE),
    digest: createHash('sha256').update(text).digest('hex') };
}

function assertFormat(status, actual, installed) {
  requireHost(DATA_FORMATS.has(actual) && (installed === undefined ? actual === 1 : installed === actual) &&
    (status.state_format === undefined ? actual === 1 : status.state_format === actual), FORMAT_EVIDENCE);
}

async function readState(ctx) {
  const path = join(ctx.root, 'state.json');
  const bytes = await checkedText(path, ctx.runtime.uid, STATE_LIMIT, '无法核对既有登记文件', true);
  const state = JSON.parse(bytes);
  requireHost(state && DATA_FORMATS.has(formatField(bytes, state, 'format', FORMAT_EVIDENCE)), FORMAT_EVIDENCE);
  requireHost(typeof state.deviceId === 'string' && Number.isSafeInteger(state.aclRevision) && Array.isArray(state.owners) &&
    Array.isArray(state.projects) && Array.isArray(state.slots) && Array.isArray(state.operations), '无法核对既有身份与授权');
  const acl = JSON.stringify([state.deviceId, state.aclRevision, state.owners, state.projects, state.operations]);
  return { bytes, state, acl };
}

export function requireSettled(state) {
  requireHost(state.slots.every((slot) => !slot.workspaceLease) && state.operations.every((op) =>
    ['started', 'failed'].includes(op.status) ||
    (['create_worktree', 'remove_worktree'].includes(op.operation) && ('result' in op || 'error' in op))), '有未结算的请求或工作树迁移');
}

export async function backupAnchor(ctx) {
  await defaultDirectory(ctx.root);
  return {
    config: await config(ctx), plistHash: await hash(ctx.plist), agentHashes: await readAgentHashes(ctx.agent, ctx.runtime.uid),
  };
}

async function inspect(ctx, packageDir = ctx.pkg, stoppedPid, rc = false) {
  const job = await ctx.cli(packageDir, 'service', 'status');
  requireHost(job.installed === true && typeof job.loaded === 'boolean' && (job.loaded ? validPid(job.pid) : job.pid === undefined),
    '无法确认自有 LaunchAgent 状态');
  if (!job.loaded) {
    requireHost((!stoppedPid || !ctx.runtime.exists(stoppedPid)) && !await stat(join(ctx.root, 'air.sock')),
      '未确认旧 Host 进程和控制 socket 已退出');
    // 离线 status 会尝试锁住 Store；避免在只读预检时创建缺失的 lock.db。
    requireHost((await stat(join(ctx.root, 'lock.db')))?.isFile(), '既有 Host 登记锁缺失或无效');
  }
  requireHost(!(await readdir(ctx.root)).some(name => FORMAT_RESIDUE.test(name)), '存在残留登记写入文件，无法确认数据格式');
  const installed = await packageEvidence(ctx, packageDir);
  const current = await readState(ctx);
  const status = await ctx.cli(packageDir, 'status');
  assertFormat(status, current.state.format, installed.format);
  requireHost(status.host_running === job.loaded && status.acl_revision === current.state.aclRevision &&
    status.registered_slots === current.state.slots.length, 'Host 登记或服务状态已变化');
  requireHost(status.unknown_slots === 0 && current.state.slots.every((slot) => slot.state !== 'unknown'),
    '存在未知写入者；请人工核实，不处理 unknown 槽位');
  requireHost(status.active_workers === 0 && current.state.slots.every((slot) =>
    INACTIVE.has(slot.state) && !slot.workerGroup && !slot.runtime_instance_id), EXPECT_IDLE);
  requireSettled(current.state);
  await scanWriters(ctx, job.pid, rc);
  await noUploads(ctx);
  requireHost((await readState(ctx)).bytes === current.bytes, '检查期间 Host 登记已变化');
  return { ...current, job, installed, ...await backupAnchor(ctx) };
}

// 正式调用不传适配器；测试隔离账户、进程表和全部外部命令。
export async function checkHost(relay, runtime = runtimeDefaults()) {
  try {
    const { job } = await inspect(await context(relay, runtime, false, true));
    return { loaded: job.loaded };
  } catch (error) {
    if (error instanceof HostReleaseError) throw error;
    throw new HostReleaseError('无法只读核对默认 Host 安装和状态；未停机');
  }
}

async function prepare(ctx, folder, archive, version) {
  const stage = join(folder, 'stage');
  const modules = join(stage, 'lib', 'node_modules');
  const candidate = join(modules, PACKAGE);
  try {
    await ctx.run(ctx.node, [ctx.npm, 'install', '--global', '--prefix', stage, '--offline', '--ignore-scripts',
      '--no-audit', '--no-fund', '--no-update-notifier', '--logs-max=0', '--userconfig=/dev/null', `--globalconfig=${join(folder, 'global.npmrc')}`, archive],
    { cwd: folder, path: `${ctx.bin}:${SYSTEM_PATH}`, timeout: 75_000 });
  } catch {
    throw new HostReleaseError('npm 离线准备失败，请核对候选包与本机 npm 依赖缓存');
  }
  const manifest = await packageEvidence(ctx, candidate, version, '候选正式');
  // npm 全局安装只应把直接包放在顶层，其依赖随包一起移动。
  requireHost((await readdir(modules)).join(',') === '@yefengr' && (await readdir(dirname(candidate))).join(',') === 'pi-air' &&
    await realpath(join(stage, 'bin', 'pi-air')) === join(candidate, ENTRY), '候选包不能独立移入正式安装');
  await ctx.run(ctx.node, ['--no-warnings', join(candidate, ENTRY), '--help']);
  requireHost((await packageEvidence(ctx, candidate, version, '候选正式')).digest === manifest.digest, '候选 Host 包清单已变化');
  return { stage, candidate, manifest };
}

async function rcCandidateDigest(ctx, folder, prepared, version) {
  const stage = join(folder, 'stage');
  const modules = join(stage, 'lib', 'node_modules');
  const candidate = join(modules, PACKAGE);
  const folderStat = await stat(folder);
  const uid = ctx.runtime.uid;
  requireHost(prepared?.stage === stage && prepared.candidate === candidate && folderStat?.isDirectory() &&
    folderStat.uid === uid && (folderStat.mode & 0o7777) === 0o700 && await realpath(folder) === folder &&
    folderStat.dev === (await lstat(dirname(ctx.pkg))).dev, 'RC 准备目录或候选位置不符');

  const digest = createHash('sha256');
  digest.update(JSON.stringify([folderStat.dev, folderStat.ino]));
  async function visit(path) {
    const entry = await lstat(path);
    requireHost(entry.uid === uid && entry.dev === folderStat.dev, 'RC 候选文件的属主或卷不符');
    const key = relative(stage, path);
    if (entry.isDirectory()) {
      requireHost(await realpath(path) === path, 'RC 候选目录不是规范路径');
      digest.update(JSON.stringify([key, entry.mode]));
      for (const name of (await readdir(path)).sort()) await visit(join(path, name));
    } else if (entry.isSymbolicLink()) {
      digest.update(JSON.stringify([key, entry.mode, await readlink(path)]));
    } else {
      requireHost(entry.isFile(), 'RC 候选包含非普通文件');
      digest.update(JSON.stringify([key, entry.mode, await hash(path)]));
    }
  }
  // 先核对阶段树，确保下面读取的固定路径不会经过任何目录链接。
  for (const dir of [stage, dirname(modules), modules, dirname(candidate), candidate, dirname(join(candidate, ENTRY)), join(stage, 'bin')]) {
    await defaultDirectory(dir);
  }
  const manifestPath = join(candidate, 'package.json');
  const bin = join(stage, 'bin', 'pi-air');
  requireHost((await stat(manifestPath))?.isFile() && (await stat(join(candidate, ENTRY)))?.isFile() &&
    (await stat(bin))?.isSymbolicLink() && resolve(dirname(bin), await readlink(bin)) === join(candidate, ENTRY) &&
    (await readdir(modules)).join(',') === '@yefengr' && (await readdir(dirname(candidate))).join(',') === 'pi-air',
  'RC 候选不能独立移入全局安装');
  const manifest = await packageEvidence(ctx, candidate, version, '候选 RC ');
  await visit(stage);
  requireHost((await packageEvidence(ctx, candidate, version, '候选 RC ')).digest === manifest.digest, 'RC 候选内容已变化');
  return { digest: digest.digest('hex'), manifest };
}

export async function backup(ctx, folder, anchor) {
  const st = await stat(folder);
  requireHost(st?.isDirectory() && st.uid === ctx.runtime.uid && (st.mode & 0o7777) === 0o700, '离线备份目录不专用');
  const copy = { root: join(folder, 'host'), plist: join(folder, basename(ctx.plist)), agent: join(folder, 'agent') };
  await defaultDirectory(ctx.sessions);
  const copies = [[ctx.root, copy.root], [ctx.plist, copy.plist]];
  if (await stat(ctx.sessions)) copies.push([ctx.sessions, join(folder, 'sessions')]);
  await mkdir(copy.agent, { mode: 0o700 });
  for (const file of AGENT_CONFIG_FILES) {
    if (anchor.agentHashes[file] !== null) copies.push([join(ctx.agent, file), join(copy.agent, file)]);
  }
  for (const [from, to] of copies) await ctx.run('/bin/cp', ['-cpPR', from, to], { timeout: 60_000 });
  await defaultDirectory(copy.root);
  requireHost(await config(copy) === anchor.config && await hash(copy.plist) === anchor.plistHash &&
    await readFile(join(copy.root, 'state.json'), 'utf8') === anchor.bytes &&
    isDeepStrictEqual(await readAgentHashes(copy.agent, ctx.runtime.uid), anchor.agentHashes),
    '离线备份的身份、授权或配置核验失败');
}

function slotIdentity(slot) {
  return JSON.stringify([slot.slot_id, slot.session_id, slot.project_id, slot.sessionPath, slot.fileIdentity, slot.lastOwnerId, slot.pinnedAt]);
}

async function start(ctx, anchor) {
  await ctx.cli(ctx.pkg, 'service', 'start');
  for (let poll = 0; poll < WAIT_POLLS; poll++) {
    const job = await ctx.cli(ctx.pkg, 'service', 'status');
    if (job.installed && job.loaded && validPid(job.pid) && job.pid !== anchor.job.pid && await stat(join(ctx.root, 'air.sock'))) {
      const status = await ctx.cli(ctx.pkg, 'status');
      const { state, acl } = await readState(ctx);
      assertFormat(status, state.format, (await packageEvidence(ctx, ctx.pkg)).format);
      requireHost(state.format === anchor.state.format, FORMAT_EVIDENCE);
      requireHost(acl === anchor.acl && await config(ctx) === anchor.config, '启动后原身份、授权或启动配置未保持');
      requireHost(state.slots.length === anchor.state.slots.length && state.slots.every((slot, index) => {
        const old = anchor.state.slots[index];
        return slotIdentity(slot) === slotIdentity(old) && (!old.stopRequested || (slot.stopRequested && slot.state === old.state));
      }), '启动后原会话或显式停止状态未保持');
      requireHost(status.unknown_slots === 0 && state.slots.every((slot) => slot.state !== 'unknown'), '启动后有未知写入者');
      if (status.host_running === true && status.relay_online === true) return;
    }
    await ctx.runtime.sleep(1_000);
  }
  throw new HostReleaseError('未确认 Host 服务及生产 Relay 恢复');
}

async function restorePackage(ctx, folder, saved, swapped, expectedPlistHash) {
  const savedPlist = join(folder, basename(ctx.plist));
  if (expectedPlistHash) requireHost(await hash(savedPlist) === expectedPlistHash, '原 LaunchAgent 备份已变化');
  if (swapped) await rename(ctx.pkg, join(folder, 'failed-package'));
  await rename(saved, ctx.pkg);
  // 旧 CLI 严格认领旧格式，只还原已核验的服务配置，不写回会话数据。
  await copyFile(savedPlist, ctx.plist);
}

export async function switchHost({ archive, version, relay, activate }, runtime = runtimeDefaults()) {
  return switchInstalledHost({ archive, version, relay, activate }, runtime);
}

export async function switchRcHost({ archive, version, relay, node, currentVersion, prepare: prepareOnline, confirmOfflineWindow },
  runtime = runtimeDefaults()) {
  requireHost(relay === RC_RELAY && typeof node === 'string' && isAbsolute(node) && rcNumber(currentVersion) > 0 &&
    rcNumber(version) > rcNumber(currentVersion) && typeof prepareOnline === 'function' && typeof confirmOfflineWindow === 'function',
  '仅允许固定 Relay 上合法同线 RC 升级；Node、版本或维护窗口参数无效');
  return switchInstalledHost({ archive, version, relay, rc: { node, currentVersion, prepareOnline, confirmOfflineWindow } }, runtime);
}

async function switchInstalledHost({ archive, version, relay, activate, rc }, runtime) {
  let ctx, anchor, folder, saved, manifest;
  let phase = '检查现有 Host';
  let teardown = false, offline = false, moved = false, swapped = false, activating = false, starting = false;
  let backingUp = false, backedUp = false;
  const rcMode = Boolean(rc);
  async function confirmOffline(pkg = ctx.pkg, exactPlist = false) {
    const current = await inspect(ctx, pkg, anchor.job.pid, rcMode);
    const expected = swapped && pkg === ctx.pkg ? manifest : anchor.installed;
    requireHost(current.installed.digest === expected.digest, 'Host 包清单已变化');
    requireHost(!current.job.loaded && current.bytes === anchor.bytes && current.config === anchor.config &&
      (!exactPlist || current.plistHash === anchor.plistHash) &&
      isDeepStrictEqual(current.agentHashes, anchor.agentHashes), '未确认完整停机，或身份、授权、配置和状态发生变化');
  }
  async function latestInstallation() {
    const latest = await context(relay, runtime, rcMode, true);
    requireHost(latest.pkg === ctx.pkg && latest.version === ctx.version &&
      (!rc || (latest.node === rc.node && isDeepStrictEqual(latest.installation, ctx.installation))),
      rc ? '现有 RC 安装或 Node 已变化' : '准备期间正式安装发生变化');
    return latest;
  }
  async function recover() {
    try {
      await confirmOffline(swapped || !moved ? ctx.pkg : saved);
      if (moved) {
        await restorePackage(ctx, folder, saved, swapped, rc ? anchor.plistHash : undefined);
        swapped = false;
        await confirmOffline();
      }
      // RC 维护窗口中不论远端是否切换过都不允许重启旧版。
      if (!rc && anchor.job.loaded) await start(ctx, anchor);
      return true;
    } catch { return false; }
  }
  try {
    ctx = await context(relay, runtime, rcMode, true);
    if (rc) requireHost(rc.node === ctx.node && rc.currentVersion === ctx.version, '检测到的 RC 版本或 Node 与现有安装不符');
    anchor = await inspect(ctx, ctx.pkg, undefined, rcMode);
    requireHost(typeof archive === 'string' && isAbsolute(archive) && archive.endsWith('.tgz') && (await stat(archive))?.isFile() &&
      (rcMode || (typeof version === 'string' && VERSION.test(version) && version !== ctx.version && typeof activate === 'function')),
    'Host 候选包或版本无效');
    phase = '准备候选 Host';
    folder = await mkdtemp(join(ctx.home, '.pi-air-release-'));
    saved = join(folder, 'package');
    const prepared = rc ? await rc.prepareOnline(folder) : await prepare(ctx, folder, archive, version);
    const proof = rc ? await rcCandidateDigest(ctx, folder, prepared, version) : prepared;
    manifest = proof.manifest;
    const { stage, candidate } = prepared;
    async function recheckRcOffline() {
      const latest = await rcCandidateDigest(ctx, folder, { stage, candidate }, version);
      requireHost(latest.digest === proof.digest && latest.manifest.digest === manifest.digest, 'RC 候选内容已变化');
      await latestInstallation();
      await confirmOffline(ctx.pkg, true);
    }

    phase = '切换前复查';
    // 预备依赖可能耗时；重新确认同一全局安装、状态与 LaunchAgent 后才能停机。
    const current = await inspect(await latestInstallation(), ctx.pkg, undefined, rcMode);
    requireHost(current.bytes === anchor.bytes && current.config === anchor.config && (!rc || current.plistHash === anchor.plistHash) &&
      isDeepStrictEqual(current.agentHashes, anchor.agentHashes) && current.job.loaded === anchor.job.loaded &&
      current.job.pid === anchor.job.pid && current.installed.digest === anchor.installed.digest, '准备期间服务、配置或登记发生变化，请重新确认空闲');
    requireHost(manifest.format !== undefined, '候选包缺少 piAirDataFormat 声明，无法自动切换');
    requireHost(current.state.format === manifest.format, '候选包和磁盘登记的数据格式不同，自动切换只支持同格式');
    const checkCandidateManifest = async () => requireHost(
      (await packageEvidence(ctx, candidate, version, '候选')).digest === manifest.digest, '候选 Host 包清单已变化');
    await checkCandidateManifest();
    phase = '正常停机';
    teardown = true;
    if (anchor.job.loaded) await ctx.cli(ctx.pkg, 'service', 'stop');
    await confirmOffline(ctx.pkg, rcMode);
    offline = true;

    if (rc) {
      phase = '维护窗口确认';
      requireHost(await rc.confirmOfflineWindow() === true, '未明确确认继续，升级已取消');
      phase = '离线备份前复查';
      await recheckRcOffline();
    }
    phase = '离线备份';
    backingUp = true;
    await backup(ctx, folder, anchor);
    backedUp = true;
    if (rc) {
      phase = '换包前复查';
      await recheckRcOffline();
    } else {
      await confirmOffline();
      await checkCandidateManifest();
    }
    phase = '安装新版';
    await rename(ctx.pkg, saved);
    moved = true;
    await rename(candidate, ctx.pkg);
    swapped = true;
    const doctor = await ctx.cli(ctx.pkg, 'doctor');
    requireHost(['identity_ok', 'node_ok', 'node_path_ok', 'sdk_ok', 'git_ok', 'sh_ok'].every((key) => doctor[key] === true), '新版 Host doctor 未通过');
    requireHost((await ctx.cli(ctx.pkg, 'service', 'install', '--relay', ctx.relay)).installed === true, '新版 LaunchAgent 安装未通过');
    if (rc) offline = false;
    await confirmOffline();
    offline = true;

    if (!rc) {
      phase = '切换生产服务';
      activating = true;
      await activate();
      phase = '启动新版';
      await confirmOffline();
    }
    phase = '启动新版';
    starting = true;
    await start(ctx, anchor);
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    console.log(`Host 已切换到 ${version}，离线备份：~/${basename(folder)}`);
    if (runtime.noticeTTY) warnLegacyWorkerEnvironment(ctx.root, ctx.home, runtime.writeNotice);
  } catch (error) {
    const detail = error instanceof HostReleaseError ? `：${error.message}` : '';
    if (!teardown) {
      if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {});
      throw new HostReleaseError(`${phase}失败${detail}；未停机`);
    }
    if (rc) {
      let retained = '未执行备份';
      if (!backingUp) {
        try { await rm(folder, { recursive: true, force: true }); }
        catch { retained += `；准备目录：~/${basename(folder)}`; }
      } else {
        retained = `${backedUp ? '离线备份' : '未核验的备份目录'}：~/${basename(folder)}；不要覆盖最新状态`;
      }
      const recovered = !starting && offline && moved && await recover();
      const outcome = starting ? '已尝试启动新版，请人工核实，不自动回退' :
        `${recovered ? '已恢复旧包和 LaunchAgent；' : ''}未启动 Host，请人工核实服务状态`;
      throw new HostReleaseError(`${phase}失败${detail}；${outcome}；${retained}`);
    }
    const retained = `备份或准备目录：~/${basename(folder)}；不要覆盖最新状态`;
    if (activating) {
      throw new HostReleaseError(`${phase}失败${detail}；${starting ? '已尝试启动新版' : '未启动 Host'}，远端可能已切换，请人工核实两端版本；${retained}`);
    }
    const recovered = offline && await recover();
    throw new HostReleaseError(`${phase}失败${detail}；未切换远端，${recovered ? (anchor.job.loaded ? '已恢复旧 Host' : '保留旧 Host 停机') : '未确认旧 Host 恢复，请人工核实后操作'}；${retained}`);
  }
}
