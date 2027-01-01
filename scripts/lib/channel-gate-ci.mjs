import { parallel } from './release-pr.mjs';

const workflowPath = '.github/workflows/verify.yml';
const githubActions = 15368;
const minimumJobs = ['Verify plan', 'Verify required'];
const localDocsStep = 'Check local Markdown links';
const quickStep = 'Run quick checks';
// 与可信 main 的 verify.yml 中历史检出步骤同名；不能仅信可能与默认标题碰撞的展示名。
const sourceDocsStep = 'Check historical Markdown links with trusted checker';
const sourceCheckoutStep = 'Confirm historical source checkout';
const fullJobs = new Set([
  ...minimumJobs, 'Core (ubuntu-24.04)',
  ...['e2e-preview', 'e2e-host', 'app', 'layout', 'remaining'].map(suite => `Browser (ubuntu-24.04, ${suite})`),
]);

export const isId = value => Number.isSafeInteger(value) && value > 0;
export const isRepo = (row, repo, id = row?.id) => row?.full_name === repo && row.fork === false && isId(row.id) && row.id === id;
export const requireThat = (condition, message) => { if (!condition) throw new Error(message); };
export const timestamp = value => typeof value === 'string' ? Date.parse(value) : NaN;
const complete = row => row?.status === 'completed' && row.conclusion === 'success';
const skipped = row => row?.status === 'completed' && row.conclusion === 'skipped';

export async function readWorkflow(api) {
  const row = await api('actions/workflows/verify.yml');
  requireThat(isId(row?.id) && row.path === workflowPath && row.state === 'active', '未找到指定仓库启用的 Verify 工作流。');
  return { id: row.id, path: workflowPath };
}

function checkAssociation(candidate, { pr, head, base }, { repoId, branch }) {
  const rows = candidate.pull_requests;
  // 合入后 GitHub 可能清空关联；如仍返回，只接受唯一且完全一致的 PR。
  requireThat(Array.isArray(rows) && (rows.length === 0 || (rows.length === 1 && rows[0]?.number === Number(pr) &&
    rows[0].head?.sha === head && rows[0].head.ref === branch && rows[0].head.repo?.id === repoId &&
    rows[0].base?.sha === base && rows[0].base.ref === 'main' && rows[0].base.repo?.id === repoId)),
  '最新 Verify 与指定 PR、基线及批准 head 不一致。');
}

export async function readLatest(api, input, pull, workflow, event, { docsSupplement = false } = {}) {
  const { repo, main, sha, head, runId, attempt, channel, promote } = input;
  const dispatch = event === 'workflow_dispatch';
  const allowed = docsSupplement ? dispatch && channel === 'preview' && promote === undefined :
    dispatch ? channel === 'stable' : event === 'pull_request' && promote === undefined;
  requireThat(allowed, '历史晋升必须使用 main 手动完整验证；直接预发必须使用已合入 PR 的 Verify，docs 补验须另绑 main 手动运行。');
  const branch = dispatch ? 'main' : pull.branch;
  // 不按结论或 SHA 过滤，否则旧成功可能掩盖该分支的新失败或提交。
  const result = await api(`actions/workflows/${workflow.id}/runs?event=${event}&branch=${encodeURIComponent(branch)}&per_page=1`);
  const candidate = Array.isArray(result?.workflow_runs) && result.workflow_runs[0];
  const started = timestamp(candidate?.created_at);
  requireThat(candidate?.id === Number(runId) && candidate.run_attempt === Number(attempt) && isId(candidate.check_suite_id) &&
    candidate.workflow_id === workflow.id && candidate.event === event && candidate.head_branch === branch &&
    candidate.head_sha === (dispatch ? main : head) && complete(candidate) &&
    isRepo(candidate.repository, repo, pull.repoId) && isRepo(candidate.head_repository, repo, pull.repoId) &&
    (dispatch ? started >= pull.mergedAt : started >= pull.created && started <= pull.mergedAt),
  '指定运行必须是该分支最新成功的 Verify，且仓库、事件、提交、时间和轮次一致。');
  if (dispatch) {
    const title = candidate.display_title;
    const explicitSource = title === `Verify source ${sha}`;
    const directMain = promote === undefined && sha === main && typeof title === 'string' && !title.startsWith('Verify source ');
    requireThat(directMain || (!docsSupplement && explicitSource), docsSupplement ?
      '末次 docs 补验须在当前 main 手动执行，且不指定 source_sha。' : 'main 手动 Verify 的运行名未绑定实际验证的来源 SHA。');
    requireThat(Array.isArray(candidate.pull_requests) && candidate.pull_requests.length === 0,
      'main 手动 Verify 不应关联 PR。');
  } else {
    checkAssociation(candidate, input, pull);
  }
  return candidate;
}

