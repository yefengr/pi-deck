import { randomUUID } from 'node:crypto';
import { readdirSync, rmSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assembleChannel, catalogDigest, COMPONENTS } from './channel-plan.mjs';
import {
  assetChecks, checkLegacy, checkRoot, checkSpace, checkStage, copyTree, directory, ID, info, mkdirDurable,
  moveDurable, need, shellFiles, shellProof, writeAtomic,
} from './channel-transaction-files.mjs';
import {
  acquire, archiveOperation, confirmedState, currentGeneration, initializePaths, initialState, pathsFor,
  readGeneration, readJson, readState, removeOwned, switchCurrent, writeJson,
} from './channel-transaction-state.mjs';

export { channelReceipt, readChannelState } from './channel-transaction-state.mjs';

const ADAPTER_METHODS = ['preflight', 'prepare', 'probe', 'confirm', 'rollback', 'collect'];

function union(before, after, key) {
  const items = new Map((before ?? []).map(value => [key(value), value]));
  for (const value of after) items.set(key(value), value);
  return [...items.values()];
}

function requiredFiles(previous, catalog) {
  return {
    builds: Object.fromEntries(COMPONENTS.map(key => [key, union(previous?.builds[key], catalog.builds[key], b => b.id)])),
    downloads: union(previous?.downloads, catalog.downloads, d => `${d.host}/${d.channel}`),
  };
}

function track(owned, kind, value) {
  if (!owned[kind].includes(value)) owned[kind].push(value);
}

function placeAsset(paths, work, entry, owned, dev) {
  const { kind, value, source, target, files, expected } = entry;
  if (kind === 'downloads') {
    const record = join(paths.wrappers, `${value.replace('/', '-')}.json`);
    if (info(record)) need(isDeepStrictEqual(readJson(record), expected), '不可用不同内容重用渠道下载路径');
    else writeJson(record, expected);
    if (!info(dirname(target))) mkdirDurable(dirname(target), 0o755);
    need(directory(dirname(target)).dev === dev, '下载目录不得跨卷');
  }
  if (source !== target) {
    const temp = join(work, randomUUID());
    copyTree(source, temp, files, kind === 'host');
    need(!info(target), '不可覆盖已有产物');
    moveDurable(temp, target);
  }
  track(owned, kind, value);
}

function placeGeneration(paths, work, source, shell, catalog, owned) {
  const { generation } = catalog;
  const target = join(paths.generations, String(generation));
  need(!info(target), '发布代次目录已存在');
  const temp = join(work, randomUUID());
  mkdirDurable(temp, 0o755);
  copyTree(source, join(temp, 'shell'), shell);
  writeAtomic(join(temp, 'catalog.json'), JSON.stringify(catalog), 0o444);
  moveDurable(temp, target);
  track(owned, 'generations', generation);
}

function mark(state, paths, phase, status = 'pending', extra = {}) {
  Object.assign(state.operation.receipt, { phase, status, ...extra });
  writeJson(paths.state, state);
}

function reserveVersion(state) {
  // 规划已保证候选高于本渠道水位。即使切换后立即中断，也不能再分配它。
  const { channel, version } = state.operation.receipt;
  state.versionWater = { ...state.versionWater, [channel]: version };
}

function abandonGeneration(paths, operation, owned) {
  const { generation } = operation.candidate;
  if (!owned.generations.includes(generation)) return;
  moveDurable(join(paths.generations, String(generation)), join(paths.failed, operation.id));
  owned.generations = owned.generations.filter(id => id !== generation);
}

function restoreGeneration(paths, work, state, previous, oldShell, oldFiles, dev) {
  const generation = state.operation.candidate.generation + 1;
  need(ID(generation), '回退代次溢出');
  const restored = { ...previous, generation };
  state.operation.restored = { generation, digest: catalogDigest(restored), shellSha256: state.active.shellSha256 };
  mark(state, paths, 'restoring');
  placeGeneration(paths, work, oldShell, oldFiles, restored, state.owned);
  readGeneration(paths, state.operation.restored, dev);
  switchCurrent(paths, generation);
  state.active = state.operation.restored;
  mark(state, paths, 'rollback');
  return restored;
}

