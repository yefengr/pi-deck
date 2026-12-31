import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { NODE, SEARCH_TOOLS } from '../../scripts/lib/channel-mac-format.mjs';
import { ensureSearchTools } from '../../scripts/lib/channel-mac-target.mjs';
import { captureLogin } from '../dist/worker/login-environment.js';
import { Client, control, eventually, fixture, pair } from './fixture.mjs';

const secret = 'synthetic-secret-not-for-diagnosis';
const profile = (f, script) => {
  for (const file of ['.zshrc', '.bash_profile']) writeFileSync(join(f.world.HOME, file), `${script}\n`);
};

async function connect(t, { defaultProfile = false } = {}) {
  const logs = [];
  const f = await fixture(t, { defaultProfile, onHostLog: line => logs.push(line) });
  const { project_id } = await f.cli('project', 'add', f.project);
  await f.rejected('host_offline', 'env', '--project', project_id, 'node');
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  return { f, project_id, logs,
    start: (id = randomUUID(), dropResult = false, project = project_id) => control(owner, f, generation, 'start_slot', { project_id: project }, { id, dropResult }),
    query: id => control(owner, f, generation, 'get_operation_result', { target_request_id: id }) };
}

for (const shell of ['/bin/bash', '/bin/zsh'].filter(existsSync)) {
  test(`${shell} 交互登录仅采集导出变量，保留换行，目录和命令不插值`, async t => {
    const f = await fixture(t, { relay: false });
    const cwd = join(f.project, "a '$(exit 1)' = b");
    mkdirSync(cwd);
    profile(f, `case $- in *i*) ;; *) exit 3;; esac
      printf 'banner'; echo 'stderr' >&2
      set -u
      testcmd() { echo ${secret}; }
      cd() { builtin cd "$1" && export ENTERED="$PWD"; }
      export MULTI='a=b
c'
      HIDDEN=${secret}`);
    const [kind, path, ...entries] = await captureLogin(shell, f.world, cwd, 'testcmd', new AbortController().signal);
    assert.match(kind, /function/);
    assert.equal(path, `${cwd}\n`);
    assert.ok(entries.includes(`ENTERED=${cwd}`));
    assert.ok(entries.includes('MULTI=a=b\nc'));
    assert.ok(!entries.join('').includes(secret));
  });
}

test('默认安装下只有随包搜索入口优先于登录命令，扩展与项目工具仍使用用户环境', async t => {
  const { f, start } = await connect(t, { defaultProfile: true });
  const home = f.world.HOME;
  const userBin = join(home, 'userbin');
  const productRoot = join(home, '.pi-air');
  const marker = join(home, 'called');
  const probe = '#!/bin/sh\n: > "$HOME/called"\nexit 1\n';
  mkdirSync(userBin);
  const commands = ['rg', 'fd', 'node', 'npm', 'git'];
  for (const name of commands) writeFileSync(join(userBin, name), probe, { mode: 0o700 });
  // 产品 Node 也必须实际存在，否则误把 runtime/bin 加入 PATH 时看不到多出的候选。
  for (const path of [NODE, ...SEARCH_TOOLS.map(tool => tool.path)]) {
    const file = join(productRoot, 'app', path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, probe, { mode: 0o700 });
  }
  assert.deepEqual(ensureSearchTools({ productRoot, agent: f.agentDir, uid: process.getuid(), dev: lstatSync(home).dev }), []);
  profile(f, 'export PATH="$HOME/userbin:/usr/bin:/bin"');
  const { slot } = await start();
  for (const name of commands) {
    const { worker } = await f.cli('env', '--slot', slot.slot_id, name);
    const user = { source: `~/userbin/${name}`, executable: true, product: false };
    assert.deepEqual(worker.extension_path[0], user);
    assert.ok(worker.extension_path.every(item => !item.product));
    if (name === 'rg' || name === 'fd') {
      assert.deepEqual(worker.bash_path, [
        { source: `~/.pi-air/agent/bin/${name}`, executable: true, product: true }, ...worker.extension_path,
      ]);
    } else assert.deepEqual(worker.bash_path, worker.extension_path);
  }
  assert.equal(existsSync(marker), false);
  await f.cli('stop', slot.slot_id);
});

test('诊断仅报告候选和类别，普通查询不运行 Shell，对照不会刷新 Worker 或执行目标程序', async t => {
  const { f, project_id, start, logs } = await connect(t);
  const home = f.world.HOME;
  const marker = join(home, 'called');
  const count = () => readFileSync(join(home, 'samples'), 'utf8').length;
  for (const dir of ['first', 'next', 'blocked']) {
    mkdirSync(join(home, dir));
    writeFileSync(join(home, dir, 'check-tool'), `#!/bin/sh\ntouch "$HOME/called"\n`, { mode: dir === 'blocked' ? 0o600 : 0o700 });
  }
  const setup = bin => profile(f, `printf x >> "$HOME/samples"
    echo ${secret} >&2
    export PATH="$HOME/blocked:$HOME/${bin}:/bin:/usr/bin" TEST_TOKEN=${secret}
    check-tool() { echo ${secret}; touch "$HOME/called"; }
    alias check-alias='echo ${secret}'`);
  setup('first');
  const { slot } = await start();
  const current = (...args) => f.cli('env', '--slot', slot.slot_id, 'check-tool', ...args);
  const before = await current();
  assert.equal(count(), 1);
  assert.deepEqual(before.worker.extension_path.map(item => [item.source, item.executable]),
    [['~/blocked/check-tool', false], ['~/first/check-tool', true]]);
  assert.equal(before.worker.login_category, undefined);
  setup('next');
  const compare = await current('--compare');
  assert.deepEqual(compare.worker, before.worker);
  assert.equal(compare.fresh.login_category, 'function');
  assert.equal(compare.fresh.bash_path[1].source, '~/next/check-tool');
  const project = await f.cli('env', '--project', project_id, 'check-alias');
  assert.equal(project.fresh.login_category, 'alias');
  assert.deepEqual(await current(), before);
  for (const name of ['../node', '-a', 'a b', 'a;echo', 'a\n', 'x'.repeat(97)]) {
    await f.rejected('invalid_command', 'env', '--project', project_id, name);
  }
  await f.rejected('invalid_command', 'env', '--project', project_id, '--compare', 'ls');
  await f.rejected('invalid_command', 'service', 'install', '--worker-env', 'bad');
  assert.equal(count(), 3);
  assert.equal(existsSync(marker), false);
  assert.ok(!JSON.stringify([compare, project]).includes(f.scratch));
  assert.ok(!JSON.stringify([compare, project, logs, f.state()]).includes(secret));
  await f.cli('stop', slot.slot_id);
  await f.rejected('worker_unavailable', 'env', '--slot', slot.slot_id, 'check-tool');
  assert.equal(count(), 3);
});

