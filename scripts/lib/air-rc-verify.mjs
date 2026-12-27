import { isAbsolute } from 'node:path';
import { run } from './release-pr.mjs';

const repository = 'yefengr/pi-deck';
const originUrl = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)yefengr\/pi-deck(?:\.git)?$/;
const workflowPath = '.github/workflows/verify.yml';
const checkRunPrefix = `https://api.github.com/repos/${repository}/check-runs/`;
const githubActions = 15368;
const jobNames = new Set([
  'Verify plan', 'Verify required', 'Core (ubuntu-24.04)',
  ...['e2e-preview', 'e2e-host', 'app', 'layout', 'remaining'].map(suite => `Browser (ubuntu-24.04, ${suite})`),
]);

const isId = value => Number.isSafeInteger(value) && value > 0;
const isSha = value => typeof value === 'string' && value.length === 40 && /^[0-9a-f]+$/.test(value) && !/^0+$/.test(value);
const isComplete = row => row?.status === 'completed' && row.conclusion === 'success';
const isRepository = repo => repo?.full_name === repository && repo.fork === false && isId(repo.id);
const isSourceBranch = branch => typeof branch === 'string' && branch !== 'main' && !branch.startsWith('release/fast-');
const isCheckoutPath = cwd => typeof cwd === 'string' && isAbsolute(cwd) && !cwd.includes('\0');
const isMainAt = (ref, sha) => ref?.ref === 'refs/heads/main' && ref.object?.type === 'commit' && ref.object.sha === sha;

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

async function checkCheckout(git, sha) {
  requireThat(await git('rev-parse', '--is-inside-work-tree') === 'true' &&
    await git('rev-parse', '--show-prefix') === '', 'RC 检出必须指定工作树根目录。');
  requireThat(await git('remote') === 'origin', 'RC 检出只能配置 origin。');
  // NUL 分隔保留多余的空值；get-url 再验证 insteadOf / pushInsteadOf 的生效结果。
  const configured = await git('config', '--null', '--get-regexp', '^remote\\.origin\\.(url|pushurl)$');
  const entries = configured.split('\0').slice(0, -1).map(entry => entry.split('\n'));
  requireThat(configured.endsWith('\0') && entries.every(entry => entry.length === 2 && originUrl.test(entry[1])) &&
    entries.filter(([key]) => key === 'remote.origin.url').length === 1 && entries.length <= 2,
  'RC 检出须配置唯一的改名前原仓库 origin。');
  for (const options of [[], ['--push']]) {
    const url = await git('remote', 'get-url', ...options, '--all', 'origin');
    requireThat(originUrl.test(url), 'RC 检出须使用唯一的改名前原仓库 origin。');
  }
  requireThat(await git('rev-parse', '--verify', 'HEAD^{commit}') === sha, 'RC 本地 HEAD 与批准提交不一致。');
  // skip-worktree 或 assume-unchanged 会让 status 看不见被隐去的工作树差异。
  const tracked = await git('ls-files', '-v', '-z');
  requireThat(!tracked.split('\0').some(entry => /^[a-zS] /.test(entry)) &&
    await git('status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none') === '',
  'RC 检出的工作树或索引不干净。');
}

function isSameRepoPull(pr, number, sha) {
  const { head, base } = pr ?? {};
  return pr?.number === number && pr.draft === false && isRepository(head?.repo) && isRepository(base?.repo) &&
    head.repo.id === base.repo.id && head.sha === sha && isSourceBranch(head.ref) &&
    base.ref === 'main' && isSha(base.sha) && base.sha !== sha;
}

async function readPull(api, git, number, sha) {
  const pr = await api(`pulls/${number}`);
  const created = typeof pr?.created_at === 'string' && Date.parse(pr.created_at);
  requireThat(isSameRepoPull(pr, number, sha) && pr.state === 'open' && Number.isFinite(created),
  'RC 只接受改名前原仓库中指向 main、非草稿、非快速发布且 head 已获批准的开放 PR。');
  const { head, base } = pr;
  const headRef = `refs/heads/${head.ref}`;
  await git('check-ref-format', headRef);
  const escapedBranch = head.ref.split('/').map(encodeURIComponent).join('/');
  const [main, source] = await Promise.all([api('git/ref/heads/main'), api(`git/ref/heads/${escapedBranch}`)]);
  requireThat(isMainAt(main, base.sha) && source?.ref === headRef && source.object?.type === 'commit' && source.object.sha === sha,
    '远端 main 或 PR 分支已变化，与 RC 批准信息不一致。');
  return { repoId: head.repo.id, branch: head.ref, base: base.sha, created };
}

