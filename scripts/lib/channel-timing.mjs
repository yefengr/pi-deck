import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const DEFAULT_ROOT = '.pi/tmp/channel-timing';
const SCHEMA = 1;
const MAX_RECORD_BYTES = 1024 * 1024;
const THREE_MINUTES = 180_000;
const FIVE_MINUTES = 300_000;
const RECORD_NAME = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/u;
const DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u;
const SHA = /^(?!0+$)[a-f0-9]{40}$/u;
const PREVIEW = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-rc\.[1-9]\d*$/u;
const JOB = /^job-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const STABLE_REPO = 'yefengr/pi-air';
const REPOS = ['yefengr/pi-deck', STABLE_REPO];
const STABLE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const STABLE_STEPS = ['baseline', 'source', 'preflight', 'packages', 'smoke', 'replay', 'attachments', 'upload', 'reserve', 'github', 'dispatch'];
const STABLE_DETAIL = /^(?:github-links|github-upload-(?:arm64|x64)|github-reconcile-(?:repository|source|existing|created|assets|before-publish|draft|public)|download-(?:legacy-)?(?:arm64|x64))$/u;
const STABLE_SKIPPED = ['already-promoted', 'unchanged'];
const MODES = ['quick', 'fast', 'full'];
const FINISH = ['passed', 'failed', 'unchanged', 'dispatched', 'reserved', 'pending', 'success', 'rolled-back', 'unknown'];
const CI_FINISH = ['success', 'failed', 'cancelled'];
const NOOP = { mark() {}, finish() {} };
const matches = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const id = value => Number.isSafeInteger(value) && value > 0;
const ms = value => Number.isSafeInteger(value) && value >= 0;
const asId = value => typeof value === 'string' && matches(/^[1-9]\d*$/u, value) && id(Number(value)) ? Number(value) : id(value) ? value : null;

function need(ok, message) {
  if (!ok) throw new Error(message);
}

function privateRoot(root, create) {
  need(typeof root === 'string' && isAbsolute(root) && root === resolve(root) && root !== '/', '需要私有计时目录');
  if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat && !create) return false;
  need(stat?.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700, '计时目录须为自有 0700 目录');
  return true;
}

function store(root, name, record) {
  const data = JSON.stringify(record);
  need(Buffer.byteLength(data) <= MAX_RECORD_BYTES, '计时记录超限');
  const temp = join(root, `.write-${randomUUID()}`);
  try {
    writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    chmodSync(temp, 0o600);
    renameSync(temp, join(root, name));
  } finally { rmSync(temp, { force: true }); }
}

function load(root) {
  if (!privateRoot(root, false)) return [];
  return readdirSync(root).filter(name => matches(RECORD_NAME, name)).map(name => {
    const path = join(root, name);
    const stat = lstatSync(path);
    need(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600 &&
      stat.size <= MAX_RECORD_BYTES, '计时记录须为自有 0600 文件');
    const record = JSON.parse(readFileSync(path, 'utf8'));
    need(record?.schema === SCHEMA && `${record.id}.json` === name && ms(record.startedAt), '计时记录格式有误');
    return record;
  }).sort((left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id));
}

function localCommitTime(head) {
  try {
    const raw = execFileSync('git', ['--no-replace-objects', 'show', '-s', '--format=%H %ct', head, '--'], {
      timeout: 1500, maxBuffer: 4096, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: {
        PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
      },
    }).trim();
    const [sha, timestamp, extra] = raw.split(' ');
    const at = asId(timestamp) * 1000;
    return sha === head && extra === undefined && id(at) ? at : null;
  } catch { return null; }
}

function stableVersion(value) {
  return matches(STABLE, value) && value.split('.').every(part => ms(Number(part)));
}

function identity(data) {
  const { job, generation, version, sha, channel } = data ?? {};
  const validVersion = channel === 'preview' ? matches(PREVIEW, version) : channel === 'stable' && stableVersion(version);
  if (matches(JOB, job) && id(generation) && matches(SHA, sha) && validVersion) return { job, generation, version, sha, channel };
}

