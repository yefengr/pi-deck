import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { classifyCheckout } from './verify-changes.mjs';

const requiredJobs = [
  'Verify plan',
  'Core (ubuntu-24.04)',
  ...['e2e-preview', 'e2e-host', 'app', 'layout', 'remaining'].map(suite => `Browser (ubuntu-24.04, ${suite})`),
  'Verify required',
];
const full = reason => ({ mode: 'full', reason });
const success = item => item.status === 'completed' && item.conclusion === 'success';
const isSha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && !/^0+$/.test(value);

async function github(path) {
  if (!process.env.GH_TOKEN) throw new Error('缺少只读令牌');
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${path}`, {
    headers: { Authorization: `Bearer ${process.env.GH_TOKEN}` },
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error('GitHub 查询失败');
  return response.json();
}

// PR 合入后 run.pull_requests 可能为空；用合入提交反查 PR，再用每组 checkout 的元数据确认关联。
function verifiedMerge({ jobs, total_count }, run, pr) {
  if (total_count !== requiredJobs.length || jobs.length !== total_count) return;
  const missing = new Set(requiredJobs);
  const prefix = `Checkout refs/pull/${pr.number}/merge @ `;
  let merge;
  for (const job of jobs) {
    if (!missing.delete(job.name) || !success(job) || job.run_id !== run.id ||
        job.run_attempt !== run.run_attempt || job.head_sha !== pr.head.sha ||
        !(Date.parse(job.completed_at) < Date.parse(pr.merged_at))) return;
    const checkouts = job.steps.filter(step => step.name.startsWith(prefix));
    if (checkouts.length !== 1 || !success(checkouts[0])) return;
    const sha = checkouts[0].name.slice(prefix.length);
    if (!isSha(sha) || (merge && merge !== sha)) return;
    merge = sha;
  }
  return merge;
}

async function checkPreviousRun({ repository, sha, payload }, cwd, api) {
  const pulls = await api(`commits/${sha}/pulls`);
  const [pr] = pulls;
  if (pulls.length !== 1 || !Number.isSafeInteger(pr.number) || pr.number <= 0 ||
      pr.state !== 'closed' || pr.merge_commit_sha !== sha || pr.base.ref !== 'main' ||
      pr.base.repo.full_name !== repository || pr.base.sha !== payload.before ||
      pr.head.repo.full_name !== repository || !isSha(pr.head.sha)) {
    return full('无法唯一确认同仓库、同基线的已合并 PR');
  }

  // 不筛选 success，避免拿旧的绿灯覆盖新失败、取消或未完成的运行。
  const runs = await api(`actions/workflows/verify.yml/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=2`);
  const [run] = runs.workflow_runs;
  if (runs.total_count !== 1 || runs.workflow_runs.length !== 1 || !Number.isSafeInteger(run.id) ||
      run.path !== '.github/workflows/verify.yml' || run.event !== 'pull_request' ||
      run.repository.full_name !== repository || run.head_repository.full_name !== repository ||
      run.head_sha !== pr.head.sha || run.head_branch !== pr.head.ref || run.run_attempt !== 1 || !success(run) ||
      !(Date.parse(pr.created_at) <= Date.parse(run.created_at) && Date.parse(run.created_at) <= Date.parse(run.updated_at) &&
        Date.parse(run.updated_at) < Date.parse(pr.merged_at))) {
    return full('缺少合并前已通过的唯一 Verify 运行');
  }

  const merge = verifiedMerge(await api(`actions/runs/${run.id}/jobs`), run, pr);
  if (!merge) return full('完整作业或检出凭据不一致');
  const commit = await api(`git/commits/${merge}`);
  const tree = execFileSync('git', ['rev-parse', `${sha}^{tree}`], { cwd, encoding: 'utf8' }).trim();
  if (commit.sha !== merge || commit.parents.length !== 2 || commit.parents[0].sha !== payload.before ||
      commit.parents[1].sha !== pr.head.sha || !isSha(tree) || commit.tree.sha !== tree) {
    return full('PR 实测合并提交的父提交或文件树与本次合入不一致');
  }
  return { mode: 'reuse', reason: `复用 #${pr.number} 的 Verify ${run.id}，已核对实测文件树 ${tree}` };
}

export async function verificationPlan(context, { cwd = process.cwd(), api = github } = {}) {
  const { event, ref, sha, payload, attempt } = context;
  try {
    const pr = payload.pull_request;
    const isPR = event === 'pull_request' && pr?.base.ref === 'main' && isSha(pr.head.sha) &&
      Number.isSafeInteger(pr.number) && pr.number > 0 && ref === `refs/pull/${pr.number}/merge`;
    const isPush = event === 'push' && ref === 'refs/heads/main' && payload.after === sha && payload.forced === false;
    if (attempt !== '1' || (!isPR && !isPush)) return full('手动、重跑或非常规事件');
    const range = isPR ? { sha, base: pr.base.sha, head: pr.head.sha } : { sha, base: payload.before };
    const scope = classifyCheckout(range, cwd);
    if (scope === 'docs') return { mode: 'docs', reason: '仅普通 Markdown 文档变更' };
    if (scope !== 'code' || !isPush) return full('PR 代码、发版、验证配置或无法确认变更范围');
    return await checkPreviousRun(context, cwd, api);
  } catch {
    // API 故障、权限不足、浅检出不完整等都不能成为跳过验证的理由。
    return full('无法取得完整 Git 或 GitHub 证据');
  }
}

if (import.meta.main) {
  const env = process.env;
  const { mode, reason } = await verificationPlan({
    event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, sha: env.GITHUB_SHA,
    payload: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')),
    repository: env.GITHUB_REPOSITORY, attempt: env.GITHUB_RUN_ATTEMPT,
  });
  const summary = `Verify **${mode}**：${reason}`;
  console.log(summary);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  appendFileSync(env.GITHUB_OUTPUT, `mode=${mode}\n`);
}
