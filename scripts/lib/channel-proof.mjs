import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { classifyRange, isMarkdownDocument } from './verify-changes.mjs';
import { isSha } from './verify-source.mjs';
import { digest, inspectStep, invocation, own, runStep } from './verify-runner.mjs';
import { scopes, verificationStages } from './verify-steps.mjs';
import { parallel, run } from './release-pr.mjs';

const manifests = ['package.json', 'host/package.json', 'pwa/package.json', 'relay/package.json', 'packages/protocol/package.json'];
const rules = ['.github/workflows/verify.yml', 'scripts/channel-release.mjs', 'scripts/verify-macos.sh',
  'scripts/lib/channel-proof.mjs', 'scripts/lib/channel-gate.mjs', 'scripts/lib/channel-gate-ci.mjs',
  'scripts/lib/channel-build-process.mjs', 'scripts/lib/release-pr.mjs',
  'pnpm-workspace.yaml', '.npmrc', '.node-version', 'pwa/vitest.config.ts', 'pwa/playwright.config.ts',
  'pwa/playwright.host.config.ts', 'host/test/manual/packed-host-smoke.mjs'];

// 执行步骤只由控制端决定。规则有变化时，须等新版本合入后用新控制端取证。
async function fingerprint(git, sha) {
  const [listing, ...scripts] = await parallel([git('ls-tree', '-rz', sha, '--', ...rules, 'scripts/lib', 'packages'),
    ...manifests.map(async path => {
      const pkg = JSON.parse(await git('show', `${sha}:${path}`));
      return [pkg.name, pkg.packageManager, pkg.scripts];
    })]);
  // ls-tree 不展开 verify-*.mjs，先枚举再筛选；packages/* 也不能出现未映射到套件的新包。
  const files = listing.split('\0').filter(entry => {
    const path = entry.slice(entry.indexOf('\t') + 1);
    if (/^packages\/[^/]+\/package\.json$/.test(path) && !manifests.includes(path)) {
      throw new Error('工作区存在未映射验证步骤的包');
    }
    return rules.includes(path) || /^scripts\/lib\/verify-[^/]+\.mjs$/.test(path);
  });
  return digest(JSON.stringify([files, scripts]));
}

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

export async function proofBinding({ cwd, sha, base, mode }) {
  const git = (...args) => run('git', ['--no-replace-objects', ...args], { cwd });
  const [tree, lock, changed, rulesHash, controlHash, pnpm] = await parallel([
    git('rev-parse', `${sha}^{tree}`), git('rev-parse', `${sha}:pnpm-lock.yaml`),
    git('diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', base, sha, '--'),
    fingerprint(git, sha), fingerprint(git, 'HEAD'), run('pnpm', ['--version'], { cwd }),
  ]);
  if (rulesHash !== controlHash) throw new Error('验证规则或工作区已变化，请合入后使用新控制端取证');
  const requiredScope = proofScope(changed.split('\0'), mode, classifyRange(cwd, base, sha));
  return { schema: 2, tree, base, mode, lock, rulesHash, requiredScope,
    environment: [process.platform, release(), process.arch, process.version, pnpm] };
}

function paths(root, binding) {
  const file = join(root, `${digest(JSON.stringify(binding))}.json`);
  return { file, lock: `${file}.lock` };
}

function privateRead(file) {
  const stat = own(file);
  if (stat.mode & 0o077) throw new Error('验证记录权限不符');
  return readFileSync(file, 'utf8');
}

