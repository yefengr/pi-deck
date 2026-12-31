import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { executeControl } from '../dist/daemon/control.js';
import { executeLocal } from '../dist/daemon/local.js';
import { Store } from '../dist/daemon/store.js';
import { MAX_OPERATIONS } from '../dist/daemon/store-types.js';
import { Supervisor } from '../dist/daemon/supervisor.js';
import { settlePreviousWorkers } from '../dist/daemon/supervisor-restart.js';
import { eventually, fixture } from './fixture.mjs';

const owner = Buffer.alloc(32, 47).toString('base64');
const other = Buffer.alloc(32, 48).toString('base64');
const worker = `import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
let init;
process.on('message', msg => {
  if (msg.type === 'init') {
    init = msg;
    appendFileSync(join(init.agentDir, 'starts'), init.sessionId + '\\n');
    const plan = () => {
      if (existsSync(join(init.agentDir, 'hold-login'))) return setTimeout(plan, 10);
      process.send({ type: 'environment_ready' });
      process.send({ type: 'plan', sessionPath: init.sessionPath });
    };
    plan();
  } else if (msg.type === 'grant') {
    const ready = () => {
      if (existsSync(join(init.agentDir, 'hold'))) return setTimeout(ready, 10);
      process.send(existsSync(join(init.agentDir, init.sessionId)) ? { type: 'failed', code: 'missing_credentials' } :
        { type: 'ready', sessionId: init.sessionId, sessionPath: msg.sessionPath });
    };
    appendFileSync(join(init.agentDir, 'grants'), init.sessionId + '\\n');
    ready();
  } else if (msg.type === 'stop') {
    if (existsSync(join(init.agentDir, 'hang-on-stop'))) {
      process.once('SIGTERM', () => {});
      return;
    }
    process.send({ type: 'disposed' }, () => process.exit(0));
  }
});`;

async function setup(t) {
  const f = await fixture(t, { relay: false });
  const { project_id } = await f.cli('project', 'add', f.project);
  const dir = join(f.agentDir, 'sessions');
  mkdirSync(dir, { recursive: true });
  const workerEntry = join(f.scratch, 'worker.mjs');
  writeFileSync(workerEntry, worker);
  const store = Store.open(f.root);
  store.update(draft => {
    draft.owners.push(...[owner, other].map(publicKey => ({ publicKey, permissions: {} })));
    draft.aclRevision++;
  });
  let supervisor;
  const unavailableProjects = new Set();
  const local = cmd => executeLocal({ store, agentDir: f.agentDir, supervisor, unavailableProjects, accepting: () => true }, cmd);
  const boot = async ({ stopTimeoutMs, onError } = {}) => {
    supervisor = new Supervisor(store, { agentDir: f.agentDir, env: f.world, workerEntry, onEndpoint() {}, stopTimeoutMs, onError });
    await supervisor.settled;
    return supervisor;
  };
  const add = (extra = {}) => {
    const manager = SessionManager.create(f.project, dir);
    manager.appendMessage({ role: 'user', content: 'restart fixture', timestamp: Date.now() });
    const sessionPath = manager.getSessionFile();
    const session_id = manager.getSessionId();
    const slot_id = randomUUID();
    const { dev, ino } = statSync(sessionPath, { bigint: true });
    store.update(draft => draft.slots.push({ project_id, session_id, slot_id, sessionPath, fileIdentity: `${dev}:${ino}`,
      state: 'stopped', lastOwnerId: owner, ...extra }));
    return { session_id, slot_id, file: sessionPath, fail: join(f.agentDir, session_id),
      current: () => store.state.slots.find(slot => slot.slot_id === slot_id),
      resume: () => supervisor.start(other, { type: 'resume_slot', request_id: randomUUID(), session_id, slot_id }) };
  };
  const log = join(f.agentDir, 'starts');
  const starts = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  // fixture 先注册清理；测试退出前需先释放 Store 和 Worker。
  const close = async () => { await supervisor?.shutdown(); store.close(); };
  return { store, add, boot, local, starts, close, unavailableProjects,
    hold: join(f.agentDir, 'hold'), granted: () => existsSync(join(f.agentDir, 'grants')), hangOnStop: join(f.agentDir, 'hang-on-stop') };
}

test('登录未完成时不启动规划计时，环境就绪后规划、就绪各有完整的独立预算', async t => {
  const f = await setup(t);
  try {
    const a = f.add();
    await f.boot();
    const hold = `${f.hold}-login`;
    writeFileSync(hold, '');
    const scheduled = [];
    const realSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (run, ms, ...args) => {
      if (ms === 15_000 || ms === 20_000) scheduled.push(ms);
      return realSetTimeout(run, ms, ...args);
    });
    const pending = a.resume();
    await eventually(() => f.starts().length > 0);
    assert.deepEqual(scheduled, [15_000]);
    rmSync(hold);
    assert.equal((await pending).slot.state, 'ready');
    assert.deepEqual(scheduled, [15_000, 20_000, 20_000]);
  } finally { await f.close(); }
});

