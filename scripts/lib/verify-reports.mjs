import { readFileSync } from 'node:fs';
import { isAbsolute, normalize, sep } from 'node:path';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const emptySummary = () => ({ passed: 0, failed: 0, skipped: 0 });

function requireReport(condition, kind, reason) {
  if (!condition) throw new Error(`${kind} 测试报告：${reason}`);
}

function nodeCounts(result) {
  const kind = 'node';
  requireReport(isObject(result?.counts), kind, '缺少运行统计');
  const { tests, passed, failed, skipped, cancelled, todo } = result.counts;
  requireReport([tests, passed, failed, skipped, cancelled, todo].every(isCount) &&
    tests === passed + failed + skipped + cancelled + todo, kind, '运行统计不一致');
  requireReport(result.success === true && failed === 0 && cancelled === 0, kind, '存在失败或取消');
  return { passed, skipped: skipped + todo };
}

function readNode(report) {
  const kind = 'node';
  requireReport(report.format === 'pi-air-node-test-v1' && Array.isArray(report.files) &&
    (report.run === null || isObject(report.run)), kind, '格式无效');
  // 总计核对进程级失败，但不拿它的占位用例当作实际通过。
  const run = report.run === null ? null : nodeCounts(report.run);
  const summary = emptySummary();
  for (const file of report.files) {
    const { passed, skipped } = nodeCounts(file);
    summary.passed += passed;
    summary.skipped += skipped;
  }
  requireReport(run === null || (run.passed >= summary.passed && run.skipped === summary.skipped), kind, '文件统计与总计不一致');
  return summary;
}

function readVitest(report, guards) {
  const kind = 'vitest';
  requireReport(Array.isArray(report.testResults), kind, '缺少测试文件结果');
  requireReport(report.success === true && report.numFailedTests === 0 && report.numFailedTestSuites === 0 &&
    report.snapshot?.failure === false, kind, '存在失败或运行未成功');
  const missing = new Set(guards.map(guard => `/pwa/${guard}`));
  const summary = emptySummary();
  let todo = 0;
  for (const file of report.testResults) {
    requireReport(typeof file?.name === 'string' && isAbsolute(file.name) && Array.isArray(file.assertionResults),
      kind, '测试文件结果格式无效');
    requireReport(file.status === 'passed' && file.message === '', kind, '存在失败的测试文件');
    const priorPassed = summary.passed;
    for (const assertion of file.assertionResults) {
      requireReport(Array.isArray(assertion?.failureMessages) && assertion.failureMessages.length === 0,
        kind, '存在断言错误或断言格式无效');
      switch (assertion.status) {
        case 'passed': summary.passed += 1; break;
        case 'skipped': summary.skipped += 1; break;
        case 'todo': todo += 1; break;
        default: throw new Error(`${kind} 测试报告：存在失败、未完成或未知的断言状态`);
      }
    }
    if (summary.passed > priorPassed && missing.size) {
      const name = normalize(file.name).split(sep).join('/');
      for (const guard of missing) if (name.endsWith(guard)) missing.delete(guard);
    }
  }
  requireReport(report.numPassedTests === summary.passed && report.numPendingTests === summary.skipped &&
    report.numTodoTests === todo && report.numTotalTests === summary.passed + summary.skipped + todo,
  kind, '断言结果与总计不一致');
  requireReport(missing.size === 0, kind, '有指定守卫未实际通过');
  summary.skipped += todo;
  return summary;
}

function countPlaywrightTest(test, summary) {
  const kind = 'playwright';
  requireReport(Array.isArray(test?.results) && test.results.length <= 1, kind, '用例结果无效或有重试');
  for (const result of test.results) {
    requireReport(result?.retry === 0 && Array.isArray(result.errors) && result.errors.length === 0 &&
      result.error === undefined, kind, '存在用例错误或重试');
  }
  const [result] = test.results;
  if (test.status === 'skipped' && (!result || result.status === 'skipped')) {
    summary.skipped += 1;
    return;
  }
  // stats.expected 还包括 test.fail 的预期失败，不等同真正通过。
  requireReport(test.status === 'expected' && test.expectedStatus === 'passed' && result?.status === 'passed',
    kind, '存在非通过、非跳过的用例');
  summary.passed += 1;
}

function readPlaywright(report) {
  const kind = 'playwright';
  const { config, errors, stats, suites } = report;
  requireReport(Array.isArray(config?.projects) && config.projects.length > 0 &&
    config.projects.every(project => project?.retries === 0), kind, '缺少项目配置或重试不为零');
  requireReport(Array.isArray(errors) && errors.length === 0 && stats?.unexpected === 0 && stats.flaky === 0,
    kind, '存在运行错误、意外结果或不稳定用例');
  requireReport(Array.isArray(suites), kind, '缺少测试套件结果');
  const summary = emptySummary();
  const pending = [...suites];
  while (pending.length) {
    const suite = pending.pop();
    requireReport(Array.isArray(suite?.specs) && (suite.suites === undefined || Array.isArray(suite.suites)),
      kind, '测试套件格式无效');
    for (const child of suite.suites ?? []) pending.push(child);
    for (const spec of suite.specs) {
      requireReport(spec?.ok === true && Array.isArray(spec.tests) && spec.tests.length > 0, kind, '用例组无效或失败');
      for (const test of spec.tests) countPlaywrightTest(test, summary);
    }
  }
  requireReport(stats.expected === summary.passed && stats.skipped === summary.skipped, kind, '用例结果与总计不一致');
  return summary;
}

export function readReport(kind, path, guards = []) {
  if (kind !== 'node' && kind !== 'vitest' && kind !== 'playwright') throw new Error('未知测试报告类型');
  requireReport(typeof path === 'string' && isAbsolute(path), kind, '需要绝对报告路径');
  requireReport(Array.isArray(guards) && (kind === 'vitest' || guards.length === 0) &&
    guards.every(guard => typeof guard === 'string' && !guard.includes('\\') && !isAbsolute(guard) &&
      guard.split('/').every(part => part !== '' && part !== '.' && part !== '..')), kind, '守卫路径无效');
  let report;
  try {
    report = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`${kind} 测试报告：无法读取有效 JSON`);
  }
  requireReport(isObject(report), kind, '格式无效');
  const summary = kind === 'node' ? readNode(report) : kind === 'vitest' ? readVitest(report, guards) : readPlaywright(report);
  requireReport(isCount(summary.passed) && isCount(summary.skipped) && summary.passed > 0, kind, '没有实际通过的用例');
  return summary;
}
