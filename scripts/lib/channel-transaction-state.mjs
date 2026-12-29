import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readlinkSync, readdirSync, rmSync, rmdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { compareProductVersions, decodeCatalog, parseCatalog, releaseTag } from '../../packages/protocol/dist/release/index.js';
import { catalogDigest, COMPONENTS, validVersionWater } from './channel-plan.mjs';
import {
  checkRoot, directory, HASH, ID, info, mkdirDurable, moveDurable, need, ownKeys, regular,
  sha256, shellFiles, shellProof, shellSummaries, syncPath, writeAtomic,
} from './channel-transaction-files.mjs';

const RECORD_LIMIT = 2 * 1024 * 1024;
const CATALOG_LIMIT = 128 * 1024;
const CHANNELS = ['preview', 'stable'];
export const isJob = job => typeof job === 'string' && /^job-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(job);
export const validRepo = (repo, channel) => repo === 'yefengr/pi-air' || repo === 'yefengr/pi-deck' && channel === 'preview';
const STATUSES = ['pending', 'success', 'failed', 'rolled-back', 'unknown'];
export const SITE_BUILDS = ['pwa', 'relay'];
const KEYS = [...SITE_BUILDS, 'generations'];
const BAD_STATE = '发布记录不完整或与当前指针不符，须人工对账';

export function pathsFor(root) {
  const web = join(root, 'web');
  const privateDir = join(root, 'private');
  return {
    web, privateDir, lock: join(root, '.channel-lock'), current: join(web, 'current'),
    versions: join(web, 'versions'), generations: join(web, 'generations'),
    distribution: join(root, '.channel-distribution'), receipts: join(privateDir, 'receipts'),
    failed: join(privateDir, 'failed'), state: join(privateDir, 'state.json'),
  };
}

export function acquire(paths) {
  try { mkdirSync(paths.lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('站点已有发布锁或上轮中断，须先核对，不自动破锁');
    throw error;
  }
  const owner = join(paths.lock, 'owner.json');
  const token = randomUUID();
  try { writeJson(owner, { pid: process.pid, token }); }
  catch (error) {
    rmSync(owner, { force: true });
    rmdirSync(paths.lock);
    throw error;
  }
  // 不按 SSH 断线、PID 或年龄偷锁；进程死亡留下的锁是对账证据。
  return { token, unlock() {
    need(readJson(owner).token === token, '站点锁归属已变，须人工对账');
    rmSync(owner);
    rmdirSync(paths.lock);
  } };
}

// 仅在新取得的发布锁内准备首笔记录。目录与 state.json 一起就位，
// 避免写入前中断留下无法区分是损坏还是未初始化的空目录。
export function bootstrap(paths, keys, prepare) {
  const staged = pathsFor(paths.lock);
  try {
    prepare(staged);
    for (const key of keys) {
      need(!info(paths[key]), BAD_STATE);
      moveDurable(staged[key], paths[key]);
    }
  } finally {
    for (const key of keys) rmSync(staged[key], { recursive: true, force: true });
  }
}

export function initializePaths(paths) {
  for (const key of ['privateDir', 'receipts', 'failed']) mkdirDurable(paths[key], 0o700);
  for (const key of ['web', 'generations', 'versions']) mkdirDurable(paths[key], 0o755);
}

export function verifyPaths(paths, dev) {
  for (const key of ['web', 'generations', 'versions']) need(directory(paths[key], 0o755).dev === dev, BAD_STATE);
  for (const key of ['privateDir', 'receipts', 'failed']) {
    need(directory(paths[key], 0o700).dev === dev, BAD_STATE);
  }
}

export function readJson(path) {
  need((regular(path, RECORD_LIMIT).mode & 0o777) === 0o600, BAD_STATE);
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw new Error(BAD_STATE); }
}

export function writeJson(path, value) {
  const text = JSON.stringify(value);
  need(Buffer.byteLength(text) <= RECORD_LIMIT, '私有发布记录超限');
  writeAtomic(path, text);
}

export function initialState() {
  return {
    schema: 1, active: null, operation: null,
    highWater: Object.fromEntries(COMPONENTS.map(name => [name, 0])),
    versionWater: {},
    owned: Object.fromEntries(KEYS.map(name => [name, []])),
  };
}

function hash(value) {
  return typeof value === 'string' && HASH.test(value);
}

function reference(value) {
  return value === null || ownKeys(value, ['generation', 'digest', 'shellSha256']) &&
    ID(value.generation) && hash(value.digest) && (value.shellSha256 === null || hash(value.shellSha256));
}

function validOwned(owned, highWater) {
  return ownKeys(owned, KEYS) && KEYS.every(key => {
    const values = owned[key];
    if (!Array.isArray(values) || new Set(values).size !== values.length) return false;
    return values.every(id => ID(id) && (key === 'generations' || id <= highWater[key]));
  });
}

