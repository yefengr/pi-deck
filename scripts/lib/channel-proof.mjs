import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { run } from './release-pr.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const standard = [['pnpm', 'verify:macos']];
const fast = {
  protocol: ['pnpm', '--filter', '@pi-air/protocol', 'test'],
  relay: ['pnpm', '--filter', '@pi-air/relay', 'test'],
  host: ['pnpm', '--filter', '@yefengr/pi-air', 'test'],
  pwa: ['pnpm', '--filter', 'pwa', 'test'],
  integration: ['pnpm', '--filter', 'pwa', 'test:e2e:host'],
  scripts: ['node', '--test', 'scripts/test/*.test.mjs'],
};

// 开发期按累计改动选验证，不因发布当天的 PR 变小就跳过前序未验的风险变更。
export function proofScope(files, mode) {
  if (mode === 'standard') return ['standard'];
  const selected = new Set();
  for (const file of files) {
    if (!file) continue;
    if (/^(?:packages\/protocol\/|pnpm-|package\.json|\.node-version|\.npmrc|\.nvmrc|\.tool-versions|\.dockerignore|\.github\/)/.test(file)) return Object.keys(fast);
    if (/^host\/(?:README\.md|docs\/.*\.md)$/.test(file)) { selected.add('host'); continue; }
    if (/\.md$/i.test(file)) continue;
    if (file.startsWith('host/')) { selected.add('host'); selected.add('integration'); }
    if (file.startsWith('relay/')) { selected.add('relay'); selected.add('integration'); }
    if (file.startsWith('pwa/')) {
      selected.add('pwa');
      if (/^pwa\/(?:src\/(?:main\.|lib\/|release\/|app\/sw|components\/pwa\/(?:pwa-app|settings-page|pairing-dialog)\.)|package\.json|vite\.|scripts\/channel-)/.test(file)) selected.add('integration');
    }
    if (file.startsWith('scripts/')) selected.add('scripts');
  }
  // 强制重建、仅构建参数变化也需有效证据。无变化的普通发布已在规划阶段退出。
  if (!selected.size) selected.add('scripts');
  return Object.keys(fast).filter(key => selected.has(key));
}

export async function proofBinding({ cwd, sha, base, mode }) {
  const git = (...args) => run('git', ['--no-replace-objects', ...args], { cwd });
  const tree = await git('rev-parse', `${sha}^{tree}`);
  const files = (await git('diff', '--name-only', '-z', '--no-renames', base, sha, '--')).split('\0');
  const scope = proofScope(files, mode);
  const commands = mode === 'standard' ? standard : scope.length ? [['pnpm', 'build'], ...scope.map(key => fast[key])] : [];
  return { schema: 1, tree, base, mode, lock: await git('rev-parse', `${sha}:pnpm-lock.yaml`),
    environment: [process.platform, release(), process.arch, process.version, await run('pnpm', ['--version'], { cwd })], scope, commands };
}

function own(path, directory = false) {
  const stat = lstatSync(path);
  if (stat.uid !== process.getuid() || (stat.mode & 0o077) || !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)) {
    throw new Error('验证证据目录或文件权限不符');
  }
}

function recordPath(root, binding) {
  return join(root, `${hash(JSON.stringify(binding))}.json`);
}

function verifyLog(command, bytes) {
  const text = bytes.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '');
  if (command[1] === 'verify:macos') return /macOS 验证通过：[a-f0-9]{40}/.test(text);
  if (command[1] === 'build') return true;
  return /(?:[1-9]\d* (?:passed|项通过)|(?:ℹ|#) pass [1-9]\d*)/.test(text);
}

function execute([file, ...args], { cwd, env, fd }) {
  return new Promise((resolve, reject) => {
    const proc = spawn(file, args, { cwd, env, stdio: ['ignore', fd, fd] });
    proc.once('error', reject);
    proc.once('close', code => code === 0 ? resolve() : reject(new Error('开发验证失败，请查看本地私有日志')));
  });
}

export async function recordProof({ root, binding, cwd, env, executeStep = execute }) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  own(root, true);
  const file = recordPath(root, binding);
  const logs = [];
  const attempt = randomUUID();
  const write = status => {
    const temp = `${file}.${attempt}`;
    writeFileSync(temp, JSON.stringify({ binding, logs, attempt, status }), { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  };
  // 重验一开始即撤销旧的可用证明；异常退出也不会回落到旧成功记录。
  write('running');
  try {
    for (const [index, command] of binding.commands.entries()) {
      const path = join(root, `${attempt}-${index}.log`);
      const fd = openSync(path, 'wx', 0o600);
      const start = Date.now();
      try { await executeStep(command, { cwd, env, fd }); } finally { closeSync(fd); }
      const bytes = readFileSync(path);
      if (!verifyLog(command, bytes)) throw new Error('验证没有可复核的通过记录');
      logs.push({ sha256: hash(bytes), ms: Date.now() - start });
    }
    write('passed');
    return readProof(root, binding);
  } catch (error) { write('failed'); throw error; }
}

export function readProof(root, binding) {
  if (!binding.commands.length) throw new Error('验证范围为空');
  try {
    own(root, true);
    const file = recordPath(root, binding);
    own(file);
    const result = JSON.parse(readFileSync(file, 'utf8'));
    if (result.status !== 'passed' || !/^[a-f0-9-]{36}$/.test(result.attempt) || !isDeepStrictEqual(result.binding, binding) ||
        result.logs.length !== binding.commands.length) throw new Error();
    for (const [index, log] of result.logs.entries()) {
      const path = join(root, `${result.attempt}-${index}.log`);
      own(path);
      const bytes = readFileSync(path);
      if (!verifyLog(binding.commands[index], bytes) || log.sha256 !== hash(bytes)) throw new Error();
    }
    return result;
  } catch { throw new Error(`缺失或失效的本机证据：${binding.scope.join('、')}，请先执行渠道 verify`); }
}
