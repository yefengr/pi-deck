import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verificationPlan } from '../lib/verify-plan.mjs';
import { runQuick } from '../lib/verify-quick.mjs';
import { execute } from '../lib/verify-runner.mjs';
const ordinary = 'pwa/src/lib/pwa/media-layout.ts';

const ref = 'refs/pull/17/merge';
const other = 'f'.repeat(40);
const login = 'maintainer';
const repo = { full_name: `${login}/air`, fork: false };
const manifests = ['package.json', 'packages/protocol/package.json', 'host/package.json', 'relay/package.json', 'pwa/package.json'];

// 使用真实 Git 合并预览，确保分流依赖实际检出的父提交和文件树。
function fixture(t, path = 'host/README.md', content = 'change') {
  const cwd = mkdtempSync(join(tmpdir(), 'air-verify-plan.'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, env, encoding: 'utf8' }).trim();
  const write = (file, bytes) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), bytes);
  };
  git('init', '-q', '-b', 'main');
  write(ordinary, 'original\n');
  for (const manifest of manifests) write(manifest, '{}\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  if (content === null) rmSync(join(cwd, path));
  else write(path, content);
  git('add', '-A');
  git('commit', '-qm', 'head');
  const head = git('rev-parse', 'HEAD');
  const sha = git('commit-tree', git('rev-parse', 'HEAD^{tree}'), '-p', base, '-p', head, '-m', 'preview');
  git('checkout', '-q', '--detach', sha);
  const pull = { event: 'pull_request', ref, sha, attempt: '1',
    payload: { pull_request: { number: 17, head: { sha: head }, base: { sha: base, ref: 'main' } } } };
  const plan = context => verificationPlan(context, { cwd });
  return { cwd, env, git, pull, plan, write };
}

function owner(pull) {
  const pr = pull.payload.pull_request;
  return { ...pull, payload: {
    repository: { ...repo, owner: { login } },
    sender: { login },
    pull_request: { ...pr, user: { login }, base: { ...pr.base, repo },
      head: { ...pr.head, repo, ref: 'feat/media-reader' } },
  } };
}

function cli({ cwd, env }) {
  const event = join(cwd, 'event.json');
  const output = join(cwd, 'output');
  const summary = join(cwd, 'summary');
  const run = ({ payload, event: eventName, attempt, sha, ref: eventRef = ref, repository, workflowSha, workflowRef, runId }) => {
    writeFileSync(event, typeof payload === 'string' ? payload : JSON.stringify(payload));
    return spawnSync(process.execPath, [fileURLToPath(new URL('../lib/verify-plan.mjs', import.meta.url))], {
      cwd, encoding: 'utf8', env: { ...env, GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: eventName,
        GITHUB_REF: eventRef, GITHUB_SHA: sha, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, GITHUB_RUN_ATTEMPT: attempt,
        GITHUB_REPOSITORY: repository, GITHUB_WORKFLOW_SHA: workflowSha, GITHUB_WORKFLOW_REF: workflowRef, GITHUB_RUN_ID: runId },
    });
  };
  return { run, output, summary };
}

test('普通 PR 只有普通 Markdown 走 docs，代码和发布配置默认全量', async t => {
  for (const path of ['host/README.md', 'docs/中文.MD', 'app.js', 'host/package.json', '.github/workflows/notes.md',
    'docs/reference/fixtures/input.md']) {
    const { pull, plan } = fixture(t, path);
    const expected = ['host/README.md', 'docs/中文.MD'].includes(path) ? 'docs' : 'full';
    assert.equal((await plan(pull)).mode, expected, path);
  }
});

test('手动、重跑和非 PR 事件均全量，不再复用 main 的旧运行', async t => {
  const { pull, plan } = fixture(t);
  for (const override of [{ event: 'workflow_dispatch' }, { event: 'push' }, { event: undefined },
    { attempt: '2' }, { attempt: undefined }, { ref: 'refs/heads/main' }]) {
    assert.equal((await plan({ ...pull, ...override })).mode, 'full', JSON.stringify(override));
  }
});

test('PR 元数据、合并父节点或实际检出不匹配时不能豁免业务测试', async t => {
  const { pull, plan, git } = fixture(t);
  const pr = pull.payload.pull_request;
  for (const changed of [{ ...pr, number: 0 }, { ...pr, number: '17' }, { ...pr, head: null },
    { ...pr, head: { sha: 'HEAD' } }, { ...pr, base: { ...pr.base, ref: 'topic' } },
    { ...pr, base: { ...pr.base, sha: other } }, { ...pr, base: null }]) {
    assert.equal((await plan({ ...pull, payload: { pull_request: changed } })).mode, 'full');
  }
  assert.equal((await plan({ ...pull, payload: null })).mode, 'full');
  assert.equal((await plan({ ...pull, sha: other })).mode, 'full');
  git('checkout', '-q', '--detach', pr.head.sha);
  assert.equal((await plan(pull)).mode, 'full');
});

test('同库维护者的首轮普通业务默认 Quick；旧 Fast 分支不能豁免未知改动', async t => {
  const code = fixture(t, ordinary);
  const quick = owner(code.pull);
  assert.equal((await code.plan(quick)).mode, 'quick');
  assert.equal((await code.plan({ ...quick, attempt: '2' })).mode, 'full');
  const unknown = fixture(t, 'app.js');
  const old = owner(unknown.pull);
  old.payload.pull_request.head.ref = `release/fast-${old.payload.pull_request.head.sha}`;
  assert.equal((await unknown.plan(old)).mode, 'full');
  assert.equal((await code.plan({ ...quick, sha: other })).mode, 'full');
  code.git('checkout', '-q', '--detach', quick.payload.pull_request.head.sha);
  assert.equal((await code.plan(quick)).mode, 'full');
});