function inspect(root, binding, text) {
  const record = JSON.parse(text);
  const { attempt, profile, executedSha, results } = record;
  if (binding.schema !== 2 || !isDeepStrictEqual(record.binding, binding) || record.status !== 'passed' || !isSha(executedSha) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(attempt)) throw new Error('本机验证未完成');
  const dir = join(root, attempt);
  own(dir, true);
  const steps = verificationStages(binding.requiredScope, profile).flat(2);
  if (Object.keys(results).length !== steps.length) throw new Error('本机验证缺组');
  for (const step of steps) {
    const folder = join(dir, step.id);
    const ms = results[step.id]?.ms;
    if (!Number.isSafeInteger(ms) || ms < 0 || !isDeepStrictEqual(results[step.id], {
      ...inspectStep(step, folder), action: invocation(step, folder), ms,
    })) throw new Error('验证报告、命令或摘要不符');
  }
  // 仅投影可信步骤，不传本机路径、环境或报告原文。快照摘要也绑定本地实际参数及耗时。
  return { status: 'passed', attempt, profile, executedSha, requiredScope: binding.requiredScope, summary: digest(text),
    binding: { tree: binding.tree, mode: binding.mode, commands: steps.map(step => step.command) } };
}

export function readProof(root, binding, gate, requireFull = false) {
  const { file, lock } = paths(root, binding);
  try {
    own(root, true);
    if (existsSync(lock)) throw new Error();
    const text = privateRead(file);
    const result = inspect(root, binding, text);
    if (binding.tree !== gate.tree || ![gate.sha, gate.head].includes(result.executedSha) ||
        (requireFull && result.profile !== 'full-macos') || text !== privateRead(file) || existsSync(lock)) throw new Error();
    return result;
  } catch { throw new Error(`缺失或失效的本机证据：${requireFull ? 'full-macos' : binding.requiredScope?.join('、')}，请先核对渠道 verify`); }
}

function acquire(root, binding, attempt, profile) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  own(root, true);
  const { file, lock } = paths(root, binding);
  try { writeFileSync(lock, attempt, { flag: 'wx', mode: 0o600 }); }
  catch { throw new Error('本机验证已占用或残锁未清，请核对现场'); }
  const assertOwner = () => {
    if (privateRead(lock) !== attempt) throw new Error('验证锁归属变化，保留现场');
  };
  const releaseLock = () => { assertOwner(); unlinkSync(lock); };
  if (profile === 'scoped' && existsSync(file)) {
    let previous;
    try { previous = inspect(root, binding, privateRead(file)); } catch { /* 未通过或不完整的记录不可复用 */ }
    if (previous?.profile === 'full-macos') {
      releaseLock();
      throw new Error('已有同树完整证明，请复用或显式 --full-macos 重验');
    }
  }
  const save = record => {
    const temp = `${file}.${attempt}`;
    writeFileSync(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    assertOwner();
    if (record.status !== 'running') {
      const current = JSON.parse(privateRead(file));
      if (current.attempt !== attempt || current.status !== 'running') throw new Error('验证记录归属已变化，保留现场');
    }
    renameSync(temp, file);
  };
  return { save, releaseLock };
}

export async function recordProof({ root, binding, sha, profile, prepare, executeStep, mark }) {
  const stages = verificationStages(binding.requiredScope, profile);
  if (!isSha(sha) || binding.schema !== 2) throw new Error('验证来源不完整');
  const attempt = randomUUID();
  const attemptDir = join(root, attempt);
  const { save, releaseLock } = acquire(root, binding, attempt, profile);
  const record = { binding, attempt, executedSha: sha, profile, results: {}, status: 'running' };
  save(record);
  try {
    mkdirSync(attemptDir, { mode: 0o700 });
    const { cwd, env, check } = await prepare();
    await check();
    for (const stage of stages) {
      // 一条 lane 失败后也要收齐其余 lane，不能提前撤掉检出或释放锁。
      await parallel(stage.map(async lane => {
        for (const step of lane) record.results[step.id] = await runStep(step, { cwd, env, attemptDir, executeStep, mark });
      }));
    }
    await check();
    record.status = 'passed';
    inspect(root, binding, JSON.stringify(record));
  } catch (error) {
    record.status = 'failed';
    save(record);
    releaseLock();
    throw new Error(`本机验证失败（${attempt}）：${error.code ? '请检查私有现场' : error.message}`);
  }
  // 落盘或归属不明时不再尝试覆盖，残锁留待人工核账。
  save(record);
  releaseLock();
  return readProof(root, binding, { sha, tree: binding.tree });
}
