import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { mergeBinding, proofBinding, proofRoot, proofScope, readProof, recordProof } from '../lib/channel-proof.mjs';
import { verifyPreviewProof } from '../lib/channel-remote.mjs';
import { guards, quickSteps, scopes, verificationStages } from '../lib/verify-steps.mjs';
import { runQuick } from '../lib/verify-quick.mjs';
import { hostTestFlags } from '../lib/verify-host-tests.mjs';
import { invocation } from '../lib/verify-runner.mjs';

const sha = '1'.repeat(40);
const head = '2'.repeat(40);
const tree = '3'.repeat(40);
const gate = { sha, head, tree, mode: 'quick' };
const binding = { schema: 3, mode: 'fast', tree, requiredScope: ['quick'], base: '4'.repeat(40) };
const json = value => JSON.stringify(value);
const pass = { status: 'passed', failureMessages: [] };
const vitest = { success: true, snapshot: { failure: false }, numFailedTests: 0, numFailedTestSuites: 0,
  numPassedTests: guards.length, numPendingTests: 0, numTodoTests: 0, numTotalTests: guards.length,
  testResults: guards.map(file => ({ name: `/fixture/pwa/${file}`, message: '', status: 'passed', assertionResults: [pass] })) };
const node = { format: 'pi-air-node-test-v1', run: null, files: [{ success: true,
  counts: { tests: 1, passed: 1, failed: 0, cancelled: 0, todo: 0, skipped: 0 } }] };
const playwright = { config: { projects: [{ retries: 0 }] }, errors: [], stats: { expected: 1, unexpected: 0, flaky: 0, skipped: 0 },
  suites: [{ specs: [{ ok: true, tests: [{ expectedStatus: 'passed', status: 'expected', results: [{ retry: 0, status: 'passed', errors: [] }] }] }] }] };

function executeStep(command, { fd, env }) {
  writeFileSync(fd, 'fixture');
  const target = flag => command.find(arg => arg.startsWith(flag) && arg.endsWith('report.json'))?.slice(flag.length);
  if (env.PLAYWRIGHT_JSON_OUTPUT_FILE) writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_FILE, json(playwright));
  if (env.PI_AIR_VITEST_SCREENSHOTS) writeFileSync(target('--outputFile.json='), json(vitest));
  if (command.includes('--test-reporter=spec')) writeFileSync(target('--test-reporter-destination='), json(node));
}

