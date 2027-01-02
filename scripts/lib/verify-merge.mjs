import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeBinding, proofRoot, recordProof } from './channel-proof.mjs';
import { run } from './release-pr.mjs';
import { checkVerificationInterrupted, prepareVerification, withVerificationSignals } from './verify-checkout.mjs';

async function checkCheckout(cwd, expected) {
  checkVerificationInterrupted();
  const git = (...args) => run('git', ['--no-replace-objects', ...args], { cwd });
  // 交接便签不是提交内容，不应阻止对同一 SHA 的验收。
  const status = await git('status', '--porcelain=v1', '--untracked-files=normal', '--', '.', ':(top,exclude).task-context.md');
  if (status) throw new Error(`请先在本地提交改动，再验证拟推送的干净检出。\n${status}`);
  const sha = await git('rev-parse', 'HEAD');
  if (expected !== undefined && sha !== expected) throw new Error('验证期间 HEAD 已变化；请在目标提交上重新验证。');
  checkVerificationInterrupted();
  return sha;
}

export async function verifyMerge() {
  const cwd = process.cwd();
  const sha = await checkCheckout(cwd);
  const started = Date.now();
  console.log(`开始 macOS 验证：${sha} (${process.arch}, full)`);
  const root = await proofRoot(cwd);
  const binding = await mergeBinding({ cwd, sha });
  checkVerificationInterrupted();
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'pi-air-macos-full.'));
  try {
    const profile = 'full-macos';
    const proof = await recordProof({ root, binding, sha, profile, prepare: async () => {
      const prepared = await prepareVerification({ scratch, sha, profile, binding, merge: true });
      return { ...prepared, check: async () => {
        await prepared.check();
        await checkCheckout(cwd, sha);
      } };
    }, mark: (event, { name, ms, ok }) => {
      if (event === 'step') console[ok ? 'log' : 'error'](`[macOS:${name}] ${ok ? '通过' : '失败'}，耗时 ${(ms / 1000).toFixed(1)} 秒`);
    } });
    console.log(`macOS 验证模式：full，耗时：${Math.floor((Date.now() - started) / 1000)} 秒`);
    console.log(`macOS 验证通过：${sha}（本机记录：${proof.attempt}）`);
    return proof;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

if (import.meta.main) {
  try { await withVerificationSignals(verifyMerge); }
  catch (error) {
    console.error(error?.code || !(error instanceof Error) ? 'macOS 验证未完成，请检查本机验证环境。' : error.message);
    process.exitCode = 1;
  }
}
