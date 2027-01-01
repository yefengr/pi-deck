import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { decodeServerFrameV2, PROTOCOL_VERSION as protocolVersion } from '@pi-air/protocol/session';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

const retryMarker = 'fixture-retry-twice';
const baseDelayMs = 2_000;

function inner(packet) {
  return packet.type === 'route' && packet.purpose === 'session' ? decodeServerFrameV2(Buffer.from(packet.ct, 'base64')) : null;
}

async function pushed(client, match) {
  return inner(await client.next((packet) => { const frame = inner(packet); return frame && match(frame); }, 8_000));
}

async function start(t, extension) {
  const f = await fixture(t, { extension });
  const path = join(f.agentDir, 'settings.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')),
    compaction: { enabled: false }, retry: { enabled: true, maxRetries: 2, baseDelayMs, maxAgentDelayMs: 2_500, provider: { maxRetries: 0 } } }));
  const project = await f.cli('project', 'add', f.project);
  const host = await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  await subscribe(owner, f.device);
  const { slot } = await control(owner, f, generation, 'start_slot', { project_id: project.project_id });
  return { owner, f, slot, host };
}

function hello(client, f, slot, channel_id, fields = { tool_details: 1 }) {
  return session(client, f, slot, sessionFrame(slot, 'session_hello', { channel_id, ...fields }));
}

async function watch(client, f, slot, scope) {
  const req = sessionFrame(slot, 'retry_subscribe', scope);
  assert.equal(await session(client, f, slot, req, { awaitResult: false }), 'accepted');
  const state = await pushed(client, (frame) => frame.type === 'retry_state' && frame.subscription_id === req.id);
  assert.equal(state.target_channel_id, scope.channel_id);
  assert.equal(state.session_id, slot.session_id);
  assert.equal(state.in_reply_to, undefined);
  assert.equal(state.leaf_id, undefined);
  return state;
}

function activity(client, subscription, status, attempt) {
  return pushed(client, (frame) => frame.type === 'retry_state' && frame.subscription_id === subscription.subscription_id &&
    frame.target_channel_id === subscription.target_channel_id && frame.status === status &&
    (attempt === undefined || frame.attempt === attempt));
}

async function message(client, f, slot, scope, text) {
  const req = sessionFrame(slot, 'user_message', { ...scope, client_request_id: randomUUID(), text });
  assert.equal((await session(client, f, slot, req)).status, 'received');
  return req;
}

function committed(client, req) {
  return pushed(client, (frame) => frame.type === 'user_message_status' && frame.in_reply_to === req.id && frame.status === 'committed');
}

async function cancel(client, f, slot, scope, subscription, retry_id, result) {
  const request = sessionFrame(slot, 'retry_cancel', { ...scope, subscription_id: subscription.subscription_id, retry_id });
  assert.deepEqual(await session(client, f, slot, request), { protocol_version: protocolVersion, type: 'retry_cancel_result',
    target_channel_id: scope.channel_id, session_id: slot.session_id, subscription_id: subscription.subscription_id,
    in_reply_to: request.id, retry_id, result });
}

function runEnd(client, groupId) {
  return pushed(client, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === groupId);
}

function slotUpdate(frame, f, slot) {
  return frame.type === 'endpoint_upserted' && frame.device_id === f.device && frame.endpoint.endpoint_id === slot.slot_id &&
    frame.endpoint.runtime_instance_id === slot.runtime_instance_id;
}

async function workingUpdate(client, f, slot) {
  return (await client.next((frame) => slotUpdate(frame, f, slot))).endpoint.metadata.working;
}

function slotState(f, slot) {
  return f.state().slots.find((record) => record.slot_id === slot.slot_id)?.state;
}

async function history(client, f, slot, channelId) {
  const ready = await hello(client, f, slot, channelId);
  const req = sessionFrame(slot, 'session_sync', { channel_id: channelId, leaf_id: ready.leaf_id, before: null });
  assert.equal(await session(client, f, slot, req, { awaitResult: false }), 'accepted');
  const result = await pushed(client, (frame) => frame.type === 'session_history_chunk' && frame.in_reply_to === req.id);
  assert.equal(result.final_chunk, true);
  return result.events;
}

