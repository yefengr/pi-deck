import { randomUUID } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { catalogDigest } from './channel-plan.mjs';
import { prepareActivation, settleDistribution } from './channel-reservation.mjs';
import {
  assetChecks, checkLegacy, checkRoot, checkSpace, checkStage, copyTree, ID, info, mkdirDurable,
  moveDurable, need, shellFiles, shellProof, shellSummaries, writeAtomic,
} from './channel-transaction-files.mjs';
import {
  acquire, archiveOperation, bootstrap, confirmedState, currentGeneration, initializePaths, initialState, pathsFor,
  readGeneration, readState, removeOwned, SITE_BUILDS, switchCurrent, writeJson,
} from './channel-transaction-state.mjs';

export { readChannelState } from './channel-transaction-state.mjs';
export { abandonChannel, channelReceipt, readDistribution, reserveChannel } from './channel-reservation.mjs';

const ADAPTER_METHODS = ['preflight', 'prepare', 'probe', 'confirm', 'rollback', 'collect'];

function requiredFiles(previous, catalog) {
  const builds = new Map((previous?.builds.pwa ?? []).map(build => [build.id, build]));
  for (const build of catalog.builds.pwa) builds.set(build.id, build);
  return builds.values();
}

function track(owned, kind, value) {
  if (!owned[kind].includes(value)) owned[kind].push(value);
}

