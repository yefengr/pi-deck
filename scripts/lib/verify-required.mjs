export function verificationPassed(needsJson, { event, attempt }) {
  let needs;
  try {
    needs = JSON.parse(needsJson);
  } catch {
    return false;
  }
  if (needs?.plan?.result !== 'success') return false;

  const businessIs = result => needs.core?.result === result && needs.browser?.result === result;
  switch (needs.plan.outputs?.mode) {
    case 'full': return businessIs('success');
    case 'docs': return event === 'pull_request' && businessIs('skipped');
    case 'fast': return event === 'pull_request' && attempt === '1' && businessIs('skipped');
    default: return false;
  }
}

if (import.meta.main) {
  const { NEEDS_JSON, GITHUB_EVENT_NAME, GITHUB_RUN_ATTEMPT } = process.env;
  if (!verificationPassed(NEEDS_JSON, { event: GITHUB_EVENT_NAME, attempt: GITHUB_RUN_ATTEMPT })) {
    console.error('Verify required：必需作业未通过，或分流与作业结果不一致。');
    process.exitCode = 1;
  } else {
    console.log('Verify required：必需验证通过。');
  }
}
