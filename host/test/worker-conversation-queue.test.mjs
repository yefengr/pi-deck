import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import { createEventBus, parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import { SESSION_WITHDRAW_BUSY, SESSION_WITHDRAW_QUEUE_NOT_EMPTY } from '@pi-air/protocol/session';
import { sessionBuses } from '../dist/worker/runtime.js';
import { WorkerConversation } from '../dist/worker/conversation.js';
import { DeliveryJournal } from '../dist/worker/delivery-journal.js';
import { sessionFrame } from './fixture.mjs';

const owner = Buffer.alloc(32, 1).toString('base64');
const other = Buffer.alloc(32, 2).toString('base64');
const channel = (sender) => sender === owner ? 'first' : 'second';

async function worker(t, { denied, permitGate, persistent = false } = {}) {
  const manager = SessionManager.inMemory(process.cwd());
  const slot = { session_id: manager.getSessionId() };
  const pushed = [], permits = [], inputs = [];
  const sdk = { sessionManager: manager, sessionId: slot.session_id, isStreaming: false, isCompacting: false,
    prompt: async (text) => { inputs.push(text); } };
  const bus = createEventBus();
  sessionBuses.set(sdk, bus);
  const root = persistent ? mkdtempSync(join(realpathSync(tmpdir()), 'air-queue-')) : undefined;
  const conversation = new WorkerConversation(sdk, parseSessionEntries, undefined, async (sender, frame) => { pushed.push({ sender, frame }); return true; },
    root, async (sender, execute) => {
      permits.push(sender);
      if (sender === denied) return false;
      if (permitGate) await permitGate;
      await execute();
      return true;
    });
  let closing;
  const dispose = () => closing ??= conversation.dispose();
  t.after(async () => {
    try { await dispose(); }
    finally { if (root) rmSync(root, { recursive: true, force: true }); }
  });
  const handle = (frame, sender = owner) => conversation.handle(frame, sender, async () => true);
  const hello = (sender = owner, channelId = channel(sender)) => handle(sessionFrame(slot, 'session_hello', {
    tool_details: 1, channel_id: channelId,
  }), sender);
  const send = async (text, sender = owner) => {
    const request = sessionFrame(slot, 'user_message', { text, channel_id: channel(sender), client_request_id: randomUUID() });
    assert.equal((await handle(request, sender)).status, 'received');
    return request;
  };
  const snapshots = (sender = owner) => pushed.filter((item) => item.sender === sender && item.frame.type === 'queued_message_state')
    .map(({ frame }) => frame.items.map((item) => [item.text, item.editable]));
  const receipt = (request, sender = owner) => new DeliveryJournal(root, slot.session_id).get(sender, request.client_request_id);
  await hello(); await hello(other);
  await nextTick();
  pushed.length = 0;
  return { conversation, sdk, bus, slot, pushed, permits, inputs, handle, hello, send, snapshots, receipt, dispose };
}

test('停止只转发到当前会话：聚合多个后台来源、校验作用域，受理后继续报告实际状态', async (t) => {
  const w = await worker(t);
  const calls = [];
  const state = (source, active) => w.bus.emit('pi:background:state', { source, active });
  w.bus.on('pi:background:stop', (payload) => calls.push(payload));
  const stop = (fields = {}, sender = other) => w.handle(sessionFrame(w.slot, 'cancel', { channel_id: channel(other), ...fields }), sender);
  state('a', 'yes');
  assert.equal((await stop()).code, 'invalid_message');
  state('a', true); state('b', true); state('a', false);
  assert.equal((await w.hello(other)).background_active, true);
  assert.equal((await stop({}, owner)).code, 'invalid_channel');
  assert.equal((await stop({ leaf_id: 'stale' })).type, 'reset');
  assert.equal((await stop({ group_id: 'old' })).code, 'invalid_message');
  assert.deepEqual(calls, []);
  assert.equal((await stop()).type, 'cancelled');
  assert.deepEqual(calls, [{}]);
  assert.equal((await w.hello()).background_active, true);
  await w.send('reserved');
  assert.equal((await stop()).code, 'invalid_message');
  assert.deepEqual(calls, [{}]);
  state('b', false);
  await nextTick();
  for (const sender of [owner, other]) {
    assert.deepEqual(w.pushed.filter(p => p.sender === sender && p.frame.type === 'execution_state').map(p => p.frame.background_active), [true, false]);
  }
  assert.deepEqual(w.inputs, ['reserved']);
});

test('重载失败只在旧扩展已退场后清理其后台状态，保留新扩展已上报的状态', async (t) => {
  const w = await worker(t);
  const state = source => w.bus.emit('pi:background:state', { source, active: true });
  const reload = () => w.handle(sessionFrame(w.slot, 'session_reload', { channel_id: channel(owner) }));
  w.sdk.getSteeringMessages = w.sdk.getFollowUpMessages = () => [];
  state('old');
  w.sdk.isStreaming = true;
  assert.equal((await reload()).type, 'action_error');
  assert.equal((await w.hello()).background_active, true);
  w.sdk.isStreaming = false;
  w.sdk.reload = async () => { throw Error('resource load failed after session shutdown'); };
  assert.equal((await reload()).phase, 'accepted');
  await nextTick();
  assert.equal((await w.hello()).background_active, false);
  w.sdk.reload = async ({ beforeSessionStart }) => {
    beforeSessionStart();
    state('new');
    throw Error('new session start failed');
  };
  assert.equal((await reload()).phase, 'accepted');
  await nextTick();
  assert.equal((await w.hello()).background_active, true);
});

test('无投递请求的主轮在首个分片前即可跨端停止，先同步通知扩展，不占用 IPC 等待 SDK 退出', async (t) => {
  const w = await worker(t);
  const calls = [];
  const exit = Promise.withResolvers();
  w.sdk.clearQueue = () => calls.push('clear');
  w.sdk.abort = () => { calls.push('abort'); return exit.promise; };
  w.bus.on('pi:background:stop', () => calls.push('stop'));
  w.bus.emit('pi:background:state', { source: 'test', active: true });
  w.conversation.onEvent({ type: 'agent_start' });
  const { group_id } = await w.hello(other);
  assert.ok(group_id);
  assert.equal((await w.hello()).group_id, group_id);
  const cancel = (fields) => w.handle(sessionFrame(w.slot, 'cancel', { channel_id: channel(other), ...fields }), other);
  assert.equal((await cancel({})).type, 'protocol_error');
  assert.deepEqual(calls, []);
  try {
    const reply = await Promise.race([cancel({ group_id }), nextTick()]);
    assert.equal(reply?.type, 'cancelled');
    assert.deepEqual(calls, ['stop', 'clear', 'abort']);
  } finally { exit.resolve(); }
  w.conversation.onEvent({ type: 'agent_end', messages: [] });
  w.conversation.onEvent({ type: 'agent_start' });
  assert.notEqual((await w.hello()).group_id, group_id);
  assert.equal((await cancel({ group_id })).code, 'invalid_message');
  assert.deepEqual(calls, ['stop', 'clear', 'abort']);
});

function backgroundWithdrawal(w, streaming = false) {
  const manager = w.sdk.sessionManager;
  const target = manager.appendMessage({ role: 'user', content: 'previous', timestamp: Date.now() });
  const request = sessionFrame(w.slot, 'session_message_withdraw', { channel_id: channel(owner), message_id: target });
  const calls = [];
  w.sdk.isIdle = !streaming;
  w.sdk.isStreaming = streaming;
  w.sdk.getSteeringMessages = w.sdk.getFollowUpMessages = () => [];
  w.sdk.abort = async () => { calls.push('abort'); w.sdk.isIdle = true; w.sdk.isStreaming = false; };
  w.sdk.waitForIdle = async () => {};
  w.sdk.navigateTree = async (id) => {
    assert.equal(id, target);
    calls.push('navigate');
    manager.resetLeaf();
    return { cancelled: false };
  };
  w.bus.on('pi:background:stop', () => calls.push('stop'));
  return { request, calls, target, leaf: () => manager.getLeafId(),
    state: (source, active) => w.bus.emit('pi:background:state', { source, active }),
    terminal: () => w.pushed.find(({ frame }) => frame.in_reply_to === request.id)?.frame };
}

for (const streaming of [false, true]) {
  test(`撤回等待所有后台来源异步退出再继续同一次导航（${streaming ? '主轮与后台' : '仅后台'}）`, async (t) => {
    const w = await worker(t);
    const bg = backgroundWithdrawal(w, streaming);
    bg.state('one', true); bg.state('two', true);
    assert.equal((await w.handle(bg.request)).phase, 'accepted');
    await nextTick();
    const stopping = streaming ? ['stop', 'abort'] : ['stop'];
    assert.deepEqual(bg.calls, stopping);
    assert.equal(bg.leaf(), bg.target);
    assert.deepEqual(w.permits, []);
    bg.state('one', false);
    await nextTick();
    assert.deepEqual(bg.calls, stopping);
    bg.state('two', false);
    await nextTick();
    assert.deepEqual(bg.calls, [...stopping, 'navigate']);
    assert.equal(bg.terminal()?.phase, 'completed');
    assert.equal(bg.leaf(), null);
  });
}

test('后台超时未确认停止时撤回返回 busy，不取得导航许可', async (t) => {
  const w = await worker(t);
  const bg = backgroundWithdrawal(w);
  const timeout = new AbortController();
  const mock = t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.equal(ms, 30_000);
    return timeout.signal;
  });
  bg.state('non-cooperative', true);
  assert.equal((await w.handle(bg.request)).phase, 'accepted');
  await nextTick();
  assert.equal(mock.mock.callCount(), 1);
  assert.deepEqual(bg.calls, ['stop']);
  timeout.abort();
  await nextTick();
  assert.equal(bg.terminal()?.error, SESSION_WITHDRAW_BUSY);
  assert.deepEqual(w.permits, []);
  assert.equal(bg.leaf(), bg.target);
  bg.state('non-cooperative', false);
  await nextTick();
  assert.deepEqual(bg.calls, ['stop']);
});

