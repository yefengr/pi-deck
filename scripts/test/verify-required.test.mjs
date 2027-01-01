import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verificationPassed } from '../lib/verify-required.mjs';

const pr = { event: 'pull_request', attempt: '1' };
const mainPush = { event: 'push' };
const manual = { event: 'workflow_dispatch' };
const plan = mode => ({ result: 'success', outputs: { mode, quick_checks: mode === 'quick' ? 'success' : 'skipped' } });
const needs = (mode, business) => ({ plan: plan(mode), core: { result: business }, browser: { result: business } });
const passes = (jobs, context = pr) => verificationPassed(JSON.stringify(jobs), context);

const valid = [
  [needs('full', 'success'), pr],
  [needs('full', 'success'), manual],
  [needs('docs', 'skipped'), pr],
  [needs('quick', 'skipped'), pr],
];

test('PR 全量、纯文档、Quick 业务与手动全量按各自分流要求通过', () => {
  for (const [jobs, context] of valid) assert.equal(passes(jobs, context), true, `${context.event}: ${jobs.plan.outputs.mode}`);
});

test('Quick 步骤结果必须明确，不能凭计划或跳过的业务作业判定成功', () => {
  for (const [jobs, context] of valid) {
    for (const value of [undefined, '', 'failure', 'cancelled', 'skipped', 'success']) {
      if (value === jobs.plan.outputs.quick_checks) continue;
      const copy = structuredClone(jobs);
      copy.plan.outputs.quick_checks = value;
      assert.equal(passes(copy, context), false);
    }
  }
  assert.equal(passes(needs('fast', 'skipped'), pr), false);
});

test('docs、Quick 仅限 PR 首次运行；手动仍需全量，旧 reuse 模式一律拒绝', () => {
  for (const context of [pr, mainPush, manual]) {
    assert.equal(passes(needs('reuse', 'skipped'), context), false);
    assert.equal(passes(needs('reuse', 'success'), context), false);
  }
  assert.equal(passes(needs('docs', 'skipped'), mainPush), false);
  assert.equal(passes(needs('docs', 'skipped'), manual), false);
  for (const context of [mainPush, manual, { event: pr.event }, { ...pr, attempt: '2' }]) {
    assert.equal(passes(needs('quick', 'skipped'), context), false);
  }
  assert.equal(passes(needs('full', 'skipped')), false);
  assert.equal(passes(needs('docs', 'success')), false);
});

test('任何依赖失败、取消、缺失或意外跳过都会阻止汇总通过', () => {
  for (const [jobs, context] of valid) {
    for (const job of ['plan', 'core', 'browser']) {
      const results = ['failure', 'cancelled', 'unknown', undefined];
      results.push(jobs[job].result === 'skipped' ? 'success' : 'skipped');
      for (const result of results) {
        const changed = { ...jobs, [job]: { ...jobs[job], result } };
        assert.equal(passes(changed, context), false, `${jobs.plan.outputs.mode} ${job}: ${result}`);
      }
      assert.equal(passes({ ...jobs, [job]: undefined }, context), false, `${jobs.plan.outputs.mode} 缺少 ${job}`);
    }
  }
});

test('缺少分流、分流未知或 needs JSON 无效时拒绝通过', () => {
  const full = needs('full', 'success');
  for (const invalid of [{ result: 'success' }, plan(undefined), plan('unexpected')]) {
    assert.equal(passes({ ...full, plan: invalid }), false);
  }
  for (const json of [undefined, '', '{', 'null', '[]', '{}', '"full"']) {
    assert.equal(verificationPassed(json, pr), false, String(json));
  }
});

function historical() {
  const sourceSha = '1'.repeat(40);
  const workflowSha = '2'.repeat(40);
  const repository = 'yefengr/pi-air';
  const context = {
    event: 'workflow_dispatch', attempt: '1', runId: '345', ref: 'refs/heads/main', repository,
    sha: workflowSha, workflowSha, workflowRef: `${repository}/.github/workflows/verify.yml@refs/heads/main`,
    payload: { repository: { full_name: repository, fork: false }, inputs: { source_sha: sourceSha } },
  };
  const proof = `${sourceSha}:${workflowSha}:345:1`;
  const jobs = needs('full', 'success');
  Object.assign(jobs.plan.outputs, { source_sha: sourceSha, source_proof: proof });
  jobs.core.outputs = { source_proof: proof };
  jobs.browser.outputs = { 'e2e-preview': proof, 'e2e-host': proof, app: proof, layout: proof, remaining: proof };
  return { context, jobs, proof };
}

test('历史全量只认可与手动来源、控制提交和本轮运行相符的独立作业结果', () => {
  const { context, jobs } = historical();
  assert.equal(passes(jobs, context), true);
  assert.equal(passes(jobs, { ...context, runId: '346' }), false);
  assert.equal(passes(jobs, { ...context, attempt: '2' }), false);
  assert.equal(passes(jobs, { ...context, workflowSha: '3'.repeat(40), sha: '3'.repeat(40) }), false);
  assert.equal(passes(jobs, { ...context, event: pr.event }), false);
  assert.equal(passes(jobs, manual), false);
  assert.equal(passes(needs('full', 'success'), context), false);
  for (const key of ['plan', 'core', 'browser']) {
    for (const result of ['skipped', 'failure', 'cancelled', undefined]) {
      assert.equal(passes({ ...jobs, [key]: { ...jobs[key], result } }, context), false, key);
    }
    for (const output of Object.keys(jobs[key].outputs)) {
      const altered = structuredClone(jobs);
      delete altered[key].outputs[output];
      assert.equal(passes(altered, context), false, `${key}.${output}`);
    }
  }
  const stale = structuredClone(jobs);
  stale.browser.outputs.remaining = stale.browser.outputs.remaining.replace(/:1$/, ':2');
  assert.equal(passes(stale, context), false);
});

test('CLI 从环境读取 needs 和事件，并按汇总结果退出', t => {
  const cli = fileURLToPath(new URL('../lib/verify-required.mjs', import.meta.url));
  const cwd = mkdtempSync(join(tmpdir(), 'air-verify-required.'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const eventPath = join(cwd, 'event.json');
  writeFileSync(eventPath, '{}');
  const run = (json, { event, attempt }) => spawnSync(process.execPath, [cli], {
    cwd, env: { NEEDS_JSON: json, GITHUB_EVENT_NAME: event, GITHUB_RUN_ATTEMPT: attempt, GITHUB_EVENT_PATH: eventPath },
    encoding: 'utf8',
  });
  const quick = JSON.stringify(needs('quick', 'skipped'));
  assert.equal(run(JSON.stringify(needs('docs', 'skipped')), pr).status, 0);
  assert.equal(run(quick, pr).status, 0);
  assert.equal(run(JSON.stringify(needs('full', 'success')), manual).status, 0);
  for (const result of [run(JSON.stringify(needs('reuse', 'skipped')), mainPush), run('{', pr),
    run(JSON.stringify(needs('docs', 'skipped')), manual), run(quick, { ...pr, attempt: '2' })]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Verify required/);
  }
});
