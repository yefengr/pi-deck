import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verificationPlan } from '../lib/verify-plan.mjs';

const repository = 'example/deck';
const repo = { full_name: repository };
const passed = { status: 'completed', conclusion: 'success' };
const ref = 'refs/pull/17/merge';
const other = 'f'.repeat(40);

// 合并预览、PR head 和 squash 是三个不同提交。只模拟 GitHub REST，树和父提交都由 Git 计算。
function fixture(t, path = 'app.js') {
  const cwd = mkdtempSync(join(tmpdir(), 'deck-verify-plan.'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  mkdirSync(join(cwd, 'docs'));
  mkdirSync(join(cwd, 'host'));
  writeFileSync(join(cwd, path), 'change');
  git('add', path);
  const tree = git('write-tree');
  const head = git('commit-tree', tree, '-p', base, '-m', 'head');
  const merge = git('commit-tree', tree, '-p', base, '-p', head, '-m', 'preview');
  git('commit', '-qm', 'squash');
  const sha = git('rev-parse', 'HEAD');
  const push = { event: 'push', repository, ref: 'refs/heads/main', sha, attempt: '1',
    payload: { before: base, after: sha, forced: false } };
  const pr = { number: 17, state: 'closed', merge_commit_sha: sha, created_at: '2026-01-01T00:00:00Z',
    merged_at: '2026-01-01T00:09:00Z', head: { sha: head, ref: 'topic', repo }, base: { sha: base, ref: 'main', repo } };
  const pull = { event: 'pull_request', repository, ref, sha: merge, attempt: '1', payload: { pull_request: pr } };
  const run = { ...passed, id: 42, path: '.github/workflows/verify.yml', event: 'pull_request', run_attempt: 1,
    head_sha: head, head_branch: 'topic', repository: repo, head_repository: repo,
    pull_requests: [], created_at: '2026-01-01T00:01:00Z', updated_at: '2026-01-01T00:08:00Z' };
  const jobs = ['Verify plan', 'Core (ubuntu-24.04)', 'Browser (ubuntu-24.04, e2e-preview)', 'Browser (ubuntu-24.04, e2e-host)',
    'Browser (ubuntu-24.04, app)', 'Browser (ubuntu-24.04, layout)', 'Browser (ubuntu-24.04, remaining)', 'Verify required'].map(name => ({
    ...passed, name, run_id: 42, run_attempt: 1, head_sha: head, completed_at: run.updated_at,
    steps: [{ ...passed, name: `Checkout ${ref} @ ${merge}` }],
  }));
  const commit = { sha: merge, tree: { sha: tree }, parents: [{ sha: base }, { sha: head }] };
  const evidence = { pr, run, jobs, commit };
  const calls = [];
  function plan(context, data = evidence) {
    const api = async path => {
      calls.push(path);
      switch (path) {
        case `commits/${sha}/pulls`: return [data.pr];
        case `actions/workflows/verify.yml/runs?event=pull_request&head_sha=${head}&per_page=2`:
          return { total_count: 1, workflow_runs: [data.run] };
        case 'actions/runs/42/jobs': return { total_count: data.jobs.length, jobs: data.jobs };
        case `git/commits/${merge}`: return data.commit;
        default: throw new Error('unexpected query');
      }
    };
    return verificationPlan(context, { cwd, api });
  }
  return { cwd, env, git, push, pull, evidence, calls, plan };
}

test('main 只复用同一 PR 合并前完整通过、检出一致且文件树相同的一次 Verify', async t => {
  const { push, plan, evidence, calls } = fixture(t);
  const result = await plan(push);
  assert.equal(result.mode, 'reuse');
  assert.match(result.reason, /#17.*42/);
  assert.equal(calls.length, 4);
  for (const [label, invalidate] of Object.entries({
    '错误关联的 PR': d => { d.pr.merge_commit_sha = other; },
    '不同仓库': d => { d.pr.head.repo = { full_name: 'fork/deck' }; },
    '合入前 main 已推进': d => { d.pr.base.sha = other; },
    '手动触发': d => { d.run.event = 'workflow_dispatch'; },
    '其他工作流': d => { d.run.path = '.github/workflows/other.yml'; },
    '旧 PR head': d => { d.run.head_sha = other; },
    '整轮取消': d => { d.run.conclusion = 'cancelled'; },
    '尚未结束': d => { d.run.status = 'in_progress'; },
    '合并时才完成': d => { d.run.updated_at = d.pr.merged_at; },
    '作业迟于合并': d => { d.jobs[0].completed_at = '2026-01-01T00:10:00Z'; },
    '时间缺失': d => { delete d.pr.merged_at; },
    '缺少预览 E2E': d => { d.jobs = d.jobs.filter(job => job.name !== 'Browser (ubuntu-24.04, e2e-preview)'); },
    '缺少真实 Host E2E': d => { d.jobs = d.jobs.filter(job => job.name !== 'Browser (ubuntu-24.04, e2e-host)'); },
    '缺少汇总': d => { d.jobs = d.jobs.filter(job => job.name !== 'Verify required'); },
    '重名': d => { d.jobs[2].name = d.jobs[3].name; },
    '作业失败': d => { d.jobs[3].conclusion = 'failure'; },
    '汇总失败': d => { d.jobs.find(job => job.name === 'Verify required').conclusion = 'failure'; },
    '跳过的组件组': d => { d.jobs[4].conclusion = 'skipped'; },
    '混入另一次作业': d => { d.jobs[2].run_id++; },
    '混入重试': d => { d.jobs[3].run_attempt++; },
    '缺失检出步骤': d => { d.jobs[0].steps = []; },
    '汇总缺失检出步骤': d => { d.jobs.find(job => job.name === 'Verify required').steps = []; },
    '检出失败': d => { d.jobs[2].steps[0].conclusion = 'failure'; },
    '检出不一致': d => { d.jobs[1].steps[0].name = `Checkout ${ref} @ ${other}`; },
    '来自另一个 PR': d => { d.pr.number++; },
    '错误的合并父提交': d => { d.commit.parents.reverse(); },
    'PR 实测树不匹配': d => { d.commit.tree.sha = other; },
  })) {
    const data = structuredClone(evidence);
    invalidate(data);
    assert.equal((await plan(push, data)).mode, 'full', label);
  }
});

test('不确定或 API 不可用时全量，不因直接 push、重跑或手动验证而复用', async t => {
  const { cwd, push, plan, calls, evidence } = fixture(t);
  for (const api of [async () => { throw new Error('offline'); }, async () => [], async () => [evidence.pr, evidence.pr],
    async path => path.endsWith('/pulls') ? [evidence.pr] : { total_count: 2, workflow_runs: [evidence.run] }]) {
    assert.equal((await verificationPlan(push, { cwd, api })).mode, 'full');
  }
  for (const override of [{ event: 'workflow_dispatch' }, { attempt: '2' }, { ref: 'refs/heads/topic' },
    { payload: { ...push.payload, forced: true } }, { payload: { ...push.payload, after: other } }]) {
    assert.equal((await plan({ ...push, ...override })).mode, 'full');
  }
  assert.deepEqual(calls, []);
});

test('普通 PR 和 Host 发布候选不查询复用凭据', async t => {
  for (const path of ['app.js', 'host/package.json']) {
    const { push, pull, plan, calls, git } = fixture(t, path);
    if (path === 'host/package.json') assert.equal((await plan(push)).mode, 'full');
    git('checkout', '-q', '--detach', pull.sha);
    assert.equal((await plan(pull)).mode, 'full');
    assert.deepEqual(calls, []);
  }
});

test('包级 Markdown：push 与 PR 都走快速通道，手动验证仍跑全套；核对 CLI 输出', async t => {
  const { push, pull, cwd, git, env, plan, calls } = fixture(t, 'host/README.md');
  assert.equal((await plan(push)).mode, 'docs');
  assert.equal((await plan({ ...push, event: 'workflow_dispatch' })).mode, 'full');
  git('checkout', '-q', '--detach', pull.sha);
  assert.equal((await plan(pull)).mode, 'docs');
  assert.deepEqual(calls, []);
  const event = join(cwd, 'event.json');
  const output = join(cwd, 'output');
  const summary = join(cwd, 'summary');
  writeFileSync(event, JSON.stringify(pull.payload));
  for (const attempt of ['1', '2']) {
    execFileSync(process.execPath, [fileURLToPath(new URL('../lib/verify-plan.mjs', import.meta.url))], {
      cwd, env: { ...env, GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: pull.event, GITHUB_REPOSITORY: repository,
        GITHUB_REF: ref, GITHUB_SHA: pull.sha, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, GITHUB_RUN_ATTEMPT: attempt },
    });
  }
  assert.equal(readFileSync(output, 'utf8'), 'mode=docs\nmode=full\n');
  assert.match(readFileSync(summary, 'utf8'), /\*\*docs\*\*.*\n.*\*\*full\*\*/);
});