for (const reason of ['Owner 撤销', '发起通道重握手', '会话关闭']) {
  test(`等待后台停止可被${reason}取消，不导航或回填旧请求`, async (t) => {
    const w = await worker(t);
    const bg = backgroundWithdrawal(w);
    bg.state('pending', true);
    assert.equal((await w.handle(bg.request)).phase, 'accepted');
    await nextTick();
    assert.deepEqual(bg.calls, ['stop']);
    if (reason === 'Owner 撤销') w.conversation.revoke(owner);
    else if (reason === '发起通道重握手') await w.hello();
    else await w.dispose();
    await nextTick();
    assert.equal(w.conversation.canReplace, reason !== '会话关闭');
    bg.state('pending', false);
    await nextTick();
    assert.deepEqual(w.permits, []);
    assert.deepEqual(bg.calls, ['stop']);
    assert.equal(bg.terminal(), undefined);
    assert.equal(bg.leaf(), bg.target);
  });
}

test('撤回取得许可后仍复核后台状态，等待许可期间再次启动后台时拒绝导航', async (t) => {
  const permit = Promise.withResolvers();
  const w = await worker(t, { permitGate: permit.promise });
  const bg = backgroundWithdrawal(w);
  try {
    assert.equal((await w.handle(bg.request)).phase, 'accepted');
    await nextTick();
    assert.deepEqual(w.permits, [owner]);
    bg.state('started-during-permit', true);
  } finally { permit.resolve(); }
  await nextTick();
  assert.equal(bg.terminal()?.error, SESSION_WITHDRAW_BUSY);
  assert.deepEqual(bg.calls, ['stop']);
  assert.equal(bg.leaf(), bg.target);
});

