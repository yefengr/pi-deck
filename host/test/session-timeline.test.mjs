import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import { decodeControlEvent } from '@pi-air/protocol/control';
import { ATTACHMENT_METADATA_TYPE, decodeServerFrameV2, PUBLISHED_FILE_TYPE } from '@pi-air/protocol/session';
import { WorkerConversation } from '../dist/worker/conversation.js';
import { TIMELINE_MARKER_NAME } from '../dist/worker/timeline/marker.js';
import { TimelineRuntime } from '../dist/worker/timeline/runtime.js';
import { Client, control, eventually, fixture, pair, readFileRange, session, sessionFrame, subscribe } from './fixture.mjs';
import { assertQueueResult, smallQueueSnapshot } from './queue-fixture.mjs';

const extension = `import { existsSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
export default (pi) => {
  pi.on('input', (event) => {
    if (event.text === 'transform fixture') return { action: 'transform', text: 'transformed fixture' };
    if (event.text === 'consume fixture') return { action: 'handled' };
    return { action: 'continue' };
  });
  pi.registerCommand('fixture-only', { description: 'isolated command', handler: async () => {} });
  pi.on('agent_end', async (event, ctx) => {
    if (event.messages.some(m => m.role === 'user' && m.content.some?.(b => b.text === 'dialog after commit'))) {
      if (await ctx.ui.confirm('fixture', 'expected cancellation')) throw new Error('dialog must be cancelled');
    }
  });
  pi.registerCommand('fixture-new', { description: 'extension replacement denial', handler: async (_, ctx) => {
    if (!(await ctx.newSession()).cancelled) throw new Error('replacement must be denied');
  } });
  pi.on('session_before_compact', async (event) => {
    const dir = process.env.PI_CODING_AGENT_DIR;
    if (event.reason === 'manual' && existsSync(join(dir, 'hold-compaction'))) {
      writeFileSync(join(dir, 'compaction-entered'), 'entered');
      const until = Date.now() + 10_000;
      while (!event.signal.aborted && !existsSync(join(dir, 'release-compaction')) && Date.now() < until) {
        await new Promise(r => setTimeout(r, 10));
      }
      if (event.signal.aborted) writeFileSync(join(dir, 'compaction-aborted'), 'aborted');
    }
    if (event.reason === 'manual' && existsSync(join(dir, 'cancel-compaction'))) return { cancel: true };
    return { compaction: { summary: 'synthetic compact summary',
      firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
  });
};`;

function inner(packet) {
  return packet.type === 'route' && packet.purpose === 'session' ? decodeServerFrameV2(Buffer.from(packet.ct, 'base64')) : null;
}

async function world(t, workerExtension = extension) {
  const f = await fixture(t, { extension: workerExtension });
  const project = await f.cli('project', 'add', f.project);
  const config = join(f.agentDir, 'settings.json');
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), compaction: { enabled: false, keepRecentTokens: 64 } }));
  await f.host(); await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner'); t.after(() => owner.close());
  const p = await pair(f, owner); await subscribe(owner, f.device);
  const start = await control(owner, f, p.generation, 'start_slot', { project_id: project.project_id });
  return { f, owner, generation: p.generation, slot: start.slot };
}

async function readHistory(owner, f, slot, leafId, fields = {}) {
  const request = sessionFrame(slot, 'session_sync', { leaf_id: leafId, before: null, ...fields });
  const events = [];
  await session(owner, f, slot, request, { awaitResult: false });
  for (let index = 0; index < 20; index++) {
    const result = inner(await owner.next((packet) => inner(packet)?.in_reply_to === request.id));
    assert.equal(result.type, 'session_history_chunk');
    assert.equal(result.chunk_index, index);
    events.push(...result.events);
    if (result.final_chunk) return { events, result };
  }
  assert.fail('missing terminal history response');
}

async function submit(owner, f, slot, request) {
  const first = await session(owner, f, slot, request);
  assert.equal(first.status, 'received');
  return inner(await owner.next((packet) => inner(packet)?.in_reply_to === request.id, 8000));
}

const linearAttachmentMetadata = {
  version: 1, client_request_id: 'history-linear-request', sender_ref: 'fixture-owner', text: 'history fixture',
  attachments: [{ attachment_id: 'history-linear-image', file_name: 'fixture.png', mime_type: 'image/png', byte_length: 1, sha256: 'a'.repeat(64) }],
};

const assistantForMarker = () => ({
  role: 'assistant', content: [{ type: 'text', text: 'fixture reply' }], stopReason: 'stop',
  api: 'fixture', provider: 'fixture', model: 'fixture-model', timestamp: 100,
});

test('marker 后只有透明模型设置时，后续可见事件仍要等原生消息', () => {
  const manager = SessionManager.inMemory(process.cwd());
  const published = [];
  const timeline = new TimelineRuntime(parseSessionEntries, { onPublished: (event) => published.push(event) });
  const assistant = assistantForMarker();
  const started = timeline.onMessageStart(assistant, manager);
  manager.appendModelChange('fixture', 'fixture-model');
  const laterId = timeline.appendDeferredCustom(manager, ATTACHMENT_METADATA_TYPE, linearAttachmentMetadata);
  timeline.onMessageEnd(assistant, manager);
  timeline.onTurnEnd(manager);
  assert.deepEqual(new TimelineRuntime(parseSessionEntries).recover(manager).map(({ event_id }) => event_id), [laterId]);
  assert.deepEqual(published, []);

  manager.appendMessage(assistant);
  timeline.onTurnEnd(manager);
  assert.deepEqual(published.map(({ event_id }) => event_id), [laterId, started.eventId]);
  assert.deepEqual(published, new TimelineRuntime(parseSessionEntries).recover(manager));
});

test('透明模型设置不会绕过真正的 marker 边界', async (t) => {
  const boundaries = [
    ['下一 Air marker', (manager) => manager.appendCustomEntry(TIMELINE_MARKER_NAME,
      { version: 2, kind: 'run_end', group_id: 'other-run', status: 'complete' })],
    ['角色不符的原生消息', (manager) => manager.appendMessage({ role: 'user', content: 'other user', timestamp: 101 })],
    ['其他非透明设置', (manager) => manager.appendThinkingLevelChange('low')],
  ];
  for (const [label, appendBoundary] of boundaries) {
    await t.test(label, () => {
      const manager = SessionManager.inMemory(process.cwd());
      const published = [];
      const timeline = new TimelineRuntime(parseSessionEntries, { onPublished: (event) => published.push(event) });
      const assistant = assistantForMarker();
      const started = timeline.onMessageStart(assistant, manager);
      manager.appendModelChange('fixture', 'fixture-model');
      appendBoundary(manager);
      timeline.onMessageEnd(assistant, manager);
      const laterId = timeline.appendDeferredCustom(manager, ATTACHMENT_METADATA_TYPE, linearAttachmentMetadata);
      timeline.onTurnEnd(manager);
      assert.deepEqual(published.map(({ event_id }) => event_id), [laterId]);

      const nativeId = manager.appendMessage(assistant);
      timeline.onTurnEnd(manager);
      const recovered = new TimelineRuntime(parseSessionEntries).recover(manager);
      assert.equal(recovered.find(({ kind }) => kind === 'assistant')?.event_id, nativeId);
      assert.equal(recovered.some(({ event_id }) => event_id === started.eventId), false);
      assert.deepEqual(published.map(({ event_id }) => event_id), [laterId]);
    });
  }
});