function checkJob(checks, job, { id, head_sha: sha, check_suite_id: suite }, repo, usedChecks) {
  const prefix = `https://api.github.com/repos/${repo}/check-runs/`;
  const checkId = typeof job.check_run_url === 'string' && Number(job.check_run_url.slice(prefix.length));
  requireThat(isId(checkId) && job.check_run_url === `${prefix}${checkId}` && !usedChecks.has(checkId),
    '本轮 Verify 作业缺少独立 GitHub Actions 检查。');
  const matching = checks.filter(check => check?.id === checkId);
  const [check] = matching;
  requireThat(matching.length === 1 && check.name === job.name && check.head_sha === sha && check.app?.id === githubActions &&
    check.check_suite?.id === suite && check.details_url === `https://github.com/${repo}/actions/runs/${id}/job/${job.id}` && complete(check),
  '本轮 Verify 作业未找到同次运行的 GitHub Actions 成功检查。');
  usedChecks.add(checkId);
  return checkId;
}

function checkDispatchSource(jobs, run) {
  const explicit = run.display_title.startsWith('Verify source ');
  for (const job of jobs) {
    if (job.name === 'Verify required') continue;
    const name = job.name === 'Verify plan' ? sourceDocsStep : sourceCheckoutStep;
    const steps = Array.isArray(job.steps) && job.steps.filter(step => step?.name === name);
    requireThat(steps && (explicit ? steps.length === 1 && complete(steps[0]) :
      steps.length === 0 || (steps.length === 1 && skipped(steps[0]))),
    '手动 Verify 的作业没有按运行名实际检出并核对指定来源。');
  }
}

function lightMode(jobs) {
  const steps = jobs.find(job => job.name === 'Verify plan').steps;
  const links = Array.isArray(steps) && steps.filter(step => step?.name === localDocsStep);
  requireThat(links && links.length === 1 && complete(links[0]), 'Quick 或 docs Verify 缺少唯一成功的 Markdown 链接检查。');
  const quick = steps.filter(step => step?.name === quickStep);
  if (!quick.length || (quick.length === 1 && skipped(quick[0]))) return 'docs';
  requireThat(quick.length === 1 && complete(quick[0]), 'Quick Verify 缺少唯一成功的 Run quick checks 步骤。');
  return 'quick';
}

export async function readAttempt(api, repo, run, { allowLight = false } = {}) {
  const { id, run_attempt: attempt, head_sha: sha, check_suite_id: suite } = run;
  const [listed, suiteChecks] = await parallel([
    api(`actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`),
    api(`check-suites/${suite}/check-runs?filter=all&per_page=100`),
  ]);
  const jobs = listed?.jobs;
  const checks = suiteChecks?.check_runs;
  requireThat(Array.isArray(jobs) && jobs.length === listed.total_count && jobs.length <= fullJobs.size &&
    Array.isArray(checks) && checks.length === suiteChecks.total_count &&
    new Set(jobs.map(job => job?.name)).size === jobs.length && new Set(jobs.map(job => job?.id)).size === jobs.length,
  '本轮 Verify 作业或检查不完整，或有重复记录。');
  const successes = new Map();
  const usedChecks = new Set();
  for (const job of jobs) {
    requireThat(isId(job?.id) && typeof job.name === 'string' && job.run_id === id && job.run_attempt === attempt &&
      job.head_sha === sha && job.status === 'completed' && (job.conclusion === 'success' || job.conclusion === 'skipped'),
    'Verify 作业必须已完成并属于指定运行及轮次。');
    if (job.conclusion === 'skipped') continue;
    requireThat(fullJobs.has(job.name), '本轮 Verify 出现未知的成功作业。');
    successes.set(job.name, checkJob(checks, job, run, repo, usedChecks));
  }
  const full = successes.size === fullJobs.size;
  requireThat(full || (successes.size === minimumJobs.length && minimumJobs.every(name => successes.has(name))),
    'Verify 必须包含成功的 plan/required；完整验证还须 Core 与五组 Browser 均成功。');
  const verified = Object.fromEntries(successes);
  if (full) {
    if (run.event === 'workflow_dispatch') checkDispatchSource(jobs, run);
    return { mode: 'full', checks: verified };
  }
  // Verify required 已检查各业务作业为 skipped；API 不一定列出被跳过的全部矩阵作业。
  requireThat(allowLight && run.event === 'pull_request' && run.run_attempt === 1,
    '只有 Preview 的首轮 PR 可以使用 Quick 或 docs 验证，其他来源需要完整 Verify。');
  return { mode: lightMode(jobs), checks: verified };
}
