import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startTiming, summarizeTiming } from '../lib/channel-timing.mjs';

const EPOCH = Date.parse('2025-02-01T00:00:00Z');
const at = seconds => EPOCH + seconds * 1000;
const iso = seconds => new Date(at(seconds)).toISOString();
const REPO = 'yefengr/pi-deck';
const job = ordinal => `job-00000000-0000-4000-8000-${String(ordinal).padStart(12, '0')}`;
const CLI = fileURLToPath(new URL('../lib/channel-timing.mjs', import.meta.url));

function fixture(t, { pr = 139, squashAt = 105, missingHead = false } = {}) {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'air-channel-timing-test-'));
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
  const checkout = join(dir, 'checkout');
  mkdirSync(checkout);
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  function git(args, date) {
    return execFileSync('git', args, { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: {
      ...env, ...(date && { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
    } }).trim();
  }
  git(['init', '--quiet']);
  git(['commit', '--quiet', '--allow-empty', '-m', 'Final approved head'], iso(0));
  const head = missingHead ? 'd'.repeat(40) : git(['rev-parse', 'HEAD']);
  git(['commit', '--quiet', '--allow-empty', '-m', `Squash #${pr}`], iso(squashAt));
  const sha = git(['rev-parse', 'HEAD']);
  const root = join(dir, 'evidence');
  process.chdir(checkout);
  t.mock.timers.enable({ apis: ['Date'], now: EPOCH });
  const now = seconds => t.mock.timers.setTime(at(seconds));
  const input = { action: 'publish', channel: 'preview', repo: REPO, sha, head, pr: String(pr), run: '73', attempt: '1',
    legacy: '/private/config/secret-legacy-path', runtime: '/private/config/secret-runtime-path' };
  const plan = { channel: 'preview', sha, generation: 9, job: job(1), version: '1.0.0-rc.9', wrapHost: false };
  const github = { repo: REPO, id: 87, tag: `air-v${plan.version}`, sha, prerelease: true, download: { sensitivePath: '/private/config' } };
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [CLI, ...args, '--root', root], { cwd: dir, env, encoding: 'utf8' }));
  const manual = (kind, start, end, ...args) => cli('add', '--sha', sha, '--kind', kind, '--start', iso(start), '--end', iso(end), ...args);
  const publish = (seconds, prepare, resume) => {
    now(seconds);
    const timing = startTiming({ ...input, ...(resume && { resume, attempt: '2' }) }, root);
    timing.mark('start', {});
    timing.mark('plan', prepare);
    return timing;
  };
  const receipt = (start, end, result, generation = plan.generation) => {
    now(start);
    const timing = startTiming({ action: 'receipt', generation }, root);
    now(end);
    timing.finish(result);
  };
  return { dir, root, now, input, plan, github, publish, receipt, manual, report: () => cli('report', '--sha', sha) };
}

const removeWrapHost = ({ job, channel, sha, generation, version }) => ({ job, channel, sha, generation, version });
const recordStep = (timing, name, start, end, ok = true) => timing.mark('step', { name, start: at(start), ms: at(end) - at(start), ok });

// 用历史时长校准口径，起止偏移为合成值，不导入旧证明或冒充新测量。
test('RC.9 历史耗时回放：两次续办、并行验证与人工空档都算入总墙钟', t => {
  const f = fixture(t, { squashAt: 1200 });
  f.manual('ci', 15, 1134, '--run', '73', '--attempt', '1', '--status', 'success');
  for (const [start, duration] of [[30, 2449], [2500, 1678]]) {
    f.now(start);
    const verify = startTiming({ action: 'verify', mode: 'fast', sha: f.input.head }, f.root);
    f.now(start + duration);
    verify.finish({ status: 'passed' });
  }
  for (const [index, start, github] of [[1, 4300, 6.176], [2, 4800, 282.157], [3, 6400, 329.442]]) {
    const plan = { ...f.plan, generation: 7, job: job(index), wrapHost: true };
    const attempt = f.publish(start, plan, index > 1 ? job(index - 1) : undefined);
    attempt.mark('gate', { mode: 'full', runId: '73', attempt: '1' });
    recordStep(attempt, 'github', start + 120, start + 120 + github, index === 3);
    f.now(start + 121 + github);
    attempt.finish({ ...plan, status: index === 3 ? 'dispatched' : 'failed', github: f.github });
    if (index === 3) f.receipt(6935, 6936, { ...plan, status: 'success', github: f.github }, 7);
  }
  const [sample] = f.report().samples;
  assert.equal(sample.wallMs, 6_936_000);
  assert.equal(sample.resumes, 2);
  assert.equal(sample.longestCiMs, 1_119_000);
  assert.deepEqual(sample.attempts.flatMap(a => a.steps.map(s => s.ms)), [6176, 282157, 329442]);
});

