import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runStep } from './verify-runner.mjs';
import { isSha } from './verify-source.mjs';
import { quickSteps } from './verify-steps.mjs';

export async function runQuick({ cwd, env, attemptDir, executeStep }) {
  const { PR_BASE: base, GITHUB_SHA: sha, STORE_CACHE_HIT: hit } = env;
  if (!isSha(base) || !isSha(sha) || base === sha) throw new Error('缺少 Quick 合并预览或基线');
  console.log(`pnpm store cache: ${hit === 'true' ? 'hit' : 'miss'}`);
  for (const step of quickSteps(base, sha)) {
    const mark = (_, { name, ms, ok }) => console.log(`${name}: ${ok ? 'passed' : 'failed'} (${ms} ms)`);
    const result = await runStep(step, { cwd, env, attemptDir, mark, executeStep });
    if (result.tests) console.log('PWA Node:', result.tests);
  }
}

if (import.meta.main) {
  const attemptDir = mkdtempSync(join(tmpdir(), 'air-quick-'));
  try {
    await runQuick({ cwd: process.cwd(), env: process.env, attemptDir });
  } catch (error) {
    const failed = quickSteps('', '').findLast(step => {
      try { return readFileSync(join(attemptDir, step.id, 'step.log')).length > 0; } catch { return false; }
    });
    if (failed && failed.id !== 'diff') console.error(readFileSync(join(attemptDir, failed.id, 'step.log'), 'utf8').slice(-4000));
    console.error(error.message);
    process.exitCode = 1;
  }
}
