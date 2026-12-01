import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { decodeServerFrameV2, parseTimelineEventV2 } from '@pi-deck/protocol/session';
import { identity, withLimit } from '../../relay/test/client.mjs';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

function inner(packet) {
  return packet.type === 'route' && packet.purpose === 'session' ? decodeServerFrameV2(Buffer.from(packet.ct, 'base64')) : null;
}
const digest = (text) => createHash('sha256').update(text).digest('hex');

async function collectHistory(client, request) {
  const events = [];
  const fragments = new Map();
  for (let index = 0; index < 100; index++) {
    const frame = inner(await client.next((packet) => inner(packet)?.in_reply_to === request.id));
    assert.equal(frame.type, 'session_history_chunk');
    assert.equal(frame.chunk_index, index);
    assert.equal(frame.target_channel_id, request.channel_id);
    assert.equal(frame.session_id, request.session_id);
    assert.equal(frame.leaf_id, request.leaf_id);
    events.push(...frame.events);
    for (const fragment of frame.fragments) {
      const pieces = fragments.get(fragment.event_id) ?? [];
      assert.equal(fragment.index, pieces.length);
      pieces.push(Buffer.from(fragment.data_base64, 'base64'));
      if (fragment.final) {
        const event = parseTimelineEventV2(JSON.parse(Buffer.concat(pieces).toString('utf8')));
        assert.equal(event.event_id, fragment.event_id);
        events.push(event);
        fragments.delete(fragment.event_id);
      } else fragments.set(fragment.event_id, pieces);
    }
    if (frame.final_chunk) {
      assert.equal(frame.eos, true);
      assert.equal(fragments.size, 0);
      return events;
    }
  }
  assert.fail('missing final history chunk');
}

test('无 credit 的长历史接收方退场；健康 Owner 可对话，原 Owner 重连可重组原生历史', { timeout: 35_000 }, async (t) => {
  const f = await fixture(t);
  const project = await f.cli('project', 'add', f.project);
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const healthy = await Client.connect(f.server.port, 'owner');
  t.after(() => healthy.close());
  const { generation } = await pair(f, healthy);
  await subscribe(healthy, f.device);
  const start = async () => (await control(healthy, f, generation, 'start_slot', { project_id: project.project_id })).slot;
  const original = await start();
  const hello = (client, slot, channel_id) => session(client, f, slot, sessionFrame(slot, 'session_hello', { channel_id, tool_details: 1 }));
  const ready = await hello(healthy, original, 'seed');
  const seed = sessionFrame(original, 'user_message', { channel_id: 'seed', leaf_id: ready.leaf_id, text: 'native seed', client_request_id: 'seed' });
  assert.equal((await session(healthy, f, original, seed)).status, 'received');
  const committed = inner(await healthy.next((packet) => inner(packet)?.in_reply_to === seed.id));
  assert.equal(committed.status, 'committed');
  await control(healthy, f, generation, 'stop_slot', { slot_id: original.slot_id, runtime_instance_id: original.runtime_instance_id });

  // 终端在旧 Worker 退出后接力写入，不向 Host 注入伪造历史帧。
  const slotPath = f.state().slots.find((entry) => entry.slot_id === original.slot_id).sessionPath;
  const manager = SessionManager.open(slotPath);
  const payload = ['a', 'b', 'c'].map((part) => part.repeat(700 * 1024));
  const nativeIds = payload.map((text) => manager.appendMessage({ role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() }));
  const { slot } = await control(healthy, f, generation, 'resume_slot', { slot_id: original.slot_id, session_id: original.session_id });
  const other = await start();
  const otherReady = await hello(healthy, other, 'healthy-peer');
  const slowIdentity = identity();
  const slow = await Client.connect(f.server.port, 'owner', slowIdentity, (packet) => inner(packet)?.type !== 'session_history_chunk');
  t.after(() => slow.close());
  await pair(f, slow);
  await subscribe(slow, f.device);
  const slowReady = await hello(slow, slot, 'no-credit');
  assert.equal(slowReady.leaf_id, nativeIds.at(-1));
  const first = sessionFrame(slot, 'session_sync', { channel_id: 'no-credit', leaf_id: slowReady.leaf_id, before: null });
  assert.equal(await session(slow, f, slot, first, { awaitResult: false }), 'accepted');
  const beginning = inner(await slow.next((packet) => inner(packet)?.in_reply_to === first.id));
  assert.equal(beginning.type, 'session_history_chunk');
  assert.equal(beginning.chunk_index, 0);
  assert.equal(beginning.final_chunk, false);

  const healthySend = sessionFrame(other, 'user_message', {
    channel_id: 'healthy-peer', leaf_id: otherReady.leaf_id, text: 'independent worker during backpressure', client_request_id: 'parallel',
  });
  const [listed, received] = await Promise.all([
    control(healthy, f, generation, 'list_slots'),
    session(healthy, f, other, healthySend),
    withLimit(slow.closed, 7000),
  ]);
  assert.equal(listed.items.length, 2);
  assert.equal(received.status, 'received');
  assert.equal(inner(await healthy.next((packet) => inner(packet)?.in_reply_to === healthySend.id)).status, 'committed');
  const unfinished = slow.frames.map(inner).filter((frame) => frame?.in_reply_to === first.id && frame.type === 'session_history_chunk');
  assert.ok(unfinished.length > 1);
  assert.ok(unfinished.every((frame) => !frame.final_chunk));
  assert.equal((await f.cli('status')).relay_online, true);

  const recovered = await Client.connect(f.server.port, 'owner', slowIdentity);
  t.after(() => recovered.close());
  await subscribe(recovered, f.device);
  const rehello = await hello(recovered, slot, 'fresh-credit');
  assert.equal(rehello.head_seq, slowReady.head_seq);
  const second = sessionFrame(slot, 'session_sync', { channel_id: 'fresh-credit', leaf_id: rehello.leaf_id, before: null });
  assert.equal(await session(recovered, f, slot, second, { awaitResult: false }), 'accepted');
  const events = await collectHistory(recovered, second);
  events.sort((a, b) => a.event_seq - b.event_seq);
  assert.deepEqual(events.map((event) => event.event_seq), Array.from({ length: rehello.head_seq }, (_, i) => i + 1));
  assert.deepEqual(events.filter((event) => nativeIds.includes(event.event_id)).map((event) => digest(event.blocks[0].text)), payload.map(digest));
  assert.equal(recovered.frames.some((packet) => inner(packet)?.in_reply_to === first.id), false);
});
