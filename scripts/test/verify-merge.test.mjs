import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { guards } from '../lib/verify-steps.mjs';

const version = '11.20.0';
const pass = { status: 'passed', failureMessages: [] };
const vitest = { success: true, snapshot: { failure: false }, numFailedTests: 0, numFailedTestSuites: 0,
  numPassedTests: guards.length, numPendingTests: 0, numTodoTests: 0, numTotalTests: guards.length,
  testResults: guards.map(file => ({ name: `/fixture/pwa/${file}`, message: '', status: 'passed', assertionResults: [pass] })) };
const playwright = { config: { projects: [{ retries: 0 }] }, errors: [], stats: { expected: 1, unexpected: 0, flaky: 0, skipped: 0 },
  suites: [{ specs: [{ ok: true, tests: [{ expectedStatus: 'passed', status: 'expected', results: [{ retry: 0, status: 'passed', errors: [] }] }] }] }] };
const lanes = {
  app: ['app'], layout: ['layout'], remaining: ['remaining', 'production', 'preview-e2e'],
  core: ['unit', 'pwa-scripts', 'scripts', 'host-e2e'],
};
const setup = ['links', 'install', 'chromium', 'browser', 'typecheck', 'lint', 'build'];

// 真实调度、进程组和 Node reporter；只替换版本、安装、生浏览器和测试输入。
function fakeToolSource({ root, cwd, fail }) {
  return `import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const name = basename(process.argv[1]);
const tool = name === 'fake-node' ? 'node' : name;
const args = process.argv.slice(2);
const [first, second, third, fourth] = args;
const dir = process.cwd();
const outer = ${JSON.stringify(cwd)};
const root = ${JSON.stringify(root)};
const fail = ${JSON.stringify(fail)};
const store = join(root, 'user store');
const lane = process.env.PI_AIR_VITEST_LANE;
const launchNode = () => {
  const result = spawnSync(${JSON.stringify(process.execPath)}, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
};
const call = (id) => appendFileSync(join(root, 'calls'), JSON.stringify({ id, lane }) + '\\n');
if (first === '--version') {
  console.log(tool === 'pnpm' ? (fail === 'version' && dir !== outer ? '0.0.0' : '${version}') : process.version);
  process.exit(0);
}
if (tool === 'pnpm' && first === 'store' && second === 'path') {
  assert.equal(dir, outer);
  console.log(join(store, 'v11'));
  process.exit(0);
}
assert.equal(process.env.CI, 'true');
assert.ok(process.env.HOME.startsWith(join(root, 'pi-air-macos-full.')));
assert.equal(process.env.FIXTURE_SECRET, undefined);
assert.notEqual(dir, outer);
const frozen = tool === 'pnpm' && first === 'install';
assert.equal(process.env.pnpm_config_store_dir, frozen ? store : undefined);
if (tool === 'corepack') {
  assert.deepEqual(args, ['install', '-g', 'pnpm@${version}']);
  process.exit(0);
}
if (tool === 'node') {
  if (first === '--input-type=module') {
    assert.match(args.at(-1), /chromium\\.launch/);
    assert.ok(existsSync(join(process.env.PLAYWRIGHT_BROWSERS_PATH, 'chromium-1')));
    call('browser');
    process.exit(0);
  }
  const cwd = basename(dir);
  const id = first.includes('verify-doc-links') ? 'links' :
    args.includes('--prefetch') ? 'packed' : args.at(-1).startsWith('scripts/test/') ? 'scripts' :
    args.at(-1).startsWith('scripts/') ? 'pwa-scripts' : cwd === 'host' ? 'host' : 'relay-node';
  call(id);
  if (id === 'packed' && fail === 'head') {
    const git = spawnSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '--allow-empty', '-qm', 'changed HEAD'], { cwd: outer, stdio: 'inherit' });
    assert.equal(git.status, 0);
  }
  if (id === 'scripts' && fail === 'root') process.exit(1);
  launchNode();
}
if (frozen) assert.deepEqual(args, ['install', '--frozen-lockfile', '--prefer-offline']);
if (fourth === 'playwright' && args[4] === 'install') {
  assert.deepEqual(args.slice(4), ['install', 'chromium']);
  call('chromium');
  mkdirSync(join(process.env.PLAYWRIGHT_BROWSERS_PATH, 'chromium-1'), { recursive: true });
  process.exit(0);
}
const id = fourth === 'playwright' ? (args.includes('playwright.host.config.ts') ? 'host-e2e' : 'preview-e2e') :
  third?.startsWith('test:') ? third.split(':').at(-1) : second === '@pi-air/protocol' ? 'protocol' :
    second === '@pi-air/relay' ? 'relay' : first;
if (lane) {
  const expected = ${JSON.stringify(lanes)}[lane];
  assert.ok(expected.includes(id), id);
  if (id === expected[0]) {
    writeFileSync(join(root, lane), 'ready');
    const deadline = Date.now() + 10000;
    while (!Object.keys(${JSON.stringify(lanes)}).every(name => existsSync(join(root, name)))) {
      assert.ok(Date.now() < deadline, '四组没有一起启动');
      await delay(25);
    }
  }
}
if (id === 'unit') assert.equal(process.env.VITEST_MAX_WORKERS, '2');
if (id === 'preview-e2e') assert.equal(process.env.PLAYWRIGHT_E2E_PREBUILT, '1');
call(id);
if (fail === 'browser' && id === 'layout') process.exit(42);
if (fail === 'browser' && id === 'production') process.kill(process.pid, 'SIGTERM');
if (fail === 'interrupt' && id === 'app') {
  const child = spawn('/bin/bash', ['-c', ${JSON.stringify(`trap 'printf stopped > "$1"; exit 0' TERM; printf 'nested-ready\n'; while :; do sleep 1; done`)},
    'fixture', join(root, 'nested-stopped')], { stdio: 'inherit' });
  await once(child, 'close');
}
if (process.env.PLAYWRIGHT_JSON_OUTPUT_FILE) {
  assert.ok(args.includes('--retries=0'));
  writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify(${JSON.stringify(playwright)}));
}
if (process.env.PI_AIR_VITEST_SCREENSHOTS) {
  assert.ok(args.includes('--retry=0'));
  const report = args.find(arg => arg.startsWith('--outputFile.json=')).split('=')[1];
  writeFileSync(report, JSON.stringify(${JSON.stringify(vitest)}));
}
`;
}

