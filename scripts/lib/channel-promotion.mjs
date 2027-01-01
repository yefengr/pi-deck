import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { parseCatalog } from '../../packages/protocol/dist/release/index.js';
import { catalogDigest, COMPONENTS, planChannel } from './channel-plan.mjs';
import { REPO_ID } from './channel-repository.mjs';
import { HASH, ID, info, need } from './channel-transaction-files.mjs';
import { isJob, operationReceipt, readJson } from './channel-transaction-state.mjs';
import { verificationStages } from './verify-steps.mjs';

const BAD = '晋升来源或完整发布记录不符，请核对原代次';
const SHA = /^(?!0{40}$)[0-9a-f]{40}$/u;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const buildAt = (catalog, key, row) => catalog.builds[key].find(item => item.id === row[key]);
const receipt = ({ paths, saved, dev }, generation) => operationReceipt(paths, saved, dev, generation);

export function verifyPreviewProof(proof, gate) {
  const { profile, requiredScope, executedSha, attempt, summary } = proof ?? {};
  need(['quick', 'full'].includes(gate.mode) && SHA.test(executedSha) &&
    [gate.head, gate.sha].includes(executedSha) && HASH.test(summary) && UUID.test(attempt) &&
    Array.isArray(requiredScope) && !requiredScope.includes('standard'), 'Preview 来源或本机证明不符');
  const commands = verificationStages(requiredScope, profile).flat(2).map(step => step.command);
  need(same(proof, { profile, requiredScope, executedSha, attempt, summary, status: 'passed',
    binding: { mode: 'fast', tree: gate.tree, commands } }), 'Preview 证明投影与验证范围不符');
}

// 仅用代次文件索引。归档间的空洞必须能由已弃发的分发记录解释，不能漏算已成功的晋升。
function* history(ctx, after = 0) {
  const { paths, saved, dev } = ctx;
  const current = saved.operation.receipt.generation;
  const ids = new Set([current]);
  for (const folder of [paths.receipts, paths.distribution]) {
    for (const file of readdirSync(folder)) {
      const number = Number(/^([1-9][0-9]*)\.json$/u.exec(file)?.[1]);
      if (ID(number) && number < current && number > after) ids.add(number);
    }
  }
  let expected = current;
  for (const id of [...ids].sort((a, b) => b - a)) {
    if (id <= after) break;
    need(id === expected--, BAD);
    const record = receipt(ctx, id);
    if (!record) {
      const path = join(paths.distribution, `${id}.json`);
      need(info(path)?.dev === dev, BAD);
      const abandoned = readJson(path);
      need(abandoned.status === 'failed' && abandoned.phase === 'abandoned' && abandoned.generation === id && isJob(abandoned.job), BAD);
    } else if (record.status === 'success') yield record;
    else need(['failed', 'rolled-back'].includes(record.status), BAD);
  }
  need(expected === after, BAD);
}

function fullRecord({ paths, saved, dev }, record) {
  const { generation, attempt, github, sha, version, channel } = record;
  need(UUID.test(attempt) && record.status === 'success', BAD);
  let operation = saved.operation;
  if (generation !== operation.receipt.generation) {
    const file = join(paths.receipts, `${attempt}.json`);
    need(info(file)?.dev === dev, BAD);
    operation = readJson(file);
  }
  const { plan, evidence, candidate } = operation;
  const catalog = parseCatalog(operation.catalog);
  const row = catalog.channels[channel][0];
  const gate = evidence.gate;
  need(operation.id === attempt && same(operation.receipt, record) && candidate.generation === generation &&
    catalog.generation === generation && catalogDigest(catalog) === candidate.digest && plan.generation === generation &&
    plan.changed === true && plan.version === version && plan.channel === channel && plan.sha === sha &&
    row?.version === version && row.sha === sha && gate.channel === channel && gate.sha === sha && gate.repo === github.repo &&
    same(evidence.github, github) && same(github.download, catalog.downloads.find(file => file.host === row.host && file.channel === channel)) &&
    COMPONENTS.every(key => plan.components[key].id === row[key] && plan.components[key].input === buildAt(catalog, key, row).input), BAD);
  return { catalog, row, gate, plan, evidence };
}

function sourceFor(ctx, record) {
  need(record?.status === 'success' && record.channel === 'preview', '找不到对应的成功 Preview 回执');
  const { catalog, row, gate, plan } = fullRecord(ctx, record);
  const active = ctx.state.catalog;
  need(active.channels.preview.some(item => same(item, row)), '所选 Preview 已不在当前保留窗口');
  const { repo, repoId, channel, mode, sha, tree, pr, base, head } = gate;
  need(plan.mode === 'fast' && ['fast', 'quick', 'full'].includes(mode) && (repoId === undefined || repoId === REPO_ID) &&
    [tree, base, head].every(id => typeof id === 'string' && SHA.test(id)) && /^[1-9][0-9]*$/u.test(pr) && ID(Number(pr)), BAD);
  const builds = Object.fromEntries(COMPONENTS.map(key => {
    const build = buildAt(catalog, key, row);
    need(same(build, buildAt(active, key, row)), BAD);
    return [key, build];
  }));
  need(same(record.github.download, active.downloads.find(file => file.channel === 'preview' && file.host === row.host)), BAD);
  return { version: row.version, sha, generation: record.generation, github: record.github, builds,
    gate: { repo, ...(repoId !== undefined && { repoId }), channel, mode, sha, tree, pr, base, head } };
}