test('Worker 会话集成：空叶 ready 后异步追加附件记录，旧空叶 sync 不 reset', async (t) => {
  const manager = SessionManager.inMemory(process.cwd());
  const slot = { session_id: manager.getSessionId() };
  const conversation = new WorkerConversation({ sessionManager: manager, sessionId: slot.session_id }, parseSessionEntries);
  t.after(() => conversation.dispose());
  const history = [];
  const handle = (frame) => conversation.handle(frame, 'owner', async (outgoing) => { history.push(outgoing); return true; });
  const ready = await handle(sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  assert.equal(ready.type, 'session_ready');
  assert.equal(ready.leaf_id, null);
  assert.equal(ready.head_seq, 0);

  await new Promise((done) => setImmediate(done));
  const entryId = manager.appendCustomEntry(ATTACHMENT_METADATA_TYPE, linearAttachmentMetadata);
  const request = sessionFrame(slot, 'session_sync', { leaf_id: ready.leaf_id, before: null });
  assert.equal(await handle(request), undefined);
  assert.equal(history.length, 1);
  assert.partialDeepStrictEqual(history[0], {
    type: 'session_history_chunk', leaf_id: null, in_reply_to: request.id, final_chunk: true, eos: true,
    events: [{ kind: 'custom', event_id: entryId, event_seq: 1, leaf_id: manager.getLeafId() }],
  });
});

test('仅含第三方 custom 的会话没有时间线事件，异步推进叶后仍能同步空历史', async (t) => {
  const manager = SessionManager.inMemory(process.cwd());
  const startLeaf = manager.appendCustomEntry('provider-manager.selection', { provider: 'fixture' });
  const slot = { session_id: manager.getSessionId() };
  const pushes = [];
  const conversation = new WorkerConversation({ sessionManager: manager, sessionId: slot.session_id }, parseSessionEntries, undefined,
    async (_owner, frame) => { pushes.push(frame); return true; });
  t.after(() => conversation.dispose());
  const history = [];
  const handle = (frame) => conversation.handle(frame, 'owner', async (outgoing) => { history.push(outgoing); return true; });
  const hello = () => handle(sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const ready = await hello();
  assert.partialDeepStrictEqual(ready, { type: 'session_ready', leaf_id: startLeaf, head_seq: 0 });

  await new Promise((done) => setImmediate(done));
  const entryId = manager.appendCustomEntry('pi-reach:timeline-v2', { version: 2, kind: 'run_end', group_id: 'third-party', status: 'complete' });
  assert.equal(manager.getEntry(entryId).parentId, startLeaf);
  conversation.onEvent({ type: 'entry_appended', entry: manager.getEntry(entryId) });
  const request = sessionFrame(slot, 'session_sync', { leaf_id: ready.leaf_id, before: null });
  assert.equal(await handle(request), undefined);
  assert.equal(history.length, 1);
  assert.partialDeepStrictEqual(history[0], {
    type: 'session_history_chunk', leaf_id: startLeaf, in_reply_to: request.id, final_chunk: true, eos: true,
  });
  assert.deepEqual(history[0].events, []);
  assert.deepEqual(history[0].fragments, []);
  assert.partialDeepStrictEqual(await hello(), { type: 'session_ready', leaf_id: entryId, head_seq: 0 });
  assert.deepEqual(conversation.timeline.getPublishedEvents(), []);
  assert.equal(pushes.some(({ type }) => type === 'timeline_event' || type === 'timeline_event_fragment' || type === 'reset'), false);
});

test('真实 Worker：ready 后异步追加附件记录，旧祖先 sync 仍成功且不 reset', async (t) => {
  const deferred = `import { existsSync } from 'node:fs'; import { join } from 'node:path';
    export default (pi) => {
      pi.on('session_start', () => {
        void (async () => {
          const release = join(process.env.PI_CODING_AGENT_DIR, 'append-history-entry');
          const until = Date.now() + 30_000;
          while (!existsSync(release) && Date.now() < until) await new Promise(r => setTimeout(r, 10));
          if (existsSync(release)) {
            pi.appendEntry('provider-manager.selection', { provider: 'fixture' });
            pi.appendEntry(${JSON.stringify(ATTACHMENT_METADATA_TYPE)}, ${JSON.stringify(linearAttachmentMetadata)});
          }
        })();
      });
    };`;
  const { f, owner, slot } = await world(t, deferred);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  assert.equal(ready.type, 'session_ready');
  // 真实 SDK 启动会先写模型/思考配置，因此这里的空历史已有非空祖先叶。
  assert.notEqual(ready.leaf_id, null);
  assert.equal(ready.head_seq, 0);

  writeFileSync(join(f.agentDir, 'append-history-entry'), 'release');
  const appended = await waitPush(owner, (frame) => frame.type === 'timeline_event'
    && frame.event.kind === 'custom' && frame.event.payload.custom_type === ATTACHMENT_METADATA_TYPE);
  assert.notEqual(appended.event.leaf_id, ready.leaf_id);
  assert.equal(appended.event.event_seq, 1);
  assert.equal(owner.frames.map(inner).some((frame) => frame?.type === 'timeline_event'), false);
  const request = sessionFrame(slot, 'session_sync', { leaf_id: ready.leaf_id, before: null });
  assert.equal(await session(owner, f, slot, request, { awaitResult: false }), 'accepted');
  const history = await waitPush(owner, (frame) => frame.type === 'reset' || frame.in_reply_to === request.id);
  assert.equal(history.type, 'session_history_chunk');
  assert.equal(history.leaf_id, ready.leaf_id);
  assert.equal(history.final_chunk, true);
  assert.equal(history.eos, true);
  assert.deepEqual(history.events, [appended.event]);
  assert.equal(f.inputs.length, 0);
});

test('真实 Worker 以已落盘 marker 关联同文和改写；同步、查询与重启保留正式事件', async (t) => {
  const { f, owner, generation, slot } = await world(t);
  const hello = () => sessionFrame(slot, 'session_hello', { tool_details: 1 });
  let ready = await session(owner, f, slot, hello());
  assert.equal(ready.type, 'session_ready'); assert.equal(ready.head_seq, 0);
  const ids = [];
  const requests = [];
  for (const text of ['same fixture', 'same fixture', 'transform fixture']) {
    const requestId = randomUUID(); requests.push(requestId);
    const request = sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, text, client_request_id: requestId });
    const result = await submit(owner, f, slot, request);
    assert.equal(result.type, 'user_message_status'); assert.equal(result.status, 'committed'); ids.push(result.message_id);
    const query = await session(owner, f, slot, sessionFrame(slot, 'user_message_status_request', { leaf_id: result.leaf_id, client_request_id: requestId }));
    assert.equal(query.status, 'committed'); assert.equal(query.message_id, result.message_id);
    const replay = await session(owner, f, slot, { ...request, id: randomUUID(), leaf_id: result.leaf_id });
    assert.equal(replay.message_id, result.message_id);
    ready = await session(owner, f, slot, hello());
  }
  assert.equal(f.inputs.length, 3);
  assert.equal(new Set(ids).size, 3);
  const empty = await submit(owner, f, slot, sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, text: 'consume fixture', client_request_id: randomUUID() }));
  assert.equal(empty.status, 'unknown_delivery');
  const command = await submit(owner, f, slot, sessionFrame(slot, 'user_message', { leaf_id: empty.leaf_id, text: '/fixture-only', client_request_id: randomUUID() }));
  assert.notEqual(command.status, 'committed');
  ready = await session(owner, f, slot, hello());
  const history = await readHistory(owner, f, slot, ready.leaf_id);
  assert.equal(history.events.length, ready.head_seq);
  assert.deepEqual(history.events.filter((e) => e.kind === 'user').map((e) => e.event_id), ids);
  assert.deepEqual(history.events.filter((e) => e.kind === 'user').map((e) => e.blocks[0].text), ['same fixture', 'same fixture', 'transformed fixture']);
  assert.equal(history.events.filter((e) => e.kind === 'run_end').length, 3);
  const stored = f.state().slots.find((entry) => entry.slot_id === slot.slot_id);
  const manager = SessionManager.open(stored.sessionPath);
  assert.ok(ids.every((id) => manager.getEntry(id)?.type === 'custom'));
  await control(owner, f, generation, 'stop_slot', { slot_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id });
  const { slot: resumed } = await control(owner, f, generation, 'resume_slot', { slot_id: slot.slot_id, session_id: slot.session_id });
  const resumedReady = await session(owner, f, resumed, sessionFrame(resumed, 'session_hello', { tool_details: 1 }));
  const restored = await readHistory(owner, f, resumed, resumedReady.leaf_id);
  assert.deepEqual(restored.events, history.events);
  const recoveredReceipt = await session(owner, f, resumed, sessionFrame(resumed, 'user_message_status_request', {
    leaf_id: resumedReady.leaf_id, client_request_id: requests[0],
  }));
  assert.equal(recoveredReceipt.status, 'committed');
  assert.equal(recoveredReceipt.message_id, ids[0]);
  assert.equal(f.inputs.length, 3);
});