test('重试等待期间重启 Host：只打开历史，新运行代没有等待项也不再请求模型', async (t) => {
  const { owner, f, slot, host } = await start(t);
  const channel_id = 'retry-restart';
  const scope = { channel_id, leaf_id: (await hello(owner, f, slot, channel_id)).leaf_id };
  const idle = await watch(owner, f, slot, scope);
  const request = await message(owner, f, slot, scope, retryMarker);
  await committed(owner, request);
  await activity(owner, idle, 'waiting', 1);
  assert.deepEqual(await host.stop(), [0, null]);
  assert.equal(f.inputs.length, 1);
  await f.host();
  const next = await eventually(() => f.state().slots.find(item => item.slot_id === slot.slot_id && item.state === 'ready'), 15_000);
  assert.notEqual(next.runtime_instance_id, slot.runtime_instance_id);
  assert.equal(next.session_id, slot.session_id);
  // 本地 ready 先于 Relay 发布。与浏览器一样，只在发现新端点后握手。
  const matches = ep => ep.endpoint_id === slot.slot_id && ep.runtime_instance_id === next.runtime_instance_id;
  await owner.next(frame => frame.device_id === f.device && (
    (frame.type === 'device_state' && frame.online && frame.endpoints.some(matches)) ||
    (frame.type === 'endpoint_upserted' && matches(frame.endpoint))
  ));
  const ready = await hello(owner, f, next, channel_id);
  assert.equal((await watch(owner, f, next, { channel_id, leaf_id: ready.leaf_id })).status, 'idle');
  assert.equal(f.inputs.length, 1);
});

test('真实 SDK 重试订阅隔离、重连和过期 ID；只取消等待，保留后续排队消息', async (t) => {
  const { owner, f, slot } = await start(t);
  const observer = await Client.connect(f.server.port, 'owner');
  t.after(() => observer.close());
  await pair(f, observer);
  await subscribe(observer, f.device);
  const a = { channel_id: 'owner', leaf_id: (await hello(owner, f, slot, 'owner')).leaf_id };
  const b = { channel_id: 'observer', leaf_id: (await hello(observer, f, slot, 'observer')).leaf_id };
  await hello(owner, f, slot, 'old', {});
  await hello(owner, f, slot, 'unsubscribed');
  const aIdle = await watch(owner, f, slot, a);
  const bIdle = await watch(observer, f, slot, b);
  assert.deepEqual(aIdle, { protocol_version: protocolVersion, type: 'retry_state', status: 'idle', revision: 0,
    subscription_id: aIdle.subscription_id, session_id: slot.session_id, target_channel_id: a.channel_id });
  assert.equal(bIdle.status, 'idle');

  const prompt = await message(owner, f, slot, a, retryMarker);
  const firstReceipt = await committed(owner, prompt);
  const first = await activity(owner, aIdle, 'waiting', 1);
  const peer = await activity(observer, bIdle, 'waiting', 1);
  assert.equal(first.max_attempts, 2);
  assert.equal(first.can_cancel, true);
  assert.ok(first.revision > aIdle.revision && first.remaining_ms > 0 && first.remaining_ms <= baseDelayMs);
  assert.equal(peer.retry_id, first.retry_id);
  assert.equal(peer.can_cancel, true);
  assert.equal(peer.revision, first.revision);
  await cancel(observer, f, slot, b, aIdle, peer.retry_id, 'forbidden');

  owner.close();
  const resumed = await Client.connect(f.server.port, 'owner', owner.who);
  t.after(() => resumed.close());
  const reconnect = { channel_id: a.channel_id, leaf_id: (await hello(resumed, f, slot, a.channel_id)).leaf_id };
  const current = await watch(resumed, f, slot, reconnect);
  assert.equal(current.status, 'waiting');
  assert.notEqual(current.subscription_id, aIdle.subscription_id);
  assert.equal(current.retry_id, first.retry_id);
  assert.equal(current.revision, first.revision);
  assert.ok(current.remaining_ms > 0 && current.remaining_ms <= first.remaining_ms);
  await cancel(resumed, f, slot, reconnect, aIdle, first.retry_id, 'forbidden');
  const queued = await message(resumed, f, slot, reconnect, 'after retry cancellation');

  const firstClear = await activity(resumed, current, 'idle');
  const second = await activity(resumed, current, 'waiting', 2);
  assert.notEqual(second.retry_id, first.retry_id);
  assert.ok(second.revision > firstClear.revision && firstClear.revision > current.revision);
  await cancel(resumed, f, slot, reconnect, current, first.retry_id, 'not_waiting');
  await cancel(observer, f, slot, b, bIdle, second.retry_id, 'accepted');
  const cleared = await activity(resumed, current, 'idle');
  assert.ok(cleared.revision > second.revision);
  await cancel(resumed, f, slot, reconnect, current, second.retry_id, 'not_waiting');
  assert.equal((await runEnd(resumed, firstReceipt.group_id)).event.status, 'interrupted');
  const next = await committed(resumed, queued);
  assert.equal((await runEnd(resumed, next.group_id)).event.status, 'complete');
  assert.deepEqual(f.inputs.map(({ text }) => JSON.parse(text).map((block) => block.text)),
    [[retryMarker], [retryMarker], [queued.text]]);

  const events = await history(resumed, f, slot, reconnect.channel_id);
  assert.deepEqual(events.filter((event) => event.kind === 'user').map((event) => event.event_id), [firstReceipt.message_id, next.message_id]);
  assert.deepEqual(events.filter((event) => event.kind === 'run_end').map((event) => [event.group_id, event.status]),
    [[firstReceipt.group_id, 'interrupted'], [next.group_id, 'complete']]);
  for (const client of [owner, resumed]) assert.ok(client.frames.map(inner).every((frame) => frame?.type !== 'retry_state'));
});

