import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verificationPassed } from '../lib/verify-required.mjs';

const pr = { event: 'pull_request', ref: 'refs/pull/17/merge' };
const mainPush = { event: 'push', ref: 'refs/heads/main' };
const manual = { event: 'workflow_dispatch', ref: mainPush.ref };
const topicPush = { event: 'push', ref: 'refs/heads/topic' };
const plan = mode => ({ result: 'success', outputs: { mode } });
const needs = (mode, business) => ({ plan: plan(mode), core: { result: business }, browser: { result: business } });
const passes = (jobs, context = pr) => verificationPassed(JSON.stringify(jobs), context);

const valid = [
  [needs('full', 'success'), pr],
  [needs('full', 'success'), mainPush],
  [needs('full', 'success'), manual],
  [needs('docs', 'skipped'), pr],
  [needs('docs', 'skipped'), mainPush],
  [needs('reuse', 'skipped'), mainPush],
];

test('全量、纯文档与 main push 复用按分流要求通过', () => {
  for (const [jobs, context] of valid) assert.equal(passes(jobs, context), true, `${context.event}: ${jobs.plan.outputs.mode}`);
});

test('分流与业务状态不可混用，复用仅 main push，手动仍需全量', () => {
  for (const context of [pr, topicPush, manual, { event: 'push' }]) {
    assert.equal(passes(needs('reuse', 'skipped'), context), false);
  }
  assert.equal(passes(needs('docs', 'skipped'), manual), false);
  assert.equal(passes(needs('full', 'skipped')), false);
  assert.equal(passes(needs('docs', 'success')), false);
  assert.equal(passes(needs('reuse', 'success'), mainPush), false);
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

test('CLI 从环境读取 needs、事件和 ref，并按汇总结果退出', () => {
  const cli = fileURLToPath(new URL('../lib/verify-required.mjs', import.meta.url));
  const run = (json, { event, ref }) => spawnSync(process.execPath, [cli], {
    env: { NEEDS_JSON: json, GITHUB_EVENT_NAME: event, GITHUB_REF: ref }, encoding: 'utf8',
  });
  const reuse = JSON.stringify(needs('reuse', 'skipped'));
  assert.equal(run(reuse, mainPush).status, 0);
  for (const result of [run(reuse, pr), run('{', mainPush)]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Verify required/);
  }
});