// 假 runner 不依赖测试机安装的浏览器；模拟缓存身份，不能读取日用目录。
test.beforeEach(t => {
  const saved = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const cache = mkdtempSync(join(tmpdir(), 'air-proof-browser-'));
  process.env.PLAYWRIGHT_BROWSERS_PATH = cache;
  mkdirSync(join(cache, 'chromium-1'));
  t.after(() => {
    if (saved === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = saved;
    rmSync(cache, { recursive: true, force: true });
  });
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'air-proof-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const prepare = () => ({ cwd: root, env: {}, check() {} });
  return { root, sha: head, binding, prepare, profile: 'scoped', executeStep };
}
const path = (root, suffix) => join(root, readdirSync(root).find(name => name.endsWith(suffix)));

test('累计范围不取末次 PR：高风险混入不能命中 Quick，随包手册、站点壳和验证规则进入对应验证', () => {
  const ordinary = 'pwa/src/lib/pwa/media-layout.ts';
  assert.deepEqual(proofScope([ordinary], 'fast', 'quick'), ['quick']);
  for (const file of ['host/macos/PiAirHost.swift', 'host/macos/Info.plist', 'scripts/lib/channel-mac-native.mjs', 'pwa/public/app-icon-512.png']) {
    assert.deepEqual(proofScope([file], 'fast', 'full'), scopes);
  }
  assert.deepEqual(proofScope(['packages/protocol/src/index.ts', ordinary], 'fast', 'full'), scopes);
  assert.deepEqual(proofScope(['scripts/lib/verify-ordinary.mjs', ordinary], 'fast', 'full'), scopes);
  for (const manual of ['scripts/channel-install.md', 'scripts/air-mac-install.md']) {
    assert.deepEqual(proofScope(['host/README.md', manual], 'fast', 'docs'), ['host', 'scripts']);
  }
  assert.deepEqual(proofScope(['pwa/src/lib/ui/appearance.ts'], 'fast', 'full'), ['pwa', 'integration', 'scripts']);
  for (const file of ['pwa/e2e/host/fixture.ts', 'pwa/e2e/host/worktree.spec.ts', 'pwa/playwright.host.config.ts']) {
    assert.deepEqual(proofScope([file], 'fast', 'full'), ['pwa', 'integration']);
  }
  assert.throws(() => verificationStages(['unknown'], 'full-macos'));
  assert.throws(() => verificationStages(['scripts', 'quick'], 'scoped'));
});

test('真实 Git 范围：末次 Quick 不抹掉上次发布后的协议变化；规则、工作区和命令变化拒绝旧控制端', async t => {
  const { root: cwd } = fixture(t);
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, env, encoding: 'utf8' }).trim();
  const write = (file, text) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const { packageManager } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url)));
  write('package.json', json({ name: 'sample', packageManager }));
  for (const name of ['host', 'relay', 'pwa', 'packages/protocol']) write(`${name}/package.json`, json({ name }));
  write('pnpm-lock.yaml', 'lock');
  const media = 'pwa/src/lib/pwa/media-layout.ts';
  const rule = 'scripts/lib/verify-ordinary.mjs';
  write(media, 'old');
  write(rule, 'original');
  write('.github/workflows/verify.yml', 'name: Verify\n');
  const base = commit();
  write('packages/protocol/src/test.ts', 'protocol');
  const parent = commit();
  write(media, 'new');
  const source = commit();
  const bind = (sha, previous = base) => proofBinding({ cwd, sha, base: previous, mode: 'fast' });
  assert.deepEqual((await bind(source, parent)).requiredScope, ['quick']);
  assert.deepEqual((await bind(source)).requiredScope, scopes);
  for (const [file, content, error] of [
    [rule, 'changed', /验证规则/],
    ['.github/workflows/verify.yml', 'name: Changed\n', /验证规则/],
    ['pwa/package.json', json({ name: 'pwa', scripts: { test: 'true' } }), /验证规则/],
    ['packages/extra/package.json', '{}', /未映射/],
  ]) {
    write(file, content);
    const changed = commit();
    git('checkout', '--quiet', '--detach', source);
    await assert.rejects(bind(changed), error);
  }
});

