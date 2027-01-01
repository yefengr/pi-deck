import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { compareProductVersions, releaseTag } from '../../packages/protocol/dist/release/index.js';
import { assembleChannel, COMPONENTS, validateChannelFloor } from './channel-plan.mjs';
import { verifyPreviewProof, verifyPromotion } from './channel-promotion.mjs';
import { REPO_ID } from './channel-repository.mjs';
import {
  checkRoot, checkStage, directory, HASH, ID, info, mkdirDurable, need, ownKeys, sha256,
} from './channel-transaction-files.mjs';
import {
  acquire, bootstrap, confirmedState, isJob, operationReceipt, pathsFor, readJson, readState, validDownload,
  validPayloads, validProduct, validRepo, writeJson,
} from './channel-transaction-state.mjs';

const BAD_RECORD = '分发记录不完整或与站点不符，须人工对账';
const NO_OWNER = '分发预约不存在、已接管或归属不符';
const recordPath = paths => join(paths.distribution, 'state.json');
const archivePath = (paths, generation) => join(paths.distribution, `${generation}.json`);

function pendingReceipt({ job, intent }) {
  const { generation, version, channel, sha } = intent.plan;
  return { job, generation, version, channel, sha, status: 'reserved', phase: 'reserved' };
}

function checkAbandoned(receipt, generation) {
  need(ownKeys(receipt, ['job', 'generation', 'version', 'channel', 'sha', 'status', 'phase']) &&
    validProduct(receipt) && isJob(receipt.job) && receipt.generation === generation &&
    receipt.phase === 'abandoned' && receipt.status === 'failed', BAD_RECORD);
  return receipt;
}

function checkVacancy(paths, saved, dev, generation) {
  // 即使现场误恢复了旧分发记录，也不能覆盖已归档的同代回执。
  need(!operationReceipt(paths, saved, dev, generation) && !info(archivePath(paths, generation)), BAD_RECORD);
}

function checkPending(paths, saved, dev, { pending, floor }) {
  need(ownKeys(pending, ['job', 'intent']) && isJob(pending.job), BAD_RECORD);
  const { intent } = pending;
  need(ownKeys(intent, ['repo', 'plan', 'initialize', 'promoteGeneration', 'download', 'payloads']), BAD_RECORD);
  const { repo, plan, initialize, promoteGeneration, download, payloads } = intent;
  const base = confirmedState(paths, saved, dev);
  need(ownKeys(plan, ['changed', 'channel', 'sha', 'version', 'mode', 'baseDigest', 'generation', 'highWater', 'components', 'wrapHost']) &&
    plan.changed === true && validProduct(plan) && validRepo(repo, plan.channel) && initialize === !base &&
    (!initialize || plan.channel === 'preview') && plan.mode === (plan.channel === 'preview' ? 'fast' : 'promote') &&
    plan.baseDigest === (base?.digest ?? null) && ID(plan.generation + 1) && plan.generation === (floor?.generation ?? 0) + 1 &&
    ownKeys(plan.highWater, COMPONENTS) && ownKeys(plan.components, COMPONENTS), BAD_RECORD);
  checkVacancy(paths, saved, dev, plan.generation);
  if (plan.channel === 'stable') verifyPromotion({ paths, saved, dev, state: base, floor }, intent);
  else need(promoteGeneration === null, BAD_RECORD);
  const prior = floor?.versionWater[plan.channel];
  need(!prior || compareProductVersions(plan.version, prior) > 0, BAD_RECORD);
  for (const name of COMPONENTS) {
    const component = plan.components[name];
    const max = floor?.highWater[name] ?? 0;
    need(plan.highWater[name] === max && ownKeys(component, ['action', 'id', 'input']) && ID(component.id) &&
      typeof component.input === 'string' && HASH.test(component.input), BAD_RECORD);
    if (component.action === 'build') need(component.id === max + 1, BAD_RECORD);
    else {
      const build = base?.catalog.builds[name].find(item => item.id === component.id);
      need(['keep', 'reuse'].includes(component.action) && build?.input === component.input &&
        (name !== 'host' || isDeepStrictEqual(build.payloads, payloads)), BAD_RECORD);
    }
  }
  const host = plan.components.host.id;
  const previous = base?.catalog.downloads.find(item => item.channel === plan.channel && item.host === host);
  need(validPayloads(payloads) && validDownload(download, plan.channel) && download.host === host && plan.wrapHost === !previous &&
    (previous ? isDeepStrictEqual(download, previous) : download.version === plan.version && download.sha === plan.sha), BAD_RECORD);
}