async function waitPush(owner, match) {
  return inner(await owner.next((packet) => { const frame = inner(packet); return frame && match(frame); }, 8000));
}

// run_end 先于 this.run 收尾与 liveOutput.flush 到达；只重试 startCompaction 在任何副作用前的精确忙碌拒绝，
// 其余响应（含未知错误）原样返回给调用方断言，避免重发状态不明的操作。
const COMPACTION_BUSY = '当前会话正忙，无法压缩';

async function startCompaction(owner, f, slot, fields = {}, options = {}) {
  return eventually(async () => {
    const request = sessionFrame(slot, 'session_compact', fields);
    const response = await session(owner, f, slot, request, options);
    if (response?.type === 'action_error' && response.action === 'session_compact' && response.error === COMPACTION_BUSY) return undefined;
    return { request, response };
  });
}

test('双 Owner 同文同请求 ID 仍是独立队列项，跨端撤回只结算原投递', async (t) => {
  const { f, owner, slot } = await world(t);
  const second = await Client.connect(f.server.port, 'owner'); t.after(() => second.close());
  await pair(f, second); await subscribe(second, f.device);
  const a = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const b = await session(second, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1, channel_id: 'second' }));
  const fromB = (type, fields) => sessionFrame(slot, type, { channel_id: 'second', leaf_id: b.leaf_id, ...fields });
  const active = sessionFrame(slot, 'user_message', { leaf_id: a.leaf_id, text: 'fixture-hold', client_request_id: randomUUID() });
  assert.equal((await session(owner, f, slot, active)).status, 'received');
  const held = await eventually(() => f.inputs[0]?.release && f.inputs[0]);
  try {
    const sharedInput = { text: 'same queued fixture', client_request_id: randomUUID() };
    const fromFirst = sessionFrame(slot, 'user_message', { leaf_id: a.leaf_id, ...sharedInput });
    const fromSecond = fromB('user_message', sharedInput);
    assert.equal((await session(owner, f, slot, fromFirst)).status, 'received');
    assert.equal((await session(second, f, slot, fromSecond)).status, 'received');
    const snapshot = (peer, match) => smallQueueSnapshot((predicate) => waitPush(peer, predicate), slot, match);
    const aQueue = await snapshot(owner, ({ items }) => items.length === 2);
    const bQueue = await snapshot(second, ({ items }) => items.length === 2);
    assert.deepEqual(aQueue.items.map(({ id }) => id), bQueue.items.map(({ id }) => id));
    const [first, last] = bQueue.items;
    assert.notEqual(first.id, last.id);
    assert.notEqual(first.id, sharedInput.client_request_id);
    assert.notEqual(last.id, sharedInput.client_request_id);
    assert.deepEqual(bQueue.items.map(({ sender_ref, editable, text }) => [sender_ref, editable, text]),
      [[a.self_sender_ref, true, sharedInput.text], [b.self_sender_ref, true, sharedInput.text]]);
    assert.deepEqual(aQueue.items.map(({ client_request_id }) => client_request_id), [sharedInput.client_request_id, undefined]);
    assert.deepEqual(bQueue.items.map(({ client_request_id }) => client_request_id), [undefined, sharedInput.client_request_id]);
    assert.equal(Object.hasOwn(bQueue.items[0], 'client_request_id'), false);
    assert.equal(Object.hasOwn(aQueue.items[1], 'client_request_id'), false);

    const status = fromB('session_status_subscribe');
    await session(second, f, slot, status, { awaitResult: false });
    const subscribed = await waitPush(second, (frame) => frame.type === 'session_status' && frame.subscription_id === status.id);
    assert.equal(subscribed.target_channel_id, 'second');
    const clear = fromB('queued_message_clear', { target_id: first.id });
    assertQueueResult(await session(second, f, slot, clear), clear, 'cancelled');
    const repeated = fromB('queued_message_clear', { target_id: first.id });
    assertQueueResult(await session(second, f, slot, repeated), repeated, 'not_applied');
    const receipt = (peer, message) => waitPush(peer, (frame) => frame.type === 'user_message_status' && frame.in_reply_to === message.id);
    assert.partialDeepStrictEqual(await receipt(owner, fromFirst), { status: 'cancelled', target_channel_id: 'healthy' });
    for (const [peer, previous] of [[owner, aQueue], [second, bQueue]]) {
      const updated = await snapshot(peer, ({ snapshot_id, items }) => Number(snapshot_id) > Number(previous.snapshot_id)
        && items.length === 1 && items[0].id === last.id);
      assert.equal(updated.items[0].sender_ref, b.self_sender_ref);
    }
    held.release();
    const formal = await waitPush(second, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'assistant');
    assert.ok(formal.event.blocks.some((block) => block.type === 'text' && block.text === 'local fixture'));
    assert.equal((await receipt(owner, active)).status, 'committed');
    const remaining = await receipt(second, fromSecond);
    assert.partialDeepStrictEqual(remaining, { status: 'committed', target_channel_id: 'second', client_request_id: sharedInput.client_request_id });
    const user = await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.event_id === remaining.message_id);
    assert.equal(user.event.sender_ref, b.self_sender_ref);
    assert.equal((await session(second, f, slot, fromB('ping'))).type, 'pong');
    assert.equal(owner.frames.map(inner).some((frame) => [clear.id, repeated.id, fromSecond.id].includes(frame?.in_reply_to)), false);
    assert.equal(second.frames.map(inner).some((frame) => [active.id, fromFirst.id].includes(frame?.in_reply_to)), false);
    await eventually(() => f.inputs[1]?.outputClosed);
    assert.equal(f.inputs.length, 2);
    assert.match(f.inputs[1].text, /same queued fixture/);
  } finally { held.release(); }
});