test('Quick 模拟：取最终 PR head 而非 squash，用独立成功回执结束，区分等待和未知空档', t => {
  const f = fixture(t);
  const success = { ...removeWrapHost(f.plan), status: 'success', github: f.github };
  f.now(20);
  const verify = startTiming({ action: 'verify', mode: 'fast', sha: f.input.head }, f.root);
  verify.mark('start', {});
  f.now(75);
  recordStep(verify, 'local-proof', 21, 74);
  verify.finish({ status: 'passed', logs: ['/private/config'] });
  f.manual('ci', 15, 100, '--run', '73', '--attempt', '1', '--status', 'success');
  f.manual('human', 105, 120);

  const publication = f.publish(130, f.plan);
  publication.mark('gate', { mode: 'quick', runId: '73', attempt: '1', headAt: at(111) });
  recordStep(publication, 'github-links', 151, 155);
  f.now(195);
  publication.finish({ ...removeWrapHost(f.plan), status: 'dispatched', github: f.github, receipt: success });
  assert.equal(f.report().samples[0].wallMs, null);

  f.receipt(201, 205, null);
  f.receipt(207, 211, { ...success, status: 'pending' });
  f.receipt(213, 215, { ...success, job: job(99) });
  f.receipt(216, 218, { ...success, generation: 10 });
  f.receipt(219, 221, { ...success, version: '1.0.0-rc.90' });
  f.receipt(222, 224, { ...success, sha: 'e'.repeat(40) });
  f.receipt(225, 227, { ...success, channel: 'stable' });
  f.receipt(228, 230, { ...success, github: { ...f.github, id: 88 } });
  f.receipt(231, 233, { ...success, github: { ...f.github, repo: 'yefengr/pi-air' } });
  f.receipt(234, 236, { ...success, attemptedGeneration: 8 });
  f.receipt(237, 239, success, 10);
  assert.equal(f.report().samples[0].wallMs, null);

  f.receipt(244, 250, { receipt: success });
  f.receipt(254, 260, success);
  const report = f.report();
  const [sample] = report.samples;
  assert.equal(sample.finalHeadAt, at(0));
  assert.deepEqual(sample.finalHeadTimeSources, ['local-git']);
  assert.equal(sample.observedSuccessAt, at(250));
  assert.equal(sample.wallMs, 250_000);
  assert.equal(sample.knownMs, 175_000); // CI 与本机取证重叠，不重复累加。
  assert.equal(sample.unknownMs, 75_000);
  assert.equal(sample.longestCiMs, 85_000);
  assert.equal(sample.detailsMs.anonymousDownload, 4_000);
  assert.deepEqual(sample.human.map(row => [row.source, row.startedAt, row.finishedAt]), [['manual', at(105), at(120)]]);
  assert.equal(report.receiptQueries[0].status, 'missing');
  assert.deepEqual(report.receiptQueries.filter(row => row.match).map(row => row.status), ['pending', 'success', 'success']);
  assert.deepEqual(report.totals['quick/reuse-host'], { samples: 1, measured: 1, within3Min: 0, within5Min: 1, longestCiMs: 85_000 });
  assert.equal(lstatSync(f.root).mode & 0o777, 0o700);
  for (const name of readdirSync(f.root)) {
    const path = join(f.root, name);
    assert.equal(lstatSync(path).mode & 0o777, 0o600);
    assert.doesNotMatch(readFileSync(path, 'utf8'), /\/private\/config/u);
  }
  process.chdir(f.dir);
  rmSync(join(f.dir, 'checkout'), { recursive: true });
  assert.equal(f.report().samples[0].wallMs, 250_000);
});