function duplicate(ctx, source, records) {
  let result;
  for (const record of records) {
    if (record.channel !== 'stable' || record.sha !== source.sha) continue;
    const { gate, plan } = fullRecord(ctx, record);
    need(gate.mode === 'promote' && gate.repoId === REPO_ID && ID(gate.promoteGeneration) && gate.target === record.version, BAD);
    if (gate.promoteGeneration !== source.generation) continue;
    need(!result && gate.promote === source.version && same(gate.source, source) &&
      COMPONENTS.every(key => plan.components[key].id === source.builds[key].id), BAD);
    result = { status: 'already-promoted', version: record.version, generation: record.generation };
  }
  return result;
}

export function promotionInfo(ctx, generation) {
  need(ID(generation) && ctx.state, BAD);
  const sourceRecord = sourceFor(ctx, receipt(ctx, generation));
  const promoted = duplicate(ctx, sourceRecord, history(ctx, generation));
  return { sourceRecord, ...(promoted && { promoted }) };
}

export function candidateRows(ctx) {
  const window = ctx.state?.catalog.channels.preview ?? [];
  const rows = new Map();
  const stable = [];
  if (window.length) for (const item of history(ctx)) {
    if (item.channel === 'stable') { stable.push(item); continue; }
    const row = window.find(entry => entry.version === item.version && entry.sha === item.sha);
    if (!row) continue;
    need(!rows.has(row), BAD);
    try {
      const source = sourceFor(ctx, item);
      const promoted = duplicate(ctx, source, stable);
      rows.set(row, { ...row, generation: item.generation, promoted });
    } catch { rows.set(row, { ...row, status: 'unverified' }); }
    if (rows.size === window.length) break;
  }
  return window.map(row => rows.get(row) ?? { ...row, status: 'unverified' });
}

export function promotionPlan(ctx, generation) {
  const { sourceRecord, promoted } = promotionInfo(ctx, generation);
  need(!promoted, '此 Preview 已成功晋升');
  const { state, floor } = ctx;
  const options = { state, floor, channel: 'stable', sha: sourceRecord.sha, promote: sourceRecord.version };
  const plan = planChannel(options);
  need(plan.changed && plan.mode === 'promote', '晋升没有变化');
  return { sourceRecord, plan };
}

function verifySmoke(smoke, download, payloads) {
  need(['arm64', 'x64'].includes(smoke?.arch) && same(smoke, { arch: smoke.arch, download, payloads }), '首次正式安装冒烟证明不符');
}

export function carrierFor(ctx, plan) {
  if (plan.wrapHost) return null;
  const host = plan.components.host.id;
  const catalog = ctx.state.catalog;
  const existing = catalog.downloads.find(item => item.channel === 'stable' && item.host === host);
  const { payloads } = catalog.builds.host.find(item => item.id === host);
  for (const item of history(ctx)) {
    if (item.channel !== 'stable' || item.sha !== existing.sha || item.version !== existing.version) continue;
    const original = fullRecord(ctx, item);
    need(original.plan.wrapHost === true && original.plan.mode === 'promote' && same(item.github.download, existing) &&
      same(buildAt(original.catalog, 'host', original.row).payloads, payloads), BAD);
    verifySmoke(original.evidence.smoke, existing, payloads);
    return { generation: item.generation, releaseId: item.github.id, smoke: original.evidence.smoke };
  }
  throw new Error('无法核实正式安装包的首次封装代次');
}

export function verifyPromotion(ctx, intent, evidence, digest) {
  const { promoteGeneration, plan, download, payloads } = intent;
  const { sourceRecord, plan: expected } = promotionPlan(ctx, promoteGeneration);
  need(same(expected, plan) && same(payloads, sourceRecord.builds.host.payloads), BAD);
  const carrier = carrierFor(ctx, plan);
  if (!evidence) return; // 未结预约没有记录本机临时证据，续办与接管必须各自重新核对。
  const { gate, smoke, attachment } = evidence;
  need(!Object.hasOwn(evidence, 'proof') && gate.mode === 'promote' && gate.repoId === REPO_ID &&
    gate.target === plan.version && gate.promoteGeneration === promoteGeneration && gate.promote === sourceRecord.version &&
    ['pr', 'base', 'head', 'tree'].every(key => gate[key] === sourceRecord.gate[key]) && same(gate.source, sourceRecord) &&
    gate.catalogDigest === digest && gate.shellSha256 === ctx.saved.active.shellSha256 && typeof gate.legacyLinks === 'boolean' &&
    same(gate.carrier, carrier), BAD);
  if (!carrier) {
    need(attachment === undefined, BAD);
    verifySmoke(smoke, download, payloads);
  } else {
    need(smoke === undefined && attachment?.releaseId === carrier.releaseId && ID(attachment.assets?.arm64) &&
      ID(attachment.assets.x64) && attachment.assets.arm64 !== attachment.assets.x64 && same(attachment.download, download), BAD);
  }
}
