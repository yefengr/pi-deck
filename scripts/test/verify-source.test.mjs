import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { sourceBinding, verifySourceAncestor } from '../lib/verify-source.mjs';

const repository = 'yefengr/pi-deck';
const context = {
  event: 'workflow_dispatch', ref: 'refs/heads/main', sha: '1'.repeat(40), workflowSha: '1'.repeat(40),
  repository, workflowRef: `${repository}/.github/workflows/verify.yml@refs/heads/main`, runId: '1234', attempt: '2',
  payload: { repository: { full_name: repository, fork: false }, inputs: { source_sha: '2'.repeat(40) } },
};

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'air-verify-source.'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  mkdirSync(join(cwd, 'scripts', 'lib'), { recursive: true });
  writeFileSync(join(cwd, 'scripts', 'lib', 'verify-doc-links.mjs'), 'throw new Error("historical checker ran");\n');
  writeFileSync(join(cwd, 'README.md'), '[broken](missing.md)\n');
  git('add', '-A');
  git('commit', '-qm', 'source');
  const sourceSha = git('rev-parse', 'HEAD');
  git('tag', '-am', 'tag', 'annotated', sourceSha);
  const tag = git('rev-parse', 'annotated');
  git('branch', 'side');
  writeFileSync(join(cwd, 'missing.md'), 'exists only in workflow tree\n');
  git('add', '-A');
  git('commit', '-qm', 'workflow');
  const workflowSha = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'side');
  git('commit', '-qm', 'unmerged', '--allow-empty');
  const unmerged = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  return { cwd, env, git, sourceSha, workflowSha, tag, unmerged };
}

test('历史 Verify 仅接受两个指定仓库的 main 工作流手动输入', () => {
  assert.deepEqual(sourceBinding(context), {
    sourceSha: '2'.repeat(40), workflowSha: '1'.repeat(40), runId: '1234', attempt: '2',
    proof: `${'2'.repeat(40)}:${'1'.repeat(40)}:1234:2`,
  });
  const future = 'yefengr/pi-air';
  assert.ok(sourceBinding({ ...context, repository: future, workflowRef: `${future}/.github/workflows/verify.yml@refs/heads/main`,
    payload: { ...context.payload, repository: { full_name: future, fork: false } } }));
  assert.equal(sourceBinding({ ...context, event: 'pull_request' }), null);
  assert.equal(sourceBinding({ ...context, payload: {} }), null);
  assert.equal(sourceBinding({ ...context, payload: { inputs: { source_sha: '' } } }), null);
  const changes = [{ ref: 'refs/heads/topic' }, { ref: 'refs/tags/main' }, { workflowRef: 'other/main' },
    { workflowSha: '3'.repeat(40) }, { repository: 'another/pi-deck' }, { runId: '0' }, { attempt: '1\n2' },
    { payload: { ...context.payload, repository: { full_name: repository, fork: true } } }];
  for (const changed of changes) assert.throws(() => sourceBinding({ ...context, ...changed }), /可信 main/);
  for (const source_sha of ['1234', 'HEAD', 'a'.repeat(39) + '\n1', 'A'.repeat(40), '0'.repeat(40), 1234, null]) {
    assert.throws(() => sourceBinding({ ...context, payload: { ...context.payload, inputs: { source_sha } } }), /source_sha/);
  }
});

test('只验证可信 main HEAD 可证明的提交，拒绝未合入提交、对象标签和缺失 SHA', t => {
  const { cwd, git, sourceSha, workflowSha, tag, unmerged } = fixture(t);
  assert.doesNotThrow(() => verifySourceAncestor({ sourceSha, workflowSha }, cwd));
  assert.doesNotThrow(() => verifySourceAncestor({ sourceSha: workflowSha, workflowSha }, cwd));
  for (const invalid of [unmerged, tag, 'f'.repeat(40)]) {
    assert.throws(() => verifySourceAncestor({ sourceSha: invalid, workflowSha }, cwd), /不是本轮 main/);
  }
  git('checkout', '-q', '--detach', sourceSha);
  assert.throws(() => verifySourceAncestor({ sourceSha, workflowSha }, cwd), /HEAD/);
});