test('Full 模拟：新 Host 两轮 CI、保留失败、显式续办、双架构墙钟和对账', t => {
  const f = fixture(t, { pr: 140, squashAt: 205 });
  const plan = { ...f.plan, generation: 10, version: '1.0.0-rc.10', wrapHost: true };
  f.manual('ci', 20, 80, '--run', '73', '--attempt', '1', '--status', 'failed');
  f.manual('ci', 110, 205, '--run', '73', '--attempt', '2', '--status', 'success');
  f.manual('human', 95, 110);
  f.manual('human', 335, 360);

  const failed = f.publish(210, plan);
  failed.mark('gate', { mode: 'full', runId: 73, attempt: 2 });
  recordStep(failed, 'github-reconcile-assets', 240, 250);
  recordStep(failed, 'github-upload-arm64', 251, 280);
  recordStep(failed, 'github-upload-x64', 280, 320, false);
  f.now(330);
  failed.finish({ status: 'failed' });

  const next = { ...plan, job: job(2) };
  const resumed = f.publish(380, next, plan.job);
  resumed.mark('gate', { mode: 'full', runId: 73, attempt: 2 });
  recordStep(resumed, 'github-upload-x64', 390, 410);
  recordStep(resumed, 'github-reconcile-public', 411, 423);
  recordStep(resumed, 'github-reconcile-nested', 413, 417);
  recordStep(resumed, 'download-arm64', 425, 437);
  recordStep(resumed, 'download-x64', 425, 442);
  f.now(450);
  const github = { ...f.github, tag: 'air-v1.0.0-rc.10' };
  resumed.finish({ ...removeWrapHost(next), status: 'dispatched', github });
  f.receipt(510, 520, { ...removeWrapHost(next), status: 'success', github }, plan.generation);

  const report = f.report();
  assert.equal(report.samples.length, 1);
  const [sample] = report.samples;
  assert.equal(sample.pr, 140);
  assert.equal(sample.wallMs, 520_000);
  assert.equal(sample.longestCiMs, 95_000);
  assert.deepEqual(sample.ci.map(row => [row.attempt, row.status]), [[1, 'failed'], [2, 'success']]);
  assert.equal(sample.resumes, 1);
  assert.equal(sample.missingResumeHistory, false);
  assert.deepEqual(sample.attempts.map(row => [row.plan.job, row.status]), [[job(1), 'failed'], [job(2), 'dispatched']]);
  assert.equal(sample.attempts[0].steps.find(row => row.name === 'github-upload-x64').ok, false);
  assert.deepEqual(sample.detailsMs, { githubUpload: 89_000, anonymousDownload: 17_000, githubReconcile: 22_000 });
  assert.equal(sample.unknownMs, 125_000);
  assert.equal(report.totals['full/wrap-host'].within5Min, 0);
});

test('未知 head 不用 squash 补齐；中断和缺旧记录的续办保持可见', t => {
  const f = fixture(t, { missingHead: true });
  const unplanned = startTiming(f.input, f.root);
  unplanned.mark('start', {});
  const timing = f.publish(130, f.plan, job(99));
  recordStep(timing, 'packages', 140, 152);
  const success = { ...removeWrapHost(f.plan), status: 'success', github: f.github };
  f.receipt(170, 180, success);
  const report = summarizeTiming(f.root, f.input.sha);
  const [sample] = report.samples;
  assert.equal(sample.finalHeadAt, null);
  assert.equal(sample.wallMs, null);
  assert.equal(sample.observedSuccessAt, at(180));
  assert.equal(sample.unknownMs, null);
  assert.equal(sample.attempts[0].status, 'incomplete');
  assert.equal(sample.missingResumeHistory, true);
  assert.equal(sample.resumes, 1);
  assert.equal(report.unplanned[0].status, 'incomplete');
});