for (const cause of ['requested', 'shutdown', 'fault']) {
  test(`${cause} 停止使用独立的默认预算，超时结算只报告一次具体原因`, { timeout: 10_000 }, async t => {
    const f = await setup(t);
    try {
      const errors = [];
      const a = f.add();
      const supervisor = await f.boot({ onError: reason => errors.push(reason) });
      const { slot } = await a.resume();
      writeFileSync(f.hangOnStop, '');
      const budget = cause === 'fault' ? 5_000 : 60_000;
      const scheduled = [];
      const realSetTimeout = globalThis.setTimeout;
      // 只压缩首次退出等待，仍走真实进程组的 TERM/KILL 与最终核验。
      t.mock.method(globalThis, 'setTimeout', (run, ms, ...args) => {
        scheduled.push(ms);
        return realSetTimeout(run, ms === budget ? 25 : ms, ...args);
      });
      if (cause === 'shutdown') await supervisor.shutdown();
      else {
        const stops = [
          supervisor.stop(a.slot_id, slot.runtime_instance_id, cause),
          supervisor.stop(a.slot_id, slot.runtime_instance_id, cause),
        ];
        for (const result of await Promise.allSettled(stops)) {
          assert.equal(result.status, 'rejected');
          assert.equal(result.reason.reason, 'stop_timeout');
        }
      }
      assert.equal(scheduled.filter(ms => ms === budget).length, 1);
      assert.deepEqual(errors, ['stop_timeout']);
      assert.equal(a.current().state, 'unknown');
      assert.equal(a.current().stopRequested, cause === 'requested' ? true : undefined);
    } finally { await f.close(); }
  });
}

test('手动重开失败保留停止标记，成功才换 Owner；旧运行代不能标记新实例', async t => {
  const f = await setup(t);
  try {
    const a = f.add({ stopRequested: true });
    const s = await f.boot();
    await s.restart(f.unavailableProjects);
    assert.deepEqual(f.starts(), []);
    writeFileSync(a.fail, '');
    await assert.rejects(a.resume(), { code: 'missing_credentials' });
    assert.equal(a.current().stopRequested, true);
    assert.equal(a.current().lastOwnerId, owner);
    rmSync(a.fail);
    const { slot } = await a.resume();
    assert.equal(a.current().stopRequested, undefined);
    assert.equal(a.current().lastOwnerId, other);
    await assert.rejects(s.stop(slot.slot_id, randomUUID()), { code: 'stale' });
    await s.shutdown();
    assert.equal(a.current().stopRequested, undefined);
    assert.equal(a.current().workerGroup, undefined);
    const next = await f.boot();
    await next.restart(f.unavailableProjects);
    assert.equal(a.current().state, 'ready');
    assert.notEqual(a.current().runtime_instance_id, slot.runtime_instance_id);
    await next.stop(a.slot_id, a.current().runtime_instance_id);
    assert.equal(a.current().stopRequested, true);
  } finally { await f.close(); }
});

test('端点移除随即触发的清单与精查等本代退出结算，失败返回 unknown，撤权后不交付', async t => {
  const f = await setup(t);
  try {
    const a = f.add();
    const supervisor = await f.boot();
    const ctx = { store: f.store, supervisor, unavailableProjects: f.unavailableProjects, accepting: () => true };
    const list = (who, ids) => executeControl(ctx, who, { type: 'list_slots', control_version: 2,
      channel_id: randomUUID(), request_id: randomUUID(), slot_ids: ids });
    await a.resume();
    const stopping = supervisor.stop(a.slot_id, a.current().runtime_instance_id);
    assert.equal(a.current().state, 'stopping');
    const page = list(other);
    const lookup = list(other, [a.slot_id]);
    const revoked = list(owner);
    f.store.update(state => { state.owners = state.owners.filter(entry => entry.publicKey !== owner); state.aclRevision++; });
    await stopping;
    for (const response of await Promise.all([page, lookup])) {
      assert.equal(response.result.items[0].state, 'stopped');
      assert.equal(response.result.items[0].runtime_instance_id, undefined);
    }
    assert.equal((await revoked).error.code, 'unauthorized');

    await a.resume();
    rmSync(a.file);
    mkdirSync(a.file);
    const failed = supervisor.stop(a.slot_id, a.current().runtime_instance_id);
    const failedPage = list(other);
    await assert.rejects(failed, { code: 'runtime_error', reason: 'session_identity_failed' });
    assert.equal((await failedPage).result.items[0].state, 'unknown');
  } finally { await f.close(); }
});