function sameIntent(left, right) {
  return left.generation === right.generation && left.version === right.version && left.sha === right.sha && left.channel === right.channel;
}

function githubIdentity(data, plan) {
  if (!data || !plan) return;
  const { repo, id: releaseId, tag, sha, prerelease } = data;
  const preview = plan.channel === 'preview';
  if ((preview ? REPOS.includes(repo) : repo === STABLE_REPO) && id(releaseId) &&
    tag === `air-v${plan.version}` && sha === plan.sha && prerelease === preview) {
    return { repo, id: releaseId };
  }
}

function initialRecord(input) {
  const { action, sha, mode, channel, repo, head, pr, run, attempt, resume, generation, promoteGeneration, target } = input ?? {};
  const common = { schema: SCHEMA, id: randomUUID(), action, startedAt: Date.now() };
  if (action === 'receipt' && id(generation)) return { ...common, generation };
  if (action === 'verify' && mode === 'fast' && matches(SHA, sha)) return { ...common, sha, steps: [] };
  if (action === 'publish' && channel === 'preview' && matches(SHA, sha) && matches(SHA, head) && REPOS.includes(repo) && asId(pr) &&
    (resume === undefined || matches(JOB, resume))) {
    const headAt = localCommitTime(head);
    return { ...common, sha, head, repo, pr: asId(pr), resume: resume ?? null, headAt,
      headTimeSource: headAt === null ? null : 'local-git', steps: [], requestedRun: asId(run), requestedAttempt: asId(attempt) };
  }
  // publish 调用方在创建记录前已校验双授权；无明确正式号的查重不进入计时。
  if (action === 'publish' && channel === 'stable' && repo === STABLE_REPO && matches(SHA, sha) && id(promoteGeneration) &&
    stableVersion(target) && (resume === undefined || matches(JOB, resume))) {
    return { ...common, channel, repo, sha, promoteGeneration, target, resume: resume ?? null, steps: [] };
  }
}

function addMark(record, event, data, at) {
  if (!record.steps) return;
  if (event === 'start' && !record.startMarked) {
    record.startMarked = true;
    record.startedAt = at;
  }
  if (event === 'step') {
    const { name, start, ms: duration, ok } = data;
    if (matches(/^[a-z][a-z0-9-]{0,63}$/u, name) && ms(start) && ms(duration) && ms(start + duration) && typeof ok === 'boolean' &&
      (record.channel !== 'stable' || STABLE_STEPS.includes(name) || matches(STABLE_DETAIL, name))) {
      record.steps.push({ name, start, ms: duration, ok });
    }
  }
  if (record.action !== 'publish') return;
  if (event === 'plan' && !record.plan) {
    const intent = identity(data);
    if (intent?.sha === record.sha && intent.channel === (record.channel ?? 'preview') &&
      typeof data.wrapHost === 'boolean' && intent.job !== record.resume && (intent.channel === 'preview' ||
        intent.version === record.target && intent.generation > record.promoteGeneration)) {
      record.plan = { ...intent, wrapHost: data.wrapHost, at };
    }
  }
  if (record.channel !== 'stable' && event === 'gate' && MODES.includes(data.mode) && asId(data.runId) && asId(data.attempt)) {
    record.gate = { mode: data.mode, runId: asId(data.runId), attempt: asId(data.attempt) };
    // 两个来源都是最终 PR head 的 committer 时间；永不改用 squash 时间。
    if (record.headAt === null && id(data.headAt)) {
      record.headAt = data.headAt;
      record.headTimeSource = 'github-gate';
    }
  }
}

function finishRecord(record, result, at) {
  const response = record.action === 'receipt' ? result?.receipt ?? result : result;
  record.finishedAt = at;
  record.status = record.action === 'receipt' && result === null ? 'missing' :
    FINISH.includes(response?.status) || record.channel === 'stable' && STABLE_SKIPPED.includes(response?.status) ? response.status : 'unknown';
  if (record.action === 'publish' && result?.status === 'dispatched') {
    const actual = identity(result);
    if (actual && record.plan && actual.job === record.plan.job && sameIntent(actual, record.plan)) {
      record.github = githubIdentity(result.github, actual);
    }
  }
  if (record.action !== 'receipt') return;
  const actual = identity(response);
  if (actual && !Object.hasOwn(response, 'attemptedGeneration')) {
    record.receipt = { ...actual, github: githubIdentity(response.github, actual) };
  }
}