export function validProduct({ channel, sha, version }) {
  return CHANNELS.includes(channel) && validVersionWater({ [channel]: version }) &&
    typeof sha === 'string' && /^[a-f0-9]{40}$/u.test(sha) && !/^0+$/u.test(sha);
}

export function validPayloads(value) {
  return ownKeys(value, ['arm64', 'x64']) && Object.values(value).every(item =>
    ownKeys(item, ['sha256', 'bytes']) && ID(item.bytes) && hash(item.sha256) && !/^0+$/u.test(item.sha256));
}

export function validDownload(entry, channel) {
  return ownKeys(entry, ['host', 'channel', 'version', 'sha', 'arm64', 'x64']) && ID(entry.host) &&
    entry.channel === channel && validProduct(entry) && validPayloads({ arm64: entry.arm64, x64: entry.x64 });
}

function validReceipt(receipt, archived = false) {
  if (!receipt || !ID(receipt.generation) || !STATUSES.includes(receipt.status) || !isJob(receipt.job)) return false;
  const { github, channel } = receipt;
  if (!ownKeys(github, ['repo', 'id', 'sha', 'tag', 'prerelease', 'download']) || !ID(github.id) ||
      !validRepo(github.repo, channel) || github.prerelease !== (channel === 'preview') || !validDownload(github.download, channel)) return false;
  if (Object.hasOwn(receipt, 'attemptedGeneration')) {
    // 恢复代次显示恢复后的产品；GitHub 证据仍属于失败的尝试。
    if (!archived || receipt.status !== 'rolled-back' || !ID(receipt.attemptedGeneration) ||
        receipt.attemptedGeneration !== receipt.generation - 1 || typeof github.tag !== 'string' || !github.tag.startsWith('air-v') ||
        !validProduct({ channel, version: github.tag.slice(5), sha: github.sha })) return false;
    return receipt.version === null && receipt.sha === null || validProduct(receipt);
  }
  return validProduct(receipt) && github.sha === receipt.sha && github.tag === releaseTag(receipt.version);
}

function checkOperation(state) {
  const { receipt, catalog, candidate, evidence, id } = state.operation;
  const parsed = parseCatalog(catalog);
  const active = parsed.channels[receipt.channel][0];
  const entry = parsed.downloads.find(item => item.channel === receipt.channel && item.host === active?.host);
  need(receipt.attempt === id && parsed.generation === receipt.generation && catalogDigest(parsed) === candidate.digest &&
    active?.version === receipt.version && active.sha === receipt.sha && state.versionWater[receipt.channel] === receipt.version &&
    evidence?.gate?.repo === receipt.github.repo && isDeepStrictEqual(evidence.github, receipt.github) &&
    isDeepStrictEqual(entry, receipt.github.download), BAD_STATE);
}

export function readState(paths, dev) {
  if (!info(paths.privateDir) && !info(paths.web)) return null;
  verifyPaths(paths, dev);
  const state = readJson(paths.state);
  need(ownKeys(state, ['schema', 'active', 'operation', 'highWater', 'versionWater', 'owned']) && state.schema === 1 && reference(state.active) &&
    ownKeys(state.highWater, COMPONENTS) && COMPONENTS.every(key => state.highWater[key] === 0 || ID(state.highWater[key])) &&
    validVersionWater(state.versionWater) && validOwned(state.owned, state.highWater) && state.operation !== null &&
    /^[a-f0-9-]{36}$/u.test(state.operation.id) && validReceipt(state.operation.receipt) &&
    reference(state.operation.candidate) && state.operation.candidate?.generation === state.operation.receipt.generation &&
    reference(state.operation.restored), BAD_STATE);
  checkOperation(state);
  return state;
}

export function archiveOperation(paths, operation, catalog) {
  if (!operation) return;
  // 已接管的尝试即使未切换，也独占一个代次和产品号。
  writeJson(join(paths.receipts, `${operation.id}.json`), operation);
  writeJson(join(paths.receipts, `${operation.receipt.generation}.json`), operation.receipt);
  if (operation.restored && operation.receipt.status === 'rolled-back') {
    need(catalog?.generation === operation.restored.generation, BAD_STATE);
    writeJson(join(paths.receipts, `${operation.restored.generation}.json`), receiptFor(operation, operation.restored.generation, catalog));
  }
}

function receiptFor(operation, generation, catalog) {
  const receipt = { ...operation.receipt, generation };
  if (operation.restored?.generation !== generation) return receipt;
  const record = catalog?.generation === generation ? catalog.channels[receipt.channel][0] : undefined;
  return { ...receipt, version: record?.version ?? null, sha: record?.sha ?? null, attemptedGeneration: operation.receipt.generation };
}

export function currentGeneration(paths) {
  const st = info(paths.current);
  if (!st) return null;
  need(st.isSymbolicLink() && st.uid === process.getuid(), BAD_STATE);
  const match = /^generations\/([1-9][0-9]*)$/u.exec(readlinkSync(paths.current));
  const gen = match && Number(match[1]);
  need(ID(gen), BAD_STATE);
  return gen;
}

