import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const status = 'git status --porcelain=v1 --untracked-files=normal -- . :(top,exclude).task-context.md';
const start = [status, 'git rev-parse HEAD'];
const setup = [...start, 'links', 'pnpm install --frozen-lockfile', 'pnpm --filter pwa exec playwright install chromium'];
const finish = ['node host/test/manual/packed-host-smoke.mjs --prefetch', 'git diff --check', status, 'git rev-parse HEAD'];
const layout = 'pnpm --filter pwa test:component:workspace:layout';
const required = { tags: ['macos-pr', 'macos-pr-settings-transition'], status: 'passed' };

const pnpmMock = `
[[ "$CI" == true ]]
if [[ "$*" == *--tagsFilter=macos-pr* ]]; then
  report=\${!#}
  [[ "$report" == --outputFile.json=* ]]
  printf '%s\\n' "$REPORT" > "\${report#*=}"
  printf '%s\\n' "pnpm \${*:1:$#-1}" >> "$CALLS"
else
  printf '%s\\n' "pnpm $*" >> "$CALLS"
fi`;

function run(t, { scope = 'pr', fail = '', assertions = [required] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'air-verify-macos.'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  for (const path of [bin, join(root, 'scripts/lib')]) mkdirSync(path, { recursive: true });
  copyFileSync(new URL('../verify-macos.sh', import.meta.url), join(root, 'scripts/verify-macos.sh'));
  writeFileSync(join(root, 'scripts/lib/verify-changes.mjs'), `
    if (process.argv[2] !== 'test-sha') throw new Error('missing head');
    console.log(process.env.SCOPE);`);
  writeFileSync(join(root, 'scripts/lib/verify-doc-links.mjs'), `
    import { appendFileSync } from 'node:fs';
    appendFileSync(process.env.CALLS, 'links\\n');
    if (process.env.FAIL === 'links') process.exitCode = 1;`);
  const mock = (tool, body) => writeFileSync(join(bin, tool), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o700 });
  mock('uname', 'printf "Darwin\\n"');
  mock('git', `
    printf '%s\\n' "git $*" >> "$CALLS"
    if [[ "$1" == rev-parse ]]; then printf 'test-sha\\n'; fi`);
  mock('pnpm', pnpmMock);
  symlinkSync(process.execPath, join(bin, 'node'));
  // 真实运行 PR JSON 断言，只替换测试内容与打包入口。
  mkdirSync(join(root, 'host/test/manual'), { recursive: true });
  writeFileSync(join(root, 'host/test/manual/packed-host-smoke.mjs'), `
    import { appendFileSync } from 'node:fs';
    appendFileSync(process.env.CALLS, 'node host/test/manual/packed-host-smoke.mjs ' + process.argv.slice(2).join(' ') + '\\n');`);
  const calls = join(root, 'calls');
  const result = spawnSync('bash', ['scripts/verify-macos.sh', 'pr'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      PATH: `${bin}:/usr/bin:/bin`, HOME: root, TMPDIR: root, CALLS: calls,
      FAIL: fail, SCOPE: scope,
      REPORT: JSON.stringify({ testResults: [{ assertionResults: assertions }] }),
    },
  });
  assert.ifError(result.error);
  return { ...result, calls: readFileSync(calls, 'utf8').trim().split('\n').map(line => line.trim()) };
}

test('pr 纯文档只检查链接和检出，不安装依赖；断链阻止通过', t => {
  const result = run(t, { scope: 'docs' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [...start, 'links', ...finish.slice(1)]);
  assert.match(result.stdout, /macOS 验证模式：docs/);
  const broken = run(t, { scope: 'docs', fail: 'links' });
  assert.equal(broken.status, 1);
  assert.deepEqual(broken.calls, [...start, 'links']);
  assert.doesNotMatch(broken.stdout, /macOS 验证通过/);
});

const prSetup = [...setup, 'pnpm build', `${layout} --tagsFilter=macos-pr --reporter=default --reporter=json`];

test('pr 串行执行定向浏览器、Host 测试和真实 Host E2E', (t) => {
  const result = run(t);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.calls, [...prSetup, 'pnpm --filter @yefengr/pi-air test', 'pnpm --filter pwa test:e2e:host', ...finish]);
});

test('pr 必须恰好命中一个设置转场回归且所有选中用例通过', (t) => {
  for (const assertions of [[], [required, required], [required, { tags: ['macos-pr'], status: 'failed' }]]) {
    const result = run(t, { assertions });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /macOS PR 浏览器验证缺少设置转场回归/);
    assert.deepEqual(result.calls, prSetup);
  }
});