test('台账满时仍恢复；失败不循环、不挡后续项，下次启动重查；未上线、unknown 和已停止都跳过', async t => {
  const f = await setup(t);
  try {
    const a = f.add();
    const b = f.add({ state: 'crashed' });
    f.add({ lastOwnerId: undefined, state: 'failed' });
    f.add({ state: 'unknown' });
    f.add({ stopRequested: true });
    const missing = f.add();
    rmSync(missing.file);
    const operations = Array.from({ length: MAX_OPERATIONS }, (_, i) => ({ ownerId: owner, requestId: `r${i}`,
      operation: 'start_slot', slotId: a.slot_id, status: 'started', params: '{}' }));
    f.store.update(draft => { draft.operations = operations; });
    writeFileSync(a.fail, '');
    const s = await f.boot();
    await s.restart(f.unavailableProjects);
    assert.equal(a.current().state, 'failed');
    assert.equal(a.current().stopRequested, undefined);
    assert.equal(b.current().state, 'ready');
    assert.deepEqual(f.starts(), [a.session_id, b.session_id]);
    rmSync(a.fail);
    await s.shutdown();
    const next = await f.boot();
    await next.restart(f.unavailableProjects);
    assert.equal(a.current().state, 'ready');
    assert.deepEqual(f.starts(), [a.session_id, b.session_id, a.session_id, b.session_id]);
    assert.deepEqual(f.store.state.operations, operations);
    assert.equal(existsSync(missing.file), false);
  } finally { await f.close(); }
});

for (const shutdown of [false, true]) test(`${shutdown ? '服务关停' : 'stop --all'} 覆盖在途与未启动实例，区分停止意图`, async t => {
  const f = await setup(t);
  try {
    const a = f.add();
    const b = f.add();
    writeFileSync(f.hold, '');
    const s = await f.boot();
    const restarting = s.restart(f.unavailableProjects);
    await eventually(() => f.starts().length === 1);
    assert.equal(a.current().state, 'starting');
    await (shutdown ? s.shutdown() : f.local({ command: 'stop', id: '--all' }));
    await restarting;
    for (const slot of [a, b]) {
      assert.equal(slot.current().state, 'stopped');
      assert.equal(slot.current().stopRequested, shutdown ? undefined : true);
    }
    assert.deepEqual(f.starts(), [a.session_id]);
  } finally { await f.close(); }
});

for (const reason of ['stop_timeout', 'session_identity_failed']) {
  test(`服务停机失败保留 unknown，报告 ${reason} 且重启不接管`, { timeout: 10_000 }, async t => {
    const f = await setup(t);
    try {
      const errors = [];
      const a = f.add();
      const s = await f.boot({ stopTimeoutMs: 250, onError: code => errors.push(code) });
      await a.resume();
      if (reason === 'stop_timeout') writeFileSync(f.hangOnStop, '');
      else {
        rmSync(a.file);
        mkdirSync(a.file);
      }
      await s.shutdown();
      assert.equal(a.current().state, 'unknown');
      assert.equal(a.current().stopRequested, undefined);
      assert.deepEqual(errors, [reason]);
      const next = await f.boot();
      await next.restart(f.unavailableProjects);
      assert.equal(a.current().state, 'unknown');
      assert.deepEqual(f.starts(), [a.session_id]);
    } finally { await f.close(); }
  });
}

test('本机停止覆盖失败项和离线残留的已上线实例，不冒认活跃进程已退出', async t => {
  const f = await setup(t);
  try {
    const runtimeId = randomUUID();
    const old = { state: 'running', runtime_instance_id: runtimeId, workerGroup: { runtimeId, bootId: randomUUID(), pgid: 12345 } };
    const a = f.add(old);
    const b = f.add({ ...old, state: 'stopping' });
    const unknown = f.add({ state: 'unknown' });
    await assert.rejects(f.local({ command: 'stop', id: a.slot_id }), { code: 'slot_unknown' });
    assert.equal(a.current().stopRequested, true);
    assert.equal(b.current().stopRequested, undefined);
    assert.equal((await f.local({ command: 'stop', id: '--all' })).length, 3);
    assert.equal(b.current().stopRequested, true);
    assert.equal(b.current().state, 'stopping');
    assert.deepEqual(b.current().workerGroup, old.workerGroup);
    assert.equal(unknown.current().stopRequested, undefined);
    const failed = f.add({ state: 'failed' });
    const s = await f.boot();
    const result = await f.local({ command: 'stop', id: failed.slot_id });
    assert.equal(result.state, 'failed');
    assert.equal(failed.current().stopRequested, true);
    await s.restart(f.unavailableProjects);
    assert.deepEqual(f.starts(), []);
  } finally { await f.close(); }
});