test('真实 Worker 在模型完成前确认落盘，快照不展示直发预约及出队后的预检', async (t) => {
  const gate = `import { existsSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
    export default (pi) => { pi.on('input', async (event) => {
      if (event.text !== 'queued fixture-hold') return;
      const dir = process.env.PI_CODING_AGENT_DIR;
      writeFileSync(join(dir, 'queued-entered'), 'entered');
      const until = Date.now() + 10_000;
      while (!existsSync(join(dir, 'release-queued')) && Date.now() < until) await new Promise(r => setTimeout(r, 10));
    }); };`;
  const { f, owner, slot } = await world(t, gate);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const request = (text) => sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, text, client_request_id: randomUUID() });
  const active = request('fixture-hold');
  const queued = request('queued fixture-hold');
  const releaseQueued = () => writeFileSync(join(f.agentDir, 'release-queued'), 'release');
  const receipt = (message) => waitPush(owner, (frame) => frame.type === 'user_message_status' && frame.in_reply_to === message.id);
  const query = (message) => session(owner, f, slot, sessionFrame(slot, 'user_message_status_request', {
    leaf_id: ready.leaf_id, client_request_id: message.client_request_id,
  }));
  const snapshot = (match) => smallQueueSnapshot((predicate) => waitPush(owner, predicate), slot, match);
  await snapshot(({ items }) => !items.length); // 握手快照
  assert.equal((await session(owner, f, slot, active)).status, 'received');
  const firstModel = await eventually(() => f.inputs[0]?.release && f.inputs[0]);
  try {
    const first = await receipt(active);
    assert.equal(first.status, 'committed');
    assert.equal(firstModel.outputClosed, false);
    const queried = await query(active);
    assert.equal(owner.frames.map(inner).some((frame) => frame?.type === 'queued_message_state' && frame.items.length), false);
    assert.equal(queried.status, 'committed');
    assert.equal(queried.message_id, first.message_id);
    assert.equal(queried.group_id, first.group_id);
    const busy = await session(owner, f, slot, sessionFrame(slot, 'session_compact', { leaf_id: ready.leaf_id }));
    assert.equal(busy.type, 'action_error');
    assert.equal(busy.action, 'session_compact');

    assert.equal((await session(owner, f, slot, queued)).status, 'received');
    const waiting = await snapshot(({ items }) => items.some((item) => item.client_request_id === queued.client_request_id));
    const [item] = waiting.items;
    assert.partialDeepStrictEqual(item, { editable: true, client_request_id: queued.client_request_id });
    firstModel.release();
    await eventually(() => existsSync(join(f.agentDir, 'queued-entered')));
    await snapshot(({ snapshot_id, items }) => Number(snapshot_id) > Number(waiting.snapshot_id) && !items.length);
    const clear = sessionFrame(slot, 'queued_message_clear', { leaf_id: ready.leaf_id, target_id: item.id });
    assertQueueResult(await session(owner, f, slot, clear), clear, 'not_applied');
    assert.equal(owner.frames.map(inner).some((frame) => frame?.type === 'queued_message_state' && frame.items.length), false);
    assert.equal(f.inputs.length, 1, 'queued input has not reached the model yet');
    assert.equal(owner.frames.map(inner).some((frame) => frame?.type === 'user_message_status' && frame.in_reply_to === queued.id), false);

    releaseQueued();
    const secondModel = await eventually(() => f.inputs[1]?.release && f.inputs[1]);
    try {
      const second = await receipt(queued);
      assert.equal(second.status, 'committed');
      assert.equal(secondModel.outputClosed, false);
      assert.equal((await query(queued)).message_id, second.message_id);
      secondModel.release();
      await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === second.group_id);
      await session(owner, f, slot, sessionFrame(slot, 'ping', { leaf_id: ready.leaf_id }));
      assert.equal(owner.frames.map(inner).some((frame) => frame?.type === 'user_message_status' && [active.id, queued.id].includes(frame.in_reply_to)), false);
    } finally { secondModel.release(); }
  } finally {
    firstModel.release();
    releaseQueued();
  }
});

