import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseProductVersion, releaseTag } from '../../packages/protocol/dist/release/index.js';
import { isId, isRepo, readAttempt, readLatest, readWorkflow, requireThat, timestamp } from './channel-gate-ci.mjs';
import { REPO_ID } from './channel-repository.mjs';
import { parallel, run } from './release-pr.mjs';
import { classifyDiff } from './verify-changes.mjs';
import { sceneIndexPath } from './verify-ordinary.mjs';
import { isSha } from './verify-source.mjs';

const mainRef = 'refs/heads/main';
const originalRepo = 'yefengr/pi-deck';
const renamedRepo = 'yefengr/pi-air';
const allowedRepos = new Map([
  [originalRepo, ['preview']],
  [renamedRepo, ['preview', 'stable']],
]);
const originPrefixes = ['https://github.com/', 'git@github.com:', 'ssh://git@github.com/'];
const isRawId = value => typeof value === 'string' && isId(Number(value)) && String(Number(value)) === value;

function isPreviewVersion(version) {
  try { return parseProductVersion(version).rc !== undefined; }
  catch { return false; }
}

function checkCheckout(cwd, repo, channel) {
  requireThat(typeof cwd === 'string' && isAbsolute(cwd) && !cwd.includes('\0') &&
    (channel === undefined ? allowedRepos.has(repo) : allowedRepos.get(repo)?.includes(channel)),
  '发布门禁需要指定可信仓库、渠道与绝对路径。');
}

function validPull({ sha, pr, head, base }) {
  return [sha, head, base].every(isSha) && new Set([sha, head, base]).size === 3 && isRawId(pr);
}

function checkPreview(input) {
  const { sha, main, runId, attempt, mainRunId, mainAttempt, promote, sourceRecord } = input;
  requireThat(validPull(input) && [runId, attempt].every(isRawId),
    '发布门禁需要完整的来源与 PR SHA，以及正整数 PR、运行和轮次。');
  requireThat(promote === undefined && sourceRecord === undefined && sha === main,
    'Preview 只接受当前 main，不接受晋升来源。');
  if (mainRunId !== undefined || mainAttempt !== undefined) {
    requireThat([mainRunId, mainAttempt].every(isRawId),
      '只有 Preview 末次 docs 补验可同时指定正整数 --main-run 和 --main-attempt。');
  }
}

function promotionInput({ repo, sha, promote, sourceRecord, pr, head, base, runId, attempt, mainRunId, mainAttempt }) {
  requireThat([pr, head, base, runId, attempt, mainRunId, mainAttempt].every(value => value === undefined),
    'Stable 晋升使用原 Preview 的 PR 证据，不接受新的 PR 或 CI 参数。');
  requireThat(isPreviewVersion(promote) && sourceRecord?.version === promote && sourceRecord.sha === sha && isId(sourceRecord.generation),
    'Stable 晋升须提供与来源 SHA 匹配的成功 Preview 版本和代次。');
  const { gate, github } = sourceRecord;
  const tag = releaseTag(promote);
  requireThat(gate?.channel === 'preview' && ['fast', 'quick', 'full'].includes(gate.mode) && gate.sha === sha &&
    (gate.repo === repo || gate.repo === originalRepo && repo === renamedRepo) &&
    (!Object.hasOwn(gate, 'repoId') || gate.repoId === REPO_ID) && isSha(gate.tree) && validPull(gate) &&
    github?.repo === gate.repo && github.sha === sha && github.tag === tag && github.prerelease === true && isId(github.id),
  '原 Preview 的仓库、PR、树或 GitHub 发布记录不符。');
  return { tag, releaseId: github.id, repo: gate.repo, pr: gate.pr, head: gate.head, base: gate.base, tree: gate.tree,
    promoteGeneration: sourceRecord.generation };
}

