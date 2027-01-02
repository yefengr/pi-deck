import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { bindingFacts, toolStamp } from './verify-binding.mjs';
import { classifyRange, isMarkdownDocument } from './verify-changes.mjs';
import { acquire, full, inspect, readProof, stepsOf } from './verify-proof-store.mjs';
import { isSha } from './verify-source.mjs';
import { digest, runStep } from './verify-runner.mjs';
import { scopes, verificationStages } from './verify-steps.mjs';
import { parallel, run } from './release-pr.mjs';

export { proofRoot } from './verify-binding.mjs';
export { readProof };

export function proofScope(files, mode, range) {
  if (mode !== 'fast') throw new Error('只有 Preview 可以签发本机渠道证明');
  if (range === 'quick') return ['quick'];
  const selected = new Set();
  for (const file of files) {
    if (!file) continue;
    if (file.startsWith('host/macos/') || file === 'pwa/public/app-icon-512.png' ||
        /^scripts\/lib\/channel-mac-(?:native|launcher|archive)\.mjs$/u.test(file)) return [...scopes];
    if (/^(?:packages\/protocol\/|pnpm-|package\.json|\.node-version|\.npmrc|\.nvmrc|\.tool-versions|\.dockerignore|\.github\/)/.test(file) ||
        /^scripts\/(?:lib\/verify-|verify-macos|lib\/channel-proof|channel-release)/.test(file)) return [...scopes];
    if (/^host\/(?:README\.md|docs\/)/.test(file)) { selected.add('host'); continue; }
    if (/^scripts\/(?:channel-install|air-mac-install)\.md$/.test(file)) { selected.add('scripts'); continue; }
    if (isMarkdownDocument(file)) continue;
    if (file.startsWith('host/')) { selected.add('host'); selected.add('integration'); }
    else if (file.startsWith('relay/')) { selected.add('relay'); selected.add('integration'); }
    else if (file.startsWith('pwa/')) {
      selected.add('pwa');
      if (/^pwa\/(?:src\/(?:main\.|lib\/|release\/|app\/(?:sw|air-push)|components\/pwa\/(?:pwa-app|settings-page|pairing-dialog)\.)|package\.json|vite\.|scripts\/channel-|e2e\/host\/|playwright\.host\.config\.ts$)/.test(file)) selected.add('integration');
      if (file === 'pwa/src/lib/ui/appearance.ts') selected.add('scripts');
    } else if (file.startsWith('scripts/')) selected.add('scripts');
    else if (!file.startsWith('docs/assets/pwa-scenes/')) return [...scopes];
  }
  if (!selected.size) selected.add('scripts');
  return scopes.filter(key => selected.has(key));
}

// 开发阶段尚无发布意图和可信累计基线，只能记录与基线无关的完整执行事实。
export async function mergeBinding({ cwd, sha }) {
  return { ...await bindingFacts({ cwd, sha, merge: true }), base: null, requiredScope: [...scopes] };
}

export async function proofBinding({ cwd, sha, base, mode }) {
  if (!isSha(base)) throw new Error('累计基线无效');
  const [facts, changed] = await parallel([bindingFacts({ cwd, sha }),
    run('git', ['--no-replace-objects', 'diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv',
      '--ignore-submodules=none', '--no-relative', base, sha, '--'], { cwd }),
  ]);
  const requiredScope = proofScope(changed.split('\0'), mode, classifyRange(cwd, base, sha));
  return { ...facts, base, requiredScope };
}

function planReuse(root, record, gate, text) {
  const { binding } = record;
  let prior;
  try {
    inspect(root, binding, gate, text, true);
    prior = JSON.parse(text);
  } catch { throw new Error('没有可核实的同树证据，请检查来源（合入后复用 head 请加 --pr），否则在可信主干 --full-macos 重验'); }
  if (prior.profile === full) record.profile = full;
  if ((prior.binding.base === null || same(binding, prior.binding)) && prior.profile === record.profile) return true;

  const oldSteps = stepsOf(prior);
  const steps = stepsOf(record);
  const covered = steps.filter(step => oldSteps.some(old => same(old, step)));
  const complete = covered.length === steps.length;
  if (complete) record.executedSha = prior.executedSha;
  for (const step of covered) {
    // 另开检出时必须重做环境准备、构建和最终状态检查。不同 lane/env 的同名测试不算相同。
    if (!complete && (!step.kind || step.kind === 'probe' || step.id === 'packed')) continue;
    record.results[step.id] = prior.results[step.id];
    record.origins[step.id] = prior.origins[step.id] ?? { attempt: prior.attempt, summary: digest(text) };
  }
  return false;
}