test('权限错误、不同仓库和缺失元数据均按全量处理', async t => {
  const { pull, plan } = fixture(t, ordinary);
  const quick = owner(pull);
  const cases = [
    ['非维护者作者', p => { p.pull_request.user.login = 'another'; }],
    ['非维护者发起', p => { p.sender.login = 'another'; }],
    ['不同源仓库', p => { p.pull_request.head.repo = { ...repo, full_name: 'another/air' }; }],
    ['不同目标仓库', p => { p.pull_request.base.repo = { ...repo, full_name: `${login}/another` }; }],
    ['fork 来源', p => { p.pull_request.head.repo.fork = true; }],
    ['未确认是否为 fork', p => { delete p.pull_request.head.repo.fork; }],
    ['仓库缺失', p => { delete p.repository; }],
    ['事件发起人缺失', p => { delete p.sender; }],
    ['非法的仓库元数据', p => { p.repository.full_name = p.pull_request.head.repo.full_name = `${login}/`; }],
  ];
  for (const [message, change] of cases) {
    const payload = structuredClone(quick.payload);
    change(payload);
    assert.equal((await plan({ ...quick, payload })).mode, 'full', message);
  }
});

test('CLI 输出实际分流，手动和重跑全量；损坏的事件不能成功', t => {
  const checkout = fixture(t);
  const { pull } = checkout;
  const { run, output, summary } = cli(checkout);
  for (const context of [pull, { ...pull, attempt: '2' }, { ...pull, event: 'workflow_dispatch' }]) {
    assert.equal(run(context).status, 0);
  }
  assert.equal(readFileSync(output, 'utf8'), 'mode=docs\nmode=full\nmode=full\n');
  assert.match(readFileSync(summary, 'utf8'), /\*\*docs\*\*.*\n.*\*\*full\*\*/);
  assert.notEqual(run({ ...pull, payload: '{' }).status, 0);
  assert.equal(readFileSync(output, 'utf8'), 'mode=docs\nmode=full\nmode=full\n');
});

test('历史手动 CLI 强制全量，输出祖先来源与实际工作流、运行及轮次，不接受未预检的 SHA', t => {
  const checkout = fixture(t);
  const { pull } = checkout;
  const { run, output, summary } = cli(checkout);
  const sourceSha = pull.payload.pull_request.base.sha;
  const repository = 'yefengr/pi-deck';
  const context = {
    event: 'workflow_dispatch', ref: 'refs/heads/main', sha: pull.sha,
    workflowSha: pull.sha, workflowRef: `${repository}/.github/workflows/verify.yml@refs/heads/main`,
    attempt: '2', runId: '456', repository,
    payload: { repository: { full_name: repository, fork: false }, inputs: { source_sha: sourceSha } },
  };
  const result = run(context);
  assert.equal(result.status, 0, result.stderr);
  const expected = `mode=full\nsource_sha=${sourceSha}\nsource_proof=${sourceSha}:${pull.sha}:456:2\n`;
  assert.equal(readFileSync(output, 'utf8'), expected);
  assert.ok(readFileSync(summary, 'utf8').includes(`source_sha=${sourceSha} workflow_sha=${pull.sha} run_id=456 attempt=2`));

  const bad = run({ ...context, payload: { ...context.payload, inputs: { source_sha: other } } });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /source_sha/);
  assert.equal(readFileSync(output, 'utf8'), expected);
});

test('PR 事件不接受历史来源覆盖，也不改变既有分流', async t => {
  const { pull, plan } = fixture(t);
  const payload = { ...pull.payload, inputs: { source_sha: other } };
  const result = await plan({ ...pull, payload });
  assert.equal(result.mode, 'docs');
  assert.equal(result.source, undefined);
});

test('Quick CLI 检查浅检出的合并预览，不受脏工作区影响', t => {
  const checkout = fixture(t, ordinary);
  const quick = owner(checkout.pull);
  const pr = quick.payload.pull_request;
  checkout.write('.git/shallow', `${pr.base.sha}\n${pr.head.sha}\n`);
  checkout.write('host/package.json', '{');
  checkout.write('app.js', 'uncommitted whitespace \n');
  const { run, output, summary } = cli(checkout);
  const result = run(quick);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(output, 'utf8'), 'mode=quick\n');
  assert.match(readFileSync(summary, 'utf8'), /\*\*quick\*\*/);
});

test('Quick 在已提交的 base 到合并预览上检查坏差异，不能用工作区无差异代替', async t => {
  const { cwd, env, pull } = fixture(t, ordinary, 'private-content \n');
  const base = pull.payload.pull_request.base.sha;
  const commands = [];
  await assert.rejects(runQuick({ cwd, env: { ...env, PR_BASE: base, GITHUB_SHA: pull.sha }, attemptDir: cwd,
    executeStep(command, options) {
      commands.push(command);
      if (command[0] === 'git') return execute(command, options);
    } }), /diff 失败/);
  assert.deepEqual(commands[1], ['git', 'diff', '--check', base, pull.sha, '--']);
});

test('五份清单变化均进入完整验证，不输出清单内容', t => {
  for (const [path, content] of [...manifests.map(path => [path, '{"private-field": invalid}\n']), ['host/package.json', null]]) {
    const checkout = fixture(t, path, content);
    const { run, output } = cli(checkout);
    const result = run(owner(checkout.pull));
    assert.equal(result.status, 0, path);
    assert.doesNotMatch(result.stdout + result.stderr, /private-field/);
    assert.equal(readFileSync(output, 'utf8'), 'mode=full\n');
  }
});
