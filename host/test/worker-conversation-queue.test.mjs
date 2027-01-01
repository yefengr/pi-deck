import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import { createEventBus, parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import { MAX_QUEUED_MESSAGES, PROTOCOL_VERSION, SESSION_WITHDRAW_BUSY, SESSION_WITHDRAW_QUEUE_NOT_EMPTY } from '@pi-air/protocol/session';
import { sessionBuses } from '../dist/worker/runtime.js';
import { WorkerConversation } from '../dist/worker/conversation.js';
import { DeliveryJournal } from '../dist/worker/delivery-journal.js';
import { sessionFrame } from './fixture.mjs';

const owner = Buffer.alloc(32, 1).toString('base64');
const other = Buffer.alloc(32, 2).toString('base64');
const channel = (sender) => sender === owner ? 'first' : 'second';

async function worker(t, { denied, permitGate, persistent = false, attachments = false } = {}) {
  const root = persistent || attachments ? mkdtempSync(join(realpathSync(tmpdir()), 'air-queue-')) : undefined;
  const attachmentRoot = attachments ? join(root, 'attachments') : undefined;
  const manager = attachments ? SessionManager.create(root, join(root, 'sessions')) : SessionManager.inMemory(process.cwd());
  const slot = { session_id: manager.getSessionId() };
  const pushed = [], permits = [], inputs = [];
  const sdk = { sessionManager: manager, sessionId: slot.session_id, isStreaming: false, isCompacting: false,
    prompt: async (text) => { inputs.push(text); } };
  const bus = createEventBus();
  sessionBuses.set(sdk, bus);
  const conversation = new WorkerConversation(sdk, parseSessionEntries, attachmentRoot, async (sender, frame) => { pushed.push({ sender, frame }); return true; },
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
  return { conversation, sdk, bus, slot, pushed, permits, inputs, handle, hello, send, snapshots, receipt, dispose, attachmentRoot };
}

async function upload(w, text) {
  const request = (type, fields) => w.handle(sessionFrame(w.slot, type, { channel_id: channel(owner), ...fields }));
  const capabilities = await request('attachment_capabilities_request');
  assert.equal(capabilities.type, 'attachment_capabilities');
  const common = { upload_scope: capabilities.upload_scope, upload_id: randomUUID() };
  const bytes = Buffer.from(text);
  const begin = await request('attachment_begin', { ...common, file_name: 'fixture.txt', mime_type: 'text/plain',
    byte_length: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  assert.equal(begin.status, 'receiving');
  const header = { protocol_version: PROTOCOL_VERSION, type: 'upload', id: randomUUID(), channel_id: channel(owner),
    session_id: w.slot.session_id, ...common, offset: 0, length: bytes.length };
  assert.partialDeepStrictEqual(await w.conversation.handleUpload({ header, bytes }, owner),
    { type: 'attachment_state', received_bytes: bytes.length, status: 'receiving' });
  const done = await request('attachment_finish', common);
  assert.equal(done.status, 'complete');
  return done;
}

function attachedMessage(w, text, attachment_id, channel_id = channel(owner)) {
  return sessionFrame(w.slot, 'user_message', { text, channel_id, attachment_ids: [attachment_id], client_request_id: randomUUID() });
}

function queuedItems(w) {
  return w.pushed.findLast(({ sender, frame }) => sender === other && frame.type === 'queued_message_state').frame.items;
}

function clearQueued(w, target_id) {
  return w.handle(sessionFrame(w.slot, 'queued_message_clear', { channel_id: channel(other), target_id }), other);
}

function recordNativePrompt(w) {
  const { conversation, sdk } = w;
  const manager = sdk.sessionManager;
  sdk.getSteeringMessages = sdk.getFollowUpMessages = () => [];
  sdk.setSessionName = (name) => manager.appendSessionInfo(name);
  sdk.prompt = async (text, { source, preflightResult }) => {
    w.inputs.push(text);
    conversation.noteInput(source);
    preflightResult('started');
    conversation.onEvent({ type: 'agent_start' });
    const message = { role: 'user', content: text, timestamp: Date.now() };
    conversation.onEvent({ type: 'message_start', message });
    conversation.onEvent({ type: 'message_end', message });
    manager.appendMessage(message);
    conversation.onEvent({ type: 'agent_end', messages: [] });
  };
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

for (const action of ['继续投递', '由 B 撤回重发', '由 B 撤回放弃']) {
  test(`A 撤权后，已入队的附件消息${action}`, async (t) => {
    const w = await worker(t, { attachments: true });
    recordNativePrompt(w);
    const contents = 'queued file content';
    const { attachment, upload_scope, upload_id } = await upload(w, contents);
    const { attachment_id, file_name } = attachment;
    const file = readdirSync(w.attachmentRoot, { recursive: true }).find(path => path.endsWith(join(attachment_id, file_name)));
    assert.ok(file);
    const filePath = join(w.attachmentRoot, file);
    const a = attachedMessage(w, 'original message', attachment_id);
    const b = attachedMessage(w, 'resent message', attachment_id, channel(other));
    const invalidTarget = { type: 'user_message_status', status: 'rejected', code: 'invalid_target', retryable: false };
    const bCapabilities = await w.handle(sessionFrame(w.slot, 'attachment_capabilities_request', { channel_id: channel(other) }), other);
    assert.equal(bCapabilities.type, 'attachment_capabilities');
    assert.notEqual(bCapabilities.upload_scope, upload_scope);
    w.sdk.isStreaming = true;
    assert.equal((await w.handle(a)).status, 'received');
    w.conversation.revoke(owner);
    assert.partialDeepStrictEqual(await w.handle(a), { type: 'protocol_error', code: 'invalid_channel' });
    assert.deepEqual(w.inputs, []);
    assert.deepEqual(w.permits, []);
    assert.equal(w.receipt(a).cancelled, undefined);
    const [queued] = queuedItems(w);
    assert.partialDeepStrictEqual(queued, { text: a.text, attachment_count: 1, editable: true, insertable: false });
    assert.equal(queued.client_request_id, undefined);
    assert.partialDeepStrictEqual(await w.handle(b, other), invalidTarget);

    if (action !== '继续投递') {
      // 继续投递不依赖 A 重连；撤回分支另核对重配后的新授权不能接管旧上传或回包。
      assert.equal((await w.hello()).type, 'session_ready');
      const fresh = await w.handle(sessionFrame(w.slot, 'attachment_capabilities_request', { channel_id: channel(owner) }));
      assert.notEqual(fresh.upload_scope, upload_scope);
      const status = scope => w.handle(sessionFrame(w.slot, 'attachment_status_request', { channel_id: channel(owner), upload_scope: scope, upload_id }));
      assert.equal((await status(upload_scope)).code, 'invalid_scope');
      assert.equal((await status(fresh.upload_scope)).code, 'not_found');
      assert.partialDeepStrictEqual(await w.handle(attachedMessage(w, 'stale attachment', attachment_id)), invalidTarget);
      assert.partialDeepStrictEqual(await clearQueued(w, queued.id), { type: 'queued_message_result', status: 'cancelled',
        target_channel_id: channel(other), attachments: { upload_scope: bCapabilities.upload_scope, items: [attachment] } });
      assert.equal(w.receipt(a).cancelled, true);
      assert.equal((await clearQueued(w, queued.id)).status, 'not_applied');
      const alternate = 'another-b-channel';
      await w.hello(other, alternate);
      assert.partialDeepStrictEqual(await w.handle({ ...b, channel_id: alternate }, other), invalidTarget);
      if (action === '由 B 撤回放弃') {
        const discard = channel_id => w.handle(sessionFrame(w.slot, 'attachment_discard', { channel_id,
          upload_scope: bCapabilities.upload_scope, attachment_id }), other);
        // 多一份硬链接会被清理拒绝；放弃仍先撤销重发权，只给原通道重试删除。
        const alias = `${filePath}.link`;
        linkSync(filePath, alias);
        try {
          assert.partialDeepStrictEqual(await discard(channel(other)), { type: 'attachment_error', code: 'invalid_upload' });
          assert.equal(existsSync(filePath), true);
          assert.partialDeepStrictEqual(await w.handle(b, other), invalidTarget);
        } finally { rmSync(alias); }
        assert.partialDeepStrictEqual(await discard(alternate), { type: 'attachment_error', code: 'not_found' });
        assert.partialDeepStrictEqual(await discard(channel(other)), { type: 'attachment_discarded', status: 'cancelled', attachment_id });
        assert.equal(existsSync(filePath), false);
      } else {
        assert.equal((await w.handle(b, other)).status, 'received');
        assert.partialDeepStrictEqual(await w.handle(attachedMessage(w, 'reuse consumed grant', attachment_id, channel(other)), other), invalidTarget);
      }
    }

    w.sdk.isStreaming = false;
    w.conversation.onEvent({ type: 'agent_settled', aborted: false });
    await nextTick();
    assert.equal(w.conversation.canReplace, true);
    assert.deepEqual(queuedItems(w), []);
    assert.ok(!w.pushed.some(({ frame }) => frame.in_reply_to === a.id));
    if (action === '由 B 撤回放弃') {
      assert.deepEqual(w.inputs, []);
      assert.deepEqual(w.permits, []);
      return;
    }
    const [sent, sender] = action === '继续投递' ? [a, owner] : [b, other];
    assert.deepEqual(w.inputs, [`${sent.text}\n${JSON.stringify({ file_name, mime_type: attachment.mime_type,
      byte_length: attachment.byte_length, path: filePath })}`]);
    assert.equal(readFileSync(filePath, 'utf8'), contents);
    assert.deepEqual(w.permits, [sender]);
    const committed = w.receipt(sent, sender).committed;
    assert.ok(committed);

    // 已提交消息仍允许 B 导航撤回，但不授予新的原件回填权。
    const ready = await w.hello(other);
    const manager = w.sdk.sessionManager;
    w.sdk.isIdle = true;
    w.sdk.navigateTree = async (id) => {
      const { message, parentId } = manager.getEntry(id);
      assert.equal(message.content, w.inputs[0]);
      if (parentId === null) manager.resetLeaf();
      else manager.branch(parentId);
      return { cancelled: false };
    };
    w.sdk.waitForIdle = async () => {};
    const withdraw = sessionFrame(w.slot, 'session_message_withdraw', { channel_id: channel(other),
      leaf_id: ready.leaf_id, message_id: committed.id });
    assert.equal((await w.handle(withdraw, other)).phase, 'accepted');
    await nextTick();
    const reply = w.pushed.find(({ frame }) => frame.in_reply_to === withdraw.id)?.frame;
    assert.partialDeepStrictEqual(reply, { type: 'action_ok', phase: 'completed' });
    assert.deepEqual(reply.draft, { attachments_unavailable: true });
  });
}

test('附件消息满队返回可重试 queue_full，释放队位后可以用同一请求重试', async (t) => {
  const w = await worker(t, { attachments: true });
  const { attachment } = await upload(w, 'shared content');
  w.sdk.isStreaming = true;
  for (let i = 0; i < MAX_QUEUED_MESSAGES; i++) {
    assert.equal((await w.handle(attachedMessage(w, `queued ${i}`, attachment.attachment_id))).status, 'received');
  }
  const items = queuedItems(w);
  assert.equal(items.length, MAX_QUEUED_MESSAGES);
  const extra = attachedMessage(w, 'one more', attachment.attachment_id);
  assert.partialDeepStrictEqual(await w.handle(extra), { type: 'user_message_status', status: 'rejected', code: 'queue_full', retryable: true });
  assert.equal(w.receipt(extra), undefined);
  assert.equal((await clearQueued(w, items[0].id)).status, 'cancelled');
  assert.equal((await w.handle(extra)).status, 'received');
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
