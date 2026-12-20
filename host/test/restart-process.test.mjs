import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { groupAlive, previousGroupGone, readBootId, terminationFailure } from '../dist/daemon/supervisor-process.js';

const OLD_BOOT = 'a13746be-337d-4c63-8db0-12973b389c9a';
const NEW_BOOT = 'cf9e44c1-8070-4ca4-8fb3-e77025544e54';
const NIL_BOOT = '00000000-0000-0000-0000-000000000000';
const PGID = 12_345;
const POSIX_HOST = process.platform === 'darwin' || process.platform === 'linux';
const PROCESS_TEST = { timeout: 5_000, skip: !POSIX_HOST };

function spawnDetached(t, script, args = []) {
  const child = spawn(process.execPath, ['-e', script, ...args], {
    detached: true, env: {}, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.stdin.destroy();
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  return { child, exited };
}

test('退出诊断以最终证据为准，宽限期内完成清理不误报超时', () => {
  const clean = { timedOut: false, exited: true, groupEmpty: true, disposedSeen: true };
  assert.equal(terminationFailure(clean), undefined);
  assert.equal(terminationFailure({ ...clean, timedOut: true }), undefined);
  assert.equal(terminationFailure({ ...clean, exited: false }), 'exit_unconfirmed');
  assert.equal(terminationFailure({ ...clean, groupEmpty: false }), 'group_unconfirmed');
  assert.equal(terminationFailure({ ...clean, disposedSeen: false }), 'disposed_missing');
  assert.equal(terminationFailure({ ...clean, disposedSeen: false, timedOut: true }), 'stop_timeout');
});

test('从本机系统来源读取规范小写启动标识', { skip: !POSIX_HOST }, () => {
  const id = readBootId();
  assert.ok(id && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) && id !== NIL_BOOT);
});

test('启动标识只读取固定来源，规范大小写，读取失败及无效输出不采用', { skip: !POSIX_HOST }, (t) => {
  let output = `${OLD_BOOT.toUpperCase()}\n`;
  const read = () => {
    if (output instanceof Error) throw output;
    return output;
  };
  const mac = process.platform === 'darwin';
  const source = mac ? t.mock.method(childProcess, 'execFileSync', read) : t.mock.method(fs, 'readFileSync', read);
  syncBuiltinESMExports();
  try {
    assert.equal(readBootId(), OLD_BOOT);
    const args = source.mock.calls[0].arguments;
    if (mac) {
      assert.deepEqual(args.slice(0, 2), ['/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']]);
      assert.ok(!args[2].shell);
    } else {
      assert.deepEqual(args, ['/proc/sys/kernel/random/boot_id', 'utf8']);
    }
    for (const invalid of ['', `${OLD_BOOT}\n${NEW_BOOT}`, NIL_BOOT, new Error('unavailable')]) {
      output = invalid;
      assert.equal(readBootId(), undefined);
    }
  } finally {
    source.mock.restore();
    syncBuiltinESMExports();
  }
});

test('同代独立进程组存活时不确认，真实退出后可在预算内确认', PROCESS_TEST, async (t) => {
  const { child, exited } = spawnDetached(t, 'process.stdin.resume()');
  await once(child, 'spawn');
  const previous = { bootId: OLD_BOOT, pgid: child.pid };
  assert.equal(await previousGroupGone(previous, OLD_BOOT, 0), false);
  const gone = previousGroupGone(previous, OLD_BOOT, 2_000);
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  assert.equal(await gone, true);
});

test('独立组长退出后，同一组内仍存活的成员阻止确认', PROCESS_TEST, async (t) => {
  const residue = "process.stdout.write('ready'); process.stdin.resume()";
  const leader = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', process.argv[1]], { stdio: 'inherit' });
    child.unref();
  `;
  // 残留成员继承组长的 stdin，把输入管道关掉即可清理，无须按 PID/PGID 发送信号。
  const { child, exited } = spawnDetached(t, leader, [residue]);
  const closed = once(child, 'close');
  const [result, [ready]] = await Promise.all([exited, once(child.stdout, 'data')]);
  assert.deepEqual(result, [0, null]);
  assert.equal(String(ready), 'ready');
  assert.equal(await previousGroupGone({ bootId: OLD_BOOT, pgid: child.pid }, OLD_BOOT, 0), false);
  child.stdin.end();
  await closed;
});

test('仅可信的不同启动代可免探测；无证据或非法 PGID 一律拒绝', async (t) => {
  const signal = t.mock.method(process, 'kill', () => {});
  const previous = { bootId: OLD_BOOT, pgid: PGID };
  assert.equal(await previousGroupGone(previous, NEW_BOOT, 0), true);
  for (const invalid of [undefined, '', 'not-a-uuid', NEW_BOOT.toUpperCase(), `${NEW_BOOT}\n`, NIL_BOOT]) {
    assert.equal(await previousGroupGone(previous, invalid, 0), false);
    assert.equal(await previousGroupGone({ ...previous, bootId: invalid }, NEW_BOOT, 0), false);
  }
  for (const pgid of [-PGID, -1, 0, 1, 2.5, 0x8000_0000, 0x1_0000_0002, NaN, Infinity, '12345']) {
    assert.equal(await previousGroupGone({ bootId: OLD_BOOT, pgid }, OLD_BOOT, 0), false);
    assert.equal(await previousGroupGone({ bootId: OLD_BOOT, pgid }, NEW_BOOT, 0), false);
  }
  assert.equal(signal.mock.callCount(), 0);
});

test('信号 0 探测只有 ESRCH 证明消失，EPERM、其他错误和未知异常均不证明', async (t) => {
  let error;
  const signal = t.mock.method(process, 'kill', () => { throw error; });
  const previous = { bootId: OLD_BOOT, pgid: PGID };
  for (const failure of [{ code: 'EPERM' }, { code: 'EINVAL' }, new Error('unknown'), null, undefined]) {
    error = failure;
    assert.equal(groupAlive(PGID), true);
    assert.equal(await previousGroupGone(previous, OLD_BOOT, 0), false);
  }
  error = { code: 'ESRCH' };
  assert.equal(groupAlive(PGID), false);
  assert.equal(await previousGroupGone(previous, OLD_BOOT, 0), true);
  assert.deepEqual(signal.mock.calls.map((call) => call.arguments), Array.from({ length: 12 }, () => [-PGID, 0]));
});