test('普通 Full 在 linked worktree 留下事实，删除工作树后按真正的累计范围在 squash 上复核', async t => {
  const { root: cwd } = fixture(t);
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, env, encoding: 'utf8' }).trim();
  const write = (file, text) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const { packageManager } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url)));
  write('package.json', json({ name: 'sample', packageManager }));
  for (const name of ['host', 'relay', 'pwa', 'packages/protocol']) write(`${name}/package.json`, json({ name }));
  write('pnpm-lock.yaml', 'lock');
  const workflow = '.github/workflows/verify.yml';
  const yaml = readFileSync(new URL(`../../${workflow}`, import.meta.url), 'utf8');
  const before = yaml.replace(/      - name: Install FFmpeg[^]*?ffmpeg\n/, '');
  assert.notEqual(before, yaml);
  write(workflow, before);
  const media = 'pwa/src/lib/pwa/media-layout.ts';
  write(media, 'old');
  const previous = commit();
  write('packages/protocol/src/change.ts', 'high risk');
  const parent = commit();
  write(workflow, yaml);
  const linuxHead = commit();
  const bind = (sha, base = previous) => proofBinding({ cwd, sha, base, mode: 'fast' });
  git('checkout', '-q', '--detach', parent);
  const pre = await bind(linuxHead);
  const linux = { ...fixture(t), binding: pre, sha: linuxHead, profile: 'full-macos' };
  const linuxProof = await recordProof(linux);
  const linuxSquash = git('commit-tree', `${linuxHead}^{tree}`, '-p', parent, '-m', 'linux squash');
  git('checkout', '-q', '--detach', linuxSquash);
  const post = await bind(linuxSquash);
  assert.deepEqual(post, pre);
  assert.deepEqual(readProof(linux.root, post, { sha: linuxSquash, head: linuxHead, tree: post.tree }, true), linuxProof);
  git('checkout', '-q', '--detach', linuxHead);
  assert.equal(pre.mainOnly, false);
  assert.deepEqual(pre.requiredScope, scopes);
  write(media, 'new');
  const approved = commit();
  const squash = git('commit-tree', 'HEAD^{tree}', '-p', linuxHead, '-m', 'squash');
  assert.notEqual(squash, approved);
  git('checkout', '-q', '--detach', squash);
  const linked = join(cwd, 'pr');
  git('worktree', 'add', '-q', '--detach', linked, approved);
  const root = await proofRoot(linked);
  assert.equal(root, await proofRoot(cwd));
  const facts = await mergeBinding({ cwd: linked, sha: approved });
  assert.equal(facts.base, null);
  const source = { sha: squash, head: approved, tree: facts.tree, mode: 'quick' };
  const input = { ...fixture(t), root, sha: approved, binding: facts, profile: 'full-macos' };
  const first = await recordProof(input);
  git('worktree', 'remove', linked);
  const single = await bind(squash, linuxHead);
  const cumulative = await bind(squash);
  assert.deepEqual(single.requiredScope, ['quick']);
  assert.deepEqual(cumulative.requiredScope, scopes);
  const actual = readProof(root, cumulative, source, true);
  assert.equal(actual.attempt, first.attempt);
  assert.equal(actual.executedSha, approved);
  assert.notEqual(actual.summary, readProof(root, single, source).summary);
  verifyPreviewProof(actual, source);
  assert.throws(() => readProof(root, cumulative, { ...source, head }));
  assert.throws(() => readProof(root, pre, source));
  let stats;
  const checked = await recordProof({ ...input, reuse: true, binding: cumulative, sha: squash, gate: source,
    prepare: () => assert.fail('命中不应检出'), report: detail => { stats = detail; } });
  assert.deepEqual(checked, actual);
  assert.deepEqual(stats.executed, []);
  assert.equal(stats.reused.length, actual.binding.commands.length);
  for (const [file, value] of [
    [workflow, yaml.replace('ffmpeg\n', 'ffmpeg && true\n')],
    [workflow, yaml.replace("if: matrix.suite == 'e2e-host'", "if: matrix.suite != 'e2e-host'")],
    [workflow, yaml.replace('timeout-minutes: 40', 'timeout-minutes: 41')],
    ['scripts/lib/channel-promotion.mjs', 'new validator'],
    ['scripts/lib/verify-proof-store.mjs', 'new generator'],
    ['pnpm-workspace.yaml', 'catalog: {}'],
  ]) {
    git('checkout', '-q', '--detach', squash);
    write(file, value);
    const changed = commit();
    const target = await bind(changed);
    assert.equal(target.mainOnly, true, file);
    git('checkout', '-q', '--detach', squash);
    await assert.rejects(bind(changed), /验证规则/);
  }
});

