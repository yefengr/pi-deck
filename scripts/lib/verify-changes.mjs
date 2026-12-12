import { execFileSync } from 'node:child_process';

const planPath = /^docs\/plans\/(?:active|completed)\/[^/\\\p{Cc}]+\.md$/u;
const verifyScript = /^scripts\/(?:lib\/verify-[^/]*\.mjs|test\/verify-[^/]*\.test\.mjs)$/;
const rawEntry = /^:([0-7]{6} [0-7]{6}) [0-9a-f]{40} [0-9a-f]{40} ([ADMT])$/;
const docModes = { A: '000000 100644', D: '100644 000000', M: '100644 100644' };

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
    if (path === 'host/package.json' || path.startsWith('.github/') || verifyScript.test(path)) return 'full';

    const [, modes, status] = entry;
    const allowed = path === 'docs/ROADMAP.md' || path === 'docs/BACKLOG.md' || planPath.test(path);
    // 即使已看到业务文件，也要继续检查后面是否有必须完整验证的路径。
    if (!allowed || modes !== docModes[status]) result = 'code';
  }
  return result;
}

export function classifyCheckout({ sha, base, head }, cwd = process.cwd()) {
  const expected = head === undefined ? [sha, base] : [sha, base, head];
  if (!expected.every(isCommit)) return 'full';

  try {
    // 浅检出只需当前提交及直接父提交；按顺序核对 PR 合并提交的两个父节点。
    const actual = git(cwd, 'rev-list', '--parents', '-1', 'HEAD', '--');
    if (actual !== `${expected.join(' ')}\n`) return 'full';
    return classifyDiff(git(cwd, 'diff', '--raw', '--no-abbrev', '--no-renames', '-z',
      '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--no-relative', base, sha, '--'));
  } catch {
    return 'full';
  }
}