function readers({ cwd, repo }, execute) {
  const gitEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_GRAFT_FILE: '/dev/null',
  };
  return {
    git: async (...args) => {
      try { return await execute('git', ['--no-replace-objects', '-C', cwd, ...args], { env: gitEnv }); }
      catch { throw new Error(args[0] === 'merge-base' ? '来源不是当前 main 的祖先，或本地历史不完整。' : '无法核对本地发布来源。'); }
    },
    api: async (path = '') => {
      try {
        return JSON.parse(await execute('gh', ['api', '--hostname', 'github.com', '--method', 'GET', `repos/${repo}${path ? `/${path}` : ''}`], { cwd }));
      } catch { throw new Error('无法读取指定 GitHub 仓库的发布门禁记录。'); }
    },
  };
}

async function checkOrigin(git, repo) {
  const matches = url => originPrefixes.some(prefix => url === `${prefix}${repo}` || url === `${prefix}${repo}.git`);
  const configured = await git('config', '--null', '--get-regexp', '^remote\\.origin\\.(url|pushurl)$');
  const entries = configured.split('\0').slice(0, -1).map(entry => entry.split('\n'));
  const [read, write] = await parallel([
    git('remote', 'get-url', '--all', 'origin'),
    git('remote', 'get-url', '--push', '--all', 'origin'),
  ]);
  requireThat(configured.endsWith('\0') && entries.every(entry => entry.length === 2 && matches(entry[1])) &&
    entries.filter(([key]) => key === 'remote.origin.url').length === 1 && entries.length <= 2 && matches(read) && matches(write),
  'origin 必须只有指向指定 GitHub 仓库的读取和推送地址。');
}

async function checkMain(api, repo, main) {
  const repository = await api();
  requireThat(isRepo(repository, repo, REPO_ID), 'GitHub 当前仓库名称或数字 ID 与可信原仓不符。');
  const ref = await api('git/ref/heads/main');
  requireThat(ref?.ref === mainRef && ref.object?.type === 'commit' && ref.object.sha === main,
    '指定 main 与 GitHub 仓库当前 main 不一致。');
}

async function readPull(api, git, { repo, pr, sha, head, base }, sourceRepo = repo) {
  const row = await api(`pulls/${pr}`);
  const created = timestamp(row?.created_at);
  const mergedAt = timestamp(row?.merged_at);
  const branch = row?.head?.ref;
  // 历史 PR 的两侧可能各自返回当前或旧仓名，但两侧都必须是同一个固定 ID。
  const sameRepo = entry => isRepo(entry, repo, REPO_ID) || isRepo(entry, sourceRepo, REPO_ID);
  requireThat(row?.number === Number(pr) && row.state === 'closed' && row.merged === true && row.draft === false &&
    row.merge_commit_sha === sha && Number.isFinite(created) && mergedAt >= created &&
    row.head?.sha === head && typeof branch === 'string' && branch !== 'main' && branch.length > 0 &&
    row.base?.ref === 'main' && row.base.sha === base && sameRepo(row.head.repo) && sameRepo(row.base.repo),
  '来源必须是指定同仓已合入 main 的非草稿 PR，且批准 head、基线及合入 SHA 一致。');
  await git('check-ref-format', `refs/heads/${branch}`);
  return { repoId: REPO_ID, branch, created, mergedAt, ownerPull: row.user?.login === repo.split('/')[0] };
}

async function checkTree(api, git, { sha, main, base, head }) {
  const [sourceType, mainType, parents, tree, merged, approved] = await parallel([
    git('cat-file', '-t', sha), git('cat-file', '-t', main), git('rev-list', '--parents', '-n', '1', sha),
    git('rev-parse', '--verify', `${sha}^{tree}`), api(`git/commits/${sha}`), api(`git/commits/${head}`),
  ]);
  requireThat(sourceType === 'commit' && mainType === 'commit' && parents === `${sha} ${base}` &&
    merged?.sha === sha && Array.isArray(merged.parents) && merged.parents.length === 1 && merged.parents[0]?.sha === base,
  '来源必须是以批准 PR 基线为唯一父提交的 squash 提交。');
  requireThat(isSha(tree) && merged.tree?.sha === tree && approved?.sha === head && approved.tree?.sha === tree,
    '本地与 GitHub 合入树或已批准的 PR head 树不一致。');
  await git('merge-base', '--is-ancestor', sha, main);
  return { tree, headAt: timestamp(approved.committer?.date) };
}

