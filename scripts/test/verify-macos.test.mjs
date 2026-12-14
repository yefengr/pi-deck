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
lane=$PI_DECK_VITEST_LANE
if [[ -n "$lane" ]]; then
  # 记录开始与结束，四组首条命令全部到达才放行，避免依赖耗时断言。
  printf '%s start\\n' "$lane" >> "$CALLS"
  : > "$TMPDIR/$lane"
  until [[ -f "$TMPDIR/app" && -f "$TMPDIR/layout" && -f "$TMPDIR/remaining" && -f "$TMPDIR/core" ]]; do
    [[ $SECONDS -lt 15 ]] || exit 90
    sleep 0.1
  done
  printf '%s %s\\n' "$lane" "pnpm $* $PLAYWRIGHT_E2E_PREBUILT" >> "$CALLS"
  if [[ "$3" == test:unit ]]; then [[ "$VITEST_MAX_WORKERS" == 2 ]]; fi
  if [[ "$FAIL" == browser ]]; then
    case "$3" in
      test:component:workspace:layout) exit 42 ;;
      test:component:production) kill -TERM $$ ;;
    esac
  fi
elif [[ "$*" == *--tagsFilter=macos-pr* ]]; then
  report=\${!#}
  [[ "$report" == --outputFile.json=* ]]
  printf '%s\\n' "$REPORT" > "\${report#*=}"
  printf '%s\\n' "pnpm \${*:1:$#-1}" >> "$CALLS"
else
  printf '%s\\n' "pnpm $*" >> "$CALLS"
fi`;

function run(t, { mode, scope = 'pr', fail = '', assertions = [required] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'deck-verify-macos.'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  for (const path of [bin, join(root, 'scripts/lib'), join(root, 'scripts/test')]) mkdirSync(path, { recursive: true });
  for (const file of ['verify-macos.sh', 'lib/verify-macos-tests.mjs']) {
    copyFileSync(new URL(`../${file}`, import.meta.url), join(root, 'scripts', file));
  }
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
  // 真实运行 Node 的 --test 通配符发现和 PR JSON 断言，只替换测试内容与打包入口。
  writeFileSync(join(root, 'scripts/test/probe.test.mjs'), `
    import { appendFileSync } from 'node:fs';
    appendFileSync(process.env.CALLS, process.env.PI_DECK_VITEST_LANE + ' node --test\\n');
    if (process.env.FAIL === 'root') process.exitCode = 1;`);
  mkdirSync(join(root, 'host/test/manual'), { recursive: true });
  writeFileSync(join(root, 'host/test/manual/packed-host-smoke.mjs'), `
    import { appendFileSync } from 'node:fs';
    appendFileSync(process.env.CALLS, 'node host/test/manual/packed-host-smoke.mjs ' + process.argv.slice(2).join(' ') + '\\n');`);
  const calls = join(root, 'calls');
  const result = spawnSync('bash', ['scripts/verify-macos.sh', ...(mode ? [mode] : [])], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      PATH: `${bin}:/usr/bin:/bin`, HOME: root, TMPDIR: root, CALLS: calls,
      PI_DECK_VITEST_LANE: '', PLAYWRIGHT_E2E_PREBUILT: '', FAIL: fail, SCOPE: scope,
      REPORT: JSON.stringify({ testResults: [{ assertionResults: assertions }] }),
    },
  });
  assert.ifError(result.error);
  return { ...result, calls: readFileSync(calls, 'utf8').trim().split('\n').map(line => line.trim()) };
}

const fullSetup = [
  ...setup, 'pnpm typecheck', 'pnpm lint', 'pnpm build',
  'pnpm -r --filter !pwa --filter !pi-deck-workspace test',
];
const lanes = {
  app: ['pnpm --filter pwa test:component:workspace:app'],
  layout: [layout],
  remaining: [
    'pnpm --filter pwa test:component:workspace:remaining',
    'pnpm --filter pwa test:component:production',
    'pnpm --filter pwa test:e2e:preview 1',
  ],
  core: [
    'pnpm --filter pwa test:unit',
    'pnpm --filter pwa test:scripts',
    'node --test',
    'pnpm --filter pwa test:e2e:host',
  ],
};

function assertLanes(calls, expected) {
  assert.ok(calls.every(call => Object.hasOwn(expected, call.split(' ')[0])), calls.join('\n'));
  for (const [lane, steps] of Object.entries(expected)) {
    const events = steps.flatMap(step => step.startsWith('pnpm ') ? ['start', step] : [step]);
    assert.deepEqual(calls.filter(call => call.startsWith(`${lane} `)), events.map(event => `${lane} ${event}`));
  }
}

test('pr 纯文档只检查链接和检出，不安装依赖；断链阻止通过', t => {
  const result = run(t, { mode: 'pr', scope: 'docs' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [...start, 'links', ...finish.slice(1)]);
  assert.match(result.stdout, /macOS 验证模式：docs/);
  const broken = run(t, { mode: 'pr', scope: 'docs', fail: 'links' });
  assert.equal(broken.status, 1);
  assert.deepEqual(broken.calls, [...start, 'links']);
  assert.doesNotMatch(broken.stdout, /macOS 验证通过/);
});

test('full 即使纯文档也只构建一次，四组并行且组内串行，全部完成后才打包冒烟', (t) => {
  const result = run(t, { scope: 'docs' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.calls.slice(0, fullSetup.length), fullSetup);
  assertLanes(result.calls.slice(fullSetup.length, -finish.length), lanes);
  assert.deepEqual(result.calls.slice(-finish.length), finish);
});

test('full 汇报每个失败组，生产注册测试失败跳过预览 E2E，等待其他组完成并跳过打包', (t) => {
  const result = run(t, { mode: 'full', fail: 'browser' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[macOS:layout\].*42/);
  assert.match(result.stderr, /\[macOS:remaining\].*SIGTERM/);
  assertLanes(result.calls.slice(fullSetup.length), { ...lanes, remaining: lanes.remaining.slice(0, -1) });
});

test('full 根脚本测试失败跳过 Host E2E，等待其他组完成并跳过打包', (t) => {
  const result = run(t, { mode: 'full', fail: 'root' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[macOS:core\] node --test .*退出状态：1/);
  assertLanes(result.calls.slice(fullSetup.length), { ...lanes, core: lanes.core.slice(0, -1) });
});

const prSetup = [...setup, 'pnpm build', `${layout} --tagsFilter=macos-pr --reporter=default --reporter=json`];

test('pr 串行执行定向浏览器、Host 测试和真实 Host E2E', (t) => {
  const result = run(t, { mode: 'pr' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.calls, [...prSetup, 'pnpm --filter @yefengr/pi-deck test', 'pnpm --filter pwa test:e2e:host', ...finish]);
});

test('pr 必须恰好命中一个设置转场回归且所有选中用例通过', (t) => {
  for (const assertions of [[], [required, required], [required, { tags: ['macos-pr'], status: 'failed' }]]) {
    const result = run(t, { mode: 'pr', assertions });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /macOS PR 浏览器验证缺少设置转场回归/);
    assert.deepEqual(result.calls, prSetup);
  }
});