test('恢复前一会话时置顶和取消置顶，不跳过待恢复的会话', async t => {
  const f = await setup(t);
  try {
    const a = f.add();
    const b = f.add();
    const c = f.add({ pinnedAt: Date.now() });
    writeFileSync(f.hold, '');
    const supervisor = await f.boot();
    const ctx = { store: f.store, supervisor, unavailableProjects: f.unavailableProjects, accepting: () => true };
    const setPin = ({ slot_id, session_id }, pinned) => executeControl(ctx, other, { type: 'set_session_pin', control_version: 2,
      channel_id: randomUUID(), request_id: randomUUID(), slot_id, session_id, pinned });
    const restarting = supervisor.restart(f.unavailableProjects);
    await eventually(f.granted);
    assert.deepEqual(f.starts(), [a.session_id]);
    assert.equal(a.current().state, 'starting');
    const pinned = await setPin(b, true);
    assert.equal(pinned.status, 'ok');
    assert.equal((await setPin(c, false)).status, 'ok');
    rmSync(f.hold);
    await restarting;
    assert.deepEqual(f.starts(), [a.session_id, b.session_id, c.session_id]);
    assert.equal(b.current().state, 'ready');
    assert.equal(c.current().state, 'ready');
    assert.equal(b.current().pinnedAt, pinned.result.pinned_at);
    assert.equal(c.current().pinnedAt, undefined);
  } finally { await f.close(); }
});

test('文件预检期间手动恢复先取得租约，撤权不影响后续槽位按原证据恢复', async t => {
  const f = await setup(t);
  try {
    const a = f.add();
    const b = f.add();
    const s = await f.boot();
    const restarting = s.restart(f.unavailableProjects);
    const manual = a.resume();
    await f.local({ command: 'revoke', shortId: createHash('sha256').update(owner).digest('hex').slice(0, 12) });
    await Promise.all([manual, restarting]);
    assert.equal(a.current().lastOwnerId, other);
    assert.equal(b.current().lastOwnerId, owner);
    assert.equal(b.current().state, 'ready');
    assert.deepEqual(f.starts().sort(), [a.session_id, b.session_id].sort());
  } finally { await f.close(); }
});

for (const remote of [false, true]) test(`grant 后撤销全部终端：${remote ? '远程恢复取消' : 'Host 重开完成'}，历史上线证据保留`, async t => {
  const f = await setup(t);
  try {
    const a = f.add();
    writeFileSync(f.hold, '');
    const s = await f.boot();
    const starting = remote ? assert.rejects(a.resume()) : s.restart(f.unavailableProjects);
    await eventually(f.granted);
    for (const { short_id } of await f.local({ command: 'owners' })) await f.local({ command: 'revoke', shortId: short_id });
    assert.deepEqual(f.store.state.owners, []);
    rmSync(f.hold);
    await starting;
    assert.equal(a.current().state, remote ? 'stopped' : 'ready');
    assert.equal(a.current().lastOwnerId, owner);
    await assert.rejects(a.resume(), { code: 'unauthorized' });
    await s.shutdown();
    const next = await f.boot();
    await next.restart(f.unavailableProjects);
    assert.equal(a.current().state, 'ready');
    assert.equal(a.current().lastOwnerId, owner);
    assert.deepEqual(f.starts(), [a.session_id, a.session_id]);
  } finally { await f.close(); }
});

test('切换启动代只结算有匹配证据的旧实例；保留主动停止、在途租约及 unknown 保护', async t => {
  const f = await setup(t);
  try {
    const runtimeId = randomUUID();
    const old = { state: 'running', runtime_instance_id: runtimeId, workerGroup: { runtimeId, bootId: randomUUID(), pgid: 12345 } };
    const ok = f.add(old);
    const stopped = f.add({ ...old, state: 'stopping', stopRequested: true });
    const incomplete = f.add({ ...old, state: 'starting' });
    const mismatch = f.add({ ...old, runtime_instance_id: randomUUID() });
    const unknown = f.add({ state: 'unknown' });
    const { dev, ino, birthtimeNs } = statSync(f.store.state.projects[0].cwd, { bigint: true });
    const cwd = f.store.state.projects[0].cwd;
    const lease = { action: 'remove', operationId: randomUUID(), workspace: { kind: 'worktree', root: cwd, cwd,
      dev: String(dev), ino: String(ino), birthtimeNs: String(birthtimeNs) } };
    const reserved = f.add({ ...old, workspaceLease: lease });
    await settlePreviousWorkers(f.store, randomUUID(), 0);
    assert.equal(ok.current().state, 'crashed');
    assert.equal(stopped.current().state, 'crashed');
    assert.equal(stopped.current().stopRequested, true);
    for (const slot of [incomplete, mismatch, unknown, reserved]) assert.equal(slot.current().state, 'unknown');
    assert.deepEqual(reserved.current().workspaceLease, lease);
    assert.ok(f.store.state.slots.every(slot => !slot.workerGroup && !slot.runtime_instance_id));
  } finally { await f.close(); }
});