function checkFloor(saved, floor, failed) {
  validateChannelFloor(floor);
  if (failed !== undefined) {
    checkAbandoned(failed, floor?.generation);
    need(floor.versionWater[failed.channel] === failed.version, BAD_RECORD);
  }
  if (!saved) return;
  const generation = Math.max(saved.operation.candidate.generation, saved.active?.generation ?? 0);
  need(floor && (failed ? floor.generation > generation : floor.generation === generation) &&
    COMPONENTS.every(name => floor.highWater[name] >= saved.highWater[name]) &&
    Object.entries(saved.versionWater).every(([channel, version]) => floor.versionWater[channel] &&
      compareProductVersions(floor.versionWater[channel], version) >= 0), BAD_RECORD);
  if (!failed) need(isDeepStrictEqual(floor.highWater, saved.highWater) &&
    isDeepStrictEqual(floor.versionWater, saved.versionWater), BAD_RECORD);
}

function load(paths, saved, dev) {
  if (!info(paths.distribution)) {
    need(!saved, BAD_RECORD);
    return {};
  }
  need(directory(paths.distribution, 0o700).dev === dev && info(recordPath(paths))?.dev === dev, BAD_RECORD);
  const { digest, ...record } = readJson(recordPath(paths));
  need(digest === sha256(JSON.stringify(record)) && record.schema === 1 && (record.floor || record.pending) &&
    Object.keys(record).every(key => ['schema', 'floor', 'failed', 'pending'].includes(key)), BAD_RECORD);
  checkFloor(saved, record.floor, record.failed);
  if (record.pending !== undefined) checkPending(paths, saved, dev, record);
  return record;
}

function store(paths, fields) {
  const record = { schema: 1, ...fields };
  directory(paths.distribution, 0o700);
  writeJson(recordPath(paths), { ...record, digest: sha256(JSON.stringify(record)) });
}

export function promotionContext(root) {
  const dev = checkRoot(root);
  const paths = pathsFor(root);
  const saved = readState(paths, dev);
  const state = confirmedState(paths, saved, dev);
  const { floor, pending } = load(paths, saved, dev);
  return { paths, saved, dev, state, floor, pending };
}

export function readDistribution(root) {
  const dev = checkRoot(root);
  const paths = pathsFor(root);
  const { floor, pending } = load(paths, readState(paths, dev), dev);
  return { ...(floor && { floor }), ...(pending && { pending: pendingReceipt(pending) }) };
}

export function channelReceipt(root, generation) {
  const dev = checkRoot(root);
  const paths = pathsFor(root);
  const saved = readState(paths, dev);
  // 接管与分发结算之间中断时，两份记录可能同代。此时只认 operation，不能返回可续办的预约。
  const receipt = operationReceipt(paths, saved, dev, generation);
  if (receipt) return receipt;
  const { floor, pending, failed } = load(paths, saved, dev);
  if (pending?.intent.plan.generation === generation) return pendingReceipt(pending);
  if (failed?.generation === generation) return failed;
  const path = archivePath(paths, generation);
  if (!info(path)) return null;
  need(floor && generation <= floor.generation, BAD_RECORD);
  return checkAbandoned(readJson(path), generation);
}

function evidenceFor(evidence, plan) {
  need(evidence?.authorized === true && evidence.githubAuthorized === true, '缺少分发授权');
  const text = JSON.stringify(evidence);
  need(Buffer.byteLength(text) <= 1024 * 1024, '私有发布证据超限');
  const copy = JSON.parse(text);
  const gate = copy?.gate;
  need(copy?.authorized === true && copy.githubAuthorized === true && validRepo(gate?.repo, plan.channel) &&
    gate.repoId === REPO_ID && gate.channel === plan.channel && gate.sha === plan.sha &&
    gate.tree === copy.tree && /^[a-f0-9]{40}$/u.test(gate.tree), '分发证据与计划不符');
  if (plan.channel === 'preview') {
    need(!['promoteGeneration', 'promote', 'target', 'source'].some(key => Object.hasOwn(gate, key)), BAD_RECORD);
    verifyPreviewProof(copy.proof, gate);
  }
  return copy;
}