test('本机没有最终 PR head 时只用门禁核验后的 GitHub head 时间补齐', t => {
  const f = fixture(t, { missingHead: true });
  const timing = f.publish(130, f.plan);
  timing.mark('gate', { mode: 'full', runId: 73, attempt: 1, headAt: iso(10) });
  assert.equal(f.report().samples[0].finalHeadAt, null);
  timing.mark('gate', { mode: 'full', runId: 73, attempt: 1, headAt: at(10) });
  f.now(150);
  timing.finish({ ...removeWrapHost(f.plan), status: 'dispatched', github: f.github });
  f.receipt(170, 180, { ...removeWrapHost(f.plan), status: 'success', github: f.github });
  const [sample] = f.report().samples;
  assert.equal(sample.finalHeadAt, at(10));
  assert.deepEqual(sample.finalHeadTimeSources, ['github-gate']);
  assert.equal(sample.wallMs, 170_000);
});

function stableFixture(t) {
  const f = fixture(t);
  const { sha } = f.input;
  const repo = 'yefengr/pi-air';
  const version = '1.0.0';
  const input = { action: 'publish', channel: 'stable', repo, sha, promoteGeneration: f.plan.generation, target: version };
  const plan = { channel: 'stable', sha, version, generation: 10, job: job(10), wrapHost: true };
  const github = { repo, id: 95, tag: `air-v${version}`, sha, prerelease: false, download: { sensitivePath: '/private/config' } };
  const attempt = (seconds, args = {}) => {
    f.now(seconds);
    const timing = startTiming({ ...input, ...args }, f.root);
    timing.mark('start');
    return timing;
  };
  const result = (actualPlan = plan, status = 'success', release = github) => ({ ...removeWrapHost(actualPlan), status, github: release });
  const receipt = (start, end, response = result(), generation = plan.generation) => f.receipt(start, end, response, generation);
  return { ...f, previewPlan: f.plan, previewGitHub: f.github, input, plan, github, attempt, result, receipt };
}