test('撤回拒绝尚待准入的 inFlight 与 SDK steering/follow-up，不触发停止或丢弃队列', async (t) => {
  const permit = Promise.withResolvers();
  const w = await worker(t, { permitGate: permit.promise });
  const calls = [];
  const target = w.sdk.sessionManager.appendMessage({ role: 'user', content: 'previous', timestamp: Date.now() });
  const request = () => w.handle(sessionFrame(w.slot, 'session_message_withdraw', { channel_id: channel(owner), message_id: target }));
  let steering = [], followUp = [];
  w.sdk.getSteeringMessages = () => steering;
  w.sdk.getFollowUpMessages = () => followUp;
  w.sdk.abort = () => calls.push('abort');
  w.sdk.clearQueue = () => calls.push('clear');
  w.bus.on('pi:background:stop', () => calls.push('background'));
  try {
    steering = ['queued steer'];
    assert.equal((await request()).error, SESSION_WITHDRAW_QUEUE_NOT_EMPTY);
    steering = []; followUp = ['queued followup'];
    assert.equal((await request()).error, SESSION_WITHDRAW_QUEUE_NOT_EMPTY);
    followUp = [];
    await w.send('reserved');
    assert.equal((await request()).error, SESSION_WITHDRAW_QUEUE_NOT_EMPTY);
    await nextTick();
    assert.deepEqual(w.permits, [owner]);
    assert.equal((await request()).error, SESSION_WITHDRAW_QUEUE_NOT_EMPTY);
    assert.deepEqual(calls, []);
  } finally { permit.resolve(); }
});