export function switchCurrent(paths, generation) {
  const temp = join(paths.web, `.current-${randomUUID()}`);
  try {
    symlinkSync(`generations/${generation}`, temp);
    moveDurable(temp, paths.current);
  } finally { rmSync(temp, { force: true }); }
}

export function readGeneration(paths, ref, dev) {
  const path = join(paths.generations, String(ref.generation));
  need(directory(path, 0o755).dev === dev && readdirSync(path).sort().join(',') === 'catalog.json,shell', BAD_STATE);
  const file = join(path, 'catalog.json');
  const info = regular(file, CATALOG_LIMIT);
  need(info.dev === dev && (info.mode & 0o777) === 0o444, BAD_STATE);
  const raw = readFileSync(file);
  const catalog = decodeCatalog(raw.toString('utf8'));
  need(catalog.generation === ref.generation && sha256(raw) === ref.digest && catalogDigest(catalog) === ref.digest, BAD_STATE);
  const shell = join(path, 'shell');
  need(hash(ref.shellSha256) && shellProof(shellSummaries(shell, shellFiles(shell, dev, { installed: true }))) === ref.shellSha256, BAD_STATE);
  return catalog;
}

export function confirmedState(paths, state, dev) {
  if (state === null) return null;
  need(state.active && ['success', 'failed', 'rolled-back'].includes(state.operation.receipt.status) &&
    currentGeneration(paths) === state.active.generation, BAD_STATE);
  const catalog = readGeneration(paths, state.active, dev);
  need(COMPONENTS.every(key => catalog.builds[key].every(build => state.highWater[key] >= build.id)) &&
    SITE_BUILDS.every(key => catalog.builds[key].every(build => state.owned[key].includes(build.id))) &&
    CHANNELS.every(key => !catalog.channels[key].length || state.versionWater[key] &&
      compareProductVersions(state.versionWater[key], catalog.channels[key][0].version) >= 0) &&
    state.owned.generations.includes(catalog.generation), BAD_STATE);
  // 仅透传已曝光但不在当前选择中的更高产品版本；正常基线无需重复目录信息。
  const versionWater = Object.fromEntries(Object.entries(state.versionWater).filter(([channel, exposed]) => {
    const version = catalog.channels[channel][0]?.version;
    return version === undefined || compareProductVersions(exposed, version) > 0;
  }));
  const base = { catalog, highWater: state.highWater, digest: state.active.digest };
  return Object.keys(versionWater).length ? { ...base, versionWater } : base;
}

export function readChannelState(root) {
  const dev = checkRoot(root);
  const paths = pathsFor(root);
  return confirmedState(paths, readState(paths, dev), dev);
}

function lockIsLive(paths, attempt) {
  try {
    directory(paths.lock, 0o700);
    const owner = readJson(join(paths.lock, 'owner.json'));
    if (!ID(owner.pid) || owner.token !== attempt) return false;
    process.kill(owner.pid, 0);
    return true;
  } catch { return false; }
}

export function operationReceipt(paths, state, dev, generation) {
  need(ID(generation), '须提供有效代次');
  if (state === null) return null;
  const { operation } = state;
  if (operation.receipt.generation !== generation && operation.restored?.generation !== generation) {
    const path = join(paths.receipts, `${generation}.json`);
    if (!info(path)) return null;
    const receipt = readJson(path);
    need(validReceipt(receipt, true) && receipt.generation === generation, BAD_STATE);
    return receipt;
  }
  try {
    const current = currentGeneration(paths);
    const refs = [state.active, operation.candidate, operation.restored];
    const ref = refs.find(item => item?.generation === current);
    let catalog;
    if (current !== null) {
      need(ref, BAD_STATE);
      catalog = readGeneration(paths, ref, dev);
    } else need(!state.active, BAD_STATE);
    const receipt = receiptFor(operation, generation, catalog);
    if (receipt.status === 'pending') {
      if (!lockIsLive(paths, operation.id)) receipt.status = 'unknown';
      return { ...receipt, activeGeneration: current };
    }
    const firstFailed = !state.active && receipt.status === 'failed' && current === operation.candidate.generation;
    need(firstFailed || (state.active?.generation ?? null) === current || receipt.status === 'unknown', BAD_STATE);
    return receipt;
  } catch { return { ...receiptFor(operation, generation), status: 'unknown' }; }
}

export function removeOwned(path, dev) {
  if (!info(path)) return;
  function verify(dir) {
    need(directory(dir).dev === dev, '回收目录不得跨卷');
    for (const name of readdirSync(dir)) {
      const entry = join(dir, name);
      if (info(entry)?.isDirectory()) verify(entry);
      else regular(entry);
    }
  }
  verify(path);
  rmSync(path, { recursive: true });
  syncPath(join(path, '..'));
}
