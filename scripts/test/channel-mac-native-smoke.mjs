// 同源隔离变体：只在编译前替换 ID 和账户目录，不修改正式签名、不登记 LS、不触碰账户登录项。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildServicePlist } from '../../host/dist/daemon/macos-service-plist.js';
import { probeJob, readProcessCommand } from '../../host/dist/daemon/macos-service-job.js';
import { BUNDLE, EXECUTABLE, ICON, INFO } from '../lib/channel-mac-launcher.mjs';
import { CLI, NODE } from '../lib/channel-mac-format.mjs';
import { SYSTEM_PATH } from '../lib/air-mac.mjs';
import { plistText } from './channel-mac-fixture.mjs';

assert.equal(process.platform, 'darwin');
const uid = process.getuid();
assert.ok(uid > 0);
const label = `com.pi-air.native-test-${randomUUID().toLowerCase()}`;
const domain = `gui/${uid}`;
const job = `${domain}/${label}`;
const home = mkdtempSync(join(realpathSync('/tmp'), 'air native &-'));
const opts = { cwd: home, env: { HOME: home, PATH: SYSTEM_PATH, TMPDIR: home }, timeout: 60_000, encoding: 'utf8' };
const ctl = (...args) => spawnSync('/bin/launchctl', args, opts);
const product = join(home, '.pi-air');
const app = join(product, 'app');
const root = join(product, 'host');
const agentDir = join(product, 'agent');
const plist = join(home, `Library/LaunchAgents/${label}.plist`);
const launcher = join(app, EXECUTABLE);
const execPath = join(app, NODE);
const cliPath = join(app, CLI);
const logs = { out: join(root, 'logs/host.out.log'), err: join(root, 'logs/host.err.log') };
const scope = { home, root, agentDir, label, isolated: false };
const managedManifest = join(app, 'manifest.json');
const nodeArgs = [execPath, '--no-warnings', cliPath, 'run', '--data-dir', root, '--agent-dir', agentDir, '--managed-manifest', managedManifest];
const put = (path, bytes) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
};
const source = name => readFileSync(new URL(`../../host/macos/${name}`, import.meta.url), 'utf8');
let started = false;
try {
  const code = source('PiAirHost.swift').replace('private let identity = "com.pi-air.host"', `private let identity = "${label}"`)
    .replace('home = try accountHome(uid)', `home = "${home}"`);
  assert.ok(code.includes(`home = "${home}"`) && !code.includes('com.pi-air.host'));
  put(join(home, 'PiAirHost.swift'), code);
  put(join(app, INFO), source('Info.plist').replace('com.pi-air.host', label));
  put(join(app, ICON), 'isolated icon');
  mkdirSync(dirname(launcher), { recursive: true, mode: 0o700 });
  execFileSync('/usr/bin/swiftc', ['-O', '-whole-module-optimization', 'PiAirHost.swift', '-o', launcher], opts);
  execFileSync('/usr/bin/codesign', ['--sign', '-', '--options', 'runtime', '--timestamp=none', join(app, BUNDLE)], opts);
  mkdirSync(dirname(execPath), { mode: 0o700 });
  copyFileSync(process.execPath, execPath);
  chmodSync(execPath, 0o700);
  mkdirSync(agentDir, { mode: 0o700 });
  for (const path of [logs.out, logs.err, managedManifest, join(app, 'files.json')]) put(path, '');
  const result = join(root, 'observed');
  put(cliPath, `require('node:fs').writeFileSync(${JSON.stringify(result)},JSON.stringify({pid:process.pid,argv:process.argv,env:process.env}));setInterval(()=>{},1000);`);
  const text = buildServicePlist(scope, logs, { managedManifest }, { execPath, cliPath });
  assert.equal(text, plistText(scope, [launcher]).replace('com.pi-air.host', label));
  put(plist, text);
  put(join(home, 'inject.c'), '#include <stdio.h>\n__attribute__((constructor)) static void probe(void) { fclose(fopen("injected", "w")); }\n');
  execFileSync('/usr/bin/clang', ['-dynamiclib', 'inject.c', '-o', 'inject.dylib'], opts);
  for (const args of [[], ['-e', '1'], ['--register', '/tmp']]) {
    const direct = spawnSync(launcher, args, { ...opts, env: { ...opts.env, HOME: '/', NODE_OPTIONS: '-e',
      DYLD_INSERT_LIBRARIES: join(home, 'inject.dylib') } });
    assert.equal(direct.status, 1, direct.stderr);
    assert.match(direct.stderr, args.length ? /不接受启动参数/u : /登录任务/u);
    assert.ok(!existsSync(result) && !existsSync(join(home, 'injected')));
  }
  assert.equal(ctl('print', job).status, 113);
  const load = ctl('bootstrap', domain, plist);
  assert.equal(load.status, 0, load.stderr);
  started = true;
  for (let i = 0; i < 100 && !existsSync(result); i++) await sleep(50);
  assert.ok(existsSync(result), readFileSync(logs.err, 'utf8'));
  const actual = JSON.parse(readFileSync(result));
  // macOS 的 CoreFoundation 可在 exec 后自行添加 __CF_USER_TEXT_ENCODING；以同一 Node 的干净启动作对照。
  const clean = execFileSync(execPath, ['-p', 'JSON.stringify(process.env)'], { ...opts, env: { HOME: home, PATH: SYSTEM_PATH } });
  assert.deepEqual(actual.env, JSON.parse(clean));
  assert.deepEqual(actual.argv, [execPath, ...nodeArgs.slice(2)]);
  const deps = { uid, processCommand: readProcessCommand, launchctl: { run(args) {
    assert.deepEqual(args, ['print', job]);
    const { status, stdout } = ctl(...args);
    return { code: status, stdout };
  } } };
  const probe = () => probeJob(deps, scope, plist, { kind: 'native-managed', launchArgs: [launcher], nodeArgs });
  assert.deepEqual(probe(), { loaded: true, pid: actual.pid });
  // 只给刚核实过的随机测试作业发信号，不按进程名或生产 label 操作。
  assert.equal(ctl('kill', 'SIGTERM', job).status, 0);
  let replacement;
  for (let i = 0; i < 200 && !replacement; i++) {
    await sleep(100);
    const bytes = readFileSync(result, 'utf8');
    if (!bytes) continue;
    const observed = JSON.parse(bytes);
    if (observed.pid !== actual.pid) replacement = observed;
  }
  assert.ok(replacement);
  assert.deepEqual(replacement.argv, actual.argv);
  assert.deepEqual(replacement.env, actual.env);
  assert.deepEqual(probe(), { loaded: true, pid: replacement.pid });
  console.log('独立临时作业：同源 Swift → exec Node、PID、参数、最小环境、拒绝直接调用与 KeepAlive 重启通过');
} finally {
  if (started) {
    const print = ctl('print', job);
    assert.ok(print.stdout.split('\n').includes(`\tpath = ${plist}`));
    assert.equal(ctl('bootout', job).status, 0);
    for (let i = 0; i < 50 && ctl('print', job).status === 0; i++) await sleep(100);
    assert.equal(ctl('print', job).status, 113);
  }
  rmSync(home, { recursive: true, force: true });
}