test('Verify YAML 保留作业名称并为每组历史检出执行 HEAD 与轮次校验', t => {
  const workflow = parse(readFileSync(new URL('../../.github/workflows/verify.yml', import.meta.url), 'utf8'));
  assert.match(workflow['run-name'], /format\('Verify source \{0\}', inputs\.source_sha\)/);
  assert.equal(workflow.on.workflow_dispatch.inputs.source_sha.type, 'string');
  assert.equal(workflow.on.workflow_dispatch.inputs.source_sha.required, false);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const { plan, core, browser, required } = workflow.jobs;
  assert.equal(plan.name, 'Verify plan');
  assert.equal(plan['timeout-minutes'], 10);
  assert.equal(plan.outputs.quick_checks, '${{ steps.quick.outcome }}');
  const quick = plan.steps.filter(step => step.name === 'Run quick checks');
  assert.equal(quick.length, 1);
  assert.equal(quick[0].id, 'quick');
  assert.equal(quick[0].run, 'node scripts/lib/verify-quick.mjs');
  assert.equal(quick[0].env.PR_BASE, '${{ github.event.pull_request.base.sha }}');
  assert.deepEqual(plan.steps.filter(step => step.if === "steps.plan.outputs.mode == 'quick'")
    .map(step => step.run ?? step.with.cache), ['corepack enable', 'pnpm', quick[0].run]);
  for (const job of [core, browser]) assert.match(job.if, /needs.plan.outputs.mode != 'quick'/);
  assert.equal(required.name, 'Verify required');
  assert.equal(core.name, 'Core (ubuntu-24.04)');
  assert.equal(browser.name, 'Browser (ubuntu-24.04, ${{ matrix.suite }})');
  assert.deepEqual(required.needs, ['plan', 'core', 'browser']);
  assert.deepEqual(Object.keys(browser.outputs), browser.strategy.matrix.suite);
  const historical = plan.steps.find(step => step.with?.path === '.verify-source');
  assert.deepEqual(historical.with, { ref: '${{ steps.plan.outputs.source_sha }}', path: '.verify-source', 'persist-credentials': false });
  const docs = plan.steps.find(step => step['working-directory'] === '.verify-source');
  assert.match(docs.run, /rev-parse --verify HEAD[^\n]+\n\s*node "\$GITHUB_WORKSPACE\/scripts\/lib\/verify-doc-links\.mjs"/);
  assert.equal(required.steps[0].with['persist-credentials'], false);
  assert.equal(required.steps[0].with.ref, undefined);

  const { cwd, env, git, sourceSha, workflowSha } = fixture(t);
  for (const job of [core, browser]) {
    const [checkout, confirm, setup] = job.steps;
    assert.equal(checkout.with['persist-credentials'], false);
    assert.match(checkout.with.ref, /github.event_name == 'workflow_dispatch'.+needs.plan.outputs.source_sha/);
    assert.match(job.if, /needs.plan.result == 'success' && needs.plan.outputs.source_sha != ''/);
    assert.equal(setup.with['package-manager-cache'], "${{ github.event_name != 'workflow_dispatch' || inputs.source_sha == '' }}");
    const proof = `${sourceSha}:${workflowSha}:1234:2`;
    const output = join(cwd, `output-${job === core ? 'core' : 'browser'}`);
    const run = (overrides = {}) => spawnSync('bash', ['-e', '-c', confirm.run], {
      cwd, env: { ...env, GITHUB_RUN_ID: '1234', GITHUB_RUN_ATTEMPT: '2', GITHUB_WORKFLOW_SHA: workflowSha,
        GITHUB_OUTPUT: output, SOURCE_PROOF: proof, SOURCE_SHA: sourceSha, ...overrides },
    });
    git('checkout', '-q', '--detach', workflowSha);
    assert.equal(run().status, 1, '不能把 workflow SHA 当作测试来源');
    git('checkout', '-q', '--detach', sourceSha);
    assert.equal(run({ GITHUB_RUN_ATTEMPT: '3' }).status, 1);
    assert.equal(run().status, 0);
    assert.equal(readFileSync(output, 'utf8'), `source_proof=${proof}\n`);
  }

  const runDocs = () => spawnSync('bash', ['-e', '-c', docs.run], {
    cwd, encoding: 'utf8', env: { ...env, GITHUB_WORKSPACE: fileURLToPath(new URL('../..', import.meta.url)), SOURCE_SHA: sourceSha },
  });
  const badLink = runDocs();
  assert.equal(badLink.status, 1);
  assert.match(badLink.stderr, /目标不存在："missing\.md"/);
  assert.doesNotMatch(badLink.stderr, /historical checker ran/);
  git('checkout', '-q', '--detach', workflowSha);
  const wrongHead = runDocs();
  assert.equal(wrongHead.status, 1);
  assert.equal(wrongHead.stdout, '');
});

test('Verify required CLI 在可信控制检出上结算历史来源，并记录可复核的同轮摘要', t => {
  const { cwd, env, git, sourceSha, workflowSha } = fixture(t);
  const proof = `${sourceSha}:${workflowSha}:1234:2`;
  const needs = {
    plan: { result: 'success', outputs: { mode: 'full', quick_checks: 'skipped', source_sha: sourceSha, source_proof: proof } },
    core: { result: 'success', outputs: { source_proof: proof } },
    browser: { result: 'success', outputs: { 'e2e-preview': proof, 'e2e-host': proof, app: proof, layout: proof, remaining: proof } },
  };
  const eventPath = join(cwd, 'event.json');
  const summaryPath = join(cwd, 'summary');
  writeFileSync(eventPath, JSON.stringify({ ...context.payload, inputs: { source_sha: sourceSha } }));
  const cli = fileURLToPath(new URL('../lib/verify-required.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [cli], {
    cwd, encoding: 'utf8', env: { ...env, NEEDS_JSON: JSON.stringify(needs), GITHUB_EVENT_PATH: eventPath,
      GITHUB_EVENT_NAME: context.event, GITHUB_REF: context.ref, GITHUB_SHA: workflowSha, GITHUB_REPOSITORY: repository,
      GITHUB_WORKFLOW_REF: context.workflowRef, GITHUB_WORKFLOW_SHA: workflowSha, GITHUB_STEP_SUMMARY: summaryPath,
      GITHUB_RUN_ID: context.runId, GITHUB_RUN_ATTEMPT: context.attempt },
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const summary = `历史 Full Verify：source_sha=${sourceSha} workflow_sha=${workflowSha} run_id=1234 attempt=2\n`;
  assert.equal(readFileSync(summaryPath, 'utf8'), summary);
  git('checkout', '-q', '--detach', sourceSha);
  assert.equal(run().status, 1);
  assert.equal(readFileSync(summaryPath, 'utf8'), summary);
});
