import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { assembleChannel, planChannel, stableWater, verifyChannelSource } from './channel-plan.mjs';
import { prepareDownloads, verifyDownloads, verifyLegacyLinks } from './channel-downloads.mjs';
import { checkPromotionTag, verifyAttachmentSource } from './channel-github.mjs';
import { fileSummary, SITE } from './channel-mac-format.mjs';
import { need, shellProof } from './channel-transaction-files.mjs';
import { verifySourceGate } from './channel-gate.mjs';
import { parallel } from './release-pr.mjs';

export function listCandidates({ state, floor, rows, reserved }, { cwd, repo, main }) {
  return rows.map(({ promoted, ...row }) => {
    if (row.status === 'unverified') return row;
    if (promoted) return { ...row, status: 'already-promoted', promoted };
    if (repo === 'yefengr/pi-deck') return { ...row, status: '仅可 Preview' };
    if (reserved) return { ...row, status: 'reserved' };
    try {
      need(repo === 'yefengr/pi-air' && main, '无法核实当前主干');
      verifyChannelSource({ cwd, main, sha: row.sha, previous: state.catalog.channels.stable[0]?.sha });
      const plan = planChannel({ state, floor, sha: row.sha, channel: 'stable', promote: row.version });
      if (!plan.changed) return { ...row, status: 'unchanged' };
      const original = row.version.split('-rc.')[0];
      const confirmChange = original !== plan.version;
      return { ...row, status: 'candidate', target: plan.version, confirmChange,
        ...(confirmChange && { reason: `原号 ${original} 不高于已使用的正式版本水位 ${stableWater(state, floor)}，改号须明确确认` }) };
    } catch { return { ...row, status: 'unverified', reason: '无法确认来源、主干进度或正式号' }; }
  });
}

export function selectPromotion(input, remote, cwd) {
  const { pending, sourceRecord, state, floor, promoted } = remote;
  const { sha, promoteGeneration, target, main, resume } = input;
  need(pending ? pending.job === resume && pending.channel === 'stable' && pending.status === 'reserved' &&
    pending.sha === sha : resume === undefined, '预约与当前晋升不符，请核对回执');
  need(input.channel === 'stable' && input.repo === 'yefengr/pi-air' && sourceRecord?.generation === promoteGeneration &&
    sourceRecord.sha === sha && state.catalog.channels.preview.some(row => row.sha === sha && row.version === sourceRecord.version),
  '所选来源与当前 Preview 窗口不符');
  if (promoted) return { promoted };
  need(target, '请核对 candidates 并明确提供 --target 正式号');
  verifyChannelSource({ cwd, sha, main, previous: state.catalog.channels.stable[0]?.sha });
  const options = { state, floor, sha, channel: 'stable', promote: sourceRecord.version };
  const plan = planChannel(options);
  need(!plan.changed || target === plan.version, '确认的正式号已变化，请重新核对来源、三个构建与目标号');
  return { options, plan };
}

async function checkPackage({ repo, plan, sourceRecord, catalog, download, files, proofDir, carrier, step }, deps) {
  if (plan.wrapHost) {
    const smoke = await step('smoke', async () => {
      const run = deps.smoke ?? (await import('./channel-smoke.mjs')).smokePromotion;
      return run({ proofDir, files, download, payloads: sourceRecord.builds.host.payloads, catalog });
    });
    return { smoke };
  }
  const attachment = await step('attachments', async () => {
    const result = await (deps.verifySource ?? verifyAttachmentSource)({ repo, download });
    need(result.releaseId === carrier?.releaseId && same(carrier.smoke.download, download), '复用包与首次正式承载不符');
    await (deps.verifyDownloads ?? verifyDownloads)({ repo, plan, download, step });
    return { ...result, download };
  });
  return { attachment };
}

// 与 Preview 的检出、依赖安装、取证及构建彻底分开，历史源码只核对 Git 身份。
export async function promoteCandidate({ input, remote, scratch, server, proofDir, step, times, mark, checkLocal, distribute }, deps = {}) {
  const cwd = deps.cwd ?? process.cwd();
  const { channel, repo, main, sha, promoteGeneration, target, resume } = input;
  const { sourceRecord, state, platform, siteImage, legacyHtmlSha256 } = remote;
  const { promoted, options, plan } = selectPromotion(input, remote, cwd);
  if (promoted) return promoted;
  if (!plan.changed) return { status: 'unchanged', channel, sha };
  need(fileSummary(input.legacy).sha256 === legacyHtmlSha256, 'RC.2 入口与站点不符');
  const request = { cwd, repo, sha, main, channel, promote: sourceRecord.version, sourceRecord };
  const sourceGate = () => (deps.gate ?? verifySourceGate)(request);
  const original = await step('source', sourceGate);
  if (!resume) await (deps.checkTag ?? checkPromotionTag)({ repo, plan });
  const baseline = await step('preflight', () => server.preflight(promoteGeneration, resume));
  const { shell, shellSha256, carrier } = baseline;
  need(same(baseline, { digest: state.digest, floor: remote.floor, siteImage, legacyHtmlSha256, plan, sourceRecord,
    shell, shellSha256, carrier }) && shellProof(shell) === shellSha256 && (plan.wrapHost ? carrier === null : carrier), '晋升实物与来源不符');
  mark('plan', { job: server.job, generation: plan.generation, version: plan.version, sha, channel, wrapHost: plan.wrapHost });
  const stage = join(scratch, 'stage');
  mkdirSync(stage, { mode: 0o700 });
  const { download, files } = await step('packages', () => (deps.prepare ?? prepareDownloads)({ repo, plan, state, stage, scratch,
    builds: {}, verifySource: deps.verifySource ?? verifyAttachmentSource }));
  const added = plan.wrapHost ? download : undefined;
  const { catalog, digest } = assembleChannel(options, plan, { download: added });
  need(same(download, catalog.downloads.find(row => row.host === plan.components.host.id && row.channel === channel)), '正式安装包记录变化');
  const packages = await checkPackage({ repo, plan, sourceRecord, catalog, download, files, proofDir, carrier, step }, deps);
  const { legacyLinks } = await step('replay', async () => {
    const replay = deps.replay ?? (await import('./channel-replay.mjs')).replayPromotion;
    return replay({ catalog, shell, repo, scratch });
  });
  if (legacyLinks) await (deps.legacy ?? verifyLegacyLinks)({ repo, download: sourceRecord.github.download, step });
  const gate = { ...original, source: sourceRecord, target, catalogDigest: digest, shellSha256, carrier, legacyLinks };
  const evidence = { authorized: true, githubAuthorized: true, site: SITE, tree: gate.tree, gate, ...packages,
    platform, siteImage, legacyHtmlSha256, startedAt: Date.now(), timings: times };
  const spec = { options, plan, builds: {}, download: added, evidence, initialize: false, promoteGeneration, resume };
  const recheck = async beforePublish => {
    const [latest] = await parallel([sourceGate(), checkLocal()]);
    need(same(latest, original), '原发布身份或当前主干已变化');
    if (beforePublish) need(same(await server.recheck(), baseline), '预约、来源或站点实物已变化');
  };
  return { ...await distribute({ stage, spec, server, download, files, recheck, checkLocal, step }), times };
}
