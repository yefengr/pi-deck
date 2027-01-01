import { appendFileSync } from 'node:fs';
import { classifyCheckout } from './verify-changes.mjs';
import { isSha, sourceBinding, sourceSummary, verificationContext, verifySourceAncestor } from './verify-source.mjs';

const full = reason => ({ mode: 'full', reason });

function ownerPull(pr, payload) {
  const repo = payload.repository?.full_name;
  const owner = payload.repository?.owner?.login;
  return typeof repo === 'string' && /^[a-z0-9-]+\/[\w.-]+$/i.test(repo) && owner === repo.split('/')[0] &&
    [payload.repository, pr.head.repo, pr.base.repo].every(row => row?.full_name === repo && row.fork === false) &&
    pr.user?.login === owner && payload.sender?.login === owner;
}

export async function verificationPlan(context, { cwd = process.cwd() } = {}) {
  const source = sourceBinding(context);
  if (source) {
    verifySourceAncestor(source, cwd);
    return { ...full('指定历史来源'), source };
  }
  const { event, ref, sha, payload, attempt } = context;
  if (attempt !== '1' || event !== 'pull_request') return full('手动、重跑或非常规事件');
  const pr = payload?.pull_request;
  if (pr?.base?.ref !== 'main' || !isSha(pr.head?.sha) || !Number.isSafeInteger(pr.number) ||
      pr.number <= 0 || ref !== `refs/pull/${pr.number}/merge`) {
    return full('无法确认 PR 合并预览');
  }
  const scope = classifyCheckout({ sha, base: pr.base.sha, head: pr.head.sha }, cwd);
  if (scope === 'docs') return { mode: 'docs', reason: '仅普通 Markdown 文档变更' };
  if (scope === 'quick' && ownerPull(pr, payload)) return { mode: 'quick', reason: '同仓维护者首轮普通业务验证' };
  return full('高风险或无法确认普通业务范围');
}

if (import.meta.main) {
  const env = process.env;
  try {
    const context = verificationContext(env);
    const { mode, reason, source } = await verificationPlan(context);
    const summary = `Verify **${mode}**：${reason}${source ? `\n\n${sourceSummary(source)}` : ''}`;
    console.log(summary);
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    appendFileSync(env.GITHUB_OUTPUT, `mode=${mode}\n`);
    if (source) appendFileSync(env.GITHUB_OUTPUT, `source_sha=${source.sourceSha}\nsource_proof=${source.proof}\n`);
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Verify plan：事件 JSON 无效。' : `Verify plan：${error.message}`);
    process.exitCode = 1;
  }
}
