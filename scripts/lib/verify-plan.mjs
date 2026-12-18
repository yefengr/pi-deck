import { appendFileSync, readFileSync } from 'node:fs';
import { classifyCheckout } from './verify-changes.mjs';

const full = reason => ({ mode: 'full', reason });
const isSha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && !/^0+$/.test(value);

export async function verificationPlan({ event, ref, sha, payload, attempt }, { cwd = process.cwd() } = {}) {
  if (attempt !== '1' || event !== 'pull_request') return full('手动、重跑或非常规事件');
  const pr = payload?.pull_request;
  if (pr?.base?.ref !== 'main' || !isSha(pr.head?.sha) || !Number.isSafeInteger(pr.number) ||
      pr.number <= 0 || ref !== `refs/pull/${pr.number}/merge`) {
    return full('无法确认 PR 合并预览');
  }
  const scope = classifyCheckout({ sha, base: pr.base.sha, head: pr.head.sha }, cwd);
  if (scope === 'docs') return { mode: 'docs', reason: '仅普通 Markdown 文档变更' };
  return full('包含非文档变更或无法确认变更范围');
}

if (import.meta.main) {
  const env = process.env;
  const { mode, reason } = await verificationPlan({
    event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, sha: env.GITHUB_SHA,
    payload: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')),
    attempt: env.GITHUB_RUN_ATTEMPT,
  });
  const summary = `Verify **${mode}**：${reason}`;
  console.log(summary);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  appendFileSync(env.GITHUB_OUTPUT, `mode=${mode}\n`);
}
