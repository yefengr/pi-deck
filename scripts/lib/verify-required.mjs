import { appendFileSync } from 'node:fs';
import { sourceBinding, sourceSummary, verificationContext, verifyMainCheckout } from './verify-source.mjs';

const browserSuites = ['e2e-preview', 'e2e-host', 'app', 'layout', 'remaining'];

export function verificationPassed(needsJson, context) {
  let needs, source;
  try {
    needs = JSON.parse(needsJson);
    source = sourceBinding(context);
  } catch {
    return false;
  }
  if (needs?.plan?.result !== 'success') return false;

  const { event, attempt } = context;
  const businessIs = result => needs.core?.result === result && needs.browser?.result === result;
  const { mode, quick_checks: quick, source_sha: sourceSha, source_proof: proof } = needs.plan.outputs ?? {};
  if (quick !== (mode === 'quick' ? 'success' : 'skipped')) return false;
  if (source) {
    // 矩阵的聚合结果不足以确认每组都跑了同一来源、同一轮次。
    return mode === 'full' && businessIs('success') && sourceSha === source.sourceSha && proof === source.proof &&
      needs.core.outputs?.source_proof === proof && browserSuites.every(suite => needs.browser.outputs?.[suite] === proof);
  }
  if (sourceSha || proof) return false;
  switch (mode) {
    case 'full': return businessIs('success');
    case 'docs':
    case 'quick': return event === 'pull_request' && attempt === '1' && businessIs('skipped');
    default: return false;
  }
}

if (import.meta.main) {
  const env = process.env;
  try {
    const context = env.GITHUB_EVENT_NAME === 'workflow_dispatch' ? verificationContext(env) : verificationContext(env, null);
    if (!verificationPassed(env.NEEDS_JSON, context)) throw new Error('验证结果不匹配');
    const source = sourceBinding(context);
    if (source) {
      verifyMainCheckout(source);
      const summary = sourceSummary(source);
      appendFileSync(env.GITHUB_STEP_SUMMARY, `历史 Full Verify：${summary}\n`);
      console.log(summary);
    }
    console.log('Verify required：必需验证通过。');
  } catch {
    console.error('Verify required：必需作业未通过，或分流、来源、轮次与作业结果不一致。');
    process.exitCode = 1;
  }
}
