import { randomUUID } from 'node:crypto';
import { assembleChannel } from '../lib/channel-plan.mjs';
import { verificationStages } from '../lib/verify-steps.mjs';
import { carrierFor, promotionInfo } from '../lib/channel-promotion.mjs';
import { promotionContext } from '../lib/channel-reservation.mjs';

export function previewEvidence(sha) {
  const commands = verificationStages(['scripts'], 'scoped').flat(2).map(step => step.command);
  const proof = { profile: 'scoped', requiredScope: ['scripts'], status: 'passed', attempt: randomUUID(),
    executedSha: sha, summary: 'a'.repeat(64), binding: { mode: 'fast', tree: sha, commands } };
  const gate = { repo: 'yefengr/pi-deck', repoId: 1480185402, channel: 'preview', sha, mode: 'full', tree: sha,
    pr: '140', head: 'b'.repeat(40), base: 'c'.repeat(40) };
  return { gate, tree: sha, proof };
}

export function stableEvidence(root, options, plan, download, promoteGeneration) {
  const ctx = promotionContext(root);
  const { sourceRecord: source } = promotionInfo(ctx, promoteGeneration);
  const { digest } = assembleChannel(options, plan, { download });
  const carrier = carrierFor(ctx, plan);
  const { pr, head, base, tree } = source.gate;
  const gate = { pr, head, base, tree, repo: 'yefengr/pi-air', repoId: 1480185402, channel: 'stable', sha: source.sha,
    mode: 'promote', promoteGeneration, promote: source.version, source, target: plan.version, legacyLinks: false,
    catalogDigest: digest, shellSha256: ctx.saved.active.shellSha256, carrier };
  if (plan.wrapHost) return { gate, tree, smoke: { arch: 'arm64', download, payloads: source.builds.host.payloads } };
  return { gate, tree, attachment: { releaseId: carrier.releaseId, assets: { arm64: 1, x64: 2 }, download: carrier.smoke.download } };
}
