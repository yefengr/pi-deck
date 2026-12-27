import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';

const exec = promisify(execFile);
const LABEL = 'com.pi-air.host';
const PACKAGE = '@yefengr/pi-air';
const ENTRY = 'dist/packed/cli/main.js';
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const INACTIVE = new Set(['stopped', 'failed', 'crashed']);
const WAIT_POLLS = 60;
const EXPECT_IDLE = '自动切换只接受零在线 Worker；请暂停新操作，等待回收，或在独立终端确认空闲后正常执行 pi-air service stop';
const CONFIG_FILES = ['identity.json', 'worker-env.json', 'settings.json'];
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

async function context(relay, runtime) {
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
  const manifest = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'));
  requireHost(manifest.name === PACKAGE && VERSION.test(manifest.version), '现有安装不是正式 Host 包');
  // service stop 包含 70 秒正常停机、bootout 观测和 CLI/launchctl 回包余量。
  const cli = async (dir, ...args) => JSON.parse(await run(node, ['--no-warnings', join(dir, ENTRY), ...args], {
    timeout: args[0] === 'service' && args[1] === 'stop' ? 90_000 : 30_000,
  }));
  return { runtime, home, root, agent, sessions, plist, node, bin, npm, pkg, run, cli, relay: url.href, version: manifest.version };
}

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fff_ffff;
}