test('真实 SDK publish_file 通过成功 toolResult 确认，由 Daemon 提供详情与下载', async (t) => {
  const { f, owner, generation, slot } = await world(t);
  const resource = frame => control(owner, f, generation, 'session_resource',
    { slot_id: slot.slot_id, session_id: slot.session_id, frame }, { channel: frame.channel_id });
  const fileContents = 'only synthetic file payload';
  const actualPath = join(f.project, 'phase3-sample.txt');
  writeFileSync(actualPath, fileContents);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const message = sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, client_request_id: randomUUID(), text: 'fixture-publish' });
  const result = await submit(owner, f, slot, message);
  assert.equal(result.status, 'committed');
  const end = await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === result.group_id);
  const { events } = await readHistory(owner, f, slot, end.leaf_id);
  const publication = events.find((event) => event.kind === 'custom' && event.payload.custom_type === PUBLISHED_FILE_TYPE);
  assert.ok(publication);
  assert.equal(publication.payload.data.file_name, 'phase3-sample.txt');
  assert.ok(!JSON.stringify(events).includes(actualPath));
  const tool = events.find((event) => event.kind === 'tool' && event.tool_ref);
  assert.ok(tool);
  const request = sessionFrame(slot, 'tool_details_open', { leaf_id: end.leaf_id, group_id: tool.group_id, tool_ref: tool.tool_ref });
  assert.partialDeepStrictEqual(await session(owner, f, slot, request), { type: 'protocol_error', code: 'unsupported_type' });
  const close = sessionFrame(slot, 'tool_details_close', { leaf_id: end.leaf_id, subscription_id: request.id });
  assert.partialDeepStrictEqual(await session(owner, f, slot, close), { type: 'protocol_error', code: 'unsupported_type' });
  assert.deepEqual(await resource(request), { slot_id: slot.slot_id, session_id: slot.session_id });
  const packet = await owner.next(value => {
    if (value.type !== 'route' || value.purpose !== 'control') return false;
    try { return decodeControlEvent(value.ct).frame?.in_reply_to === request.id; } catch { return false; }
  });
  const event = decodeControlEvent(packet.ct);
  assert.partialDeepStrictEqual(event, { type: 'session_resource_event', target_channel_id: request.channel_id,
    slot_id: slot.slot_id, session_id: slot.session_id });
  const { frame: details } = event;
  assert.equal(details.type, 'tool_details_chunk');
  assert.equal(details.final, true);
  const content = JSON.parse(Buffer.from(details.data_base64, 'base64').toString());
  assert.equal(content.source, 'session');
  assert.equal(content.tool, 'publish_file');
  assert.ok(!JSON.stringify(content).includes(actualPath));
  const open = { protocol_version: 3, type: 'file_open', id: randomUUID(), channel_id: 'healthy', session_id: slot.session_id, publication_id: publication.event_id };
  assert.partialDeepStrictEqual(await session(owner, f, slot, open), { type: 'protocol_error', code: 'unsupported_type' });
  const { frame: opened } = await resource(open);
  assert.equal(opened.type, 'file_opened');
  assert.ok(!JSON.stringify(opened).includes(actualPath));
  const { transfer_id, file_version, resume_anchor } = opened;
  const length = Buffer.byteLength(fileContents);
  assert.ok(file_version && resume_anchor);
  const file = type => resource({ protocol_version: open.protocol_version, channel_id: open.channel_id,
    session_id: open.session_id, id: randomUUID(), type, transfer_id });
  const { frame: digest } = await file('file_digest');
  assert.partialDeepStrictEqual(digest, { type: 'file_digest_result', transfer_id, file_version, byte_length: length,
    sha256: createHash('sha256').update(fileContents).digest('hex') });
  const { header, bytes } = await readFileRange(owner, f, generation, slot, { transfer_id, length });
  assert.equal(header.type, 'data');
  assert.equal(Buffer.from(bytes).toString(), fileContents);
  const { frame: closed } = await file('file_close');
  assert.partialDeepStrictEqual(closed, { type: 'file_closed', transfer_id });
  assert.equal(readFileSync(actualPath, 'utf8'), fileContents);
});

test('真实 Worker 直接返回模型档位；另一 Owner 切换后拒绝写入旧模型的档位', async (t) => {
  const { f, owner, slot } = await world(t);
  const second = await Client.connect(f.server.port, 'owner');
  t.after(() => second.close());
  await pair(f, second);
  await subscribe(second, f.device);
  const channel_id = 'model-thinking-levels';
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1, channel_id }));
  const otherChannel = 'other-thinking-levels';
  const otherReady = await session(second, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1, channel_id: otherChannel }));
  assert.equal(ready.type, 'session_ready');
  assert.equal(otherReady.type, 'session_ready');
  const scoped = (type, fields = {}) => sessionFrame(slot, type, { leaf_id: ready.leaf_id, channel_id, ...fields });
  const send = (frame) => session(owner, f, slot, frame, { trafficClass: 'normal' });
  const list = () => send(scoped('list_models'));
  const ping = scoped('ping');
  assert.deepEqual(await send(ping), { protocol_version: 3, type: 'pong', in_reply_to: ping.id, target_channel_id: channel_id });

  const initial = await list();
  assert.equal(initial.type, 'models_list');
  assert.equal(initial.truncated, false);
  assert.equal(initial.current.id, 'synthetic-1');
  assert.equal(initial.thinking_level, 'off');
  assert.deepEqual(initial.available_thinking_levels, ['off']);
  const target = { provider: 'fixture', model_id: 'synthetic-thinking' };
  const supported = ['off', 'minimal', 'low', 'medium', 'high'];
  assert.deepEqual(initial.models.find(({ id }) => id === target.model_id)?.available_thinking_levels, supported);
  assert.deepEqual(initial.models.find(({ id }) => id === initial.current.id)?.available_thinking_levels, ['off']);

  const reasoning = await session(second, f, slot, sessionFrame(slot, 'model_set', {
    channel_id: otherChannel, leaf_id: otherReady.leaf_id, ...target,
  }), { trafficClass: 'normal' });
  assert.equal(reasoning.type, 'action_ok');
  assert.equal(reasoning.action, 'model_set');
  assert.equal(reasoning.model.id, target.model_id);
  assert.deepEqual(reasoning.available_thinking_levels, supported);
  assert.equal(reasoning.thinking_level, 'off');
  for (const stale of [{ ...target, model_id: initial.current.id }, { ...target, provider: 'wrong-provider' }]) {
    const request = scoped('thinking_set', { ...stale, level: 'high' });
    assert.partialDeepStrictEqual(await send(request), { type: 'protocol_error', code: 'invalid_message',
      target_channel_id: channel_id, in_reply_to: request.id });
  }
  const active = await list();
  assert.deepEqual(active.current, reasoning.model);
  assert.equal(active.thinking_level, 'off');
  assert.deepEqual(active.available_thinking_levels, supported);

  const request = scoped('thinking_set', { ...target, level: 'xhigh' });
  assert.deepEqual(await send(request), { protocol_version: 3, type: 'action_ok', action: 'thinking_set', thinking_level: 'high',
    target_channel_id: channel_id, in_reply_to: request.id });
  assert.equal((await list()).thinking_level, 'high');

  const minimal = { channel_id: 'minimal-model-thinking-levels' };
  assert.equal((await send(sessionFrame(slot, 'session_hello', minimal))).type, 'session_ready');
  const minimalPing = sessionFrame(slot, 'ping', minimal);
  assert.deepEqual(await send(minimalPing), { protocol_version: 3, type: 'pong',
    in_reply_to: minimalPing.id, target_channel_id: minimalPing.channel_id });
  for (const [type, fields] of [['list_models', {}], ['thinking_set', { ...target, level: 'low' }]]) {
    assert.partialDeepStrictEqual(await send(sessionFrame(slot, type, { ...minimal, ...fields })),
      { type: 'protocol_error', code: 'unsupported_type' });
  }
  const switched = await send(sessionFrame(slot, 'model_set', { ...minimal, ...target, model_id: initial.current.id }));
  assert.equal(switched.action, 'model_set');
  assert.equal(switched.model.id, initial.current.id);
  assert.equal(switched.thinking_level, 'off');
  assert.ok(!Object.hasOwn(switched, 'available_thinking_levels'));
});