function fixture(t, fail = '') {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'air-verify-merge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'working');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(cwd);
  const write = (name, value, options) => {
    const file = join(cwd, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value, options);
  };
  const lib = join(cwd, 'scripts/lib');
  cpSync(new URL('../lib', import.meta.url), lib, { recursive: true });
  copyFileSync(join(lib, 'channel-build-process.mjs'), join(lib, 'build-process-fixture.mjs'));
  write('scripts/lib/channel-build-process.mjs', `
    import { buildEnv as base } from './build-process-fixture.mjs';
    export * from './build-process-fixture.mjs';
    export const BUILD_PATH = ${JSON.stringify(`${bin}:/usr/bin:/bin`)};
    export const buildEnv = home => ({ ...base(home), PATH: BUILD_PATH });
    export async function prepareBuildTools() {}`);
  copyFileSync(new URL('../verify-macos.sh', import.meta.url), join(cwd, 'scripts/verify-macos.sh'));
  write('scripts/lib/verify-doc-links.mjs', 'console.log("fake links");');
  const smoke = 'import test from "node:test"; test("fixture", () => {});';
  for (const file of ['host/test/probe.test.mjs', 'relay/test/probe.test.mjs', 'pwa/scripts/probe.test.mjs',
    'scripts/test/probe.test.mjs', 'host/test/manual/packed-host-smoke.mjs']) write(file, smoke);
  for (const name of ['', 'host', 'relay', 'pwa', 'packages/protocol']) {
    write(join(name, 'package.json'), JSON.stringify({ name, packageManager: `pnpm@${version}` }));
  }
  write('pnpm-lock.yaml', 'fixture lock');
  const tool = join(root, 'tool.mjs');
  writeFileSync(tool, `#!${process.execPath}\n${fakeToolSource({ root, cwd, fail })}`, { mode: 0o700 });
  for (const name of ['corepack', 'pnpm', 'fake-node']) symlinkSync(tool, join(bin, name));
  // Node 通过脚本文件名识别假工具；入口本身必须由真实 Node 启动。
  writeFileSync(join(bin, 'node'), `#!/bin/bash\nif [[ "$1" == scripts/lib/verify-merge.mjs ]]; then exec "${process.execPath}" "$@"; fi\nexec "${process.execPath}" "${join(bin, 'fake-node')}" "$@"\n`, { mode: 0o700 });
  writeFileSync(join(bin, 'uname'), '#!/bin/bash\nprintf "Darwin\\n"\n', { mode: 0o700 });
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: root, TMPDIR: root,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', FIXTURE_SECRET: 'must not leak' };
  const git = (...args) => execFileSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'fixture');
  write('README.md', '# Docs only');
  git('add', 'README.md');
  git('commit', '-qm', 'docs');
  write('.task-context.md', '交接便签');
  const sha = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  return { root, sha, cwd, env,
    get entries() {
      const calls = join(root, 'calls');
      return existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    },
    record: () => JSON.parse(readFileSync(join(cwd, '.git/pi-air-preview-proof', `${tree}.json`))),
    run(mode) {
      const result = spawnSync('bash', ['scripts/verify-macos.sh', ...(mode ? [mode] : [])],
        { cwd, env, encoding: 'utf8', timeout: 30000 });
      assert.ifError(result.error);
      return result;
    },
  };
}

