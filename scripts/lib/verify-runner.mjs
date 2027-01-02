import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostTestFlags } from './verify-host-tests.mjs';
import { readReport } from './verify-reports.mjs';
import { guards } from './verify-steps.mjs';

const reporter = fileURLToPath(new URL('./verify-node-reporter.mjs', import.meta.url));
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function own(path, directory = false) {
  const stat = lstatSync(path);
  if (stat.uid !== process.getuid() || !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) ||
      (directory && (stat.mode & 0o077))) throw new Error('验证证据目录或文件权限不符');
  return stat;
}

export function invocation(step, dir) {
  const report = join(dir, 'report.json');
  const output = join(dir, 'output');
  const env = { ...step.env };
  if (step.kind === 'playwright') env.PLAYWRIGHT_JSON_OUTPUT_FILE = report;
  if (step.kind === 'vitest') env.PI_AIR_VITEST_SCREENSHOTS = output;
  const command = step.command.flatMap(arg => {
    // 本机调度参数随实际命令留证，不让远端按自己的平台和核数推算 Mac 并发。
    if (step.id === 'host' && arg === '--test') return [arg, ...hostTestFlags()];
    if (arg === '--output=output') return `--output=${output}`;
    if (arg === '--outputFile.json=report.json') return `--outputFile.json=${report}`;
    if (arg === '--test-reporter=./scripts/lib/verify-node-reporter.mjs') return `--test-reporter=${join(dir, 'reporter.mjs')}`;
    if (arg === '--test-reporter-destination=report.json') return `--test-reporter-destination=${report}`;
    return arg;
  });
  return { command, cwd: step.cwd, env };
}

export function inspectStep(step, dir) {
  own(dir, true);
  const hash = name => {
    const file = join(dir, name);
    own(file);
    return digest(readFileSync(file));
  };
  const result = { log: hash('step.log') };
  if (step.kind === 'node' && hash('reporter.mjs') !== digest(readFileSync(reporter))) throw new Error('验证 reporter 版本不符');
  if (step.kind && step.kind !== 'probe') {
    result.report = hash('report.json');
    result.tests = readReport(step.kind, join(dir, 'report.json'), step.id === 'unit' ? guards : []);
  }
  return result;
}

export function execute([file, ...args], { cwd, env, fd }) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, stdio: ['ignore', fd, fd] });
    let failed = false;
    child.on('error', () => { failed = true; });
    child.once('close', code => !failed && code === 0 ? resolve() : reject(new Error('命令未正常通过')));
  });
}

export async function runStep(step, { cwd, env, attemptDir, executeStep = execute, mark = () => {} }) {
  const dir = join(attemptDir, step.id);
  mkdirSync(dir, { mode: 0o700 });
  // 每次执行保留控制端 reporter 原件，便于同一仓库的其他工作树复核真实命令。
  if (step.kind === 'node') writeFileSync(join(dir, 'reporter.mjs'), readFileSync(reporter), { flag: 'wx', mode: 0o600 });
  const action = invocation(step, dir);
  const start = Date.now();
  let ok = false;
  try {
    const fd = openSync(join(dir, 'step.log'), 'wx', 0o600);
    try {
      await executeStep(action.command, { cwd: join(cwd, action.cwd), env: { ...env, ...action.env }, fd });
    } finally { closeSync(fd); }
    const summary = inspectStep(step, dir);
    ok = true;
    return { ...summary, action, ms: Date.now() - start };
  } catch {
    throw new Error(`验证步骤 ${step.id} 失败或报告无效，请查看本机私有现场`);
  } finally {
    mark('step', { name: step.id, start, ms: Date.now() - start, ok });
  }
}