test('Stable 从同一已授权目标首次执行独立计时：失败、空档、阶段墙钟和匹配回执，不吸收 Preview 证据', t => {
  const f = stableFixture(t);
  const preview = f.publish(10, f.previewPlan);
  f.now(40);
  preview.finish({ ...removeWrapHost(f.previewPlan), status: 'dispatched', github: f.previewGitHub });
  f.receipt(41, 42, { ...removeWrapHost(f.previewPlan), status: 'success', github: f.previewGitHub }, f.previewPlan.generation);
  f.manual('ci', 55, 70, '--run', '73', '--attempt', '1', '--status', 'success');
  f.manual('human', 71, 80);
  f.now(56);
  const verify = startTiming({ action: 'verify', sha: f.input.sha, mode: 'fast' }, f.root);
  f.now(80);
  verify.finish({ status: 'passed' });

  const failed = f.attempt(49);
  f.now(50);
  failed.mark('start'); // 重复标记不重置首次起点。
  recordStep(failed, 'baseline', 49, 51);
  recordStep(failed, 'source', 51, 54, false);
  f.now(54);
  failed.finish({ status: 'failed' });
  const publish = f.attempt(80, { legacy: '/private/config' });
  recordStep(publish, 'baseline', 80, 82);
  recordStep(publish, 'source', 82, 85);
  recordStep(publish, 'preflight', 85, 89);
  f.now(89);
  publish.mark('plan', f.plan);
  publish.mark('gate', { mode: 'full', runId: 73, attempt: 1, headAt: at(0) });
  recordStep(publish, 'verify', 90, 92);
  recordStep(publish, 'packages', 89, 100);
  recordStep(publish, 'smoke', 100, 105);
  recordStep(publish, 'replay', 105, 109);
  recordStep(publish, 'upload', 109, 110);
  recordStep(publish, 'reserve', 110, 111);
  recordStep(publish, 'github-upload-arm64', 111, 117);
  recordStep(publish, 'github-upload-x64', 113, 119);
  recordStep(publish, 'github-reconcile-public', 119, 120);
  recordStep(publish, 'download-arm64', 120, 122);
  recordStep(publish, 'download-legacy-x64', 121, 123);
  recordStep(publish, 'github-links', 120, 123);
  recordStep(publish, 'github', 111, 123);
  recordStep(publish, 'dispatch', 123, 124);
  f.now(124);
  publish.finish({ ...f.result(f.plan, 'dispatched'), receipt: f.result(), times: { source: 987_654 } });
  assert.equal(f.report().stable.samples[0].wallMs, null);

  f.receipt(126, 127, null);
  f.receipt(128, 129, { ...f.result(), status: 'reserved', github: undefined });
  f.receipt(130, 131, { ...f.result(), status: 'rolled-back', attemptedGeneration: 9 });
  f.receipt(132, 133, { ...f.result(), version: '1.0.1' });
  f.receipt(134, 135, { ...f.result(), job: job(99) });
  f.receipt(136, 137, { ...f.result(), sha: 'e'.repeat(40) });
  f.receipt(138, 139, f.result(), 11);
  f.receipt(140, 141, { ...f.result(), generation: 11 });
  for (const [i, change] of [{ id: 96 }, { tag: 'air-v1.0.1' }, { prerelease: true }, { repo: 'yefengr/pi-deck' },
    { sha: 'e'.repeat(40) }].entries()) {
    f.receipt(142 + i * 2, 143 + i * 2, f.result(f.plan, 'success', { ...f.github, ...change }));
  }
  assert.equal(f.report().stable.samples[0].wallMs, null);
  f.receipt(154, 155, { receipt: f.result() });
  f.receipt(159, 160);

  const report = f.report();
  assert.equal(report.samples.length, 1);
  assert.equal(report.samples[0].observedSuccessAt, at(42));
  const { stable } = report;
  assert.equal(stable.samples.length, 1);
  const [sample] = stable.samples;
  assert.equal(sample.promoteGeneration, f.input.promoteGeneration);
  assert.equal(sample.target, f.input.target);
  assert.equal(sample.startedAt, at(49));
  assert.equal(sample.observedSuccessAt, at(155));
  assert.equal(sample.wallMs, 106_000);
  assert.equal(sample.knownMs, 51_000);
  assert.equal(sample.unknownMs, 55_000);
  assert.deepEqual(sample.attempts.map(row => row.status), ['failed', 'dispatched']);
  assert.equal(sample.attempts[0].steps.at(-1).ok, false);
  assert.ok(sample.attempts.every(row => !row.gate && row.steps.every(step => step.name !== 'verify')));
  assert.deepEqual(sample.detailsMs, { baseline: 4_000, source: 6_000, preflight: 4_000, packages: 11_000, smoke: 5_000,
    replay: 4_000, attachments: null, upload: 1_000, reserve: 1_000, github: 12_000, dispatch: 1_000,
    githubUpload: 8_000, anonymousDownload: 3_000, githubReconcile: 1_000 });
  assert.deepEqual(stable.receiptQueries.filter(row => row.match).map(row => row.status), ['reserved', 'success', 'success']);
  assert.deepEqual(stable.totals, { 'wrap-host': { samples: 1, measured: 1 } });
  for (const name of readdirSync(f.root)) assert.doesNotMatch(readFileSync(join(f.root, name), 'utf8'), /\/private\/config/u);
  assert.match(stable.clockLimit, /授权时间不计/u);
});

