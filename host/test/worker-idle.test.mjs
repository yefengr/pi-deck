import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { idleLockSchema, idleReleaseSchema, parseWorkerMessage } from '../dist/daemon/supervisor-ipc.js';
import { WorkerIdle, WORKER_IDLE_MS } from '../dist/daemon/worker-idle.js';

const sessionId = randomUUID();
const proof = () => ({ token: randomUUID(), version: '1:2:3:4:5:6' });

function setup(t) {
  let now = 0;
  const deadlines = new Map();
  const clock = {
    now: () => now,
    after: (ms, run) => { deadlines.set(run, now + ms); return () => deadlines.delete(run); },
  };
  const advance = ms => {
    now += ms;
    for (const [run, deadline] of deadlines) if (now >= deadline) { deadlines.delete(run); run(); }
  };
  const sent = [], stopped = [], errors = [];
  const host = {
    available: () => true,
    resume: () => {},
    send: msg => { sent.push(msg); return true; },
    commit: async (version, guard) => { guard(); stopped.push(version); idle.dispose(); },
    error: () => errors.push(now),
  };
  const idle = new WorkerIdle(host, clock);
  t.after(() => { idle.dispose(); assert.deepEqual(errors, []); });
  return { idle, sent, stopped, deadlines, advance, host };
}

test('空闲连续 30 分钟才复核；重复上报和读取不续期，开始新工作则重新计时', async t => {
  assert.equal(WORKER_IDLE_MS, 30 * 60_000);
  const { idle, sent, stopped, advance, deadlines, host } = setup(t);
  idle.report(sessionId, proof());
  advance(WORKER_IDLE_MS - 1);
  idle.report(sessionId, null);
  advance(1);
  assert.equal(deadlines.size, 0);
  assert.deepEqual(sent, []);
  const latest = proof();
  idle.report(sessionId, latest);
  advance(WORKER_IDLE_MS - 1);
  idle.report(sessionId, latest);
  assert.deepEqual(sent, []);
  host.available = () => false;
  advance(1);
  assert.deepEqual(sent, []);
  host.available = () => true;
  idle.drained();
  assert.partialDeepStrictEqual(sent, [{ type: 'idle_lock', token: latest.token, sessionId }]);
  idle.acknowledge(randomUUID(), true);
  await settle();
  assert.deepEqual(stopped, []);
  idle.acknowledge(sent[0].id, true);
  await settle();
  assert.deepEqual(stopped, [latest.version]);
  assert.equal(deadlines.size, 0);
});

test('自动复核超时先解锁，同一凭证到下个周期重新复核，忽略迟到的同代 ACK', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { idle, sent, stopped, advance, deadlines, host } = setup(t);
  const candidate = proof();
  idle.report(sessionId, candidate);
  host.available = () => 'renewing';
  advance(WORKER_IDLE_MS);
  assert.deepEqual(sent, []);
  host.available = () => true;
  idle.drained();
  assert.equal(sent[0].type, 'idle_lock');
  t.mock.timers.tick(5_000);
  await settle();
  assert.deepEqual(sent[1], { type: 'idle_release', id: sent[0].id });
  assert.equal(idle.checking, false);
  assert.equal(deadlines.size, 1);
  idle.drained();
  advance(WORKER_IDLE_MS - 1);
  assert.equal(sent.length, 2);
  advance(1);
  assert.partialDeepStrictEqual(sent[2], { type: 'idle_lock', token: candidate.token });
  assert.notEqual(sent[2].id, sent[0].id);
  idle.acknowledge(sent[0].id, true);
  await settle();
  assert.deepEqual(stopped, []);
  idle.acknowledge(sent[2].id, true);
  await settle();
  assert.deepEqual(stopped, [candidate.version]);
  assert.equal(deadlines.size, 0);
});

test('提前交接复核失败不推迟原期限，到期复核失败后的新业务撤销重试', async t => {
  const { idle, sent, stopped, advance, deadlines } = setup(t);
  idle.report(sessionId, proof());
  advance(WORKER_IDLE_MS - 1);
  const attempt = idle.acquire();
  idle.acknowledge(sent[0].id, false);
  assert.equal(await attempt, false);
  advance(1);
  assert.equal(sent[2].type, 'idle_lock');
  idle.acknowledge(sent[2].id, false);
  await settle();
  assert.equal(deadlines.size, 1);
  idle.report(sessionId, null);
  assert.equal(deadlines.size, 0);
  advance(WORKER_IDLE_MS);
  assert.equal(sent.length, 4);
  assert.deepEqual(stopped, []);
});

test('最后一刻入队先解锁；旧 ACK 和已到期计时都不能关闭刚接收业务的运行代', async t => {
  const { idle, sent, stopped, advance } = setup(t);
  idle.report(sessionId, proof());
  advance(WORKER_IDLE_MS);
  idle.acknowledge(sent[0].id, true);
  idle.interrupt();
  assert.deepEqual(sent[1], { type: 'idle_release', id: sent[0].id });
  idle.report(sessionId, null);
  idle.drained();
  await settle();
  assert.deepEqual(stopped, []);
  idle.report(sessionId, proof());
  const hold = idle.acquire();
  assert.equal(await idle.acquire(), false);
  idle.acknowledge(sent[0].id, true);
  idle.acknowledge(sent[2].id, false);
  assert.equal(await hold, false);
  assert.deepEqual(stopped, []);
  assert.equal(sent[3].type, 'idle_release');
  const denied = idle.acquire(() => { throw Error('revoked'); });
  idle.acknowledge(sent[4].id, true);
  await assert.rejects(denied, /revoked/);
  assert.deepEqual(sent[5], { type: 'idle_release', id: sent[4].id });
  assert.deepEqual(stopped, []);
  const old = idle.acquire();
  idle.dispose();
  idle.acknowledge(sent[6].id, true);
  assert.equal(await old, false);
  assert.deepEqual(stopped, []);
});

test('私有 IPC 严格校验会话、凭证、文件版本和回收请求，不接受额外字段', () => {
  const idle = proof();
  const state = { type: 'idle_state', sessionId, idle };
  const id = randomUUID();
  const locked = { type: 'idle_locked', id, allowed: true };
  assert.deepEqual(parseWorkerMessage(state), state);
  assert.deepEqual(parseWorkerMessage(locked), locked);
  for (const message of [{ ...state, sessionId: 'x' }, { ...state, idle: { ...idle, version: 'x' } },
    { ...state, idle: { ...idle, path: 'x' } }, { ...locked, force: true }, { ...locked, allowed: 'true' }]) {
    assert.equal(parseWorkerMessage(message), null);
  }
  const request = { type: 'idle_lock', id, token: idle.token, sessionId };
  assert.equal(idleLockSchema.safeParse(request).success, true);
  assert.equal(idleLockSchema.safeParse({ ...request, force: true }).success, false);
  assert.equal(idleReleaseSchema.safeParse({ type: 'idle_release', id, token: idle.token }).success, false);
});