test('同树不同提交复用一份完整证明；不静默降档，实际重验失败后也不回落', async t => {
  const input = fixture(t);
  const { root } = input;
  await recordProof(input);
  const proof = await recordProof({ ...input, profile: 'full-macos' });
  assert.deepEqual(readProof(root, binding, gate, true), proof);
  assert.equal(readdirSync(root).filter(name => name.endsWith('.json')).length, 1);
  assert.equal(proof.executedSha, head);
  assert.ok(!json(proof).includes(root));
  verifyPreviewProof(proof, gate);
  for (const change of [{ executedSha: binding.base }, { summary: '' }, { status: 'failed' }, { profile: 'scoped' },
    { requiredScope: ['unknown'] }, { extra: '/private/path' }, { binding: { ...proof.binding, commands: [['node', '/absolute']] } }]) {
    assert.throws(() => verifyPreviewProof({ ...proof, ...change }, gate));
  }
  assert.throws(() => verifyPreviewProof(proof, { ...gate, mode: 'fast' }));
  let started = false;
  await assert.rejects(recordProof({ ...input, prepare() { started = true; } }), /已有同树完整证明/);
  assert.equal(started, false);
  assert.deepEqual(readProof(root, binding, gate), proof);
  await assert.rejects(recordProof({ ...input, profile: 'full-macos', prepare() { throw new Error('准备失败'); } }));
  assert.throws(() => readProof(root, binding, gate));
});

test('同树更换累计基线只补缺项；跨 head/squash 补验逐项复核原件和执行身份', async t => {
  const input = { ...fixture(t), binding: { ...binding, requiredScope: ['host'] } };
  const { root } = input;
  const first = await recordProof(input);
  const needed = { ...binding, base: '5'.repeat(40), requiredScope: ['relay', 'host'] };
  assert.throws(() => readProof(root, needed, gate));
  const calls = [];
  const next = { ...input, sha, binding: needed, reuse: true, mark: (_, { name }) => calls.push(name) };
  await assert.rejects(recordProof(next), /同树证据/);
  assert.deepEqual(calls, []);
  const patched = await recordProof({ ...next, gate });
  assert.deepEqual(calls, ['install', 'build', 'relay', 'relay-node']);
  assert.notEqual(first.attempt, patched.attempt);
  assert.equal(patched.executedSha, sha);
  verifyPreviewProof(patched, gate);
  assert.throws(() => readProof(root, needed, { ...gate, head: binding.base }));
  assert.throws(() => readProof(root, input.binding, gate));
  calls.length = 0;
  const fullProof = await recordProof({ ...next, gate, profile: 'full-macos' });
  verifyPreviewProof(fullProof, gate);
  assert.deepEqual(readProof(root, needed, gate, true), fullProof);
  for (const group of ['host', 'relay', 'relay-node']) assert.ok(!calls.includes(group));
  assert.ok(calls.includes('preview-e2e') && calls.includes('packed'));
  const nextBase = { ...needed, base: binding.base };
  const rebound = await recordProof({ ...next, gate, binding: nextBase, prepare: () => assert.fail('完整覆盖无需准备') });
  assert.equal(rebound.profile, 'full-macos');
  assert.equal(rebound.executedSha, sha);
  verifyPreviewProof(rebound, gate);
  writeFileSync(join(root, first.attempt, 'host/report.json'), '{}');
  assert.throws(() => readProof(root, nextBase, gate));
  await assert.rejects(recordProof({ ...next, gate }), /同树证据/);
});

test('补验不混用 lane；实际失败后不回落旧基线、旧档位，不从半成品恢复', async t => {
  const input = fixture(t);
  const { root } = input;
  await recordProof(input);
  const expanded = { ...input, binding: { ...binding, base: '5'.repeat(40) }, profile: 'full-macos', reuse: true };
  await assert.rejects(recordProof({ ...expanded, executeStep(command, opts) {
    if (command.includes('test:unit')) throw new Error('different lane');
    executeStep(command, opts);
  } }), /unit 失败/);
  assert.throws(() => readProof(root, binding, gate));
  await assert.rejects(recordProof(input), /完整重验/);
  await assert.rejects(recordProof(expanded), /同树证据/);
  const passed = await recordProof({ ...expanded, reuse: false });
  assert.deepEqual(readProof(root, expanded.binding, gate), passed);
});

