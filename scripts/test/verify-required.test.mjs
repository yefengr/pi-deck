import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verificationPassed } from '../lib/verify-required.mjs';

const pr = { event: 'pull_request', attempt: '1' };
const mainPush = { event: 'push' };
const manual = { event: 'workflow_dispatch' };
const plan = mode => ({ result: 'success', outputs: { mode } });
const needs = (mode, business) => ({ plan: plan(mode), core: { result: business }, browser: { result: business } });
const passes = (jobs, context = pr) => verificationPassed(JSON.stringify(jobs), context);

const valid = [
  [needs('full', 'success'), pr],
  [needs('full', 'success'), manual],
  [needs('docs', 'skipped'), pr],
  [needs('fast', 'skipped'), pr],
];

test('PR 全量、纯文档、Fast 发布与手动全量按各自分流要求通过', () => {
  for (const [jobs, context] of valid) assert.equal(passes(jobs, context), true, `${context.event}: ${jobs.plan.outputs.mode}`);
});

test('docs 仅限 PR，Fast 仅限 PR 首次运行；手动仍需全量，旧 reuse 模式一律拒绝', () => {
  for (const context of [pr, mainPush, manual]) {
    assert.equal(passes(needs('reuse', 'skipped'), context), false);
    assert.equal(passes(needs('reuse', 'success'), context), false);
  }
  assert.equal(passes(needs('docs', 'skipped'), mainPush), false);
  assert.equal(passes(needs('docs', 'skipped'), manual), false);
  for (const context of [mainPush, manual, { event: pr.event }, { ...pr, attempt: '2' }]) {
    assert.equal(passes(needs('fast', 'skipped'), context), false);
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

test('CLI 从环境读取 needs 和事件，并按汇总结果退出', () => {
  const cli = fileURLToPath(new URL('../lib/verify-required.mjs', import.meta.url));
  const run = (json, { event, attempt }) => spawnSync(process.execPath, [cli], {
    env: { NEEDS_JSON: json, GITHUB_EVENT_NAME: event, GITHUB_RUN_ATTEMPT: attempt }, encoding: 'utf8',
  });
  const fast = JSON.stringify(needs('fast', 'skipped'));
  assert.equal(run(JSON.stringify(needs('docs', 'skipped')), pr).status, 0);
  assert.equal(run(fast, pr).status, 0);
  assert.equal(run(JSON.stringify(needs('full', 'success')), manual).status, 0);
  for (const result of [run(JSON.stringify(needs('reuse', 'skipped')), mainPush), run('{', pr),
    run(JSON.stringify(needs('docs', 'skipped')), manual), run(fast, { ...pr, attempt: '2' })]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Verify required/);
  }
});