// 预约和激活均在同一发布锁内按当前基线重新组装；意图不绑定重做后可变化的镜像和时间。
function candidate(paths, dev, args) {
  const { root, job, resume, options, plan, artifacts, initialize, promoteGeneration } = args;
  need(isJob(job) && (resume === undefined || isJob(resume) && resume !== job), '任务标识无效');
  checkStage(root, join(root, job), dev);
  const saved = readState(paths, dev);
  const actual = confirmedState(paths, saved, dev);
  const record = load(paths, saved, dev);
  need(initialize === (saved === null) && (!initialize || plan.channel === 'preview'), '首次发布须显式初始化 Preview；已有站点不可重复初始化');
  need(isDeepStrictEqual(options.state, actual) && isDeepStrictEqual(options.floor, record.floor), '上代发布摘要、代次或水位已变化，须重新规划');
  const evidence = evidenceFor(args.evidence, plan);
  const { catalog, digest } = assembleChannel(options, plan, artifacts);
  need(ID(catalog.generation + 1), '没有可用的回退代次');
  checkVacancy(paths, saved, dev, catalog.generation);
  need(plan.channel === 'stable' ? ID(promoteGeneration) && typeof options.promote === 'string' :
    promoteGeneration === undefined && options.promote === undefined, BAD_RECORD);
  const host = plan.components.host.id;
  const download = catalog.downloads.find(item => item.host === host && item.channel === plan.channel);
  const { payloads } = catalog.builds.host.find(item => item.id === host);
  const intent = { repo: evidence.gate.repo, plan, initialize, promoteGeneration: promoteGeneration ?? null, download, payloads };
  if (plan.channel === 'stable') {
    verifyPromotion({ paths, saved, dev, state: actual, floor: record.floor }, intent, evidence, digest);
  }
  return { saved, record, intent, catalog, digest, evidence, previous: actual?.catalog ?? null };
}

export function reserveChannel(args) {
  const { root, job, resume } = args;
  const dev = checkRoot(root);
  const paths = pathsFor(root);
  const { unlock } = acquire(paths);
  try {
    const { intent, record } = candidate(paths, dev, args);
    need(record.pending ? resume === record.pending.job && isDeepStrictEqual(record.pending.intent, intent) : resume === undefined,
      '已有预约、原任务不符或分发意图已改变');
    // 提前归档上一笔弃发；即使此处中断，原记录仍有效且归档可幂等核对。
    if (record.failed) {
      const path = archivePath(paths, record.failed.generation);
      if (info(path)) need(isDeepStrictEqual(readJson(path), record.failed), BAD_RECORD);
      else writeJson(path, record.failed);
    }
    const pending = { job, intent };
    if (record.schema) store(paths, { ...record, pending });
    else bootstrap(paths, ['distribution'], staged => {
      mkdirDurable(staged.distribution, 0o700);
      store(staged, { pending });
    });
    return pendingReceipt(pending);
  } finally { unlock(); }
}

function nextFloor({ floor, pending }) {
  const { plan } = pending.intent;
  const highWater = Object.fromEntries(COMPONENTS.map(name => [name, Math.max(plan.highWater[name], plan.components[name].id)]));
  const versionWater = { ...floor?.versionWater, [plan.channel]: plan.version };
  const result = { generation: plan.generation, highWater, versionWater };
  validateChannelFloor(result);
  return result;
}

export function abandonChannel(root, job) {
  const dev = checkRoot(root);
  const paths = pathsFor(root);
  const { unlock } = acquire(paths);
  try {
    const saved = readState(paths, dev);
    const record = load(paths, saved, dev);
    need(isJob(job) && record.pending?.job === job, NO_OWNER);
    const failed = { ...pendingReceipt(record.pending), phase: 'abandoned', status: 'failed' };
    store(paths, { floor: nextFloor(record), failed });
    return failed;
  } finally { unlock(); }
}

export function checkReservation(paths, dev, args) {
  const result = candidate(paths, dev, args);
  const { record, intent } = result;
  need(record.pending?.job === args.job && isDeepStrictEqual(record.pending.intent, intent), NO_OWNER);
  return result;
}

export function prepareActivation(paths, dev, args) {
  const result = checkReservation(paths, dev, args);
  const { record, intent, evidence } = result;
  const { repo, plan, download } = intent;
  const { github } = evidence;
  need(ID(github?.id) && isDeepStrictEqual(github, {
    repo, tag: releaseTag(plan.version), sha: plan.sha, id: github.id, prerelease: plan.channel === 'preview', download,
  }), 'GitHub 结果与预约不符');
  return { ...result, floor: nextFloor(record) };
}

// 调用方持锁，必须先写入未终态 operation，结算失败不得执行站点事务或写终态。
export function settleDistribution(paths, floor) {
  validateChannelFloor(floor);
  store(paths, { floor });
}