async function readMergedPull(api, { number, sha, base, branch, merge }) {
  const pr = await api(`pulls/${number}`);
  const created = typeof pr?.created_at === 'string' && Date.parse(pr.created_at);
  const mergedAt = typeof pr?.merged_at === 'string' && Date.parse(pr.merged_at);
  requireThat(isSameRepoPull(pr, number, sha) && pr.state === 'closed' && pr.merged === true &&
    pr.head.ref === branch && pr.base.sha === base && pr.merge_commit_sha === merge &&
    Number.isFinite(created) && Number.isFinite(mergedAt) && mergedAt >= created,
  '已合并 RC PR 的来源、批准 head、基线或合入 SHA 与验收记录不一致。');
  return { repoId: pr.head.repo.id, created, mergedAt };
}

async function checkMergedTree(api, git, { sha, base, merge }) {
  requireThat(await git('rev-list', '--parents', '-n', '1', 'HEAD') === `${merge} ${base}`,
    '本地 RC 合入提交必须以批准基线为唯一父提交。');
  const tree = await git('rev-parse', '--verify', 'HEAD^{tree}');
  // 源分支可能已删，也不要求批准 head 对象存在于本地。
  const [main, merged, head] = await Promise.all([
    api('git/ref/heads/main'), api(`git/commits/${merge}`), api(`git/commits/${sha}`),
  ]);
  requireThat(isMainAt(main, merge), '远端 main 不再指向批准的 RC 合入提交。');
  requireThat(merged?.sha === merge && Array.isArray(merged.parents) && merged.parents.length === 1 && merged.parents[0]?.sha === base,
    'GitHub RC 合入提交必须以批准基线为唯一父提交。');
  requireThat(isSha(tree) && merged.tree?.sha === tree && head?.sha === sha && head.tree?.sha === tree,
    '本地 RC 合入树与 GitHub 合入及批准 head 的树不一致。');
}

async function verifyWorkflowId(api) {
  const workflow = await api('actions/workflows/verify.yml');
  requireThat(isId(workflow?.id) && workflow.path === workflowPath && workflow.state === 'active',
    '未找到改名前原仓库启用的 Verify 工作流。');
  return workflow.id;
}

async function readLatestRun(api, { workflowId, number, sha, repoId, branch, base, created, mergedAt }) {
  // 不按 head SHA 过滤，否则会掩盖新提交对应的最新运行。
  const query = `event=pull_request&branch=${encodeURIComponent(branch)}&per_page=1`;
  const response = await api(`actions/workflows/${workflowId}/runs?${query}`);
  const candidate = Array.isArray(response?.workflow_runs) && response.workflow_runs[0];
  const runCreated = typeof candidate?.created_at === 'string' ? Date.parse(candidate.created_at) : NaN;
  requireThat(isId(candidate?.id) && isId(candidate.run_attempt) && isId(candidate.check_suite_id) &&
    runCreated >= created && (mergedAt === undefined || runCreated <= mergedAt) &&
    candidate.workflow_id === workflowId && candidate.event === 'pull_request' && candidate.head_sha === sha &&
    candidate.head_branch === branch && isRepository(candidate.repository) && candidate.repository.id === repoId &&
    isRepository(candidate.head_repository) && candidate.head_repository.id === repoId && isComplete(candidate),
  'RC 分支的最新 Verify 运行未成功，或不属于本次批准提交。');
  const prs = candidate.pull_requests;
  const bound = Array.isArray(prs) && prs.filter(pr => pr?.number === number).length === 1 && prs.some(pr =>
    pr?.number === number && pr.head?.sha === sha && pr.head.ref === branch && pr.head.repo?.id === repoId &&
    pr.base?.sha === base && pr.base.ref === 'main' && pr.base.repo?.id === repoId);
  // GitHub 合入后可能不再返回关联；若仍有，必须唯一且完整匹配。
  requireThat(mergedAt === undefined ? bound : Array.isArray(prs) && (prs.length === 0 || (prs.length === 1 && bound)),
    '最新 Verify 未绑定指定 PR、批准 head 和当前 main。');
  return candidate;
}

function checkStableRun(candidate, latest) {
  requireThat(latest.id === candidate.id && latest.run_attempt === candidate.run_attempt &&
    latest.check_suite_id === candidate.check_suite_id, '检查期间最新 Verify 运行或轮次已变化。');
}