async function apply({ root, stage, paths, dev, ctx, state, plan, adapter, previous }) {
  const { catalog, initialize } = ctx;
  const { operation, owned, versionWater: priorVersionWater } = state;
  const work = join(paths.lock, 'work');
  let phase = 'preflight';
  let attemptedPrepare = false;
  let oldShell;
  let oldFiles;
  try {
    await adapter.preflight(ctx);
    phase = 'files';
    mark(state, paths, phase);
    const source = join(stage, 'shell');
    const shell = shellFiles(source, dev);
    if (previous) {
      oldShell = join(paths.generations, String(previous.generation), 'shell');
      oldFiles = shellFiles(oldShell, dev);
    }
    checkLegacy(paths.web, dev, !initialize);
    const entries = assetChecks(paths, stage, requiredFiles(previous, catalog), plan, owned, dev);
    // 保证不会耗尽为回退壳预留的空间。
    checkSpace(root, entries, oldFiles ? [shell, oldFiles] : [shell]);
    mkdirDurable(work, 0o700);
    for (const entry of entries) placeAsset(paths, work, entry, owned, dev);
    operation.candidate.shellSha256 = shellProof(source, shell);
    placeGeneration(paths, work, source, shell, catalog, owned);
    for (const build of catalog.builds.relay) track(owned, 'relay', build.id);
    readGeneration(paths, operation.candidate, dev);
    phase = 'prepare';
    // 首次指针在适配器接管前准备，故产品号也必须在此之前落盘。
    if (initialize) reserveVersion(state);
    mark(state, paths, phase);
    if (initialize) switchCurrent(paths, catalog.generation);
    attemptedPrepare = true;
    await adapter.prepare(ctx);
    checkLegacy(paths.web, dev, true);
    phase = 'probe';
    mark(state, paths, phase);
    await adapter.probe(ctx);
    phase = 'switch';
    if (!initialize) reserveVersion(state);
    mark(state, paths, phase);
    if (!initialize) switchCurrent(paths, catalog.generation);
    phase = 'confirm';
    mark(state, paths, phase);
    await adapter.confirm(ctx);
    need(currentGeneration(paths) === catalog.generation, '已发布指针改变');
    readGeneration(paths, operation.candidate, dev);
    state.active = operation.candidate;
    mark(state, paths, 'complete', 'success', { activeGeneration: catalog.generation, cleanup: 'pending' });
    return operation.receipt;
  } catch {
    return settleFailure({ paths, work, ctx, state, phase, oldShell, oldFiles, attemptedPrepare, adapter, dev, priorVersionWater });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function settleFailure({ paths, work, ctx, state, phase, oldShell, oldFiles, attemptedPrepare, adapter, dev, priorVersionWater }) {
  const { operation, owned } = state;
  let restored = null;
  try {
    const current = currentGeneration(paths);
    const pointedToCandidate = current === operation.candidate.generation;
    const before = ctx.previous?.generation ?? null;
    need(pointedToCandidate || current === before, '失败后指针归属不明');
    if (pointedToCandidate && ctx.previous) {
      restored = restoreGeneration(paths, work, state, ctx.previous, oldShell, oldFiles, dev);
    } else if (!pointedToCandidate) {
      abandonGeneration(paths, operation, owned);
      // 只有确认指针没有切过去，才能释放产品号；组件号仍保持单调。
      state.versionWater = priorVersionWater;
    }
    if (attemptedPrepare) await adapter.rollback({ ...ctx, restored });
    mark(state, paths, phase, restored ? 'rolled-back' : 'failed', { activeGeneration: state.active?.generation ?? null });
  } catch {
    // 回退副作用不明；持久化阻断，下次发布不能据此当作空站或稳定基线。
    mark(state, paths, phase, 'unknown');
  }
  return operation.receipt;
}

function retirements(owned, catalog) {
  const builds = Object.fromEntries(COMPONENTS.map(key => [key, owned[key].filter(id =>
    !catalog.builds[key].some(build => build.id === id))]));
  const downloads = owned.downloads.filter(pair => !catalog.downloads.some(d => `${d.host}/${d.channel}` === pair))
    .map(pair => {
      const [host, channel] = pair.split('/');
      return { host: Number(host), channel };
    });
  return { builds, downloads };
}

function removeRetired(paths, owned, retired, catalog, dev) {
  for (const { host, channel } of retired.downloads) {
    const dir = join(paths.downloads, String(host));
    if (info(dir)) {
      need(directory(dir).dev === dev, '下载目录不得跨卷');
      removeOwned(join(dir, channel), dev);
      try { rmdirSync(dir); }
      catch (error) { if (error.code !== 'ENOTEMPTY') throw error; }
    }
    owned.downloads = owned.downloads.filter(pair => pair !== `${host}/${channel}`);
  }
  for (const [key, dir] of [['pwa', paths.versions], ['host', paths.cores], ['generations', paths.generations]]) {
    const ids = key === 'generations' ? owned.generations.filter(id => id !== catalog.generation) : retired.builds[key];
    for (const id of ids) removeOwned(join(dir, String(id)), dev);
    owned[key] = owned[key].filter(id => !ids.includes(id));
  }
  owned.relay = owned.relay.filter(id => !retired.builds.relay.includes(id));
  for (const id of readdirSync(paths.failed)) {
    need(/^[a-f0-9-]{36}$/u.test(id), '隔离目录含未知记录，停止回收');
    removeOwned(join(paths.failed, id), dev);
  }
}

async function collect(paths, dev, ctx, adapter, receipt) {
  let unlock;
  try { ({ unlock } = acquire(paths)); }
  catch { return receipt; }
  try {
    const state = readState(paths, dev);
    const active = confirmedState(paths, state, dev);
    if (active?.catalog.generation !== ctx.catalog.generation || active.digest !== catalogDigest(ctx.catalog) ||
        state.operation.receipt.status !== 'success') return receipt;
    const retired = retirements(state.owned, ctx.catalog);
    try {
      // 适配器先删路由、再删专属实例；在这之前禁止删除旧站点文件。
      await adapter.collect({ ...ctx, retired });
      removeRetired(paths, state.owned, retired, ctx.catalog, dev);
      mark(state, paths, 'complete', 'success', { cleanup: 'complete' });
    } catch {
      mark(state, paths, 'complete', 'success', { cleanup: 'pending' });
    }
    return state.operation.receipt;
  } finally { unlock(); }
}

/** 站点调用方须用 receipt.status 判断结果；未知状态或过期候选不允许重放。 */
export async function publishChannel({ root, stage, options, plan, artifacts, evidence, initialize = false }, adapter) {
  need(typeof initialize === 'boolean' && ADAPTER_METHODS.every(key => typeof adapter?.[key] === 'function'), '远端发布适配器不完整');
  need(evidence !== null && typeof evidence === 'object' && !Array.isArray(evidence), '缺少私有发布证据');
  // 先固定可持久化证据，适配器与私有记录用相同的 JSON 值。
  const privateEvidence = JSON.parse(JSON.stringify(evidence));
  need(privateEvidence && typeof privateEvidence === 'object' && !Array.isArray(privateEvidence) &&
    Buffer.byteLength(JSON.stringify(privateEvidence)) <= 1024 * 1024, '私有发布证据无效或超限');
  const dev = checkRoot(root);
  checkStage(root, stage, dev);
  const paths = pathsFor(root);
  const { token: attempt, unlock } = acquire(paths);
  let ctx;
  let receipt;
  try {
    const saved = readState(paths, dev);
    const actual = confirmedState(paths, saved, dev);
    need(initialize === (saved === null), '首次发布须显式初始化；已有站点不可重复初始化');
    need(isDeepStrictEqual(options.state, actual), '上代发布摘要、代次或水位已变化，须重新规划');
    const { catalog, highWater, digest } = assembleChannel(options, plan, artifacts);
    need(ID(catalog.generation + 1), '没有可用的回退代次');
    const previous = actual?.catalog ?? null;
    const state = saved ?? initialState();
    if (initialize) initializePaths(paths);
    archiveOperation(paths, state.operation, previous);
    state.highWater = highWater;
    state.operation = {
      id: attempt, candidate: { generation: catalog.generation, digest, shellSha256: null }, restored: null,
      receipt: { generation: catalog.generation, attempt, channel: plan.channel, version: plan.version, sha: plan.sha },
      catalog, plan, evidence: privateEvidence, previous: state.active,
    };
    mark(state, paths, 'preflight');
    ctx = { root, stage, plan, previous, catalog, initialize, evidence: privateEvidence };
    receipt = await apply({ root, stage, paths, dev, ctx, state, plan, adapter, previous });
  } finally { unlock(); }
  return receipt.status === 'success' ? collect(paths, dev, ctx, adapter, receipt) : receipt;
}
