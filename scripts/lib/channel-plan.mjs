import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import {
  RELEASE_WINDOW, compareProductVersions, parseCatalog, parseProductVersion,
} from '../../packages/protocol/dist/release/index.js';

export const COMPONENTS = Object.freeze(['pwa', 'relay', 'host']);
const CHANNELS = ['preview', 'stable'];
const RC_BASE = '1.0.0-rc.2';
const isHash = (s, size) => typeof s === 'string' && s.length === size && /^[a-f0-9]+$/.test(s) && !/^0+$/.test(s);
const mapComponents = fn => Object.fromEntries(COMPONENTS.map(name => [name, fn(name)]));

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function next(n) {
  check(Number.isSafeInteger(n) && n >= 0 && Number.isSafeInteger(n + 1), '版本或构建号已超出范围');
  return n + 1;
}

function target({ major, minor, patch }) {
  return `${major}.${minor}.${patch}`;
}

export function validVersionWater(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    return Object.entries(value).every(([channel, version]) => CHANNELS.includes(channel) &&
      (parseProductVersion(version).rc !== undefined) === (channel === 'preview'));
  } catch { return false; }
}

function exactKeys(value, required, optional = []) {
  if (!value || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const keys = Object.keys(value);
  return keys.length === Reflect.ownKeys(value).length && required.every(key => keys.includes(key)) &&
    keys.every(key => required.includes(key) || optional.includes(key));
}

export function validateChannelFloor(floor) {
  if (floor === undefined) return;
  const positive = n => Number.isSafeInteger(n) && n > 0;
  check(exactKeys(floor, ['generation', 'highWater', 'versionWater']) && positive(floor.generation) &&
    exactKeys(floor.highWater, COMPONENTS) && COMPONENTS.every(name => positive(floor.highWater[name])) &&
    exactKeys(floor.versionWater, ['preview'], ['stable']) && validVersionWater(floor.versionWater), '分发结算水位无效');
}

function latestVersion(record, exposed) {
  if (exposed !== undefined && (record === undefined || compareProductVersions(exposed, record) > 0)) return exposed;
  return record;
}

export function stableWater(state, floor) {
  const latest = state?.catalog.channels.stable[0]?.version;
  return latestVersion(latestVersion(latest, state?.versionWater?.stable), floor?.versionWater.stable);
}

export function nextVersion(options) {
  const { preview = RC_BASE, stable, channel, bump, promote } = options;
  check(CHANNELS.includes(channel), '渠道无效');
  if (channel === 'stable') {
    check(exactKeys(options, ['channel', 'promote'], ['preview', 'stable']), '只能从指定预发版本晋升正式版');
    const source = parseProductVersion(promote);
    check(source.rc !== undefined, '只能从指定预发版本晋升正式版');
    const version = target(source);
    if (stable === undefined) return version;
    const water = parseProductVersion(stable);
    check(water.rc === undefined, '正式版本水位无效');
    // 这里只计算条件目标。实际改号必须由操作者确认，预演不能确认或占号。
    return compareProductVersions(version, stable) > 0 ? version : `${water.major}.${water.minor}.${next(water.patch)}`;
  }
  check(promote === undefined, 'Preview 不接受晋升来源');
  check(bump === undefined || bump === 'major' || bump === 'minor', '只支持明确提升 major 或 minor');
  const latest = stable && compareProductVersions(stable, preview) > 0 ? stable : preview;
  const parsed = parseProductVersion(latest);
  const { major, minor, patch, rc } = parsed;
  let version;
  if (bump === 'major') version = `${next(major)}.0.0`;
  else if (bump === 'minor') version = `${major}.${next(minor)}.0`;
  else version = rc === undefined ? `${major}.${minor}.${next(patch)}` : target(parsed);
  return `${version}-rc.${rc !== undefined && !bump ? next(rc) : 1}`;
}

function git(cwd, args) {
  try {
    return execFileSync('git', ['--no-replace-objects', ...args], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' },
    }).trim();
  } catch {
    throw new Error('源码不存在、历史不完整或渠道源码倒退');
  }
}

export function verifyChannelSource({ cwd, sha, main, previous }) {
  for (const id of new Set([sha, main, ...(previous ? [previous] : [])])) {
    check(isHash(id, 40) && git(cwd, ['cat-file', '-t', id]) === 'commit', '必须指定完整的来源提交');
  }
  git(cwd, ['merge-base', '--is-ancestor', sha, main]);
  if (previous) git(cwd, ['merge-base', '--is-ancestor', previous, sha]);
}

// 目录摘要绑定私有记录，避免用不相干的水位重算。摘要按发布时序列化的 JSON 字节计算。
export function catalogDigest(catalog) {
  return createHash('sha256').update(JSON.stringify(catalog)).digest('hex');
}

function readBase(state) {
  if (state === null) return { catalog: null, highWater: mapComponents(() => 0), digest: null };
  check(state?.catalog && state.highWater && isHash(state.digest, 64), '发布基线不完整，禁止当作空站');
  const catalog = parseCatalog(state.catalog);
  check(catalogDigest(catalog) === state.digest, '版本目录与发布记录不一致');
  check(!Object.hasOwn(state, 'versionWater') || validVersionWater(state.versionWater), '产品版本水位无效');
  const highWater = mapComponents(name => {
    const id = state.highWater[name];
    check(Number.isSafeInteger(id) && catalog.builds[name].every(build => build.id <= id), '构建水位缺失或低于现有构建');
    return id;
  });
  return { catalog, highWater, digest: state.digest };
}