function placeAsset(work, entry, owned) {
  const { kind, value, source, target, files } = entry;
  const temp = join(work, randomUUID());
  copyTree(source, temp, files);
  need(!info(target), '不可覆盖已有产物');
  moveDurable(temp, target);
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

function abandonGeneration(paths, operation, owned) {
  const { generation } = operation.candidate;
  if (!owned.generations.includes(generation)) return;
  moveDurable(join(paths.generations, String(generation)), join(paths.failed, operation.id));
  owned.generations = owned.generations.filter(id => id !== generation);
}

function checkedOldShell(path, dev, digest) {
  const files = shellFiles(path, dev, { installed: true });
  need(shellProof(shellSummaries(path, files)) === digest, '上一代站点壳摘要不符');
  return files;
}

function restoreGeneration(paths, work, state, previous, oldShell, dev) {
  const generation = state.operation.candidate.generation + 1;
  need(ID(generation), '回退代次溢出');
  const restored = { ...previous, generation };
  const { shellSha256 } = state.active;
  const oldFiles = checkedOldShell(oldShell, dev, shellSha256);
  state.operation.restored = { generation, digest: catalogDigest(restored), shellSha256 };
  mark(state, paths, 'restoring');
  placeGeneration(paths, work, oldShell, oldFiles, restored, state.owned);
  readGeneration(paths, state.operation.restored, dev);
  switchCurrent(paths, generation);
  state.active = state.operation.restored;
  mark(state, paths, 'rollback');
  settleDistribution(paths, { generation, highWater: state.highWater, versionWater: state.versionWater });
  return restored;
}

async function apply({ root, stage, paths, dev, ctx, state, plan, adapter, previous }) {
  const { catalog, initialize } = ctx;
  const { operation, owned } = state;
  const work = join(paths.lock, 'work');
  let phase = 'preflight';
  let attemptedPrepare = false;
  let oldShell;
  try {
    await adapter.preflight(ctx);
    phase = 'files';
    mark(state, paths, phase);
    const source = join(stage, 'shell');
    const shell = shellFiles(source, dev, { requirePush: ctx.newShell });
    const digest = shellProof(shellSummaries(source, shell));
    let oldFiles;
    if (previous) {
      oldShell = join(paths.generations, String(previous.generation), 'shell');
      oldFiles = checkedOldShell(oldShell, dev, ctx.previousShell.shellSha256);
    }
    // 仅组件发布或历史晋升沿用当前壳原件，不能补入或删掉任何文件。
    need(ctx.newShell || digest === ctx.previousShell?.shellSha256, '复用的站点壳与上一代不一致');
    checkLegacy(paths.web, dev, !initialize);
    const entries = assetChecks(paths, stage, requiredFiles(previous, catalog), plan, dev);
    // 保证不会耗尽为回退壳预留的空间。
    checkSpace(root, entries, oldFiles ? [shell, oldFiles] : [shell]);
    mkdirDurable(work, 0o700);
    for (const entry of entries) placeAsset(work, entry, owned);
    operation.candidate.shellSha256 = digest;
    placeGeneration(paths, work, source, shell, catalog, owned);
    for (const build of catalog.builds.relay) track(owned, 'relay', build.id);
    readGeneration(paths, operation.candidate, dev);
    phase = 'prepare';
    mark(state, paths, phase);
    if (initialize) switchCurrent(paths, catalog.generation);
    attemptedPrepare = true;
    await adapter.prepare(ctx);
    checkLegacy(paths.web, dev, true);
    phase = 'probe';
    mark(state, paths, phase);
    await adapter.probe(ctx);
    phase = 'switch';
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
    return settleFailure({ paths, work, ctx, state, phase, oldShell, attemptedPrepare, adapter, dev });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function settleFailure({ paths, work, ctx, state, phase, oldShell, attemptedPrepare, adapter, dev }) {
  const { operation, owned } = state;
  let restored = null;
  try {
    const current = currentGeneration(paths);
    const pointedToCandidate = current === operation.candidate.generation;
    const before = ctx.previous?.generation ?? null;
    need(pointedToCandidate || current === before, '失败后指针归属不明');
    if (pointedToCandidate && ctx.previous) {
      restored = restoreGeneration(paths, work, state, ctx.previous, oldShell, dev);
    } else if (!pointedToCandidate) {
      abandonGeneration(paths, operation, owned);
    }
    if (attemptedPrepare) await adapter.rollback({ ...ctx, restored, restoredShell: operation.restored });
    mark(state, paths, phase, restored ? 'rolled-back' : 'failed', { activeGeneration: state.active?.generation ?? null });
  } catch {
    // 回退副作用不明；持久化阻断，下次发布不能据此当作空站或稳定基线。
    mark(state, paths, phase, 'unknown');
  }
  return operation.receipt;
}

function retirements(owned, catalog) {
  const builds = Object.fromEntries(SITE_BUILDS.map(key => [key, owned[key].filter(id =>
    !catalog.builds[key].some(build => build.id === id))]));
  return { builds };
}

function removeRetired(paths, owned, retired, catalog, dev) {
  for (const [key, dir] of [['pwa', paths.versions], ['generations', paths.generations]]) {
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
export function buildsNewShell({ plan, options }) {
  return plan.components.pwa.action === 'build' && options.promote === undefined;
}

export async function publishChannel(args, adapter) {
  const { root, stage, job, plan, initialize, onAccepted } = args;
  need(typeof initialize === 'boolean' && ADAPTER_METHODS.every(key => typeof adapter?.[key] === 'function'), '远端发布适配器不完整');
  const dev = checkRoot(root);
  checkStage(root, stage, dev);
  const paths = pathsFor(root);
  const { token: attempt, unlock } = acquire(paths);
  let ctx;
  let receipt;
  try {
    const { saved, previous, catalog, digest, evidence, floor } = prepareActivation(paths, dev, args);
    const state = saved ?? initialState();
    archiveOperation(paths, state.operation, previous);
    state.highWater = floor.highWater;
    state.versionWater = floor.versionWater;
    state.operation = {
      id: attempt, candidate: { generation: catalog.generation, digest, shellSha256: null }, restored: null,
      receipt: { generation: catalog.generation, attempt, job, github: evidence.github, channel: plan.channel, version: plan.version, sha: plan.sha },
      catalog, plan, evidence, previous: state.active,
    };
    // 分发结算之前只允许出现未终态 operation。两次落盘之间失败必须停下对账。
    if (initialize) {
      // 先提交带 operation 的私有目录，之后即使 Web 目录未就位也不能重入。
      bootstrap(paths, ['privateDir', 'web'], staged => {
        initializePaths(staged);
        mark(state, staged, 'preflight');
      });
    } else mark(state, paths, 'preflight');
    settleDistribution(paths, floor);
    try { onAccepted?.(); } catch { /* 启动器断线不影响已经接管的事务。 */ }
    ctx = { root, stage, plan, previous, catalog, initialize, evidence, newShell: buildsNewShell(args),
      previousShell: state.active, candidateShell: state.operation.candidate };
    receipt = await apply({ root, stage, paths, dev, ctx, state, plan, adapter, previous });
  } finally { unlock(); }
  return receipt.status === 'success' ? collect(paths, dev, ctx, adapter, receipt) : receipt;
}