// 每次调用写独立快照；进程中断保留上次已写的标记，不把它当作完成。
export function startTiming(input, root) {
  let warned = false;
  const warn = () => {
    if (warned) return;
    warned = true;
    try { console.warn('警告：本地渠道计时记录未能写入，不影响发布。'); } catch { /* 不能影响事务 */ }
  };
  try {
    const record = initialRecord(input);
    if (!record) return NOOP;
    privateRoot(root, true);
    const name = `${record.id}.json`;
    const save = () => store(root, name, record);
    save();
    return {
      mark(event, data = {}) {
        if (record.finishedAt !== undefined) return;
        try { addMark(record, event, data, Date.now()); save(); } catch { warn(); }
      },
      finish(result) {
        if (record.finishedAt !== undefined) return;
        try { finishRecord(record, result, Date.now()); save(); } catch { warn(); }
      },
    };
  } catch { warn(); return NOOP; }
}

function receiptMatches(query, publication) {
  const { receipt } = query;
  const { plan, github, repo } = publication;
  if (!receipt || query.generation !== plan.generation || !sameIntent(receipt, plan) || receipt.job !== plan.job ||
    !(query.finishedAt >= plan.at)) return false;
  if (query.status !== 'success') return true;
  return receipt.github?.repo === repo && (github ? receipt.github.id === github.id :
    plan.channel === 'preview' || publication.status !== 'dispatched');
}

function previousAttempt(attempt, planned) {
  const { resume, plan, repo, pr, head, startedAt } = attempt;
  if (!resume) return;
  return planned.find(prior => prior.plan.job === resume && prior.plan.at <= startedAt && prior !== attempt && prior.repo === repo &&
    prior.pr === pr && prior.head === head && prior.plan.wrapHost === plan.wrapHost && sameIntent(prior.plan, plan));
}

function attemptOf(record) {
  const { id, action, sha, startedAt, finishedAt, status, plan, resume, requestedRun, requestedAttempt, gate, steps } = record;
  return { id, action, sha, startedAt, finishedAt: finishedAt ?? null, status: status ?? 'incomplete', plan, resume,
    requestedRun, requestedAttempt, gate, steps };
}

function coverage(intervals, from, to) {
  if (!ms(from) || !ms(to) || to < from) return { knownMs: null, unknownMs: null, unknown: null };
  const sorted = intervals.map(([start, end]) => [Math.max(start, from), Math.min(end, to)])
    .filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0]);
  const unknown = [];
  let cursor = from;
  for (const [start, end] of sorted) {
    if (start > cursor) unknown.push({ start: cursor, end: start, ms: start - cursor });
    cursor = Math.max(cursor, end);
  }
  if (to > cursor) unknown.push({ start: cursor, end: to, ms: to - cursor });
  const unknownMs = unknown.reduce((sum, gap) => sum + gap.ms, 0);
  return { knownMs: to - from - unknownMs, unknownMs, unknown };
}

function localIntervals(record) {
  const intervals = (record.steps ?? []).map(step => [step.start, step.start + step.ms]);
  if (ms(record.finishedAt)) intervals.push([record.startedAt, record.finishedAt]);
  return intervals;
}

function detailTime(steps, accepts) {
  const matching = steps.filter(step => accepts(step.name));
  if (matching.length === 0) return null;
  const ranges = matching.map(step => [step.start, step.start + step.ms]);
  return coverage(ranges, Math.min(...ranges.map(([start]) => start)), Math.max(...ranges.map(([, end]) => end))).knownMs;
}