function promotionComponents(catalog, promote, sha) {
  const record = catalog?.channels.preview.find(row => row.version === promote);
  check(record && record.sha === sha, '当前 Preview 窗口内找不到匹配的来源');
  const current = catalog.channels.stable[0];
  return mapComponents(name => {
    const { id, input } = catalog.builds[name].find(build => build.id === record[name]);
    return { action: current?.[name] === id ? 'keep' : 'reuse', id, input };
  });
}

function previewComponents(catalog, inputs, force, highWater) {
  check(force === undefined || COMPONENTS.includes(force), '未知组件');
  const current = catalog?.channels.preview[0];
  return mapComponents(name => {
    const input = inputs[name];
    const matches = (catalog?.builds[name] ?? []).filter(build => build.input === input);
    // 优先保留该渠道自己正在用的构建；目录里有相同输入的其他构建不能造成空发。
    const previous = matches.find(build => build.id === current?.[name]);
    const reuse = previous ?? matches.sort((a, b) => b.id - a.id)[0];
    if (name === force || !reuse) return { action: 'build', id: next(highWater[name]), input };
    return { action: previous ? 'keep' : 'reuse', id: reuse.id, input };
  });
}

/** 只得出候选；不得用目录代替实物校验，或把预演结果当审批。 */
export function planChannel(options) {
  const { state, floor, channel = 'preview', inputs, force, sha, bump, promote } = options;
  check(CHANNELS.includes(channel), '渠道无效');
  validateChannelFloor(floor);
  const { catalog, highWater: baseHighWater, digest } = readBase(state);
  const highWater = mapComponents(name => Math.max(baseHighWater[name], floor?.highWater[name] ?? 0));
  const stable = stableWater(state, floor);
  const unchanged = { changed: false, channel, sha, baseDigest: digest };
  let components, version;
  if (channel === 'stable') {
    check(exactKeys(options, ['state', 'channel', 'sha', 'promote'], ['floor']), '晋升只接受当前 Preview 来源和发布基线');
    components = promotionComponents(catalog, promote, sha);
    if (COMPONENTS.every(name => components[name].action === 'keep')) return unchanged;
    version = nextVersion({ channel, stable, promote });
  } else {
    check(isHash(sha, 40) && COMPONENTS.every(name => isHash(inputs?.[name], 64)), '来源或构建输入摘要无效');
    version = nextVersion({
      preview: latestVersion(latestVersion(catalog?.channels.preview[0]?.version, state?.versionWater?.preview) ?? RC_BASE, floor?.versionWater.preview),
      stable, channel, bump, promote,
    });
    components = previewComponents(catalog, inputs, force, highWater);
    if (COMPONENTS.every(name => components[name].action === 'keep')) return unchanged;
  }
  const host = components.host.id;
  const wrapHost = !catalog?.downloads.some(file => file.host === host && file.channel === channel);
  return {
    changed: true, channel, sha, version, mode: channel === 'preview' ? 'fast' : 'promote',
    baseDigest: digest, generation: next(Math.max(catalog?.generation ?? 0, floor?.generation ?? 0)), highWater, components, wrapHost,
  };
}

function referenced(channels, name) {
  return new Set(CHANNELS.flatMap(channel => channels[channel].map(row => row[name])));
}

// 只返回不再被引用的候选；实际删除必须在成功激活后重取站点锁复核。
function retired(before, after) {
  const builds = mapComponents(name => (before?.builds[name] ?? []).map(b => b.id)
    .filter(id => !after.builds[name].some(build => build.id === id)));
  return { builds };
}

/** 在消费构建证明时重新规划，避免过期候选、错组件或跨渠道包装进入新目录。 */
export function assembleChannel(options, plan, { builds = {}, download } = {}) {
  const expected = planChannel(options);
  check(expected.changed && isDeepStrictEqual(plan, expected), '发布基线或候选已变化，须重新规划');
  const { catalog } = readBase(options.state);
  const { channel, version, sha, components, wrapHost, generation } = expected;
  const highWater = { ...expected.highWater };
  const record = { version, sha, ...mapComponents(name => components[name].id) };
  const channels = { preview: [], stable: [], ...catalog?.channels };
  channels[channel] = [record, ...channels[channel]].slice(0, RELEASE_WINDOW);
  check(Object.keys(builds).every(name => COMPONENTS.includes(name)), '未知构建结果');
  const retained = mapComponents(name => {
    const keep = referenced(channels, name);
    const entries = (catalog?.builds[name] ?? []).filter(build => keep.has(build.id));
    const { action, id, input } = components[name];
    if (action === 'build') {
      const result = builds[name];
      check(result?.id === id && result.input === input, `${name} 构建号或输入不匹配`);
      highWater[name] = id;
      entries.push(result);
    } else check(!Object.hasOwn(builds, name), '不可覆盖已有构建');
    return entries;
  });
  const downloads = (catalog?.downloads ?? []).filter(file => channels[file.channel].some(row => row.host === file.host));
  if (wrapHost) {
    check(download?.host === record.host && download.channel === channel && download.version === version && download.sha === sha,
      '缺少匹配的渠道安装包');
    downloads.push(download);
  } else check(download === undefined, '不可覆盖渠道安装包');
  const result = parseCatalog({ schema: 1, generation, channels, builds: retained, downloads });
  return { catalog: result, highWater, digest: catalogDigest(result), retired: retired(catalog, result) };
}