test('规则变化只接受可信主干 Full；环境、原件、链接或旧 schema 失效不可补验', async t => {
  const input = fixture(t);
  const { root } = input;
  const merge = { ...input, profile: 'full-macos', binding: { ...binding, base: null, requiredScope: scopes, mainOnly: false } };
  await recordProof(merge);
  const changed = { ...binding, mainOnly: true };
  assert.throws(() => readProof(root, changed, gate));
  await assert.rejects(recordProof({ ...input, sha, binding: changed }), /可信主干/);
  await assert.rejects(recordProof({ ...input, sha, gate, binding: changed, reuse: true }), /同树证据/);
  const main = { ...input, sha, binding: changed, profile: 'full-macos' };
  const passed = await recordProof(main);
  verifyPreviewProof(readProof(root, changed, gate), gate);
  assert.throws(() => readProof(root, changed, { ...gate, head: sha, sha: head }));
  for (const extra of [{ environment: ['other'] }, { lock: head }, { rulesHash: head }, { schema: 2 }]) {
    const invalid = { ...changed, ...extra };
    assert.throws(() => readProof(root, invalid, gate));
    await assert.rejects(recordProof({ ...main, binding: invalid, reuse: true }));
  }
  if (process.platform === 'darwin') {
    const changedBrowser = join(process.env.PLAYWRIGHT_BROWSERS_PATH, 'chromium-2');
    mkdirSync(changedBrowser);
    assert.throws(() => readProof(root, changed, gate));
    rmSync(changedBrowser, { recursive: true });
    assert.deepEqual(readProof(root, changed, gate), passed);
  }
  const reporter = join(root, passed.attempt, 'host/reporter.mjs');
  rmSync(reporter);
  symlinkSync(new URL('../lib/verify-node-reporter.mjs', import.meta.url), reporter);
  assert.throws(() => readProof(root, changed, gate));
});

test('按键互斥，锁或 running 记录易主不覆盖，残锁阻止复用', async t => {
  for (const suffix of ['.lock', '.json']) {
    const input = fixture(t);
    const { root } = input;
    await recordProof(input);
    let target;
    await assert.rejects(recordProof({ ...input, async prepare() {
      assert.throws(() => readProof(root, binding, gate));
      await assert.rejects(recordProof(input), /占用/);
      target = path(root, suffix);
      writeFileSync(target, json({ status: 'running', attempt: 'foreign' }));
      return input.prepare();
    } }), /归属/);
    assert.equal(JSON.parse(readFileSync(target)).attempt, 'foreign');
    await assert.rejects(recordProof(input), /占用/);
    assert.throws(() => readProof(root, binding, gate));
  }
});

test('任一组失败仍收齐其他已启动组，先保留首轮失败报告，绝不进入打包', async t => {
  const input = fixture(t);
  const calls = [];
  await assert.rejects(recordProof({ ...input, profile: 'full-macos', async executeStep(command, options) {
    const lane = options.env.PI_AIR_VITEST_LANE;
    calls.push(command.join(' '));
    executeStep(command, options);
    if (lane === 'app') throw new Error('失败');
    if (lane === 'layout') {
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(path(input.root, '.lock'));
      calls.push('layout completed');
    }
  } }), /app 失败/);
  assert.ok(calls.includes('layout completed'));
  assert.ok(!calls.some(cmd => cmd.includes('--prefetch')));
  const result = JSON.parse(readFileSync(path(input.root, '.json')));
  assert.equal(result.status, 'failed');
  assert.ok(readFileSync(join(input.root, result.attempt, 'app/report.json')).length > 0);
});