test('启动输出、提前退出、截断、超限均不冒认成功；清理后同请求与查账一致，新请求才能重试', async t => {
  const { f, start, query, logs } = await connect(t);
  for (const script of ['exit 0', 'printf partial >"$4"; exit 0', '/usr/bin/head -c 1100000 /dev/zero >"$4"; exit 0']) {
    profile(f, `echo ${secret}; echo ${secret} >&2; ${script}`);
    const id = randomUUID();
    const failed = { error: 'shell_init_failed' };
    assert.deepEqual(await start(id), failed);
    assert.deepEqual(await query(id), failed);
    assert.deepEqual(await start(id), failed);
    assert.equal(f.state().slots.at(-1).state, 'failed');
  }
  assert.ok(!JSON.stringify([logs, f.state()]).includes(secret));
  profile(f, '');
  assert.equal((await start()).slot.state, 'ready');
});

test('同组后台助手不延迟采集；两个项目独立，正常停止清理各自的助手', async t => {
  const { f, project_id, start } = await connect(t);
  const second = join(f.world.HOME, 'other');
  mkdirSync(second);
  const other = await f.cli('project', 'add', second);
  profile(f, `cd() {
    builtin cd "$1" || return 1
    export PATH="$PWD:/usr/bin:/bin"
    (trap '' HUP; exec /bin/sleep 45) &
    echo $! > helper
  }`);
  for (const cwd of [f.project, second]) writeFileSync(join(cwd, 'local-probe'), '', { mode: 0o700 });
  const [a, b] = await Promise.all([start(), start(randomUUID(), false, other.project_id)]);
  assert.equal(a.slot.project_id, project_id);
  assert.equal(b.slot.project_id, other.project_id);
  const alive = cwd => {
    const pid = Number(readFileSync(join(cwd, 'helper')));
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  for (const [cwd, slot] of [[f.project, a.slot], [second, b.slot]]) {
    assert.ok(alive(cwd));
    const { worker } = await f.cli('env', '--slot', slot.slot_id, 'local-probe');
    assert.equal(worker.extension_path[0].source, './local-probe');
    assert.equal((await f.cli('stop', slot.slot_id)).state, 'stopped');
    assert.equal(alive(cwd), false);
  }
});

test('等待输入固定 10 秒后报超时；独立预算、查账与再次启动', async t => {
  const { f, start, query } = await connect(t);
  profile(f, 'read answer');
  const now = Date.now();
  const id = await start(randomUUID(), true);
  const operation = () => f.state().operations.find(op => op.requestId === id);
  await eventually(() => operation());
  assert.equal((await query(id)).slot.state, 'starting');
  await eventually(() => operation().status === 'failed', 20_000);
  assert.ok(Date.now() - now >= 10_000);
  assert.deepEqual(await query(id), { error: 'shell_init_timeout' });
  profile(f, '');
  assert.equal((await start()).slot.state, 'ready');
});

for (const action of ['stop', 'kill', 'revoke']) {
  test(`采集期间 ${action}：已确认停止结算；强杀保留 unknown，原请求不重启`, async t => {
    const { f, start, query } = await connect(t);
    const mark = join(f.world.HOME, 'parent');
    profile(f, 'echo "$PPID" > "$HOME/parent"; read answer');
    const id = await start(randomUUID(), true);
    await eventually(() => existsSync(mark));
    const op = () => f.state().operations.find(o => o.requestId === id);
    const slot = () => f.state().slots.find(s => s.slot_id === op().slotId);
    assert.equal(slot().state, 'starting');
    if (action === 'kill') {
      const pid = Number(readFileSync(mark));
      assert.ok(Number.isInteger(pid) && pid > 1);
      process.kill(pid, 'SIGKILL');
      await eventually(() => slot().state === 'unknown');
      assert.equal(op().status, 'intent');
      assert.equal((await query(id)).slot.state, 'unknown');
      assert.equal((await start(id)).slot.state, 'unknown');
      await f.rejected('slot_unknown', 'stop', op().slotId);
    } else {
      if (action === 'stop') await f.cli('stop', op().slotId);
      else await f.cli('revoke', (await f.cli('owners'))[0].short_id);
      await eventually(() => slot().state === 'stopped');
      assert.equal(op().status, 'failed');
      if (action === 'stop') assert.deepEqual(await query(id), { error: 'runtime_error' });
    }
  });
}
