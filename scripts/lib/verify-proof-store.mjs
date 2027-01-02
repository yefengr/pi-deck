import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { toolStamp } from './verify-binding.mjs';
import { isSha } from './verify-source.mjs';
import { digest, inspectStep, invocation, own } from './verify-runner.mjs';
import { scopes, verificationStages } from './verify-steps.mjs';

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
export const full = 'full-macos';
export const stepsOf = ({ binding, profile }) => verificationStages(binding.requiredScope, profile).flat(2);

// 基线、档位和环境不能各藏一条成功记录。只要在这棵树上开始重验，旧绿灯就应撤销。
function paths(root, { tree }) {
  if (!isSha(tree)) throw new Error('验证树无效');
  const file = join(root, `${tree}.json`);
  return { file, lock: `${file}.lock` };
}

function privateRead(file) {
  const stat = own(file);
  if (stat.mode & 0o077) throw new Error('验证记录权限不符');
  return readFileSync(file, 'utf8');
}

function original(root, attempt) {
  if (!uuid(attempt)) throw new Error('验证轮次无效');
  const dir = join(root, attempt);
  own(dir, true);
  return privateRead(join(dir, 'record.json'));
}

function checkSource(record, binding, gate) {
  const { executedSha, profile, binding: actual } = record;
  if (record.status !== 'passed' || !isSha(executedSha) || ![gate.sha, gate.head].includes(executedSha) ||
      binding.tree !== gate.tree || binding.schema !== 3 || !same({ ...actual, base: binding.base, requiredScope: binding.requiredScope }, binding) ||
      !(isSha(actual.base) || (actual.base === null && profile === full && same(actual.requiredScope, scopes))) ||
      (binding.mainOnly && (actual.base === null || profile !== full || executedSha !== gate.sha))) throw new Error('本机验证来源或规则不符');
}

// 直接引用实际执行的目录和封存清单，不逐代追随补验记录，也不把旧报告复制成新结果。
function checkOrigin(root, record, step, gate) {
  const source = record.origins[step.id];
  if (!source) return record.attempt;
  const text = original(root, source.attempt);
  const old = JSON.parse(text);
  checkSource(old, record.binding, gate);
  // 补验时工具集合可以扩大或缩小，但重叠部分必须始终相同。
  if (Object.keys(record.tools).some(name => Object.hasOwn(old.tools, name) && old.tools[name] !== record.tools[name]) ||
      source.summary !== digest(text) || old.attempt !== source.attempt || old.origins[step.id] ||
      !same(stepsOf(old).find(item => item.id === step.id), step) || !same(old.results[step.id], record.results[step.id])) {
    throw new Error('原始验证记录不符');
  }
  return source.attempt;
}

export function inspect(root, binding, gate, text, rebind = false) {
  const record = JSON.parse(text);
  const { attempt, profile, executedSha, results } = record;
  checkSource(record, binding, gate);
  // 普通 Full 不依赖发布基线；渠道记录换基线必须明确重算覆盖并产生新绑定。
  if (!rebind && record.binding.base !== null && !same(record.binding, binding)) throw new Error('累计基线或验证范围已变化');
  if (original(root, attempt) !== text) throw new Error('验证记录与封存原件不符');
  const steps = stepsOf(record);
  if ((!rebind && !same(steps, stepsOf({ binding, profile }))) || Object.keys(results).length !== steps.length ||
      !same(toolStamp(steps), record.tools)) throw new Error('本机验证缺组或工具变化');
  for (const step of steps) {
    const folder = join(root, checkOrigin(root, record, step, gate), step.id);
    const ms = results[step.id]?.ms;
    if (!Number.isSafeInteger(ms) || ms < 0 || !same(results[step.id], {
      ...inspectStep(step, folder), action: invocation(step, folder), ms,
    })) throw new Error('验证报告、命令或摘要不符');
  }
  // 远端只接收原有投影。摘要同时绑定本次累计需求和原件来源，不泄漏路径与环境。
  return { status: 'passed', attempt, profile, executedSha, requiredScope: binding.requiredScope, summary: digest(JSON.stringify([binding, text])),
    binding: { tree: binding.tree, mode: binding.mode, commands: steps.map(step => step.command) } };
}

export function readProof(root, binding, gate, requireFull = false) {
  const { file, lock } = paths(root, binding);
  try {
    own(root, true);
    if (existsSync(lock)) throw new Error();
    const text = privateRead(file);
    const result = inspect(root, binding, gate, text);
    if ((requireFull && result.profile !== full) || text !== privateRead(file) || existsSync(lock)) throw new Error();
    return result;
  } catch { throw new Error(`缺失或失效的本机证据：${requireFull || binding.mainOnly ? full : binding.requiredScope?.join('、')}，请核对渠道 verify；来源或影响不明须在主干 --full-macos 重验`); }
}

export function acquire(root, binding, attempt) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  own(root, true);
  const { file, lock } = paths(root, binding);
  try { writeFileSync(lock, attempt, { flag: 'wx', mode: 0o600 }); }
  catch { throw new Error('本机验证已占用或残锁未清，请核对现场'); }
  const assertOwner = () => {
    if (privateRead(lock) !== attempt) throw new Error('验证锁归属变化，保留现场');
  };
  const releaseLock = () => { assertOwner(); unlinkSync(lock); };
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
  return { save, releaseLock, previous: () => existsSync(file) ? privateRead(file) : undefined };
}