test('Host 文件并发只限制高核数 macOS arm64，两档取证保留相同本机参数，不污染远端投影和其他套件', () => {
  for (const cores of [8, 10]) assert.deepEqual(hostTestFlags('darwin', 'arm64', cores), ['--test-concurrency=6']);
  for (const args of [['darwin', 'arm64', 4], ['darwin', 'arm64', 7], ['darwin', 'x64', 10], ['linux', 'arm64', 10]]) {
    assert.deepEqual(hostTestFlags(...args), []);
  }
  for (const profile of ['scoped', 'full-macos']) {
    const steps = verificationStages(['host', 'relay'], profile).flat(2);
    const host = steps.find(step => step.id === 'host');
    const { command } = invocation(host, tmpdir());
    assert.deepEqual(command.slice(0, command.indexOf('--test-reporter=spec')), ['node', '--test', ...hostTestFlags()]);
    assert.equal(command.at(-1), 'test/*.test.mjs');
    assert.ok(!host.command.some(arg => arg.startsWith('--test-concurrency')));
    for (const step of steps.filter(step => step.kind === 'node' && step !== host)) {
      assert.ok(!invocation(step, tmpdir()).command.some(arg => arg.startsWith('--test-concurrency')));
    }
  }
});

test('Host 取证绑定实际并发参数，远端只核对跨平台命令', async t => {
  const input = fixture(t);
  const scoped = { ...binding, requiredScope: ['host'] };
  const proof = await recordProof({ ...input, binding: scoped });
  verifyPreviewProof(proof, gate);
  assert.ok(!proof.binding.commands.flat().some(arg => arg.startsWith('--test-concurrency')));
  const file = path(input.root, '.json');
  const record = JSON.parse(readFileSync(file));
  const { command } = record.results.host.action;
  const flags = hostTestFlags();
  assert.deepEqual(command.filter(arg => arg.startsWith('--test-concurrency')), flags);
  // 有上限时删掉，没有上限时伪造一项，两种平台都必须拒绝篡改。
  if (flags.length) command.splice(command.indexOf(flags[0]), 1);
  else command.splice(command.indexOf('--test') + 1, 0, '--test-concurrency=6');
  writeFileSync(file, json(record));
  assert.throws(() => readProof(input.root, scoped, gate), /缺失或失效/);
});

test('CI Quick 真实命令顺序、零重试与守卫；实际参数、日志或原始报告变化失效', async t => {
  const input = fixture(t);
  const { root } = input;
  const env = { PR_BASE: head, GITHUB_SHA: sha };
  const opts = { cwd: root, env, attemptDir: root, executeStep };
  await runQuick(opts);
  const steps = quickSteps(head, sha);
  assert.deepEqual(steps.map(s => s.id), ['install', 'diff', 'typecheck', 'lint', 'build', 'unit']);
  assert.ok(steps[0].command.includes('--frozen-lockfile'));
  assert.ok(steps.at(-1).command.includes('--passWithNoTests=false'));
  const all = verificationStages(['quick'], 'full-macos').flat(2);
  for (const step of all.filter(s => s.kind === 'playwright')) {
    assert.ok(step.command.includes('--retries=0') && step.command.includes('--reporter=list,json'));
  }
  const smoke = all.find(s => s.id === 'packed').command;
  assert.deepEqual(smoke.slice(-2), ['host/test/manual/packed-host-smoke.mjs', '--prefetch']);
  assert.ok(smoke.indexOf('--test-reporter=spec') > 0);
  const proof = await recordProof(input);
  const file = path(root, '.json');
  const record = JSON.parse(readFileSync(file));
  const report = join(root, proof.attempt, 'unit/report.json');
  writeFileSync(report, `${json(vitest)}\n`);
  assert.throws(() => readProof(root, binding, gate));
  writeFileSync(report, json(vitest));
  record.results.unit.action.command.pop();
  writeFileSync(file, json(record));
  assert.throws(() => readProof(root, binding, gate));
  await assert.rejects(runQuick({ ...opts, attemptDir: fixture(t).root, executeStep() {} }), /unit 失败/);
});
