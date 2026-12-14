import { execFileSync } from 'node:child_process';

const markdownPath = /^(?:[^/\\\p{Cc}]+\/)*[^/\\\p{Cc}]+\.md$/iu;
const fixturePath = /(?:^|\/)fixtures?\//i;
const verifyScript = /^scripts\/(?:lib\/verify-[^/]*\.mjs|test\/verify-[^/]*\.test\.mjs)$/;
const rawEntry = /^:([0-7]{6} [0-7]{6}) [0-9a-f]{40} [0-9a-f]{40} ([ADMT])$/;
const docModes = { A: '000000 100644', D: '100644 000000', M: '100644 100644' };

export function isMarkdownDocument(path) {
  return markdownPath.test(path) && !fixturePath.test(path) &&
    !path.startsWith('.github/workflows/') && !path.startsWith('.github/scripts/');
}

function isCommit(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && value !== '0'.repeat(40);
}

function git(cwd, ...args) {
  const output = execFileSync('git', ['--no-replace-objects', ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: '',
    },
  });
  return new TextDecoder('utf-8', { fatal: true }).decode(output);
}

function classifyDiff(diff) {
  // --no-renames 将改名拆成删除和新增，确保两端的路径和模式都受检查。
  const fields = diff.split('\0');
  if (fields.pop() !== '' || !fields.length || fields.length % 2) return 'full';

  let result = 'docs';
  for (let i = 0; i < fields.length; i += 2) {
    const entry = rawEntry.exec(fields[i]);
    const path = fields[i + 1];
    if (!entry || !path) return 'full';
    const [, modes, status] = entry;
    // 测试输入即使是 Markdown 也不能当作文档；CI 配置和脚本保持强制全量。
    if (isMarkdownDocument(path) && modes === docModes[status]) continue;
    if (path === 'host/package.json' || path.startsWith('.github/') ||
        path === 'scripts/verify-macos.sh' || verifyScript.test(path)) return 'full';
    // 即使已看到业务文件，也要继续检查后面是否有必须完整验证的路径。
    result = 'code';
  }
  return result;
}

function classifyRange(cwd, base, sha) {
  return classifyDiff(git(cwd, 'diff', '--raw', '--no-abbrev', '--no-renames', '-z',
    '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--no-relative', base, sha, '--'));
}

export function classifyCheckout({ sha, base, head }, cwd = process.cwd()) {
  const expected = head === undefined ? [sha, base] : [sha, base, head];
  if (!expected.every(isCommit)) return 'full';

  try {
    // 浅检出只需当前提交及直接父提交；按顺序核对 PR 合并提交的两个父节点。
    const actual = git(cwd, 'rev-list', '--parents', '-1', 'HEAD', '--');
    if (actual !== `${expected.join(' ')}\n`) return 'full';
    return classifyRange(cwd, base, sha);
  } catch {
    return 'full';
  }
}

// 本机没有 GitHub 的合并预览，用整个分支的共同祖先，不能只看最后一次提交。
export function localPrMode(sha, cwd = process.cwd()) {
  if (!isCommit(sha)) return 'pr';
  try {
    if (git(cwd, 'rev-parse', '--is-shallow-repository').trim() !== 'false') return 'pr';
    const base = git(cwd, 'merge-base', '--all', 'refs/remotes/origin/main', sha).trim();
    if (isCommit(base) && classifyRange(cwd, base, sha) === 'docs') return 'docs';
  } catch {
    // 尚未获取 origin/main、历史不完整或 Git 读取失败时，仍运行定向验证。
  }
  return 'pr';
}

if (import.meta.main) console.log(localPrMode(process.argv[2]));
