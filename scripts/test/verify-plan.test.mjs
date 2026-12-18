import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verificationPlan } from '../lib/verify-plan.mjs';

const ref = 'refs/pull/17/merge';
const other = 'f'.repeat(40);

// 使用真实 Git 合并预览，确保快速路依赖实际检出的父提交和文件树。
function fixture(t, path = 'host/README.md') {
  const cwd = mkdtempSync(join(tmpdir(), 'deck-verify-plan.'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), 'change');
  git('add', path);
  git('commit', '-qm', 'head');
  const head = git('rev-parse', 'HEAD');
  const sha = git('commit-tree', git('rev-parse', 'HEAD^{tree}'), '-p', base, '-p', head, '-m', 'preview');
  git('checkout', '-q', '--detach', sha);
  const pull = { event: 'pull_request', ref, sha, attempt: '1',
    payload: { pull_request: { number: 17, head: { sha: head }, base: { sha: base, ref: 'main' } } } };
  const plan = context => verificationPlan(context, { cwd });
  return { cwd, env, git, pull, plan };
}

test('首次 PR 仅普通 Markdown 走快速路，代码和发布配置始终全量', async t => {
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

test('CLI 输出实际分流，手动和重跑全量；损坏的事件不能成功', t => {
  const { pull, cwd, env } = fixture(t);
  const event = join(cwd, 'event.json');
  const output = join(cwd, 'output');
  const summary = join(cwd, 'summary');
  writeFileSync(event, JSON.stringify(pull.payload));
  const run = (eventName, attempt) => spawnSync(process.execPath, [fileURLToPath(new URL('../lib/verify-plan.mjs', import.meta.url))], {
    cwd, encoding: 'utf8', env: { ...env, GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: eventName,
      GITHUB_REF: ref, GITHUB_SHA: pull.sha, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, GITHUB_RUN_ATTEMPT: attempt },
  });
  for (const [eventName, attempt] of [['pull_request', '1'], ['pull_request', '2'], ['workflow_dispatch', '1']]) {
    assert.equal(run(eventName, attempt).status, 0);
  }
  assert.equal(readFileSync(output, 'utf8'), 'mode=docs\nmode=full\nmode=full\n');
  assert.match(readFileSync(summary, 'utf8'), /\*\*docs\*\*.*\n.*\*\*full\*\*/);
  writeFileSync(event, '{');
  assert.notEqual(run('pull_request', '1').status, 0);
  assert.equal(readFileSync(output, 'utf8'), 'mode=docs\nmode=full\nmode=full\n');
});