test('切换模型刷新状态订阅；手动压缩不会堵住 ping 和历史同步', async (t) => {
  const { f, owner, slot } = await world(t);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const status = sessionFrame(slot, 'session_status_subscribe', { leaf_id: ready.leaf_id });
  await session(owner, f, slot, status, { awaitResult: false });
  const initial = await waitPush(owner, (frame) => frame.type === 'session_status' && frame.subscription_id === status.id);
  assert.equal(initial.status.context.window, 8192);
  const model = await session(owner, f, slot, sessionFrame(slot, 'model_set', { leaf_id: ready.leaf_id, provider: 'fixture', model_id: 'synthetic-thinking' }));
  assert.equal(model.type, 'action_ok');
  const updated = await waitPush(owner, (frame) => frame.type === 'session_status' && frame.subscription_id === status.id);
  assert.equal(updated.status.context.window, 16384);
  assert.equal(updated.status.context.auto_compact, false);
  const level = await session(owner, f, slot, sessionFrame(slot, 'thinking_set', {
    leaf_id: ready.leaf_id, provider: 'fixture', model_id: 'synthetic-thinking', level: 'low',
  }));
  assert.equal(level.thinking_level, 'low');
  let leaf = ready.leaf_id;
  for (let index = 0; index < 3; index++) {
    const request = sessionFrame(slot, 'user_message', { leaf_id: leaf, text: `fixture-reasoning ${'synthetic context '.repeat(100)}`, client_request_id: randomUUID() });
    const response = await submit(owner, f, slot, request);
    assert.equal(response.status, 'committed');
    const end = await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === response.group_id);
    leaf = end.leaf_id;
  }
  const reasoning = await waitPush(owner, (frame) => frame.type === 'timeline_partial' && frame.kind === 'thinking' && frame.delta?.includes('synthetic reasoning'));
  assert.equal(reasoning.status, 'delta');
  writeFileSync(join(f.agentDir, 'hold-compaction'), 'hold');
  let compact;
  try {
    const started = await startCompaction(owner, f, slot, { leaf_id: leaf });
    compact = started.request;
    assert.equal(started.response.type, 'action_ok'); assert.equal(started.response.phase, 'accepted');
    await eventually(() => existsSync(join(f.agentDir, 'compaction-entered')));
    await waitPush(owner, (frame) => frame.type === 'compaction_activity' && frame.reason === 'manual' && frame.status === 'running');
    assert.equal((await session(owner, f, slot, sessionFrame(slot, 'ping', { leaf_id: leaf }))).type, 'pong');
    assert.ok((await readHistory(owner, f, slot, leaf)).events.some((event) => event.kind === 'assistant'));
    assert.equal((await session(owner, f, slot, sessionFrame(slot, 'session_compact', { leaf_id: leaf }))).type, 'action_error');
    assert.equal(owner.frames.map(inner).some((frame) => frame?.type === 'compaction_activity' && frame.status === 'completed'), false);
  } finally { writeFileSync(join(f.agentDir, 'release-compaction'), 'release'); }
  const terminal = await waitPush(owner, (frame) => frame.in_reply_to === compact.id);
  assert.deepEqual(terminal, { protocol_version: 3, type: 'action_ok', action: 'session_compact', phase: 'completed',
    in_reply_to: compact.id, target_channel_id: compact.channel_id });
  const frames = owner.frames.map(inner);
  const formal = frames.find((frame) => frame?.type === 'timeline_event' && frame.event.kind === 'compaction');
  assert.equal(formal?.event.payload.summary, 'synthetic compact summary', '正式条目须先于请求终态到达');
  const activity = frames.find((frame) => frame?.type === 'compaction_activity' && frame.status === 'completed');
  assert.equal(activity?.reason, 'manual', '广播终态须先于请求终态到达');
  const persisted = f.state().slots.find((entry) => entry.slot_id === slot.slot_id).sessionPath;
  assert.equal(SessionManager.open(persisted).getEntry(formal.event.event_id).type, 'compaction');
});

test('真实 SDK 手动压缩将修剪后的自定义指令发送给摘要模型', async (t) => {
  const { f, owner, slot } = await world(t, null);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  let leaf = ready.leaf_id;
  for (const text of ['first synthetic turn', 'second synthetic turn']) {
    const receipt = await submit(owner, f, slot, sessionFrame(slot, 'user_message', {
      leaf_id: leaf, text: `${text} ${'isolated transcript history '.repeat(60)}`, client_request_id: randomUUID(),
    }));
    assert.equal(receipt.status, 'committed');
    const end = await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === receipt.group_id);
    leaf = end.leaf_id;
  }
  const focus = 'Retain the synthetic focus.\n\tInclude only the next task.';
  const { request, response } = await startCompaction(owner, f, slot, { leaf_id: leaf, instructions: ` \t${focus}\n ` });
  assert.equal(response.phase, 'accepted');
  const terminal = await waitPush(owner, (frame) => frame.in_reply_to === request.id);
  assert.deepEqual(terminal, { protocol_version: 3, type: 'action_ok', action: 'session_compact', phase: 'completed',
    in_reply_to: request.id, target_channel_id: request.channel_id });
  const summaries = f.inputs.slice(2);
  assert.ok(summaries.length > 0);
  for (const summary of summaries) {
    const content = JSON.parse(summary.text);
    const text = typeof content === 'string' ? content : content.map((part) => part.text).join('');
    assert.ok(text.endsWith(`Additional focus: ${focus}`));
  }
  const formal = await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'compaction');
  assert.match(formal.event.payload.summary, /local fixture/);
});

test('空会话手动压缩先受理，再向原请求返回失败终态', async (t) => {
  const { f, owner, slot } = await world(t);
  const hello = sessionFrame(slot, 'session_hello', { tool_details: 1, channel_id: 'compact-empty' });
  const ready = await session(owner, f, slot, hello);
  const compact = sessionFrame(slot, 'session_compact', { leaf_id: ready.leaf_id, channel_id: hello.channel_id });
  assert.equal((await session(owner, f, slot, compact, { trafficClass: 'normal' })).phase, 'accepted');
  const terminal = await waitPush(owner, (frame) => frame.in_reply_to === compact.id);
  assert.deepEqual(terminal, { protocol_version: 3, type: 'action_error', action: 'session_compact', error: '压缩未完成',
    in_reply_to: compact.id, target_channel_id: compact.channel_id });
  assert.ok(owner.frames.map(inner).some((frame) => frame?.type === 'compaction_activity' && frame.reason === 'manual' && frame.status === 'failed'));
  assert.equal((await session(owner, f, slot, sessionFrame(slot, 'session_reload', { leaf_id: ready.leaf_id, channel_id: hello.channel_id }))).phase, 'accepted');
});

