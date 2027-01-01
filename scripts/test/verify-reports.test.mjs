import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readReport } from '../lib/verify-reports.mjs';

const reporter = fileURLToPath(new URL('../lib/verify-node-reporter.mjs', import.meta.url));
const summary = (passed, skipped = 0) => ({ passed, failed: 0, skipped });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-air-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(name, value) {
      const path = join(root, name);
      writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
      return path;
    },
  };
}

function nodeRun(root, report, args) {
  const result = spawnSync(process.execPath, [
    `--test-reporter=${reporter}`, `--test-reporter-destination=${report}`, ...args,
  ], { cwd: root, env: { HOME: root }, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  return result;
}

for (const form of ['test', 'entry']) {
  test(`Node ${form} 捕获通过、失败、零用例和全跳过；直接入口保留 --prefetch`, t => {
    const f = fixture(t);
    const empty = f.write('empty.mjs', 'export {};');
    const args = (source, ...extra) => form === 'test' ? ['--test', source, ...extra] : [source, '--prefetch'];
    const prefix = `import test from 'node:test';\n${form === 'entry' ? "if (process.argv[2] !== '--prefetch') throw Error('missing --prefetch');" : ''}\n`;
    for (const [name, source, exit, expected] of [
      ['pass', `test('pass', () => {}); test.skip('skip', () => {}); test.todo('known issue', () => { throw Error('TODO'); });`, 0, summary(1, 2)],
      ['fail', `test('pass', () => {}); test('fail', () => { throw Error('boom'); });`, 1, /失败或取消/],
      ['all-skip', `test.skip('skip', () => {});`, 0, /没有实际通过/],
      ['empty', '', 0, /没有实际通过|无法读取有效 JSON/],
    ]) {
      const dest = join(f.root, `${name}.json`);
      const path = f.write(`${name}.mjs`, prefix + source);
      // --test 会把未注册测试的文件计为通过的占位项，不能误算。
      const run = nodeRun(f.root, dest, args(path, ...(name === 'pass' ? [empty] : [])));
      assert.equal(run.status, exit, run.stderr);
      if (expected instanceof RegExp) assert.throws(() => readReport('node', dest), expected);
      else assert.deepEqual(readReport('node', dest), expected);
    }
  });
}

test('Host 日常测试入口透传用例路径与退出码，不漏报失败', t => {
  const f = fixture(t);
  const entry = fileURLToPath(new URL('../lib/verify-host-tests.mjs', import.meta.url));
  for (const [name, body, code] of [['pass', '', 0], ['fail', "throw Error('expected failure');", 1]]) {
    const file = f.write(`${name}.test.mjs`, `import test from 'node:test';test('host-${name}', () => { ${body} });`);
    const run = spawnSync(process.execPath, [entry, file], { cwd: f.root, env: { HOME: f.root }, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(run.error);
    assert.equal(run.status, code, run.stderr);
    assert.ok(run.stdout.includes(`host-${name}`), run.stdout);
    assert.ok(!run.stdout.includes(`host-${name === 'pass' ? 'fail' : 'pass'}`), run.stdout);
  }
});

test('Node 即使已有文件通过，仍拒绝另一个文件加载失败', t => {
  const f = fixture(t);
  const pass = f.write('pass.mjs', "import test from 'node:test'; test('pass', () => {});");
  const bad = f.write('fail.mjs', "throw new Error('file failed before running tests');");
  const dest = join(f.root, 'report.json');
  const run = nodeRun(f.root, dest, ['--test', pass, bad]);
  assert.equal(run.status, 1, run.stderr);
  assert.throws(() => readReport('node', dest), /失败或取消/);
});

function vitestFile(root, path, ...statuses) {
  return {
    name: join(root, path), status: 'passed', message: '',
    assertionResults: statuses.map(status => ({ status, failureMessages: [] })),
  };
}

function vitestReport(...testResults) {
  const assertions = testResults.flatMap(file => file.assertionResults);
  const count = status => assertions.filter(test => test.status === status).length;
  return {
    success: true, snapshot: { failure: false }, testResults,
    numFailedTestSuites: 0, numFailedTests: 0, numTotalTests: assertions.length,
    numPassedTests: count('passed'), numPendingTests: count('skipped'), numTodoTests: count('todo'),
  };
}

test('Vitest 守卫按 pwa/ 下完整相对路径匹配，且文件中必须有实际通过的断言', t => {
  const f = fixture(t);
  const guard = 'src/guard.node.test.ts';
  const regular = vitestFile(f.root, 'pwa/src/regular.node.test.ts', 'passed', 'skipped', 'todo');
  const actual = vitestFile(f.root, `pwa/${guard}`, 'passed');
  const read = (report, guards = [guard]) => readReport('vitest', f.write('report.json', report), guards);
  assert.deepEqual(read(vitestReport(regular, actual)), summary(2, 2));
  for (const file of [
    vitestFile(f.root, `pwa/${guard}`, 'skipped', 'todo'),
    vitestFile(f.root, `other-pwa/${guard}`, 'passed'),
    vitestFile(f.root, `pwa/another/${guard}`, 'passed'),
  ]) assert.throws(() => read(vitestReport(regular, file)), /守卫未实际通过/);
  assert.throws(() => read(vitestReport(regular)), /守卫未实际通过/);
  assert.throws(() => read(vitestReport(regular, actual), [`../${guard}`]), /守卫路径无效/);
});

test('Vitest 拒绝空、全跳、失败、未完成和伪造的通过总计', t => {
  const f = fixture(t);
  const regular = vitestFile(f.root, 'pwa/src/file.node.test.ts', 'passed');
  const valid = vitestReport(regular);
  for (const report of [
    vitestReport(),
    vitestReport(vitestFile(f.root, 'pwa/src/file.node.test.ts', 'skipped', 'todo')),
    { ...valid, numFailedTests: 1 },
    { ...valid, numFailedTestSuites: 1 },
    { ...valid, success: false },
    { ...valid, snapshot: { failure: true } },
    vitestReport({ ...regular, status: 'failed' }),
    vitestReport(regular, vitestFile(f.root, 'pwa/src/failed.node.test.ts', 'failed')),
    vitestReport(regular, vitestFile(f.root, 'pwa/src/queued.node.test.ts', 'pending')),
    { ...valid, numPassedTests: 100 },
  ]) assert.throws(() => readReport('vitest', f.write('report.json', report)), /vitest 测试报告/);
});

const playwrightCase = (status = 'passed') => ({
  status: status === 'skipped' ? 'skipped' : 'expected', expectedStatus: status,
  projectId: 'desktop', results: [{ status, retry: 0, errors: [] }],
});

function playwrightReport(tests = [playwrightCase(), playwrightCase('skipped')]) {
  return {
    config: { projects: [{ id: 'desktop', retries: 0 }, { id: 'mobile', retries: 0 }] },
    errors: [], stats: {
      expected: tests.filter(test => test.status === 'expected').length,
      skipped: tests.filter(test => test.status === 'skipped').length,
      unexpected: 0, flaky: 0,
    },
    suites: tests.length ? [{ specs: [], suites: [{ specs: [{ ok: true, tests }] }] }] : [],
  };
}

test('Playwright 核对实际用例、正常跳过与重试、失败、错误和不稳定结果', t => {
  const f = fixture(t);
  const read = report => readReport('playwright', f.write('report.json', report));
  const valid = playwrightReport();
  assert.deepEqual(read(valid), summary(1, 1));
  for (const report of [
    playwrightReport([]), playwrightReport([playwrightCase('skipped')]),
    { ...valid, suites: [], stats: { ...valid.stats, expected: 1 } },
    { ...valid, config: { projects: [] } },
    { ...valid, config: { projects: [{ retries: 0 }, { retries: 1 }] } },
    { ...valid, errors: [{ message: 'global failure' }] },
    { ...valid, stats: { ...valid.stats, unexpected: 1 } },
    { ...valid, stats: { ...valid.stats, flaky: 1 } },
    playwrightReport([playwrightCase('failed')]),
    playwrightReport([playwrightCase(), { ...playwrightCase('skipped'), results: [{ status: 'interrupted', retry: 0, errors: [] }] }]),
    playwrightReport([{ ...playwrightCase(), results: [{ status: 'passed', retry: 1, errors: [] }] }]),
    playwrightReport([{ ...playwrightCase(), results: [{ status: 'passed', retry: 0, errors: [{ message: 'unexpected' }] }] }]),
  ]) assert.throws(() => read(report), /playwright 测试报告/);
});

test('读取异常、无效 JSON、跨报告类型和缺失字段一律拒绝，错误不含绝对报告路径', t => {
  const f = fixture(t);
  for (const kind of ['node', 'vitest', 'playwright']) {
    assert.throws(() => readReport(kind, 'relative.json'), /绝对报告路径/);
    for (const path of [join(f.root, 'missing.json'), f.write('empty.json', ''), f.write('invalid.json', '{'), f.write('bad.json', {}),
      f.write('null.json', 'null'), f.write('array.json', '[]')]) {
      assert.throws(() => readReport(kind, path), error => !error.message.includes(path));
    }
  }
  const path = f.write('playwright.json', playwrightReport());
  assert.throws(() => readReport('node', path), /格式无效/);
  assert.throws(() => readReport('unknown', path), /未知测试报告类型/);
});