test('撤回在许可等待期间的撤销不会开始 SDK 导航或推送私有结果', async (t) => {
  const permit = Promise.withResolvers();
  const w = await worker(t, { permitGate: permit.promise });
  const target = w.sdk.sessionManager.appendMessage({ role: 'user', content: 'previous', timestamp: Date.now() });
  const request = sessionFrame(w.slot, 'session_message_withdraw', { channel_id: channel(owner), message_id: target });
  w.sdk.isIdle = true;
  w.sdk.getSteeringMessages = w.sdk.getFollowUpMessages = () => [];
  let calls = 0;
  w.sdk.navigateTree = () => { calls++; };
  try {
    assert.equal((await w.handle(request)).phase, 'accepted');
    await nextTick();
    assert.deepEqual(w.permits, [owner]);
    w.conversation.revoke(owner);
  } finally { permit.resolve(); }
  await nextTick();
  assert.equal(calls, 0);
  assert.equal(w.sdk.sessionManager.getLeafId(), target);
  assert.ok(!w.pushed.some(({ frame }) => frame.in_reply_to === request.id || frame.type === 'reset'));
});

test('新启动及已复用的空闲 Worker 直投不占用共享等待队列', async (t) => {
  const w = await worker(t);
  for (const text of ['first input', 'reused worker input']) {
    assert.equal(w.conversation.canReplace, true);
    w.pushed.length = 0;
    const permitsBefore = w.permits.length;
    await w.send(text);
    assert.equal(w.conversation.canReplace, false);
    const compact = sessionFrame(w.slot, 'session_compact', { channel_id: channel(owner) });
    assert.partialDeepStrictEqual(await w.handle(compact), { type: 'action_error', action: 'session_compact', error: '当前会话正忙，无法压缩' });
    assert.equal(w.permits.length, permitsBefore);
    assert.deepEqual(w.snapshots(), []);
    await nextTick();
    assert.equal(w.conversation.canReplace, true);
    assert.deepEqual(w.snapshots(other), []);
  }
  assert.deepEqual(w.permits, [owner, owner]);
  assert.deepEqual(w.inputs, ['first input', 'reused worker input']);
});

test('同一 tick 的第二条投递真实排队，按 FIFO 接替直投项', async (t) => {
  const w = await worker(t);
  await Promise.all([w.send('first'), w.send('second')]);
  assert.deepEqual(w.permits, []);
  assert.deepEqual(w.snapshots(), [[['second', true]]]);
  assert.deepEqual(w.snapshots(other), w.snapshots());
  await nextTick();
  assert.deepEqual(w.permits, [owner, owner]);
  assert.deepEqual(w.inputs, ['first', 'second']);
  assert.deepEqual(w.snapshots(), [[['second', true]], []]);
});

for (const failed of [false, true]) test(`两端竞争撤回只结算一次，${failed ? '取消日志不明也不阻止下一项' : '已取消项不再投递'}`, async t => {
  const w = await worker(t);
  const [, item] = await Promise.all([w.send('first'), w.send('withdraw'), w.send('last', other)]);
  const snapshot = w.pushed.find(({ frame }) => frame.type === 'queued_message_state' && frame.items[0]?.text === item.text);
  const target_id = snapshot.frame.items[0].id;
  if (failed) t.mock.method(w.conversation.receipts, 'cancel', () => false);
  const clear = sender => w.handle(sessionFrame(w.slot, 'queued_message_clear', { channel_id: channel(sender), target_id }), sender);
  const [a, b] = await Promise.all([clear(other), clear(owner)]);
  assert.equal(a.status, failed ? 'unknown_delivery' : 'cancelled');
  assert.equal(b.status, 'not_applied');
  await nextTick();
  assert.deepEqual(w.inputs, ['first', 'last']);
  assert.deepEqual(w.pushed.filter(({ frame }) => frame.in_reply_to === item.id).map(({ sender, frame }) => [sender, frame.status]), [[owner, a.status]]);
  assert.equal(w.conversation.canReplace, true);
});

