import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseCatalog } from '../../packages/protocol/dist/release/index.js';
import { distributeCandidate } from '../channel-release.mjs';
import { listCandidates, promoteCandidate, selectPromotion } from '../lib/channel-promote-controller.mjs';
import { catalogDigest, planChannel } from '../lib/channel-plan.mjs';
import { shellProof } from '../lib/channel-transaction-files.mjs';
import { exampleFiles, describeBytes } from './channel-replay-fixture.mjs';
import { previewEvidence } from './channel-evidence-fixture.mjs';

function fixture(t, reuse) {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'air-promotion-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', scratch, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-b', 'main');
  const commit = title => {
    git('-c', 'user.name=Fixture', '-c', 'user.email=a@example.invalid', 'commit', '--allow-empty', '-m', title);
    return git('rev-parse', 'HEAD');
  };
  const base = commit('first');
  const sha = commit('source');
  const main = commit('current');
  const { catalog, shell } = exampleFiles();
  const channel = 'stable';
  const repo = 'yefengr/pi-air';
  const preview = catalog.channels.preview[0];
  preview.sha = sha;
  if (!reuse) {
    catalog.channels.stable = [];
    catalog.downloads.shift();
  } else {
    catalog.channels.stable[0].sha = base;
    catalog.downloads[0].sha = base;
    preview.pwa = 2;
    catalog.builds.pwa.push({ ...catalog.builds.pwa[0], id: 2 });
  }
  const state = { catalog: parseCatalog(catalog), digest: catalogDigest(parseCatalog(catalog)), highWater: { pwa: preview.pwa, host: 1, relay: 1 } };
  const plan = planChannel({ state, channel, sha, promote: preview.version });
  const sourceRecord = { sha, version: preview.version, generation: 9, gate: previewEvidence(sha).gate,
    builds: { host: catalog.builds.host[0] }, github: { download: catalog.downloads.at(-1) } };
  const legacy = join(scratch, 'legacy.html');
  writeFileSync(legacy, 'legacy');
  const remote = { state, sourceRecord, platform: 'linux/amd64', siteImage: 'site', legacyHtmlSha256: describeBytes('legacy').sha256 };
  const download = reuse ? catalog.downloads[0] : { ...catalog.downloads[0], channel, sha, version: plan.version };
  const carrier = reuse ? { generation: 7, releaseId: 77, smoke: { download } } : null;
  const baseline = { digest: state.digest, floor: undefined, plan, shell, shellSha256: shellProof(shell), carrier,
    siteImage: remote.siteImage, legacyHtmlSha256: remote.legacyHtmlSha256, sourceRecord };
  const input = { channel, sha, main, legacy, promoteGeneration: 9, target: plan.version, repo };
  const calls = [];
  const job = `job-${randomUUID()}`;
  const receipt = { job, status: 'reserved', sha, generation: plan.generation, channel, version: plan.version };
  const server = {
    job, preflight: () => baseline, recheck: () => { calls.push('recheck'); return baseline; },
    upload(_stage, spec) {
      assert.deepEqual(spec.builds, {});
      assert(!spec.evidence.proof);
      assert.equal(spec.evidence.gate.target, input.target);
      assert.equal(spec.evidence.gate.source, sourceRecord);
      assert.equal(Boolean(spec.evidence.attachment), reuse);
    },
    reserve: () => receipt, receipt: () => receipt, start: () => job,
  };
  const identity = { releaseId: 77, assets: { arm64: 1, x64: 2 } };
  const deps = {
    cwd: scratch,
    gate: () => ({ mode: 'promote', repo, sha, tree: sha }),
    checkTag: () => calls.push('tag'), prepare: () => ({ download }),
    smoke: () => ({ arch: 'arm64', download, payloads: sourceRecord.builds.host.payloads }),
    replay: () => ({ legacyLinks: true }), legacy: () => calls.push('old-link'),
    verifySource: () => identity, verifyDownloads: args => { assert(!args.range); calls.push('whole'); },
  };
  const distribute = args => distributeCandidate(args, {
    async publishRelease({ beforePublish, verifyLinks, verifiedSource }) {
      assert.deepEqual(verifiedSource, reuse ? identity : undefined);
      await beforePublish();
      await verifyLinks(reuse ? { range: true } : undefined);
      return { id: 100 };
    },
    checkLinks({ range, legacyLink }) {
      assert.equal(Boolean(range), reuse);
      calls.push(legacyLink ? 'legacy' : 'canonical');
    },
  });
  const run = () => promoteCandidate({ input, remote, scratch, server, distribute, mark() {}, checkLocal() {},
    step: (name, task) => { calls.push(name); return task(); } }, deps);
  return { scratch, input, remote, preview, server, calls, run, deps };
}

for (const reuse of [true, false]) test(`控制端晋升不构建、不重新取证，${reuse ? '复用先验双架构整包' : '新封装先做实际包冒烟'}再预约`, async t => {
  const { run, scratch, input, remote, preview, calls } = fixture(t, reuse);
  const rows = listCandidates({ ...remote, rows: [preview] }, { ...input, cwd: scratch });
  assert.equal(rows[0].target, reuse ? '1.0.1' : '1.0.0');
  assert.equal(rows[0].confirmChange, reuse);
  if (reuse) assert.match(rows[0].reason, /原号 1\.0\.0 不高于已使用的正式版本水位 1\.0\.0/);
  else assert.equal(rows[0].reason, undefined);
  assert.throws(() => selectPromotion({ ...input, target: '1.0.2' }, remote, scratch), /正式号/);
  assert.equal((await run()).status, 'dispatched');
  assert.deepEqual(calls, ['source', 'tag', 'preflight', 'packages', ...(reuse ? ['attachments', 'whole'] : ['smoke']),
    'replay', 'old-link', 'upload', 'reserve', 'github', 'recheck', 'canonical', 'legacy', 'dispatch']);
});

test('承载身份变化不上传；公开前预约后再次核对，任何差异都不交接', async t => {
  const first = fixture(t, true);
  first.deps.verifySource = () => ({ releaseId: 1 });
  await assert.rejects(first.run(), /承载/);
  assert(!first.calls.includes('upload'));
  const second = fixture(t, false);
  second.server.recheck = () => ({ digest: 'changed' });
  await assert.rejects(second.run(), /实物已变化/);
  assert(!second.calls.includes('dispatch'));
});