function distributionTimes(steps) {
  return {
    githubUpload: detailTime(steps, name => name.startsWith('github-upload-')),
    anonymousDownload: detailTime(steps, name => name.startsWith('download-') || name === 'github-links'),
    githubReconcile: detailTime(steps, name => name.startsWith('github-reconcile-')),
  };
}

function relevantManual(records, sha, from, to) {
  const inWindow = records.filter(item => item.sha === sha && item.startedAt < to && (from === null || item.finishedAt > from));
  const ci = new Map();
  for (const row of inWindow.filter(item => item.action === 'ci')) {
    const key = `${row.runId}/${row.attempt}`;
    const previous = ci.get(key);
    if (!ci.has(key)) ci.set(key, row);
    else if (previous && (previous.startedAt !== row.startedAt || previous.finishedAt !== row.finishedAt || previous.status !== row.status)) {
      ci.set(key, null);
    }
  }
  return { ci: [...ci.values()].filter(Boolean), conflictingCi: [...ci].filter(([, row]) => row === null).map(([key]) => key),
    human: inWindow.filter(item => item.action === 'human') };
}

function sampleFor(publication, parents, records) {
  const chain = [publication];
  while (parents.has(chain[0]) && !chain.includes(parents.get(chain[0]))) chain.unshift(parents.get(chain[0]));
  const { plan, head, sha } = publication;
  const heads = [...new Set(chain.map(record => record.headAt).filter(id))];
  const from = heads.length === 1 ? heads[0] : null;
  const sources = [...new Set(chain.filter(row => row.headAt === from && from !== null).map(row => row.headTimeSource))];
  const matched = records.filter(row => row.action === 'receipt' && chain.some(record => receiptMatches(row, record)));
  const success = matched.filter(row => row.status === 'success').sort((a, b) => a.finishedAt - b.finishedAt)[0];
  const until = success?.finishedAt ?? Math.max(...chain.map(row => row.finishedAt ?? row.plan.at), ...matched.map(row => row.finishedAt));
  const related = records.filter(row => row.action === 'verify' && (row.sha === head || row.sha === sha) && row.startedAt <= until &&
    (from === null || (row.finishedAt ?? row.startedAt) >= from));
  const { ci, conflictingCi, human } = relevantManual(records, sha, from, until);
  const intervals = [...related, ...chain, ...matched, ...ci, ...human].flatMap(localIntervals);
  const steps = chain.flatMap(row => row.steps);
  const completed = success && chain.find(row => receiptMatches(success, row));
  const mode = (completed ?? publication).gate?.mode ?? null;
  return { plan, repo: publication.repo, pr: publication.pr, head, mode, finalHeadAt: from, finalHeadTimeSources: sources, throughAt: until,
    observedSuccessAt: success?.finishedAt ?? null,
    wallMs: success && from !== null && until >= from ? until - from : null,
    ...coverage(intervals, from, until), attempts: [...related, ...chain].sort((a, b) => a.startedAt - b.startedAt).map(attemptOf),
    resumes: chain.filter(row => row.resume !== null).length, missingResumeHistory: chain[0].resume !== null,
    receipts: matched.map(row => ({ id: row.id, status: row.status, at: row.finishedAt, job: row.receipt.job })),
    ci, conflictingCi, human, longestCiMs: ci.length ? Math.max(...ci.map(row => row.finishedAt - row.startedAt)) : null,
    detailsMs: distributionTimes(steps) };
}

function totals(samples) {
  const groups = new Map();
  for (const row of samples) {
    const key = `${row.mode ?? 'unconfirmed'}/${row.plan.wrapHost ? 'wrap-host' : 'reuse-host'}`;
    if (!groups.has(key)) groups.set(key, { samples: 0, measured: 0, within3Min: 0, within5Min: 0, longestCiMs: null });
    const group = groups.get(key);
    group.samples++;
    if (row.wallMs !== null) {
      group.measured++;
      if (row.wallMs <= THREE_MINUTES) group.within3Min++;
      if (row.wallMs <= FIVE_MINUTES) group.within5Min++;
    }
    if (row.longestCiMs !== null) group.longestCiMs = Math.max(group.longestCiMs ?? 0, row.longestCiMs);
  }
  return Object.fromEntries(groups);
}