async function checkLightScope(git, { base, sha, repo }, pull, latest, mode) {
  requireThat(mode !== 'quick' || (pull.ownerPull && latest.actor?.login === repo.split('/')[0]),
    '只有同仓维护者创建并触发的普通 PR 可以使用 Quick 发布 Preview。');
  const [diff, entry] = await parallel([
    git('diff', '--raw', '--no-abbrev', '--no-renames', '-z', '--no-ext-diff', '--no-textconv',
      '--ignore-submodules=none', '--no-relative', base, sha, '--'),
    git('ls-tree', '-z', '--full-tree', base, '--', sceneIndexPath),
  ]);
  // 只参考 squash 父树中的普通索引文件，不信任候选树新增的登记。
  const [header, path] = entry.split('\t');
  const blob = path === `${sceneIndexPath}\0` && /^100644 blob ([0-9a-f]{40})$/.exec(header)?.[1];
  const sceneIndex = blob ? await git('cat-file', 'blob', blob) : '';
  requireThat(!diff.includes('\ufffd') && !sceneIndex.includes('\ufffd') && classifyDiff(diff, sceneIndex) === mode,
    'PR 的 Verify 步骤与 squash 差异的 Quick/docs 范围不一致，需要补齐实际验证。');
}

function sameRun(first, next) {
  return first?.id === next.id && first.run_attempt === next.run_attempt && first.check_suite_id === next.check_suite_id &&
    first.head_sha === next.head_sha && first.workflow_id === next.workflow_id && first.event === next.event;
}

async function readBoundRun(api, input, pull, workflow, selected, docsSupplement = false) {
  const run = await readLatest(api, input, pull, workflow, selected?.event, { docsSupplement });
  requireThat(sameRun(selected, run), '批准的运行已变化，必须选用最新成功的 Verify 运行及轮次。');
  const evidence = await readAttempt(api, input.repo, run, { allowLight: input.channel === 'preview' && !docsSupplement });
  return { input, run, ...evidence };
}

async function recheckRun(api, pull, workflow, { input, run, mode }, docsSupplement = false) {
  const current = await readLatest(api, input, pull, workflow, run.event, { docsSupplement });
  requireThat(sameRun(run, current) && (mode !== 'quick' || current.actor?.login === run.actor?.login) &&
    (run.event !== 'workflow_dispatch' || current.display_title === run.display_title),
  '门禁核对期间 PR、工作流或最新运行已变化。');
}

function runSummary({ input: { runId, attempt }, run, mode, checks }) {
  return {
    mode, runId, attempt, event: run.event, runHeadSha: run.head_sha,
    ...(run.event === 'workflow_dispatch' ? { workflowSha: run.head_sha } : {}),
    checkSuiteId: run.check_suite_id, checks,
  };
}

async function checkOriginalRelease(api, { tag, releaseId, sha }) {
  const [ref, release] = await parallel([api(`git/ref/tags/${tag}`), api(`releases/${releaseId}`)]);
  requireThat(ref?.ref === `refs/tags/${tag}` && ref.object?.type === 'commit' && ref.object.sha === sha,
    '原 Preview Tag 缺失或未直指原合入提交。');
  requireThat(release?.id === releaseId && release.tag_name === tag && release.name === tag &&
    release.target_commitish === sha && release.prerelease === true && release.draft === false,
  '原 Preview Release 的 ID、Tag、提交或公开类型不符。');
}

async function verifyPromotion(input, source, { api, git }) {
  const { repo, sha, main, channel, promote } = input;
  const { repo: sourceRepo, pr, base, head, tree, promoteGeneration } = source;
  const binding = { ...source, repo, sha, main };
  const originalPull = () => readPull(api, git, binding, sourceRepo);
  const originalRelease = () => checkOriginalRelease(api, binding);
  const [pull, actual] = await parallel([originalPull(), checkTree(api, git, binding), originalRelease()]);
  requireThat(actual.tree === tree, '原 Preview 记录的树与已核实的合入树不一致。');
  const [currentPull] = await parallel([originalPull(), checkOrigin(git, repo), checkMain(api, repo, main), originalRelease()]);
  requireThat(isDeepStrictEqual(currentPull, pull), '门禁核对期间原 Preview PR 已变化。');
  return { repo, repoId: REPO_ID, channel, sha, main, head, base, pr, tree, mode: 'promote', promote, promoteGeneration };
}