test('未排队时取消重试等待：SDK 只发 agent_settled 收尾，发现恢复空闲后可切模型并继续', async (t) => {
  const { owner, f, slot } = await start(t, `import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
export default (pi) => {
  const file = join(process.env.PI_CODING_AGENT_DIR, 'retry-sdk-events');
  for (const type of ['agent_end', 'agent_settled']) {
    pi.on(type, () => { appendFileSync(file, type + '\\n'); });
  }
};`);
  assert.equal(await workingUpdate(owner, f, slot), false);
  const channel_id = 'owner';
  const scope = { channel_id, leaf_id: (await hello(owner, f, slot, channel_id)).leaf_id };
  const idle = await watch(owner, f, slot, scope);
  const request = await message(owner, f, slot, scope, retryMarker);
  const receipt = await committed(owner, request);
  const waiting = await activity(owner, idle, 'waiting', 1);
  assert.equal(await workingUpdate(owner, f, slot), true);
  assert.equal(slotState(f, slot), 'running');
  await cancel(owner, f, slot, scope, idle, waiting.retry_id, 'accepted');
  const end = await runEnd(owner, receipt.group_id);
  assert.equal(end.event.status, 'interrupted');
  assert.deepEqual(readFileSync(join(f.agentDir, 'retry-sdk-events'), 'utf8').trim().split('\n'), ['agent_end', 'agent_settled']);
  assert.equal(f.inputs.length, 1);
  assert.equal(await workingUpdate(owner, f, slot), false);
  assert.equal(slotState(f, slot), 'ready');

  const nextScope = { channel_id, leaf_id: (await hello(owner, f, slot, channel_id)).leaf_id };
  const model = await session(owner, f, slot, sessionFrame(slot, 'model_set', { ...nextScope, provider: 'fixture', model_id: 'synthetic-2' }));
  assert.equal(model.model.id, 'synthetic-2');
  const next = await message(owner, f, slot, nextScope, 'after retry cancellation');
  const nextReceipt = await committed(owner, next);
  assert.equal((await runEnd(owner, nextReceipt.group_id)).event.status, 'complete');
  assert.equal(await workingUpdate(owner, f, slot), true);
  assert.equal(await workingUpdate(owner, f, slot), false);
  assert.equal(slotState(f, slot), 'ready');
  assert.equal(f.inputs.length, 2);
});

for (const stop of [false, true]) {
  test(`真实 SDK 重试已发出后${stop ? '仍可用普通停止' : '继续到最终成功'}，期间保持运行且同组只落一个 run_end`, async (t) => {
    const { owner, f, slot } = await start(t);
    assert.equal(await workingUpdate(owner, f, slot), false);
    const scope = { channel_id: 'owner', leaf_id: (await hello(owner, f, slot, 'owner')).leaf_id };
    const idle = await watch(owner, f, slot, scope);
    const req = await message(owner, f, slot, scope, `${retryMarker} fixture-hold`);
    const receipt = await committed(owner, req);
    await activity(owner, idle, 'waiting', 1);
    assert.equal(await workingUpdate(owner, f, slot), true);
    assert.equal(slotState(f, slot), 'running');
    await activity(owner, idle, 'idle');
    const second = await activity(owner, idle, 'waiting', 2);
    assert.equal(slotState(f, slot), 'running');
    await activity(owner, idle, 'idle');
    const held = await eventually(() => f.inputs.find((input) => input.release));
    await cancel(owner, f, slot, scope, idle, second.retry_id, 'not_waiting');
    assert.equal(slotState(f, slot), 'running');
    assert.ok(owner.frames.every((frame) => !slotUpdate(frame, f, slot)));
    if (stop) {
      const ended = await session(owner, f, slot, sessionFrame(slot, 'cancel', { ...scope, group_id: receipt.group_id }));
      assert.equal(ended.type, 'cancelled');
      await eventually(() => held.outputClosed);
    } else held.release();
    const end = await runEnd(owner, receipt.group_id);
    assert.equal(end.event.status, stop ? 'interrupted' : 'complete');
    assert.equal(await workingUpdate(owner, f, slot), false);
    assert.equal(slotState(f, slot), 'ready');
    const events = await history(owner, f, slot, scope.channel_id);
    assert.deepEqual(events.filter((event) => event.kind === 'user').map((event) => event.event_id), [receipt.message_id]);
    assert.deepEqual(events.filter((event) => event.kind === 'run_end'), [end.event]);
    assert.ok(events.every((event) => event.group_id === receipt.group_id));
  });
}
