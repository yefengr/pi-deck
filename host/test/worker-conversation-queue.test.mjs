import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { WorkerConversation } from '../dist/worker/conversation.js';
import { DeliveryJournal } from '../dist/worker/delivery-journal.js';
import { sessionFrame } from './fixture.mjs';

const owner = Buffer.alloc(32, 1).toString('base64');
const other = Buffer.alloc(32, 2).toString('base64');
const channel = (sender) => sender === owner ? 'first' : 'second';

async function worker(t, { denied, persistent = false } = {}) {
  const manager = SessionManager.inMemory(process.cwd());
  const slot = { session_id: manager.getSessionId() };
  const pushed = [], permits = [], inputs = [];
  const sdk = { sessionManager: manager, sessionId: slot.session_id, isStreaming: false, isCompacting: false,
    prompt: async (text) => { inputs.push(text); } };
  const root = persistent ? mkdtempSync(join(realpathSync(tmpdir()), 'deck-queue-')) : undefined;
  const conversation = new WorkerConversation(sdk, undefined, async (sender, frame) => { pushed.push({ sender, frame }); return true; },
    root, async (sender, execute) => {
      permits.push(sender);
      if (sender === denied) return false;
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
    .map(({ frame }) => frame.items.map((item) => [item.id, item.editable]));
  const receipt = (request, sender = owner) => new DeliveryJournal(root, slot.session_id).get(sender, request.client_request_id);
  await hello(); await hello(other);
  await nextTick();
  pushed.length = 0;
  return { conversation, sdk, slot, pushed, permits, inputs, handle, hello, send, snapshots, receipt, dispose };
}

test('新启动及已复用的空闲 Worker 直投只发不可编辑快照，再清空', async (t) => {
  const w = await worker(t);
  for (const text of ['first input', 'reused worker input']) {
    assert.equal(w.conversation.canReplace, true);
    w.pushed.length = 0;
    const permitsBefore = w.permits.length;
    const { client_request_id: id } = await w.send(text);
    assert.equal(w.conversation.canReplace, false);
    const compact = sessionFrame(w.slot, 'session_compact', { channel_id: channel(owner) });
    assert.partialDeepStrictEqual(await w.handle(compact), { type: 'action_error', action: 'session_compact', error: '当前会话正忙，无法压缩' });
    assert.equal(w.permits.length, permitsBefore);
    assert.deepEqual(w.snapshots(), [[[id, false]]]);
    await nextTick();
    assert.equal(w.conversation.canReplace, true);
    assert.deepEqual(w.snapshots(), [[[id, false]], []]);
  }
  assert.deepEqual(w.permits, [owner, owner]);
  assert.deepEqual(w.inputs, ['first input', 'reused worker input']);
});

test('同一 tick 的第二条投递真实排队，按 FIFO 接替直投项', async (t) => {
  const w = await worker(t);
  const [{ client_request_id: a }, { client_request_id: b }] = await Promise.all([w.send('first'), w.send('second')]);
  assert.deepEqual(w.permits, []);
  assert.deepEqual(w.snapshots(), [[[a, false]], [[a, false], [b, true]]]);
  await nextTick();
  assert.deepEqual(w.permits, [owner, owner]);
  assert.deepEqual(w.inputs, ['first', 'second']);
  assert.deepEqual(w.snapshots(), [[[a, false]], [[a, false], [b, true]], [[b, true]], [[b, false]], []]);
});

test('同 Owner 新 channel 在预约尚未准入时握手，补发不可编辑快照', async (t) => {
  const w = await worker(t);
  const { client_request_id: id } = await w.send('reserved');
  w.pushed.length = 0;
  w.sdk.isStreaming = true;
  assert.equal((await w.hello(owner, 'new-channel')).type, 'session_ready');
  await nextTick();
  assert.deepEqual(w.permits, []);
  assert.deepEqual(w.snapshots(), [[[id, false]]]);
  assert.deepEqual(w.snapshots(other), []);
  w.sdk.isStreaming = false;
  w.conversation.onEvent({ type: 'agent_settled', aborted: false });
  await nextTick();
  assert.deepEqual(w.inputs, ['reserved']);
  assert.deepEqual(w.snapshots(), [[[id, false]], []]);
});

for (const [busy, event] of [
  ['isCompacting', { type: 'compaction_end', reason: 'auto', aborted: false }],
  ['isStreaming', { type: 'agent_end', messages: [], willRetry: false }],
  ['isStreaming', { type: 'agent_settled', aborted: false }],
]) {
  test(`${event.type} 唤醒竞争中保留的预约，不把它退回队列`, async (t) => {
    const w = await worker(t);
    const [{ client_request_id: a }, { client_request_id: b }] = await Promise.all([w.send('reserved'), w.send('waiting')]);
    w.sdk[busy] = true;
    await nextTick();
    assert.deepEqual(w.permits, []);
    assert.deepEqual(w.snapshots(), [[[a, false]], [[a, false], [b, true]]]);
    w.sdk[busy] = false;
    w.conversation.onEvent({ type: 'agent_end', messages: [], willRetry: true });
    await nextTick();
    assert.deepEqual(w.permits, []);
    w.conversation.onEvent(event);
    await nextTick();
    assert.deepEqual(w.inputs, ['reserved', 'waiting']);
    assert.deepEqual(w.snapshots(), [[[a, false]], [[a, false], [b, true]], [[b, true]], [[b, false]], []]);
  });
}

test('撤销未准入的预约写取消回执，并单独唤醒另一 Owner 的队列', async (t) => {
  const w = await worker(t, { persistent: true });
  const [a, b] = await Promise.all([w.send('revoked'), w.send('other owner', other)]);
  w.sdk.isStreaming = true;
  await nextTick(); // 让两次 offer 的原调度都检查过 SDK 忙碌，后续只能由撤销重新唤醒。
  assert.deepEqual(w.permits, []);
  assert.deepEqual(w.snapshots(other), [[], [[b.client_request_id, true]]]);
  w.sdk.isStreaming = false;
  w.conversation.revoke(owner);
  assert.equal(w.receipt(a).cancelled, true);
  await nextTick();
  assert.deepEqual(w.permits, [other]);
  assert.deepEqual(w.inputs, ['other owner']);
  assert.deepEqual(w.snapshots(other).slice(2), [[[b.client_request_id, true]], [[b.client_request_id, false]], []]);
  assert.equal(w.conversation.canReplace, true);
});

test('未准入时 dispose 丢弃预约和等待队列，不取消回执、不继续调度', async (t) => {
  const w = await worker(t, { persistent: true });
  const [a, b] = await Promise.all([w.send('reserved'), w.send('other owner', other)]);
  assert.deepEqual(w.snapshots().at(-1), [[a.client_request_id, false]]);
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
  assert.deepEqual(w.snapshots(other).slice(-2), [[[b.client_request_id, false]], []]);
  assert.equal(w.conversation.canReplace, true);
});