// 弃发和候选查询不依赖旧 PR 能通过最新门禁，但仍只能由当前可信 main 执行。
export async function currentController(cwd, repo, execute = run) {
  checkCheckout(cwd, repo);
  const { git, api } = readers({ cwd, repo }, execute);
  await checkOrigin(git, repo);
  const main = await git('rev-parse', 'HEAD');
  requireThat(isSha(main), '控制端来源无效');
  await checkMain(api, repo, main);
  return main;
}

// 仅为本机补验确认 head 与 squash 的身份，不签发 CI 结论。publish 仍独立执行完整门禁。
export async function verifiedMerge({ cwd, repo, sha, pr }, execute = run) {
  checkCheckout(cwd, repo, 'preview');
  requireThat(isRawId(pr) && isSha(sha), '需要有效 PR 与合入 SHA');
  const { git, api } = readers({ cwd, repo }, execute);
  await parallel([checkOrigin(git, repo), checkMain(api, repo, sha)]);
  const row = await api(`pulls/${pr}`);
  const source = { repo, sha, main: sha, pr, head: row?.head?.sha, base: row?.base?.sha };
  requireThat(validPull(source), 'PR 来源无效');
  await readPull(api, git, source);
  const { tree } = await checkTree(api, git, source);
  return { ...source, tree };
}

async function verifyPreview(input, { api, git }) {
  const { repo, sha, main, channel, pr, head, base, runId, mainRunId, mainAttempt } = input;
  const [pull, { tree, headAt }, workflow, selected] = await parallel([
    readPull(api, git, input), checkTree(api, git, input), readWorkflow(api), api(`actions/runs/${runId}`),
  ]);
  const primary = await readBoundRun(api, input, pull, workflow, selected);
  if (primary.mode !== 'full') await checkLightScope(git, input, pull, primary.run, primary.mode);
  let supplement;
  if (primary.mode === 'docs') {
    requireThat(mainRunId !== undefined, '末次 PR 仅通过 docs；发版须另绑当前 main 的完整手动 Verify（--main-run 和 --main-attempt）。');
    const mainRun = await api(`actions/runs/${mainRunId}`);
    supplement = await readBoundRun(api, { ...input, runId: mainRunId, attempt: mainAttempt }, pull, workflow, mainRun, true);
  } else {
    requireThat(mainRunId === undefined, '只有末次 docs 可使用 --main-run 和 --main-attempt。');
  }
  const [currentPull, currentWorkflow] = await parallel([
    readPull(api, git, input), readWorkflow(api), checkOrigin(git, repo), checkMain(api, repo, main),
    recheckRun(api, pull, workflow, primary), ...(supplement ? [recheckRun(api, pull, workflow, supplement, true)] : []),
  ]);
  requireThat(isDeepStrictEqual(currentPull, pull) && currentWorkflow.id === workflow.id,
    '门禁核对期间 PR、工作流或最新运行已变化。');
  return {
    repo, repoId: REPO_ID, sha, main, tree, channel, pr, head, base, workflow: workflow.path, workflowId: workflow.id,
    ...(Number.isFinite(headAt) ? { headAt } : {}), ...runSummary(supplement ?? primary), ...(supplement ? { docs: runSummary(primary) } : {}),
  };
}

/** Preview 核对当前 CI；Stable 只核对成功 Preview 的原 PR、Tag 和 Release。 */
export async function verifySourceGate(input = {}, deps = {}) {
  const { cwd, repo, sha, main, channel } = input;
  requireThat(['preview', 'stable'].includes(channel) && [sha, main].every(isSha), '发布门禁需要明确渠道和完整的来源 SHA。');
  checkCheckout(cwd, repo, channel);
  const source = channel === 'stable' ? promotionInput(input) : undefined;
  if (!source) checkPreview(input);
  const connection = readers({ cwd, repo }, deps.run ?? run);
  await checkOrigin(connection.git, repo);
  await checkMain(connection.api, repo, main);
  return source ? verifyPromotion(input, source, connection) : verifyPreview(input, connection);
}