test('同 Owner 新 channel 在直发预约期间握手只收到真实等待项', async (t) => {
  const w = await worker(t);
  await w.send('reserved');
  w.pushed.length = 0;
  w.sdk.isStreaming = true;
  assert.equal((await w.hello(owner, 'new-channel')).type, 'session_ready');
  await nextTick();
  assert.deepEqual(w.permits, []);
  assert.deepEqual(w.snapshots(), [[]]);
  assert.deepEqual(w.snapshots(other), []);
  w.sdk.isStreaming = false;
  w.conversation.onEvent({ type: 'agent_settled', aborted: false });
  await nextTick();
  assert.deepEqual(w.inputs, ['reserved']);
  assert.deepEqual(w.snapshots(), [[]]);
});

for (const [busy, event] of [
  ['isCompacting', { type: 'compaction_end', reason: 'auto', aborted: false }],
  ['isStreaming', { type: 'agent_end', messages: [], willRetry: false }],
  ['isStreaming', { type: 'agent_settled', aborted: false }],
]) {
  test(`${event.type} 唤醒竞争中保留的预约，不把它退回队列`, async (t) => {
    const w = await worker(t);
    await Promise.all([w.send('reserved'), w.send('waiting')]);
    w.sdk[busy] = true;
    await nextTick();
    assert.deepEqual(w.permits, []);
    assert.deepEqual(w.snapshots(), [[['waiting', true]]]);
    w.sdk[busy] = false;
    w.conversation.onEvent({ type: 'agent_end', messages: [], willRetry: true });
    await nextTick();
    assert.deepEqual(w.permits, []);
    w.conversation.onEvent(event);
    await nextTick();
    assert.deepEqual(w.inputs, ['reserved', 'waiting']);
    assert.deepEqual(w.snapshots(), [[['waiting', true]], []]);
  });
}

test('撤权不取消已接收预约和等待项，旧通道不能接收私有结果', async (t) => {
  const w = await worker(t, { persistent: true });
  const [a, b] = await Promise.all([w.send('revoked'), w.send('other owner', other)]);
  w.sdk.isStreaming = true;
  await nextTick();
  assert.deepEqual(w.permits, []);
  const c = await w.send('revoked queued');
  w.conversation.revoke(owner);
  assert.equal(w.receipt(a).cancelled, undefined);
  assert.equal(w.receipt(c).cancelled, undefined);
  assert.deepEqual(w.snapshots(other).at(-1), [[b.text, true], [c.text, true]]);
  await w.hello(owner);
  w.sdk.isStreaming = false;
  w.conversation.onEvent({ type: 'agent_settled', aborted: false });
  await nextTick();
  assert.deepEqual(w.permits, [owner, other, owner]);
  assert.deepEqual(w.inputs, [a.text, b.text, c.text]);
  assert.equal(w.pushed.some(({ sender, frame }) => sender === owner && frame.type === 'user_message_status'), false);
  assert.deepEqual(w.snapshots(other).at(-1), []);
  assert.equal(w.conversation.canReplace, true);
});

test('未准入时 dispose 丢弃预约和等待队列，不取消回执、不继续调度', async (t) => {
  const w = await worker(t, { persistent: true });
  const [a, b] = await Promise.all([w.send('reserved'), w.send('other owner', other)]);
  assert.deepEqual(w.snapshots().at(-1), [[b.text, true]]);
  const frames = w.pushed.length;
  await w.dispose();
  await nextTick();
  assert.equal(w.conversation.inFlight, undefined);
  assert.deepEqual(w.permits, []);
  assert.deepEqual(w.inputs, []);
  assert.equal(w.pushed.length, frames);
  for (const record of [w.receipt(a), w.receipt(b, other)]) {
    assert.ok(record?.fingerprint);
    assert.equal(record.cancelled, undefined);
  }
});

test('预约不获 permitTurn 时取消并清空，继续调度另一 Owner', async (t) => {
  const w = await worker(t, { denied: owner, persistent: true });
  const [a, b] = await Promise.all([w.send('denied'), w.send('other owner', other)]);
  await nextTick();
  assert.equal(w.receipt(a).cancelled, true);
  assert.equal(w.pushed.find(({ sender, frame }) => sender === owner && frame.in_reply_to === a.id)?.frame.status, 'cancelled');
  assert.deepEqual(w.permits, [owner, other]);
  assert.deepEqual(w.inputs, ['other owner']);
  assert.deepEqual(w.snapshots().at(-1), []);
  assert.deepEqual(w.snapshots(other).slice(-2), [[[b.text, true]], []]);
  assert.equal(w.conversation.canReplace, true);
});