test('扩展取消手动压缩时只向发起方返回关联的取消终态', async (t) => {
  const { f, owner, slot } = await world(t);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const observer = await Client.connect(f.server.port, 'owner'); t.after(() => observer.close());
  await pair(f, observer); await subscribe(observer, f.device);
  await session(observer, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1, channel_id: 'observer' }));
  let leaf = ready.leaf_id;
  for (const text of ['prior context ', 'another prior context ']) {
    const request = sessionFrame(slot, 'user_message', { leaf_id: leaf, text: text.repeat(100), client_request_id: randomUUID() });
    const committed = await submit(owner, f, slot, request);
    assert.equal(committed.status, 'committed');
    leaf = (await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === committed.group_id)).leaf_id;
  }
  writeFileSync(join(f.agentDir, 'cancel-compaction'), 'cancel');
  const { request: compact, response } = await startCompaction(owner, f, slot, { leaf_id: leaf }, { trafficClass: 'normal' });
  assert.equal(response.phase, 'accepted');
  const terminal = await waitPush(owner, (frame) => frame.in_reply_to === compact.id);
  assert.deepEqual(terminal, { protocol_version: 3, type: 'action_ok', action: 'session_compact', phase: 'cancelled',
    in_reply_to: compact.id, target_channel_id: compact.channel_id });
  const activity = (frame) => frame.type === 'compaction_activity' && frame.reason === 'manual' && frame.status === 'cancelled';
  assert.ok(owner.frames.map(inner).some((frame) => frame && activity(frame)));
  await waitPush(observer, activity);
  const ping = sessionFrame(slot, 'ping', { channel_id: 'observer', leaf_id: leaf });
  assert.equal((await session(observer, f, slot, ping)).type, 'pong');
  assert.ok(!observer.frames.map(inner).some((frame) => frame?.in_reply_to === compact.id));
});

test('手动压缩未获回合许可时不调用 SDK，并返回关联取消终态', async (t) => {
  const manager = SessionManager.inMemory(process.cwd());
  const slot = { session_id: manager.getSessionId() };
  const pushed = [];
  let sdkCalled = false;
  const conversation = new WorkerConversation({ sessionManager: manager, sessionId: slot.session_id, compact: async () => { sdkCalled = true; } },
    parseSessionEntries, undefined, async (owner, frame) => { pushed.push({ owner, frame }); return true; }, undefined, async () => false);
  t.after(() => conversation.dispose());
  const handle = (frame) => conversation.handle(frame, 'owner', async () => true);
  const ready = await handle(sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const compact = sessionFrame(slot, 'session_compact', { leaf_id: ready.leaf_id });
  assert.equal((await handle(compact)).phase, 'accepted');
  const terminal = await eventually(() => pushed.find(({ frame }) => frame.in_reply_to === compact.id));
  assert.equal(sdkCalled, false);
  assert.equal(terminal.owner, 'owner');
  assert.deepEqual(terminal.frame, { protocol_version: 3, type: 'action_ok', action: 'session_compact', phase: 'cancelled',
    in_reply_to: compact.id, target_channel_id: compact.channel_id });
  assert.ok(pushed.some(({ frame }) => frame.type === 'compaction_activity' && frame.status === 'cancelled'));
});

test('撤销压缩发起方会中止原生压缩，另一 Owner 仍可操作', async (t) => {
  const { f, owner, slot } = await world(t);
  const [{ short_id: shortId }] = await f.cli('owners');
  const second = await Client.connect(f.server.port, 'owner'); t.after(() => second.close());
  await pair(f, second); await subscribe(second, f.device);
  const a = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const b = await session(second, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1, channel_id: 'second' }));
  for (const text of ['prior context', 'another prior context']) {
    const request = sessionFrame(slot, 'user_message', { leaf_id: a.leaf_id, text: text.repeat(100), client_request_id: randomUUID() });
    const saved = await submit(owner, f, slot, request);
    await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === saved.group_id);
  }
  writeFileSync(join(f.agentDir, 'hold-compaction'), 'hold');
  try {
    assert.equal((await startCompaction(owner, f, slot, { leaf_id: a.leaf_id })).response.phase, 'accepted');
    await eventually(() => existsSync(join(f.agentDir, 'compaction-entered')));
    await f.cli('revoke', shortId);
    await eventually(() => existsSync(join(f.agentDir, 'compaction-aborted')));
    await waitPush(second, (frame) => frame.type === 'compaction_activity' && frame.status === 'cancelled' && frame.reason === 'manual');
    assert.equal((await session(second, f, slot, sessionFrame(slot, 'ping', { channel_id: 'second', leaf_id: b.leaf_id }))).type, 'pong');
    const path = f.state().slots.find((entry) => entry.slot_id === slot.slot_id).sessionPath;
    assert.equal(SessionManager.open(path).getBranch().some((entry) => entry.type === 'compaction'), false);
  } finally { writeFileSync(join(f.agentDir, 'release-compaction'), 'release'); }
});

test('过期的 Worker channel 明确拒绝旧请求，重新握手可恢复', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const manager = SessionManager.inMemory(process.cwd());
  const slot = { session_id: manager.getSessionId() };
  const conversation = new WorkerConversation({ sessionManager: manager, sessionId: slot.session_id }, parseSessionEntries);
  t.after(() => conversation.dispose());
  const hello = sessionFrame(slot, 'session_hello', { tool_details: 1 });
  const handle = (frame) => conversation.handle(frame, 'owner', async () => true);
  const ready = await handle(hello);
  const ping = { ...sessionFrame(slot, 'ping', { leaf_id: ready.leaf_id }), id: 'ping' };
  assert.equal((await handle(ping)).type, 'pong');
  t.mock.timers.tick(30 * 60_000 + 1);
  assert.equal((await handle(ping)).code, 'invalid_channel');
  assert.equal((await handle(hello)).type, 'session_ready');
  assert.equal((await handle(ping)).type, 'pong');
});

test('Relay 丢失推送路由后，仍有效的 Worker channel 可用下一条请求恢复推送', async (t) => {
  const { f, owner, slot } = await world(t);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  await f.server.close();
  const relay = await f.start(f.server.port);
  await eventually(async () => (await f.cli('status')).relay_online);
  const restored = await Client.connect(relay.port, 'owner', owner.who); t.after(() => restored.close());
  assert.equal((await subscribe(restored, f.device)).online, true);
  assert.equal((await session(restored, f, slot, sessionFrame(slot, 'ping', { leaf_id: ready.leaf_id }))).type, 'pong');
  const status = sessionFrame(slot, 'session_status_subscribe', { leaf_id: ready.leaf_id });
  await session(restored, f, slot, status, { awaitResult: false });
  const pushed = await waitPush(restored, (frame) => frame.type === 'session_status' && frame.subscription_id === status.id);
  assert.equal(pushed.target_channel_id, status.channel_id);
});

