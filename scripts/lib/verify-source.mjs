import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const repositories = new Set(['yefengr/pi-deck', 'yefengr/pi-air']);
const mainRef = 'refs/heads/main';
const workflowPath = '.github/workflows/verify.yml';
export const isSha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && value !== '0'.repeat(40);
const isRunNumber = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);

export function verificationContext(env, payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))) {
  return {
    event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, sha: env.GITHUB_SHA, payload,
    attempt: env.GITHUB_RUN_ATTEMPT, runId: env.GITHUB_RUN_ID, repository: env.GITHUB_REPOSITORY,
    workflowRef: env.GITHUB_WORKFLOW_REF, workflowSha: env.GITHUB_WORKFLOW_SHA,
  };
}

export function sourceBinding({ event, ref, sha, payload, attempt, runId, repository, workflowRef, workflowSha }) {
  if (event !== 'workflow_dispatch') return null;
  const sourceSha = payload?.inputs?.source_sha;
  if (sourceSha === undefined || sourceSha === '') return null;
  if (!isSha(sourceSha)) throw new Error('历史 Verify 的 source_sha 必须是完整小写提交 SHA。');
  if (!repositories.has(repository) || payload?.repository?.full_name !== repository ||
      payload.repository.fork !== false || ref !== mainRef || workflowRef !== `${repository}/${workflowPath}@${mainRef}` ||
      !isSha(workflowSha) || workflowSha !== sha || !isRunNumber(runId) || !isRunNumber(attempt)) {
    throw new Error('历史 Verify 仅接受指定仓库可信 main 的手动运行。');
  }
  return { sourceSha, workflowSha, runId, attempt, proof: `${sourceSha}:${workflowSha}:${runId}:${attempt}` };
}

function git(cwd, ...args) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_GRAFT_FILE: '/dev/null', GIT_OPTIONAL_LOCKS: '0',
    },
  }).trim();
}

export function verifyMainCheckout({ workflowSha }, cwd = process.cwd()) {
  try {
    if (git(cwd, 'rev-parse', '--verify', 'HEAD') === workflowSha) return;
  } catch {
    // 不暴露子进程的检出路径或配置。
  }
  throw new Error('历史 Verify 控制端 HEAD 与 main 工作流 SHA 不一致。');
}

export function verifySourceAncestor(binding, cwd = process.cwd()) {
  const { sourceSha, workflowSha } = binding;
  verifyMainCheckout(binding, cwd);
  try {
    // merge-base 单独使用会把 tag 对象剥离成提交，必须先验证传入的对象本身。
    if (git(cwd, 'cat-file', '-t', sourceSha) === 'commit') {
      git(cwd, 'merge-base', '--is-ancestor', sourceSha, workflowSha);
      return;
    }
  } catch {
    // 缺对象、历史不可读或来源不在可信 main 中都不能通过。
  }
  throw new Error('历史 Verify 的 source_sha 不是本轮 main 中可验证的提交。');
}

export function sourceSummary({ sourceSha, workflowSha, runId, attempt }) {
  return `source_sha=${sourceSha} workflow_sha=${workflowSha} run_id=${runId} attempt=${attempt}`;
}
