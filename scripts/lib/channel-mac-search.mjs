import { accessSync, constants, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, statSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { must } from './air-mac.mjs';
import { fetchSearch } from './channel-mac-fetch.mjs';
import { fileSummary, readManifest, SEARCH_TOOLS } from './channel-mac-format.mjs';

const BUDGET = 30_000;
const MAX_INDEX = 16 * 1024 * 1024;
const UNSAFE = '搜索工具目录或入口变化';
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const real = realpathSync.native;
const binAt = ctx => join(ctx.agent, 'bin');
const staged = (scratch, name) => join(scratch, `search-${name}`, name);
const oldPath = name => `runtime/search/${name}/${name}`;
const oldLink = name => `../../app/${oldPath(name)}`;
const conflict = name => `未能确认 ${name} 入口，保留原状。请检查 ~/.pi-air/agent/bin/${name} 的冲突、链接和目录权限后重跑。`;
const retry = name => `${name} 未就绪，首次搜索可能需要联网。请联网后重跑同一安装包。`;
const denied = name => `已保留 ~/.pi-air/agent/bin/${name} 的已有文件，但没有执行权限。请自行核对后重跑。`;

function directory(ctx, path, optional = false) {
  const info = stat(path);
  if (!info && optional) return;
  must(info?.isDirectory() && info.uid === ctx.uid && info.dev === ctx.dev && !(info.mode & 0o022) && real(path) === path, UNSAFE);
  return info.ino;
}

function agentDirs(ctx, create = false) {
  must(ctx.agent === join(ctx.productRoot, 'agent') && ctx.productRoot === join(ctx.home, '.pi-air'), UNSAFE);
  const root = directory(ctx, ctx.productRoot, !create);
  const ids = [root];
  for (const path of [ctx.agent, binAt(ctx)]) {
    if (create && !stat(path)) mkdirSync(path, { mode: 0o700 });
    ids.push(directory(ctx, path, !create));
  }
  return ids;
}

function executable(path) {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); }
  catch { return false; }
}

// 只观察安装进程可见的路径，不执行命令、登录脚本或尝试推断 Worker 的环境。
function inPath(ctx, name) {
  const excluded = [ctx.bundle, ctx.productRoot, join(ctx.home, '.pi')].filter(Boolean);
  const trusted = path => {
    const info = stat(path);
    return info && [0, ctx.uid].includes(info.uid) && !(info.mode & 0o002) &&
      !excluded.some(root => path === root || path.startsWith(`${root}/`));
  };
  return (ctx.runtime.env.PATH ?? '').split(':').some(dir => {
    if (!isAbsolute(dir) || /[\p{Cc}]/u.test(dir)) return false;
    try {
      const parent = real(dir);
      if (!trusted(parent)) return false;
      const target = real(join(parent, name));
      return trusted(dirname(target)) && trusted(target) && executable(target);
    } catch { return false; }
  });
}

function fingerprint(info) {
  return [info.dev, info.ino, info.uid, info.mode, info.nlink, info.size, info.ctimeMs, info.mtimeMs];
}

// 路径文本本身不能证明所有权。停服前和换包后分别对照旧清单、索引及实际文件。
function legacyEvidence(ctx, app, name, manifest) {
  const entry = join(binAt(ctx), name);
  const link = stat(entry);
  must(link?.isSymbolicLink() && link.uid === ctx.uid && link.dev === ctx.dev && link.nlink === 1 &&
    readlinkSync(entry) === oldLink(name), UNSAFE);
  const dirs = [app, join(app, 'runtime'), join(app, 'runtime/search'), join(app, 'runtime/search', name)]
    .map(path => directory(ctx, path));
  const target = join(app, oldPath(name));
  const info = stat(target);
  must(info?.isFile() && info.uid === ctx.uid && info.dev === ctx.dev && (info.mode & 0o7777) === 0o700, UNSAFE);
  const prior = readManifest(app);
  must(!manifest || isDeepStrictEqual(prior, manifest), UNSAFE);
  const index = join(app, 'files.json');
  must(stat(index)?.size <= MAX_INDEX && fileSummary(index).sha256 === prior.files, UNSAFE);
  const rows = JSON.parse(readFileSync(index, 'utf8')).app.filter(([path]) => path === oldPath(name));
  must(rows.length === 1 && rows[0][1] === true && rows[0][2] === fileSummary(target).sha256, UNSAFE);
  return { dirs, parents: agentDirs(ctx), link: fingerprint(link), target: fingerprint(info), files: prior.files };
}