async function checkJobs(api, candidate, sha) {
  const { id, run_attempt: attempt, check_suite_id: suite } = candidate;
  const [listed, suiteChecks] = await Promise.all([
    api(`actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`),
    api(`check-suites/${suite}/check-runs?filter=all&per_page=100`),
  ]);
  const jobs = listed?.jobs;
  const checks = suiteChecks?.check_runs;
  requireThat(Array.isArray(jobs) && listed.total_count === jobNames.size && jobs.length === jobNames.size &&
    new Set(jobs.map(job => job?.name)).size === jobNames.size && new Set(jobs.map(job => job?.id)).size === jobNames.size &&
    Array.isArray(checks) && suiteChecks.total_count === checks.length,
  '本轮 Verify 作业或检查记录不完整。');
  const usedChecks = new Set();
  for (const job of jobs) {
    const checkUrl = job?.check_run_url;
    const checkId = typeof checkUrl === 'string' && checkUrl.startsWith(checkRunPrefix) &&
      Number(checkUrl.slice(checkRunPrefix.length));
    requireThat(jobNames.has(job?.name) && isId(job.id) && job.run_id === id && job.run_attempt === attempt &&
      job.head_sha === sha && isComplete(job) && isId(checkId) && checkUrl === `${checkRunPrefix}${checkId}` &&
      !usedChecks.has(checkId), '本轮 Verify 必须包含计划、总门禁、Core 与五组 Browser 的独立成功记录。');
    usedChecks.add(checkId);
    const matching = checks.filter(check => check?.id === checkId);
    const [check] = matching;
    requireThat(matching.length === 1 && check.name === job.name && check.head_sha === sha && check.app?.id === githubActions &&
      check.check_suite?.id === suite && check.details_url === `https://github.com/${repository}/actions/runs/${id}/job/${job.id}` &&
      isComplete(check), '本轮 Verify 作业未找到同一次运行的 GitHub Actions 成功检查。');
  }
}

function readers(cwd, execute) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = async (...args) => {
    try {
      return await execute('git', ['--no-replace-objects', '-C', cwd, '-c', 'core.fsmonitor=false',
        '-c', 'core.untrackedCache=false', ...args], { env: {
        ...env, GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0', GIT_GRAFT_FILE: '/dev/null',
      } });
    } catch {
      throw new Error(args[0] === 'merge-base' ? 'RC 提交未包含当前远端 main，或本地缺少基线。' : '读取 RC 本地检出失败。');
    }
  };
  const api = async path => {
    try {
      return JSON.parse(await execute('gh', ['api', '--hostname', 'github.com', `repos/${repository}/${path}`], { cwd }));
    } catch {
      throw new Error('读取改名前原仓库的 GitHub 门禁信息失败。');
    }
  };
  return { git, api };
}

export async function verifyRcHead({ number, sha, cwd } = {}, deps = {}) {
  requireThat(isId(number) && isSha(sha) && isCheckoutPath(cwd),
    'RC 门禁要求正整数 PR 编号、完整小写批准 SHA 和本地检出绝对路径。');
  const { git, api } = readers(cwd, deps.run ?? run);
  await checkCheckout(git, sha);
  const initial = await readPull(api, git, number, sha);
  await git('merge-base', '--is-ancestor', initial.base, sha);
  const binding = { workflowId: await verifyWorkflowId(api), number, sha, ...initial };
  const candidate = await readLatestRun(api, binding);
  await checkJobs(api, candidate, sha);

  const current = await readPull(api, git, number, sha);
  requireThat(current.repoId === initial.repoId && current.base === initial.base && current.branch === initial.branch &&
    current.created === initial.created,
    '检查期间 RC PR 的基线或来源分支已变化。');
  checkStableRun(candidate, await readLatestRun(api, binding));
  await checkCheckout(git, sha);
  return { runId: candidate.id, attempt: candidate.run_attempt, base: initial.base, branch: initial.branch };
}

export async function verifyRcMerge({ number, sha, base, branch, runId, attempt, merge, cwd } = {}, deps = {}) {
  requireThat(isId(number) && isId(runId) && isId(attempt) && [sha, base, merge].every(isSha) &&
    new Set([sha, base, merge]).size === 3 && isSourceBranch(branch) && branch.length > 0 && isCheckoutPath(cwd),
  'RC 合入门禁要求有效的 PR、分支、批准 SHA、基线、合入 SHA、运行轮次和检出绝对路径。');
  const { git, api } = readers(cwd, deps.run ?? run);
  const approval = { number, sha, base, branch, merge };
  await checkCheckout(git, merge);
  await git('check-ref-format', `refs/heads/${branch}`);
  const initial = await readMergedPull(api, approval);
  await checkMergedTree(api, git, approval);
  const binding = { workflowId: await verifyWorkflowId(api), ...approval, ...initial };
  const candidate = await readLatestRun(api, binding);
  requireThat(candidate.id === runId && candidate.run_attempt === attempt,
    'RC 分支最新 Verify 的运行或轮次与验收记录不一致。');
  await checkJobs(api, candidate, sha);

  const current = await readMergedPull(api, approval);
  requireThat(current.repoId === initial.repoId && current.created === initial.created && current.mergedAt === initial.mergedAt,
    '检查期间 RC PR 的来源或时间已变化。');
  await checkMergedTree(api, git, approval);
  checkStableRun(candidate, await readLatestRun(api, binding));
  await checkCheckout(git, merge);
  return { base, branch, runId, attempt };
}