function plan(root, record, gate, text, reuse) {
  if (reuse) return planReuse(root, record, gate, text);
  if (text && record.profile !== full) {
    let previous;
    try { previous = JSON.parse(text); } catch { /* 不明记录只允许显式完整重验 */ }
    if (previous?.profile === full) throw new Error('已有同树完整证明或完整重验记录，请复用或显式 --full-macos 重验');
    if (previous?.profile !== 'scoped' || previous.status === 'running') throw new Error('验证状态不明，请核账后完整重验');
  }
  return false;
}

async function execute(record, attemptDir, { prepare, executeStep, mark }) {
  const stages = verificationStages(record.binding.requiredScope, record.profile);
  const steps = stages.flat(2);
  if (steps.every(step => record.origins[step.id])) {
    record.tools = toolStamp(steps);
    return;
  }
  const prepared = await prepare();
  const { cwd, env, check, beforeStep } = prepared;
  await check();
  record.tools = toolStamp(steps.filter(step => step.kind !== 'probe'));
  for (const stage of stages) {
    // 一条 lane 失败后也要收齐其余 lane，不能提前撤掉检出或释放锁。
    await parallel(stage.map(async lane => {
      for (const step of lane) {
        if (record.origins[step.id]) continue;
        await beforeStep?.(step);
        if (step.kind === 'probe') Object.assign(record.tools, toolStamp([step]));
        record.results[step.id] = await runStep(step, { cwd, env, attemptDir, executeStep: executeStep ?? prepared.executeStep, mark });
      }
    }));
  }
  await check();
}

export async function recordProof(options) {
  const { root, binding, sha, profile, reuse, gate = { sha, tree: binding.tree }, report = () => {} } = options;
  const steps = verificationStages(binding.requiredScope, profile).flat(2);
  if (!isSha(sha) || sha !== gate.sha || binding.tree !== gate.tree || binding.schema !== 3 ||
      (binding.base === null && (profile !== full || reuse))) throw new Error('验证来源不完整');
  if (binding.mainOnly && profile !== full && !reuse) throw new Error('验证规则变化，须在可信主干 --full-macos 完整重验');
  const attempt = randomUUID();
  const attemptDir = join(root, attempt);
  const record = { binding, attempt, executedSha: sha, profile, results: {}, origins: {}, status: 'running' };
  const { save, releaseLock, previous } = acquire(root, binding, attempt);
  let hit;
  try { hit = plan(root, record, gate, previous(), reuse); }
  catch (error) { releaseLock(); throw error; }
  if (hit) {
    releaseLock();
    const proof = readProof(root, binding, gate, profile === full);
    report({ reused: stepsOf({ binding, profile: proof.profile }).map(step => step.id), executed: [] });
    return proof;
  }
  save(record);
  try {
    mkdirSync(attemptDir, { mode: 0o700 });
    await execute(record, attemptDir, options);
    record.status = 'passed';
    const text = JSON.stringify(record);
    writeFileSync(join(attemptDir, 'record.json'), text, { flag: 'wx', mode: 0o600 });
    inspect(root, binding, gate, text);
  } catch (error) {
    record.status = 'failed';
    save(record);
    releaseLock();
    throw new Error(`本机验证失败（${attempt}）：${error.code ? '请检查私有现场' : error.message}`);
  }
  // 落盘或归属不明时不再尝试覆盖，残锁留待人工核账。
  save(record);
  releaseLock();
  const proof = readProof(root, binding, gate, profile === full);
  report({ reused: Object.keys(record.origins), executed: steps.map(step => step.id).filter(id => !record.origins[id]) });
  return proof;
}