test('已落盘的消息随后遇到扩展弹窗，保留提交回执并另发提示', async (t) => {
  const { f, owner, slot } = await world(t);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const request = sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, text: 'dialog after commit', client_request_id: randomUUID() });
  const saved = await submit(owner, f, slot, request);
  assert.equal(saved.status, 'committed');
  const notice = await waitPush(owner, (frame) => frame.type === 'protocol_error' && frame.message === 'extension_ui_unsupported');
  assert.equal(notice.target_channel_id, request.channel_id);
  assert.equal(notice.in_reply_to, undefined);
  const again = await session(owner, f, slot, sessionFrame(slot, 'user_message_status_request', {
    leaf_id: ready.leaf_id, client_request_id: request.client_request_id,
  }));
  assert.equal(again.message_id, saved.message_id);
  assert.equal(again.status, 'committed');
});

test('扩展 newSession 仍拒绝原地替换，独立 start_slot 保留旧租约、回执与原生文件', async (t) => {
  const { f, owner, generation, slot } = await world(t);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const oldMessage = await submit(owner, f, slot, sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, text: 'old fixture conversation', client_request_id: randomUUID() }));
  assert.equal(oldMessage.status, 'committed');
  const end = await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === oldMessage.group_id);
  const oldPath = f.state().slots.find((entry) => entry.slot_id === slot.slot_id).sessionPath;
  const original = readFileSync(oldPath, 'utf8');
  const denied = sessionFrame(slot, 'user_message', { leaf_id: end.leaf_id, text: '/fixture-new', client_request_id: randomUUID() });
  assert.equal((await session(owner, f, slot, denied)).status, 'received');
  const notice = await waitPush(owner, (frame) => frame.type === 'protocol_error' && frame.message === 'extension_ui_unsupported');
  assert.equal(notice.in_reply_to, denied.id);
  assert.equal(notice.target_channel_id, denied.channel_id);
  const unchanged = (await f.cli('ps')).find((item) => item.slot_id === slot.slot_id);
  assert.equal(unchanged.session_id, slot.session_id);
  assert.equal(unchanged.runtime_instance_id, slot.runtime_instance_id);
  assert.equal(f.state().slots.find((entry) => entry.slot_id === slot.slot_id).sessionPath, oldPath);
  assert.equal(readFileSync(oldPath, 'utf8'), original);
  const { slot: replacement } = await control(owner, f, generation, 'start_slot', { project_id: slot.project_id });
  assert.notEqual(replacement.slot_id, slot.slot_id);
  assert.notEqual(replacement.runtime_instance_id, slot.runtime_instance_id);
  assert.notEqual(replacement.session_id, slot.session_id);
  assert.equal(owner.frames.map(inner).some((frame) => frame?.type === 'bye' && frame.session_id === slot.session_id), false);
  const priorReceipt = await session(owner, f, slot, sessionFrame(slot, 'user_message_status_request', {
    leaf_id: end.leaf_id, client_request_id: oldMessage.client_request_id,
  }));
  assert.equal(priorReceipt.message_id, oldMessage.message_id);
  const next = await session(owner, f, replacement, sessionFrame(replacement, 'session_hello', { tool_details: 1 }));
  assert.equal(next.head_seq, 0);
  const nextMessage = await submit(owner, f, replacement, sessionFrame(replacement, 'user_message', { leaf_id: next.leaf_id, text: 'new fixture conversation', client_request_id: randomUUID() }));
  assert.equal(nextMessage.status, 'committed');
  assert.equal(readFileSync(oldPath, 'utf8'), original);
  const listed = await control(owner, f, generation, 'list_slots');
  assert.equal(listed.items.find((item) => item.slot_id === replacement.slot_id).session_id, replacement.session_id);
  assert.equal(listed.items.find((item) => item.slot_id === slot.slot_id).session_id, slot.session_id);
  const nextEnd = await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === nextMessage.group_id);
  const history = await readHistory(owner, f, replacement, nextEnd.leaf_id);
  assert.deepEqual(history.events.filter((event) => event.kind === 'user').map((event) => event.blocks[0].text), ['new fixture conversation']);
});

test('已接收的投递在 SDK 预检中撤权，跨过旧强杀期限仍执行且不给旧端回执', { timeout: 22_000 }, async (t) => {
  const gate = `import { existsSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    export default (pi) => { pi.on('before_agent_start', async () => {
      const dir = process.env.PI_CODING_AGENT_DIR;
      writeFileSync(join(dir, 'start-entered'), 'entered');
      const until = Date.now() + 10_000;
      while (!existsSync(join(dir, 'release-start')) && Date.now() < until) await delay(20);
    }); };`;
  const { f, owner, slot } = await world(t, gate);
  const [{ short_id }] = await f.cli('owners');
  const observer = await Client.connect(f.server.port, 'owner'); t.after(() => observer.close());
  await pair(f, observer); await subscribe(observer, f.device);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const observed = await session(observer, f, slot, sessionFrame(slot, 'session_hello', { channel_id: 'observer', tool_details: 1 }));
  const request = sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, text: 'accepted before revoke', client_request_id: randomUUID() });
  const release = () => writeFileSync(join(f.agentDir, 'release-start'), 'release');
  try {
    assert.equal((await session(owner, f, slot, request)).status, 'received');
    await eventually(() => existsSync(join(f.agentDir, 'start-entered')));
    await f.cli('revoke', short_id);
    const ping = sessionFrame(slot, 'ping', { leaf_id: ready.leaf_id });
    await eventually(async () => await session(owner, f, slot, ping, { awaitResult: false }) === 'denied');
    await delay(2_200); // 旧 Supervisor 在撤权两秒后强停仍有原端任务的 Worker。
    assert.equal((await session(observer, f, slot, sessionFrame(slot, 'ping', { channel_id: 'observer', leaf_id: observed.leaf_id }))).type, 'pong');
    assert.equal(f.inputs.length, 0);
    release();
    const user = await waitPush(observer, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'user');
    assert.equal(user.event.sender_ref, ready.self_sender_ref);
    assert.deepEqual(user.event.blocks, [{ type: 'text', text: request.text }]);
    await waitPush(observer, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === user.event.group_id);
    assert.equal(f.inputs.length, 1);
    assert.match(f.inputs[0].text, /accepted before revoke/);
    for (const peer of [owner, observer]) assert.equal(peer.frames.map(inner).some((frame) => frame?.in_reply_to === request.id), false);
  } finally { release(); }
});