async function prepareOne(ctx, scratch, prior, name, signal) {
  const log = text => ctx.log?.(`${name}：${text}`);
  const item = {};
  try {
    agentDirs(ctx);
    const entry = join(binAt(ctx), name);
    const current = stat(entry);
    if (current?.isFile()) {
      if (!executable(entry)) return { state: 'denied' };
      log(`已保留 ~/.pi-air/agent/bin/${name} 的已有文件，跳过下载。`);
      return { state: 'kept' };
    }
    if (current) {
      if (prior.kind !== 'managed' || !current.isSymbolicLink() || readlinkSync(entry) !== oldLink(name)) return { state: 'conflict' };
      item.old = legacyEvidence(ctx, join(ctx.productRoot, 'app'), name, prior.manifest);
      log('已核对旧版随包链接，将在换包后迁移。');
    }
    if (inPath(ctx, name)) {
      log('当前 PATH 已有可执行文件，跳过下载。');
      return { ...item, state: 'path' };
    }
  } catch { return { state: 'conflict' }; }
  try {
    const file = staged(scratch, name);
    mkdirSync(dirname(file), { mode: 0o700 });
    log('正在下载官方归档…');
    await (ctx.runtime.fetchSearch ?? fetchSearch)({ name, arch: process.arch, dir: dirname(file), signal });
    const { sha256 } = fileSummary(file);
    log('归档摘要和程序架构已核验。');
    return { ...item, state: 'ready', sha256 };
  } catch { return { ...item, state: 'failed' }; }
}

const warnings = { conflict, denied, failed: retry };

export async function prepareSearch(ctx, scratch, prior) {
  const signal = AbortSignal.timeout(BUDGET);
  const entries = await Promise.all(SEARCH_TOOLS.map(async ({ name }) => {
    const item = await prepareOne(ctx, scratch, prior, name, signal);
    const warning = warnings[item.state]?.(name);
    if (warning) ctx.log?.(`警告：${warning}`);
    return [name, item];
  }));
  return Object.fromEntries(entries);
}

function removeLegacy(ctx, scratch, record, name, old) {
  const previous = join(scratch, 'previous-app');
  const entry = join(binAt(ctx), name);
  must(record.kind === 'managed' && record.oldApp === directory(ctx, previous) &&
    isDeepStrictEqual(old.parents, agentDirs(ctx)), UNSAFE);
  const link = stat(entry);
  if (!link || link.isFile()) return; // 前一次已移除，或已由 SDK / 用户补齐。
  must(isDeepStrictEqual(old, legacyEvidence(ctx, previous, name)) &&
    isDeepStrictEqual(old.link, fingerprint(stat(entry))) && readlinkSync(entry) === oldLink(name), UNSAFE);
  unlinkSync(entry); // 只移除已核实的入口，绝不跟随链接。
}

function placeOne(ctx, scratch, record, name, item) {
  if (item.old) removeLegacy(ctx, scratch, record, name, item.old);
  if (Object.hasOwn(warnings, item.state)) return warnings[item.state](name);
  if (item.state === 'kept' || item.state === 'path') return;
  must(item.state === 'ready', UNSAFE);
  const source = staged(scratch, name);
  const entry = join(binAt(ctx), name);
  const parents = agentDirs(ctx, true);
  const before = stat(entry);
  if (before) {
    if (!before.isFile() || !executable(entry)) return conflict(name);
    ctx.log?.(`${name}：已保留现有入口。`);
    return;
  }
  directory(ctx, dirname(source));
  const info = stat(source);
  must(info?.isFile() && info.uid === ctx.uid && info.dev === ctx.dev && (info.mode & 0o7777) === 0o700 &&
    fileSummary(source).sha256 === item.sha256, UNSAFE);
  // SDK 的临时归档和解压目录位于 bin；同包重跑遇到并发下载时主动让行。
  const busy = readdirSync(binAt(ctx)).some(file => file.startsWith(`extract_tmp_${name}_`) ||
    (file.startsWith(name === 'rg' ? 'ripgrep-' : 'fd-v') && file.endsWith('.tar.gz')));
  must(!busy && isDeepStrictEqual(parents, agentDirs(ctx)) && !stat(entry), UNSAFE);
  linkSync(source, entry); // 同卷、原子排他发布；事务清理时移除暂存硬链接。
  must(stat(entry)?.ino === info.ino && isDeepStrictEqual(parents, agentDirs(ctx)), UNSAFE);
  ctx.log?.(`${name}：已放入 ~/.pi-air/agent/bin。`);
}

// 只在 starting 之后或同包验完 app 后调用。恢复时仅核对本地暂存，不再请求网络。
export function placeSearch(ctx, scratch, record) {
  const notices = [];
  for (const { name } of SEARCH_TOOLS) {
    try {
      const warning = placeOne(ctx, scratch, record, name, record.search?.[name]);
      if (warning) notices.push(warning);
    } catch { notices.push(conflict(name)); }
  }
  return notices;
}
