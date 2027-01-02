import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { decodeServerFrameV2, encodeClientFrameV2 } from '@pi-air/protocol/session';
import { Store } from '../dist/daemon/store.js';
import { Supervisor } from '../dist/daemon/supervisor.js';
import { WorktreeTransfer } from '../dist/daemon/worktree-transfer.js';
import { fixture as transferFixture, open } from './worktree-transfer-fixture.mjs';
import { WORKER_IDLE_MS } from '../dist/daemon/worker-idle.js';
import { eventually, fixture, sessionFrame, slowShutdownExtension, SLOW_SHUTDOWN_MARKER } from './fixture.mjs';

const ownerId = Buffer.alloc(32, 41).toString('base64');
const extension = `export default function(pi) {
  pi.registerCommand('keep', { handler: async args => {
    if (args === 'subagent' || args === 'done') {
      pi.events.emit('pi:background:state', { source: 'subagents', active: args === 'subagent' });
      return;
    }
    pi.appendEntry('monitor-state', { version: 1, record: { id: 'one',
      status: args === 'running' ? 'running' : 'completed', pending: args === 'pending' ? [{ id: 'batch' }] : [] } });
  } });
}`;

async function world(t, fixtureExtension = extension, supervisorOptions = {}) {
  const f = await fixture(t, { relay: false, extension: fixtureExtension });
  const { project_id } = await f.cli('project', 'add', f.project);
  const store = Store.open(f.root);
  store.update(state => { state.aclRevision++; state.owners.push({ publicKey: ownerId, permissions: {} }); });
  let now = 0;
  const deadlines = new Map();
  const pushed = [];
  const errors = [];
  const options = {
    agentDir: f.agentDir,
    env: { ...f.world, PI_AIR_DATA_ROOT: f.root, PI_AIR_ATTACHMENT_ROOT: join(f.root, 'attachments') },
    idleClock: { now: () => now, after(ms, fire) { deadlines.set(fire, now + ms); return () => deadlines.delete(fire); } },
    onEndpoint() {}, onError(reason) { errors.push(reason); },
    onSessionPush: async (_slot, _runtime, _owner, ct) => { pushed.push(decodeServerFrameV2(Buffer.from(ct, 'base64'))); return true; },
    ...supervisorOptions,
  };
  const supervisor = new Supervisor(store, options);
  await supervisor.settled;
  const { slot } = await supervisor.start(ownerId, { type: 'start_slot', project_id, request_id: randomUUID() });
  const state = () => store.state.slots.find(row => row.slot_id === slot.slot_id);
  const tick = ms => {
    now += ms;
    for (const [fire, due] of deadlines) if (due <= now) { deadlines.delete(fire); fire(); }
  };
  const send = async frame => {
    const { bytes, ...header } = frame;
    const result = await supervisor.session(slot.slot_id, slot.runtime_instance_id, frame.type === 'upload' ? {
      ownerId, trafficClass: 'bulk', heartbeat: false, upload: { header: { ...header, protocol_version: 3, length: bytes.length }, bytes: new Uint8Array(bytes) },
    } : {
      ct: Buffer.from(encodeClientFrameV2(frame)).toString('base64'), ownerId, trafficClass: 'normal', heartbeat: frame.type === 'ping',
    });
    return result && decodeServerFrameV2(Buffer.from(result, 'base64'));
  };
  const hello = () => send(sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const request = async (type, fields) => send(sessionFrame(slot, type, { leaf_id: (await hello()).leaf_id, ...fields }));
  const message = async text => {
    const client_request_id = randomUUID();
    assert.equal((await request('user_message', { text, client_request_id })).status, 'received');
    return eventually(() => pushed.find(frame => frame.type === 'user_message_status' && frame.client_request_id === client_request_id));
  };
  const ready = () => eventually(() => deadlines.size === 1);
  const busy = async () => {
    await hello();
    assert.equal(deadlines.size, 0);
    tick(WORKER_IDLE_MS);
    assert.equal(state().runtime_instance_id, slot.runtime_instance_id);
  };
  const close = async () => { await supervisor.shutdown(); store.close(); assert.deepEqual(errors, []); };
  return { f, options, supervisor, store, slot, pushed, tick, deadlines, hello, state, send, request, message, ready, busy, close };
}

test('移交写入期间排斥启动、清理及切换，派生启动前归还交接锁', async t => {
  const w = open(transferFixture(t), t);
  const install = WorktreeTransfer.prototype.install;
  let guarded = false;
  t.mock.method(WorktreeTransfer.prototype, 'install', async function (tree, workspace) {
    await assert.rejects(w.service.handoff.run(tree.id, async () => {}), { code: 'slot_active' });
    assert.throws(() => w.journal.prepareStart(w.source.slot.project_id, workspace), { code: 'request_conflict' });
    assert.equal(w.journal.removing.has(tree.root), true);
    guarded = true;
    return install.call(this, tree, workspace);
  });
  w.source.start = tree => w.service.handoff.run(tree.worktree_id, async () => {
    assert.equal(w.journal.removing.size, 0);
    return { session_id: randomUUID() };
  });
  const result = await w.call();
  assert.ok(guarded);
  assert.equal(result.details.accepted, true, result.text);
});

for (const reclaim of ['自动回收', '工作树交接']) {
  test(`真实 Worker：${reclaim}与并发停止共用一次清理，等慢扩展完整退出`, { timeout: 25_000 }, async t => {
    const w = await world(t, slowShutdownExtension);
    try {
      await w.message('seed');
      await w.ready();
      let handoff;
      if (reclaim === '工作树交接') handoff = w.supervisor.runtimes.get(w.slot.slot_id).idle.acquire();
      else w.tick(WORKER_IDLE_MS);
      const marker = join(w.f.agentDir, SLOW_SHUTDOWN_MARKER);
      await eventually(() => existsSync(marker));
      assert.equal(w.state().state, 'stopping');
      const [first, second] = await Promise.all([
        w.supervisor.stop(w.slot.slot_id, w.slot.runtime_instance_id),
        w.supervisor.stop(w.slot.slot_id, w.slot.runtime_instance_id),
      ]);
      if (handoff) assert.equal(await handoff, true);
      assert.equal(first.state, 'stopped');
      assert.deepEqual(second, first);
      assert.equal(readFileSync(marker, 'utf8'), 'completed');
      assert.equal(w.state().stopRequested, true);
    } finally { await w.close(); }
  });
}

test('自动回收超时只记录一次停止原因，不退化成无原因的生命周期错误', { timeout: 15_000 }, async t => {
  const errors = [];
  const w = await world(t, slowShutdownExtension, { stopTimeoutMs: 100, onError: reason => errors.push(reason) });
  try {
    await w.message('seed');
    await w.ready();
    w.tick(WORKER_IDLE_MS);
    await eventually(() => w.state().state === 'unknown');
    assert.deepEqual(errors, ['stop_timeout']);
    assert.equal(w.state().stopRequested, true);
  } finally { await w.close(); }
});

test('真实 Worker：空会话仅含默认启动记录时可重建，内存改名不能回收；首轮落盘后按时退出且重启不重放', async t => {
  const w = await world(t);
  try {
    const initial = await w.hello();
    assert.equal(initial.head_seq, 0);
    assert.equal(existsSync(w.state().sessionPath), false);
    await w.ready();
    assert.equal((await w.request('session_name_set', { session_name: 'only-in-memory' })).type, 'action_ok');
    assert.equal(existsSync(w.state().sessionPath), false);
    await w.busy();
    assert.equal((await w.hello()).session_name, 'only-in-memory');
    assert.equal((await w.message('commit this session')).status, 'committed');
    await w.ready();
    assert.ok(w.state().fileIdentity);
    w.tick(WORKER_IDLE_MS - 1);
    const ready = await w.hello();
    assert.equal((await w.send(sessionFrame(w.slot, 'ping', { leaf_id: ready.leaf_id }))).type, 'pong');
    assert.equal(w.state().state, 'ready');
    w.tick(1);
    await eventually(() => w.state().state === 'stopped');
    assert.equal(w.state().stopRequested, true);
    assert.equal(w.state().runtime_instance_id, undefined);
    await w.supervisor.shutdown();
    const next = new Supervisor(w.store, w.options);
    try {
      await next.settled;
      await next.restart(new Set());
      assert.equal(w.state().state, 'stopped');
      assert.equal(w.f.inputs.length, 1);
    } finally { await next.shutdown(); }
  } finally { await w.close(); }
});

test('真实 Worker：交接等在途心跳结算，复核中的续租不打断交接，失败解锁后仍能收到真实 pong', async t => {
  const w = await world(t);
  try {
    await w.message('seed');
    await w.ready();
    const { leaf_id } = await w.hello();
    const ping = () => w.send(sessionFrame(w.slot, 'ping', { leaf_id }));
    const idle = w.supervisor.runtimes.get(w.slot.slot_id).idle;
    const before = ping();
    const denied = idle.acquire(() => { throw Error('revoked'); });
    const during = ping();
    await assert.rejects(denied, /revoked/);
    assert.equal((await before).type, 'pong');
    assert.equal((await during).type, 'pong');
    assert.equal(w.state().state, 'ready');

    const handoff = idle.acquire();
    const late = ping();
    assert.equal(await handoff, true);
    assert.equal(await late, undefined);
    assert.equal(w.state().state, 'stopped');
  } finally { await w.close(); }
});

test('真实 Worker：回收与消息并发时保留预约和队列，Monitor 不可由任务停止按钮中止，撤回后的内存叶需等下一次落盘', async t => {
  const w = await world(t);
  try {
    await w.message('seed');
    await w.ready();
    const { leaf_id } = await w.hello();
    w.tick(WORKER_IDLE_MS);
    const renewal = w.send(sessionFrame(w.slot, 'ping', { leaf_id }));
    const offer = text => w.send(sessionFrame(w.slot, 'user_message', { leaf_id, text, client_request_id: randomUUID() }));
    assert.equal((await offer('fixture-hold concurrent')).status, 'received');
    assert.equal((await renewal).type, 'pong');
    const held = await eventually(() => w.f.inputs.find(input => input.release));
    assert.equal((await offer('queued')).status, 'received');
    await w.busy();
    assert.equal(held.outputClosed, false);
    held.release();
    await w.ready();
    assert.equal(w.f.inputs.length, 3);
    assert.match(w.f.inputs[2].text, /queued/);
    for (const arg of ['running', 'pending']) {
      assert.equal((await w.message(`/keep ${arg}`)).status, 'handled');
      await w.busy();
      assert.equal((await w.hello()).background_active, false);
      assert.equal((await w.request('cancel')).code, 'invalid_message');
    }
    await w.message('/keep complete');
    await w.ready();
    await w.message('/keep subagent');
    await w.busy();
    assert.equal((await w.hello()).background_active, true);
    await w.message('/keep done');
    await w.ready();
    const { message_id } = await w.message('withdraw this');
    await w.ready();
    const accepted = await w.request('session_message_withdraw', { message_id });
    assert.equal(accepted.phase, 'accepted');
    await eventually(() => w.pushed.some(frame => frame.in_reply_to === accepted.in_reply_to && frame.phase === 'completed'));
    await w.busy();
    await w.message('new branch');
    await w.ready();
    w.tick(WORKER_IDLE_MS);
    await eventually(() => w.state().state === 'stopped');
  } finally { await w.close(); }
});

test('真实 Worker：分块上传期间禁止回收，第一件已完成而第二件失败待重试不延长寿命', async t => {
  const w = await world(t);
  try {
    await w.message('seed');
    await w.ready();
    const { upload_scope } = await w.request('attachment_capabilities_request');
    const bytes = Buffer.from('upload');
    const upload = (type, upload_id, fields = {}) => w.send({ type, protocol_version: 3, id: randomUUID(), channel_id: 'healthy',
      session_id: w.slot.session_id, upload_scope, upload_id, ...fields });
    const begin = id => upload('attachment_begin', id, { file_name: 'test.txt', mime_type: 'text/plain', byte_length: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') });
    assert.equal((await begin('first')).status, 'receiving');
    await w.busy();
    assert.equal((await upload('upload', 'first', { offset: 0, bytes })).status, 'receiving');
    await w.busy();
    assert.equal((await upload('attachment_finish', 'first')).status, 'complete');
    assert.equal((await begin('second')).status, 'receiving');
    assert.equal((await upload('attachment_finish', 'second')).type, 'attachment_error');
    await w.ready();
    w.tick(WORKER_IDLE_MS);
    await eventually(() => w.state().state === 'stopped');
    assert.equal(w.f.inputs.length, 1);
  } finally { await w.close(); }
});