function stableSample(attempts, queries) {
  const planned = attempts.filter(row => row.plan);
  if (planned.length === 0) return;
  const matched = queries.filter(row => planned.some(item => receiptMatches(row, item)));
  const success = matched.filter(row => row.status === 'success').sort((a, b) => a.finishedAt - b.finishedAt)[0];
  const publication = success ? planned.find(row => receiptMatches(success, row)) : planned.at(-1);
  const { repo, promoteGeneration, target, plan } = publication;
  const startedAt = attempts[0].startedAt;
  const throughAt = success?.finishedAt ?? Math.max(...attempts.map(row => Math.max(row.finishedAt ?? row.startedAt,
    row.plan?.at ?? row.startedAt, ...row.steps.map(step => step.start + step.ms))), ...matched.map(row => row.finishedAt));
  const related = attempts.filter(row => row.startedAt <= throughAt);
  const missingResumeHistory = related.some(row => row.resume && row.plan && !planned.some(prior => prior !== row &&
    prior.plan.job === row.resume && prior.plan.at <= row.startedAt && prior.plan.wrapHost === row.plan.wrapHost && sameIntent(prior.plan, row.plan)));
  const steps = related.flatMap(row => row.steps).flatMap(step => {
    const start = Math.max(step.start, startedAt);
    const end = Math.min(step.start + step.ms, throughAt);
    return end >= start ? [{ ...step, start, ms: end - start }] : [];
  });
  return { plan, repo, promoteGeneration, target, startedAt, throughAt, observedSuccessAt: success?.finishedAt ?? null,
    wallMs: success && !missingResumeHistory && throughAt >= startedAt ? throughAt - startedAt : null,
    ...coverage([...related, ...matched].flatMap(localIntervals), startedAt, throughAt),
    attempts: related.map(attemptOf), resumes: related.filter(row => row.resume !== null).length, missingResumeHistory,
    receipts: matched.map(row => ({ id: row.id, status: row.status, at: row.finishedAt, job: row.receipt.job })),
    detailsMs: { ...Object.fromEntries(STABLE_STEPS.map(phase => [phase, detailTime(steps, name => name === phase)])),
      ...distributionTimes(steps) } };
}

function queryReport(queries, planned, sha) {
  return queries.filter(row => sha === undefined || row.receipt?.sha === sha || planned.some(item => item.plan.generation === row.generation))
    .map(row => ({ ...row, match: planned.some(item => receiptMatches(row, item)) }));
}

