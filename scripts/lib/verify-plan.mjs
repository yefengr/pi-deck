import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { classifyCheckout } from './verify-changes.mjs';

const full = reason => ({ mode: 'full', reason });
const isSha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && !/^0+$/.test(value);
const manifests = ['package.json', 'packages/protocol/package.json', 'host/package.json', 'relay/package.json', 'pwa/package.json'];

function isFastRelease(pr, payload) {
  const repo = payload.repository?.full_name;
  const owner = payload.repository?.owner?.login;
  return pr.head.ref === `release/fast-${pr.head.sha}` &&
    typeof repo === 'string' && /^[a-z0-9-]+\/[\w.-]+$/i.test(repo) && owner === repo.split('/')[0] &&
    pr.head.repo?.full_name === repo && pr.head.repo.fork === false && pr.base.repo?.full_name === repo &&
    pr.user?.login === owner && payload.sender?.login === owner;
}

function checkFastRelease(base, sha) {
  // 检查已确认的 Git 树，不用工作区文件，也不把差异或 JSON 原文写进日志。
  const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' },
  });
  const errors = [];
  try {
    git('diff', '--check', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--no-relative', base, sha, '--');
  } catch {
    errors.push('Git 合并差异检查未通过（git diff --check）');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const path of manifests) {
    try {
      JSON.parse(decoder.decode(git('show', `${sha}:${path}`)));
    } catch {
      errors.push(`${path} 缺失、不可读或 JSON 无效`);
    }
  }
  for (const error of errors) console.error(`Verify fast：${error}`);
  if (errors.length) process.exitCode = 1;
}

export async function verificationPlan({ event, ref, sha, payload, attempt }, { cwd = process.cwd() } = {}) {
  if (attempt !== '1' || event !== 'pull_request') return full('手动、重跑或非常规事件');
  const pr = payload?.pull_request;
  if (pr?.base?.ref !== 'main' || !isSha(pr.head?.sha) || !Number.isSafeInteger(pr.number) ||
      pr.number <= 0 || ref !== `refs/pull/${pr.number}/merge`) {
    return full('无法确认 PR 合并预览');
  }
  const scope = classifyCheckout({ sha, base: pr.base.sha, head: pr.head.sha }, cwd);
  if (scope === 'docs') return { mode: 'docs', reason: '仅普通 Markdown 文档变更' };
  if (scope === 'code' && isFastRelease(pr, payload)) return { mode: 'fast', reason: '维护者显式快速发布' };
  return full('包含非文档变更或无法确认变更范围');
}

if (import.meta.main) {
  const env = process.env;
  const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const { mode, reason } = await verificationPlan({
    event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, sha: env.GITHUB_SHA,
    payload, attempt: env.GITHUB_RUN_ATTEMPT,
  });
  const summary = `Verify **${mode}**：${reason}`;
  console.log(summary);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  appendFileSync(env.GITHUB_OUTPUT, `mode=${mode}\n`);
  if (mode === 'fast') checkFastRelease(payload.pull_request.base.sha, env.GITHUB_SHA);
}
