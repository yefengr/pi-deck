import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseProductVersion } from '../../packages/protocol/dist/release/version.js';
import { isId, isRepo, readAttempt, readLatest, readWorkflow, requireThat, timestamp } from './channel-gate-ci.mjs';
import { parallel, run } from './release-pr.mjs';
import { isMarkdownDocument } from './verify-changes.mjs';
import { isSha } from './verify-source.mjs';

const mainRef = 'refs/heads/main';
const allowedRepos = new Map([
  ['yefengr/pi-deck', ['preview']],
  ['yefengr/pi-air', ['preview', 'stable']],
]);
const originPrefixes = ['https://github.com/', 'git@github.com:', 'ssh://git@github.com/'];
const rawChange = /^:([0-7]{6} [0-7]{6}) [0-9a-f]{40} [0-9a-f]{40} ([ADMT])$/;
const docModes = { A: '000000 100644', D: '100644 000000', M: '100644 100644' };
const isRawId = value => typeof value === 'string' && isId(Number(value)) && String(Number(value)) === value;

function isPreviewVersion(version) {
  try { return parseProductVersion(version).rc !== undefined; }
  catch { return false; }
}

function checkInputs({ cwd, repo, sha, main, channel, pr, head, base, runId, attempt, promote, sourceRecord }) {
  requireThat(typeof cwd === 'string' && isAbsolute(cwd) && !cwd.includes('\0') &&
    allowedRepos.get(repo)?.includes(channel) && [sha, main, head, base].every(isSha) &&
    new Set([sha, head, base]).size === 3 && [pr, runId, attempt].every(isRawId),
  '发布门禁需要指定仓库、渠道、绝对路径、完整的来源与 PR SHA，以及正整数 PR、运行和轮次。');
  if (promote === undefined) {
    requireThat(sha === main, '直接发布只接受当前 main；历史来源须提供预发晋升记录。');
    return;
  }
  requireThat(channel === 'stable' && isPreviewVersion(promote) && sourceRecord?.version === promote && sourceRecord.sha === sha,
    '历史晋升须提供与来源 SHA 匹配的私有预发版本记录。');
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
    api: async path => {
      try {
        return JSON.parse(await execute('gh', ['api', '--hostname', 'github.com', '--method', 'GET', `repos/${repo}/${path}`], { cwd }));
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

async function checkMain(api, main) {
  const ref = await api('git/ref/heads/main');
  requireThat(ref?.ref === mainRef && ref.object?.type === 'commit' && ref.object.sha === main,
    '指定 main 与 GitHub 仓库当前 main 不一致。');
}

async function readPull(api, git, { repo, pr, sha, head, base }) {
  const row = await api(`pulls/${pr}`);
  const created = timestamp(row?.created_at);
  const mergedAt = timestamp(row?.merged_at);
  const branch = row?.head?.ref;
  requireThat(row?.number === Number(pr) && row.state === 'closed' && row.merged === true && row.draft === false &&
    row.merge_commit_sha === sha && Number.isFinite(created) && mergedAt >= created &&
    row.head?.sha === head && typeof branch === 'string' && branch !== 'main' && branch.length > 0 &&
    row.base?.ref === 'main' && row.base.sha === base && isRepo(row.head.repo, repo) && isRepo(row.base.repo, repo, row.head.repo.id),
  '来源必须是指定同仓已合入 main 的非草稿 PR，且批准 head、基线及合入 SHA 一致。');
  await git('check-ref-format', `refs/heads/${branch}`);
  return { repoId: row.head.repo.id, branch, created, mergedAt, ownerPull: row.user?.login === repo.split('/')[0] };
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
  return tree;
}

async function checkFast(git, input, pull, latest) {
  const { base, sha, head, repo, channel, promote } = input;
  requireThat(channel === 'preview' && promote === undefined && latest.event === 'pull_request' && latest.run_attempt === 1 &&
    pull.branch === `release/fast-${head}` && pull.ownerPull && latest.actor?.login === repo.split('/')[0],
  '只有同仓维护者显式 Fast 分支的首轮代码验证可以发布 Preview；其他发布需要完整 Verify。');
  // 使用与 Verify plan 相同的路径及模式规则；只有 plan/required 成功也可能是 docs，不可当作 Fast。
  const diff = await git('diff', '--raw', '--no-abbrev', '--no-renames', '-z', '--no-ext-diff', '--no-textconv',
    '--ignore-submodules=none', '--no-relative', base, sha, '--');
  const fields = diff.split('\0');
  requireThat(fields.pop() === '' && fields.length > 0 && fields.length % 2 === 0 && !diff.includes('\ufffd'),
    'Fast 发布无法核实代码变更范围。');
  let code = false;
  for (let i = 0; i < fields.length; i += 2) {
    const match = rawChange.exec(fields[i]);
    const path = fields[i + 1];
    requireThat(match && path, 'Fast 发布无法核实代码变更范围。');
    if (!isMarkdownDocument(path) || match[1] !== docModes[match[2]]) code = true;
  }
  requireThat(code, '仅 Markdown 的 Verify 不能作为 Fast 发布门禁。');
}

function sameRun(first, next) {
  return first?.id === next.id && first.run_attempt === next.run_attempt && first.check_suite_id === next.check_suite_id &&
    first.head_sha === next.head_sha && first.workflow_id === next.workflow_id && first.event === next.event;
}

// 弃发不再依赖旧 PR 能通过最新门禁，但仍只能由当前可信 main 执行。
export async function currentController(cwd, repo, execute = run) {
  requireThat(allowedRepos.has(repo), '发布仓库不受信任');
  const { git, api } = readers({ cwd, repo }, execute);
  await checkOrigin(git, repo);
  const main = await git('rev-parse', 'HEAD');
  requireThat(isSha(main), '控制端来源无效');
  await checkMain(api, main);
  return main;
}

/** 校验已合入的源码与同轮 GitHub 证据，不检出源码、不触发 CI、不授权部署。 */
export async function verifySourceGate(options = {}, deps = {}) {
  const { repo, cwd, sha, main, channel, pr, head, base, runId, attempt, promote, sourceRecord } = options;
  const input = { repo, cwd, sha, main, channel, pr, head, base, runId, attempt, promote, sourceRecord };
  checkInputs(input);
  const { git, api } = readers({ cwd, repo }, deps.run ?? run);
  await checkOrigin(git, repo);
  await checkMain(api, main);
  const [pull, tree, workflow, selected] = await parallel([
    readPull(api, git, input), checkTree(api, git, input), readWorkflow(api), api(`actions/runs/${runId}`),
  ]);
  const latest = await readLatest(api, input, pull, workflow, selected?.event);
  requireThat(sameRun(selected, latest), '批准的运行已变化，必须选用最新成功的 Verify 运行及轮次。');
  const { mode, checks } = await readAttempt(api, repo, latest);
  if (mode === 'fast') await checkFast(git, input, pull, latest);
  const [currentPull, current, currentWorkflow] = await parallel([
    readPull(api, git, input), readLatest(api, input, pull, workflow, latest.event), readWorkflow(api),
    checkOrigin(git, repo), checkMain(api, main),
  ]);
  requireThat(isDeepStrictEqual(currentPull, pull) && sameRun(latest, current) && currentWorkflow.id === workflow.id &&
    (mode !== 'fast' || current.actor?.login === latest.actor?.login) &&
    (latest.event !== 'workflow_dispatch' || current.display_title === latest.display_title),
  '门禁核对期间 PR、工作流或最新运行已变化。');
  return {
    repo, sha, main, tree, channel, pr, head, base, mode, runId, attempt, event: latest.event,
    workflow: workflow.path, workflowId: workflow.id, runHeadSha: latest.head_sha,
    ...(latest.event === 'workflow_dispatch' ? { workflowSha: latest.head_sha } : {}),
    checkSuiteId: latest.check_suite_id, checks, ...(promote === undefined ? {} : { promote }),
  };
}