function summarizeStable(records, queries, sha) {
  const attempts = records.filter(row => row.action === 'publish' && row.channel === 'stable' && !STABLE_SKIPPED.includes(row.status) &&
    (sha === undefined || row.sha === sha));
  const groups = new Map();
  for (const row of attempts) {
    // 尚无预约时失败也属于同一已确认的选择；回执仍须与其中一轮精确匹配。
    const key = `${row.repo}/${row.sha}/${row.promoteGeneration}/${row.target}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const samples = [...groups.values()].map(group => stableSample(group, queries)).filter(Boolean);
  const totals = {};
  for (const sample of samples) {
    const key = sample.plan.wrapHost ? 'wrap-host' : 'reuse-host';
    totals[key] ??= { samples: 0, measured: 0 };
    totals[key].samples++;
    if (sample.wallMs !== null) totals[key].measured++;
  }
  const included = new Set(samples.flatMap(sample => sample.attempts.map(row => row.id)));
  const planned = attempts.filter(row => row.plan);
  const relatedQueries = queries.filter(row => row.receipt?.channel === 'stable' ||
    !row.receipt && planned.some(item => item.plan.generation === row.generation));
  return { clock: 'first-local-authorized-target-execution-to-independently-observed-success',
    clockLimit: '仅能观察本目录中双授权后带明确目标的执行；命令前的选择和授权时间不计，仅按 SHA 补录的区间不归入 Stable，回执查询时间不等于实际切换时间。',
    samples, totals, unplanned: attempts.filter(row => !row.plan && !included.has(row.id)).map(row => ({ ...attemptOf(row),
      promoteGeneration: row.promoteGeneration, target: row.target })), receiptQueries: queryReport(relatedQueries, planned, sha) };
}

export function summarizeTiming(root, sha) {
  need(sha === undefined || matches(SHA, sha), '报告只接受完整发布 SHA');
  const records = load(root);
  const planned = records.filter(row => row.action === 'publish' && row.channel !== 'stable' && row.plan && (sha === undefined || row.sha === sha));
  const parents = new Map(planned.flatMap(row => {
    const parent = previousAttempt(row, planned);
    return parent ? [[row, parent]] : [];
  }));
  const superseded = new Set(parents.values());
  const samples = planned.filter(row => !superseded.has(row)).map(row => sampleFor(row, parents, records));
  const queries = records.filter(row => row.action === 'receipt');
  return { schema: SCHEMA, clock: 'final-pr-head-commit-to-independently-observed-success', samples, totals: totals(samples),
    unplanned: records.filter(row => ['verify', 'publish'].includes(row.action) && row.channel !== 'stable' && !row.plan &&
      (sha === undefined || row.sha === sha) && !samples.some(sample => sample.attempts.some(item => item.id === row.id))).map(attemptOf),
    receiptQueries: queryReport(queries.filter(row => row.receipt?.channel !== 'stable'), planned, sha),
    stable: summarizeStable(records, queries, sha),
  };
}

function utc(value) {
  need(matches(DATE, value), '起止必须为 UTC ISO 时间（以 Z 结尾）');
  const time = Date.parse(value);
  need(ms(time) && new Date(time).toISOString() === (value.length === 20 ? `${value.slice(0, -1)}.000Z` : value), '起止时间无效');
  return time;
}

function addManual(root, values) {
  const { sha, kind, start, end, run, attempt, status } = values;
  const startedAt = utc(start);
  const finishedAt = utc(end);
  need(matches(SHA, sha) && finishedAt > startedAt && finishedAt <= Date.now(), '需提供发布 SHA 与已实际观察的起止时间');
  const action = kind === 'ci' ? 'ci' : kind === 'human' ? 'human' : null;
  need(action === 'ci' ? asId(run) && asId(attempt) && CI_FINISH.includes(status) : action === 'human' &&
    run === undefined && attempt === undefined && status === undefined, '人工等待不能携带 CI 字段；CI 须提供 run、attempt 与结果');
  const record = { schema: SCHEMA, id: randomUUID(), action, source: 'manual', sha, startedAt, finishedAt,
    ...(action === 'ci' && { runId: asId(run), attempt: asId(attempt), status }) };
  privateRoot(root, true);
  store(root, `${record.id}.json`, record);
  return record;
}

function cli([action, ...args]) {
  const common = ['root', 'sha'];
  need(action === 'report' || action === 'add', '用法：channel-timing.mjs report [--sha <发布SHA>] 或 add --sha <发布SHA> --kind human|ci --start <UTC> --end <UTC> [--run <ID> --attempt <轮次> --status success|failed|cancelled]');
  const keys = action === 'report' ? common : [...common, 'kind', 'start', 'end', 'run', 'attempt', 'status'];
  const { values, tokens } = parseArgs({ args, tokens: true, options: Object.fromEntries(keys.map(key => [key, { type: 'string' }])) });
  need(new Set(tokens.map(token => token.name)).size === tokens.length, '计时命令参数重复');
  const root = values.root ?? resolve(DEFAULT_ROOT);
  return action === 'report' ? summarizeTiming(root, values.sha) : addManual(root, values);
}

if (import.meta.main) {
  try { console.log(JSON.stringify(cli(process.argv.slice(2)), null, 2)); }
  catch (error) {
    // Node 的 I/O 或参数错误可能附带路径或未经筛选的用户输入。
    console.error(error?.code || error instanceof SyntaxError ? '无法读取计时目录或计时参数无效。' : error.message);
    process.exitCode = 1;
  }
}