function assertLanes(entries, expected = lanes) {
  for (const [name, ids] of Object.entries(expected)) {
    assert.deepEqual(entries.filter(entry => entry.lane === name).map(entry => entry.id), ids);
  }
}

function assertCleaned(root) {
  assert.ok(!readdirSync(root).some(name => name.startsWith('pi-air-macos-full.')));
}

test('普通 Full 即使末次只改文档也真实跑共享阶段，四组并行且组内串行，全部完成后才冒烟', t => {
  const input = fixture(t);
  const result = input.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /macOS 验证通过/);
  const ids = input.entries.map(entry => entry.id);
  assert.deepEqual(ids.slice(0, setup.length), setup);
  assert.deepEqual(ids.slice(setup.length, setup.length + 4).sort(), ['host', 'protocol', 'relay', 'relay-node']);
  assert.deepEqual(ids.slice(-1), ['packed']);
  assertLanes(input.entries);
  const record = input.record();
  assert.equal(record.status, 'passed');
  assert.equal(record.binding.base, null);
  assert.equal(record.executedSha, input.sha);
  assert.equal(record.results.scripts.tests.passed, 1);
  assertCleaned(input.root);
});

test('Full 报全失败组，失败仅停止本组，根脚本失败跳过 Host E2E，任一失败不进入打包', t => {
  for (const fail of ['browser', 'root']) {
    const input = fixture(t, fail);
    const result = input.run('full');
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(input.record().status, 'failed');
    assert.ok(!input.entries.some(entry => entry.id === 'packed'));
    if (fail === 'browser') {
      assert.match(result.stderr, /\[macOS:layout\].*42/);
      assert.match(result.stderr, /\[macOS:remaining\].*SIGTERM/);
      assertLanes(input.entries, { ...lanes, remaining: lanes.remaining.slice(0, -1) });
    } else {
      assert.match(result.stderr, /\[macOS:core\].*退出状态：1/);
      assertLanes(input.entries, { ...lanes, core: lanes.core.slice(0, -1) });
    }
    assertCleaned(input.root);
  }
});

test('Full 外层初始脏拒绝开跑，末次 HEAD 变化与隔离工具版本不符均使记录失败', t => {
  const dirty = fixture(t);
  writeFileSync(join(dirty.cwd, 'dirty'), 'untracked');
  const rejected = dirty.run();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /干净检出/);
  assert.deepEqual(dirty.entries, []);
  assert.ok(!existsSync(join(dirty.cwd, '.git/pi-air-preview-proof')));
  for (const [fail, message] of [['head', /HEAD 已变化/], ['version', /版本与本机验证绑定不符/]]) {
    const input = fixture(t, fail);
    const result = input.run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, message);
    assert.equal(input.record().status, 'failed');
    if (fail === 'version') assert.deepEqual(input.entries, []);
    assertCleaned(input.root);
  }
});

test('Full 中断通知整个进程组、收齐后撤销凭证并清理隔离检出', { timeout: 20000 }, async t => {
  const input = fixture(t, 'interrupt');
  const child = spawn('bash', ['scripts/verify-macos.sh'], { cwd: input.cwd, env: input.env,
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 });
  let output = '';
  let interrupted = false;
  child.stdout.on('data', chunk => {
    output += chunk;
    if (!interrupted && output.includes('nested-ready')) {
      interrupted = true;
      child.kill('SIGTERM');
    }
  });
  child.stderr.on('data', chunk => { output += chunk; });
  assert.deepEqual(await once(child, 'close'), [1, null], output);
  assert.ok(interrupted, output);
  assert.equal(readFileSync(join(input.root, 'nested-stopped'), 'utf8'), 'stopped');
  assert.equal(input.record().status, 'failed');
  assert.ok(!input.entries.some(entry => entry.id === 'packed'));
  assertCleaned(input.root);
});