export async function noOtherWriter(ctx, hostPid) {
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
    if (row.pid === hostPid) continue;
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

async function config({ root, plist }) {
  const hashes = await Promise.all(CONFIG_FILES.map(async (file) => {
    const path = join(root, file);
    const st = await stat(path);
    if (!st && file === 'settings.json') return null;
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

async function readState(ctx) {
  const path = join(ctx.root, 'state.json');
  requireHost((await stat(path))?.isFile(), '无法核对既有登记文件');
  const bytes = await readFile(path, 'utf8');
  const state = JSON.parse(bytes);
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

async function inspect(ctx, packageDir = ctx.pkg, stoppedPid) {
  const job = await ctx.cli(packageDir, 'service', 'status');
  requireHost(job.installed === true && typeof job.loaded === 'boolean' && (job.loaded ? validPid(job.pid) : job.pid === undefined),
    '无法确认自有 LaunchAgent 状态');
  if (!job.loaded) {
    requireHost((!stoppedPid || !ctx.runtime.exists(stoppedPid)) && !await stat(join(ctx.root, 'air.sock')),
      '未确认旧 Host 进程和控制 socket 已退出');
    // 离线 status 会尝试锁住 Store；避免在只读预检时创建缺失的 lock.db。
    requireHost((await stat(join(ctx.root, 'lock.db')))?.isFile(), '既有 Host 登记锁缺失或无效');
  }
  const current = await readState(ctx);
  const status = await ctx.cli(packageDir, 'status');
  requireHost(status.host_running === job.loaded && status.acl_revision === current.state.aclRevision &&
    status.registered_slots === current.state.slots.length, 'Host 登记或服务状态已变化');
  requireHost(status.unknown_slots === 0 && current.state.slots.every((slot) => slot.state !== 'unknown'),
    '存在未知写入者；请人工核实，不处理 unknown 槽位');
  requireHost(status.active_workers === 0 && current.state.slots.every((slot) =>
    INACTIVE.has(slot.state) && !slot.workerGroup && !slot.runtime_instance_id), EXPECT_IDLE);
  requireSettled(current.state);
  await noOtherWriter(ctx, job.pid);
  await noUploads(ctx);
  requireHost((await readState(ctx)).bytes === current.bytes, '检查期间 Host 登记已变化');
  return { ...current, job, ...await backupAnchor(ctx) };
}

// 正式调用不传适配器；测试隔离账户、进程表和全部外部命令。
export async function checkHost(relay, runtime = runtimeDefaults()) {
  try {
    const { job } = await inspect(await context(relay, runtime));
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
  const manifest = JSON.parse(await readFile(join(candidate, 'package.json'), 'utf8'));
  requireHost(manifest.name === PACKAGE && manifest.version === version && manifest.bin?.['pi-air'] === `./${ENTRY}`,
    '候选正式包名称、版本或入口不符');
  // npm 全局安装只应把直接包放在顶层，其依赖随包一起移动。
  requireHost((await readdir(modules)).join(',') === '@yefengr' && (await readdir(dirname(candidate))).join(',') === 'pi-air' &&
    await realpath(join(stage, 'bin', 'pi-air')) === join(candidate, ENTRY), '候选包不能独立移入正式安装');
  await ctx.run(ctx.node, ['--no-warnings', join(candidate, ENTRY), '--help']);
  return { stage, candidate };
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

export async function switchHost({ archive, version, relay, activate }, runtime = runtimeDefaults()) {
  let ctx, anchor, folder, saved;
  let phase = '检查现有 Host';
  let teardown = false, offline = false, moved = false, swapped = false, activating = false, starting = false;
  async function confirmOffline(pkg = ctx.pkg) {
    const current = await inspect(ctx, pkg, anchor.job.pid);
    requireHost(!current.job.loaded && current.bytes === anchor.bytes && current.config === anchor.config &&
      isDeepStrictEqual(current.agentHashes, anchor.agentHashes), '未确认完整停机，或身份、授权、配置和状态发生变化');
  }
  try {
    ctx = await context(relay, runtime);
    anchor = await inspect(ctx);
    requireHost(typeof archive === 'string' && isAbsolute(archive) && archive.endsWith('.tgz') && (await stat(archive))?.isFile() &&
      typeof version === 'string' && VERSION.test(version) && version !== ctx.version && typeof activate === 'function', 'Host 候选包或版本无效');
    phase = '准备候选 Host';
    folder = await mkdtemp(join(ctx.home, '.pi-air-release-'));
    saved = join(folder, 'package');
    const { stage, candidate } = await prepare(ctx, folder, archive, version);

    phase = '切换前复查';
    // 预备依赖可能耗时；重新确认同一全局安装、状态与 LaunchAgent 后才能停机。
    const latest = await context(relay, runtime);
    requireHost(latest.pkg === ctx.pkg && latest.version === ctx.version, '准备期间正式安装发生变化');
    const current = await inspect(latest);
    requireHost(current.bytes === anchor.bytes && current.config === anchor.config &&
      isDeepStrictEqual(current.agentHashes, anchor.agentHashes) && current.job.loaded === anchor.job.loaded &&
      current.job.pid === anchor.job.pid, '准备期间服务、配置或登记发生变化，请重新确认空闲');
    phase = '正常停机';
    teardown = true;
    if (anchor.job.loaded) await ctx.cli(ctx.pkg, 'service', 'stop');
    await confirmOffline();
    offline = true;

    phase = '离线备份';
    await backup(ctx, folder, anchor);
    await confirmOffline();
    phase = '安装新版';
    await rename(ctx.pkg, saved);
    moved = true;
    await rename(candidate, ctx.pkg);
    swapped = true;
    const doctor = await ctx.cli(ctx.pkg, 'doctor');
    requireHost(['identity_ok', 'node_ok', 'node_path_ok', 'sdk_ok', 'git_ok', 'sh_ok'].every((key) => doctor[key] === true), '新版 Host doctor 未通过');
    requireHost((await ctx.cli(ctx.pkg, 'service', 'install', '--relay', ctx.relay)).installed === true, '新版 LaunchAgent 安装未通过');
    await confirmOffline();

    phase = '切换生产服务';
    activating = true;
    await activate();
    phase = '启动新版';
    await confirmOffline();
    starting = true;
    await start(ctx, anchor);
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    console.log(`Host 已切换到 ${version}，离线备份：~/${basename(folder)}`);
  } catch (error) {
    const detail = error instanceof HostReleaseError ? `：${error.message}` : '';
    if (!teardown) {
      if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {});
      throw new HostReleaseError(`${phase}失败${detail}；未停机`);
    }
    const retained = `备份或准备目录：~/${basename(folder)}；不要覆盖最新状态`;
    if (activating) {
      throw new HostReleaseError(`${phase}失败${detail}；${starting ? '已尝试启动新版' : '未启动 Host'}，远端可能已切换，请人工核实两端版本；${retained}`);
    }
    let recovered = false;
    if (offline) {
      try {
        await confirmOffline(swapped || !moved ? ctx.pkg : saved);
        if (swapped) await rename(ctx.pkg, join(folder, 'failed-package'));
        if (moved) {
          await rename(saved, ctx.pkg);
          // 旧 CLI 严格认领旧格式，回退安装时一并还原已核验的服务配置，不写回会话数据。
          await copyFile(join(folder, basename(ctx.plist)), ctx.plist);
          await confirmOffline();
        }
        // 切换前原已停机则保留停机，不主动恢复旧服务或写回备份。
        if (anchor.job.loaded) await start(ctx, anchor);
        recovered = true;
      } catch { /* 未能安全恢复时保留现状与备份，等待人工核实。 */ }
    }
    throw new HostReleaseError(`${phase}失败${detail}；未切换远端，${recovered ? (anchor.job.loaded ? '已恢复旧 Host' : '保留旧 Host 停机') : '未确认旧 Host 恢复，请人工核实后操作'}；${retained}`);
  }
}