test('Stable 续办只归入同来源及目标，复用包阶段单列；不带目标查重与已转正均不算新发布', t => {
  const f = stableFixture(t);
  f.attempt(40, { target: undefined }).finish({ status: 'already-promoted' });
  assert.equal(lstatSync(f.root, { throwIfNoEntry: false }), undefined);
  f.attempt(41).finish({ status: 'already-promoted', generation: f.plan.generation, version: f.plan.version });
  f.attempt(42).finish({ status: 'unchanged' });
  f.attempt(43, { promoteGeneration: 8 }).finish({ status: 'failed' });
  f.attempt(44, { target: '1.0.1' }).finish({ status: 'failed' });
  f.attempt(45, { sha: 'e'.repeat(40) }).finish({ status: 'failed' });

  const plan = { ...f.plan, wrapHost: false };
  const first = f.attempt(50);
  first.mark('plan', plan);
  recordStep(first, 'attachments', 52, 55);
  f.now(55);
  first.finish({ status: 'failed' });
  const next = { ...plan, job: job(11) };
  const resumed = f.attempt(60, { resume: plan.job });
  resumed.mark('plan', next);
  recordStep(resumed, 'attachments', 61, 66);
  f.now(68);
  resumed.finish(f.result(next, 'dispatched'));
  f.receipt(69, 70, f.result(next));
  f.attempt(71).finish({ status: 'already-promoted', generation: next.generation, version: next.version });

  const report = f.report();
  assert.deepEqual(report.samples, []);
  assert.deepEqual(report.unplanned, []);
  assert.equal(report.stable.samples.length, 1);
  const [sample] = report.stable.samples;
  assert.equal(sample.wallMs, 20_000);
  assert.equal(sample.resumes, 1);
  assert.equal(sample.missingResumeHistory, false);
  assert.equal(sample.detailsMs.attachments, 8_000);
  assert.equal(sample.detailsMs.smoke, null);
  assert.deepEqual(sample.attempts.map(row => row.plan.job), [plan.job, next.job]);
  assert.deepEqual(report.stable.totals, { 'reuse-host': { samples: 1, measured: 1 } });
  assert.deepEqual(report.stable.unplanned.map(row => [row.promoteGeneration, row.target]), [[8, '1.0.0'], [9, '1.0.1']]);
});

test('Stable 拒绝不匹配的计划或交接字段；缺原续办记录时只报已观测区间', t => {
  const f = stableFixture(t);
  for (const input of [{ repo: REPO }, { promoteGeneration: '9' }, { target: '1.0.0-rc.1' }, { target: '9007199254740992.0.0' },
    { target: '1.0.0\n' }, { resume: 'invalid' }]) f.attempt(40, input).mark('plan', f.plan);
  assert.equal(lstatSync(f.root, { throwIfNoEntry: false }), undefined);
  const invalid = f.attempt(50);
  for (const change of [{ ...f.previewPlan }, { version: '1.0.1' }, { generation: f.input.promoteGeneration }, { sha: 'e'.repeat(40) }]) {
    invalid.mark('plan', { ...f.plan, ...change });
  }
  invalid.finish({ status: 'failed' });
  assert.deepEqual(f.report().stable.samples, []);

  const dispatch = f.attempt(60);
  dispatch.mark('plan', f.plan);
  f.now(65);
  dispatch.finish({ ...f.result(f.plan, 'dispatched'), job: job(99) });
  f.receipt(66, 67);
  assert.equal(f.report().stable.samples[0].observedSuccessAt, null);

  const plan = { ...f.plan, version: '1.0.1', job: job(11), generation: 12 };
  const partial = f.attempt(70, { target: plan.version, resume: job(7) });
  const success = f.result(plan, 'success', { ...f.github, tag: 'air-v1.0.1' });
  f.receipt(71, 73, success, plan.generation);
  f.now(75);
  partial.mark('plan', plan);
  recordStep(partial, 'packages', 76, 82);
  const inProgress = f.report().stable.samples[1];
  assert.equal(inProgress.throughAt, at(82));
  assert.equal(inProgress.observedSuccessAt, null);
  f.receipt(83, 85, success, plan.generation);
  const sample = f.report().stable.samples[1];
  assert.equal(sample.attempts[0].status, 'incomplete');
  assert.equal(sample.observedSuccessAt, at(85));
  assert.equal(sample.missingResumeHistory, true);
  assert.equal(sample.wallMs, null);
});

test('计时路径无效或标记落盘中断只作脱敏警告，不抛出、不覆盖目标', t => {
  const f = fixture(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  const start = f.publish(10, f.plan);
  const elsewhere = join(f.dir, 'not-timing');
  mkdirSync(elsewhere, { mode: 0o700 });
  const alias = join(f.dir, 'alias');
  symlinkSync(elsewhere, alias);
  assert.doesNotThrow(() => startTiming(f.input, alias).finish({ status: 'failed' }));
  assert.deepEqual(readdirSync(elsewhere), []);
  rmSync(f.root, { recursive: true });
  assert.doesNotThrow(() => { start.mark('step', { name: 'upload' }); start.finish({ status: 'failed' }); });
  assert.equal(warnings.mock.callCount(), 2);
  assert.ok(warnings.mock.calls.every(call => !call.arguments[0].includes(f.dir)));
});
