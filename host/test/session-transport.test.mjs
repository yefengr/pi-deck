import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { decodeControlEvent, RESOURCE_CHUNK_BYTES } from '@pi-air/protocol/control';
import { FILE_BLOCK_BYTES } from '@pi-air/protocol/outer';
import { decodeServerFrameV2, encodeServerFrameV2, parseTimelineEventV2, PROTOCOL_VERSION_V2 } from '@pi-air/protocol/session';
import { identity, withLimit } from '../../relay/test/client.mjs';
import { Client, control, eventually, fixture, pair, readFileRange, session, sessionFrame, subscribe } from './fixture.mjs';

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

test('二进制正文范围只回发起 socket，同 Owner 的另一连接可独立读取', async (t) => {
  const f = await fixture(t, { modelReply: () => '[报告](report.txt)' });
  const file = Buffer.concat([Buffer.alloc(FILE_BLOCK_BYTES, 'a'), Buffer.from('tail')]);
  writeFileSync(join(f.project, 'report.txt'), file);
  const project = await f.cli('project', 'add', f.project);
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  await subscribe(owner, f.device);
  const { slot } = await control(owner, f, generation, 'start_slot', { project_id: project.project_id });
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const seed = sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, text: 'show report link', client_request_id: 'file-socket' });
  assert.equal((await session(owner, f, slot, seed)).status, 'received');
  const committed = inner(await owner.next(packet => inner(packet)?.in_reply_to === seed.id));
  assert.equal(committed.status, 'committed');
  const end = inner(await owner.next(packet => {
    const frame = inner(packet);
    return frame?.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === committed.group_id;
  }));
  const request = sessionFrame(slot, 'session_sync', { leaf_id: end.leaf_id, before: null });
  assert.equal(await session(owner, f, slot, request, { awaitResult: false }), 'accepted');
  const event = (await collectHistory(owner, request)).find(item => item.kind === 'assistant');
  assert.ok(event);
  const resource = (type, fields) => control(owner, f, generation, 'session_resource', { slot_id: slot.slot_id, session_id: slot.session_id,
    frame: { type, protocol_version: PROTOCOL_VERSION_V2, id: randomUUID(), channel_id: 'healthy', session_id: slot.session_id, ...fields } });
  const { frame: opened } = await resource('file_reference_open', { reference: { event_id: event.event_id, block_index: 0, offset: 0 } });
  assert.equal(opened.type, 'file_opened');
  assert.equal(opened.byte_length, file.length);

  // 同一公钥、同一控制代和逻辑通道，只有 Relay 注入的回程标识能区分两条连接。
  const peer = await Client.connect(f.server.port, 'owner', owner.who);
  t.after(() => peer.close());
  await subscribe(peer, f.device);
  const { transfer_id } = opened;
  const invalid = await readFileRange(owner, f, generation, slot, { transfer_id, length: FILE_BLOCK_BYTES }, { corruptLength: true });
  assert.partialDeepStrictEqual(invalid.header, { type: 'read_error', code: 'invalid_transfer' });
  const [first, last] = await Promise.all([
    readFileRange(owner, f, generation, slot, { transfer_id, length: FILE_BLOCK_BYTES }),
    readFileRange(peer, f, generation, slot, { transfer_id, offset: FILE_BLOCK_BYTES, length: file.length - FILE_BLOCK_BYTES }),
  ]);
  assert.equal(first.header.type, 'data');
  assert.equal(last.header.type, 'data');
  assert.deepEqual(Buffer.concat([first.bytes, last.bytes]), file);
  const { frame: closed } = await resource('file_close', { transfer_id });
  assert.equal(closed.type, 'file_closed');
  await control(peer, f, generation, 'list_slots');
  for (const client of [owner, peer]) assert.equal(client.frames.some(packet => packet.type === 'file_route'), false);
});

test('Daemon 将超过 600 KiB 的原生已保存详情按分片完整送达并校验摘要', { timeout: 35_000 }, async (t) => {
  const f = await fixture(t);
  const project = await f.cli('project', 'add', f.project);
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  await subscribe(owner, f.device);
  const started = (await control(owner, f, generation, 'start_slot', { project_id: project.project_id })).slot;
  const seedReady = await session(owner, f, started, sessionFrame(started, 'session_hello', { channel_id: 'detail-seed', tool_details: 1 }));
  const seed = sessionFrame(started, 'user_message', { channel_id: 'detail-seed', leaf_id: seedReady.leaf_id,
    text: 'seed native session', client_request_id: 'detail-seed' });
  assert.equal((await session(owner, f, started, seed)).status, 'received');
  const committed = inner(await owner.next((packet) => inner(packet)?.in_reply_to === seed.id));
  assert.equal(committed.status, 'committed');
  await owner.next((packet) => {
    const frame = inner(packet);
    return frame?.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === committed.group_id;
  });
  await control(owner, f, generation, 'stop_slot', { slot_id: started.slot_id, runtime_instance_id: started.runtime_instance_id });

  // 终端在 Worker 退出后写入真实原生记录，模拟已保存的完整工具结果。
  const slotPath = f.state().slots.find((entry) => entry.slot_id === started.slot_id).sessionPath;
  const manager = SessionManager.open(slotPath);
  const payload = 'native saved detail\n'.repeat(40_000);
  const timestamp = Date.now();
  manager.appendMessage({ role: 'user', content: [{ type: 'text', text: 'native detail fixture' }], timestamp });
  manager.appendMessage({ role: 'assistant', content: [{ type: 'toolCall', id: 'call_saved_detail', name: 'read',
    arguments: { path: 'synthetic.txt' } }], stopReason: 'toolUse', api: 'openai-completions', provider: 'fixture',
    model: 'synthetic-1', timestamp, usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  manager.appendMessage({ role: 'toolResult', toolCallId: 'call_saved_detail', toolName: 'read',
    content: [{ type: 'text', text: payload }], isError: false, details: {}, timestamp: timestamp + 1 });
  const resumed = await control(owner, f, generation, 'resume_slot', { slot_id: started.slot_id, session_id: started.session_id });
  assert.ok(resumed.slot, JSON.stringify(resumed));
  const { slot } = resumed;
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { channel_id: 'detail', tool_details: 1 }));
  const sync = sessionFrame(slot, 'session_sync', { channel_id: 'detail', leaf_id: ready.leaf_id, before: null });
  assert.equal(await session(owner, f, slot, sync, { awaitResult: false }), 'accepted');
  const events = await collectHistory(owner, sync);
  const tool = events.find((event) => event.kind === 'tool' && event.tool_ref);
  assert.ok(tool);

  const request = sessionFrame(slot, 'tool_details_open', { channel_id: 'detail', leaf_id: ready.leaf_id,
    group_id: tool.group_id, tool_ref: tool.tool_ref });
  assert.partialDeepStrictEqual(await session(owner, f, slot, request), { type: 'protocol_error', code: 'unsupported_type' });
  const response = await control(owner, f, generation, 'session_resource',
    { slot_id: slot.slot_id, session_id: slot.session_id, frame: request }, { channel: request.channel_id });
  assert.deepEqual(response, { slot_id: slot.slot_id, session_id: slot.session_id });
  const nextDetail = packet => {
    if (packet.type !== 'route' || packet.purpose !== 'control' || packet.target.control_runtime_id !== generation) return false;
    try { return decodeControlEvent(packet.ct).frame?.in_reply_to === request.id; } catch { return false; }
  };
  const parts = [];
  let final;
  for (let index = 0; index < 64; index += 1) {
    const event = decodeControlEvent((await owner.next(nextDetail)).ct);
    assert.partialDeepStrictEqual(event, { type: 'session_resource_event', target_channel_id: request.channel_id,
      slot_id: slot.slot_id, session_id: slot.session_id });
    const { frame } = event;
    assert.equal(frame.type, 'tool_details_chunk');
    assert.equal(frame.index, index);
    assert.deepEqual(decodeServerFrameV2(Buffer.from(encodeServerFrameV2(frame))), frame);
    const part = Buffer.from(frame.data_base64, 'base64');
    if (!frame.final) assert.equal(part.length, RESOURCE_CHUNK_BYTES);
    parts.push(part);
    if (frame.final) { final = frame; break; }
  }
  assert.ok(final);
  const bytes = Buffer.concat(parts);
  assert.ok(bytes.length > 600 * 1024);
  assert.equal(final.total_bytes, bytes.length);
  assert.equal(final.sha256, createHash('sha256').update(bytes).digest('hex'));
  const content = JSON.parse(bytes.toString('utf8'));
  assert.equal(content.source, 'session');
  assert.equal(content.limited, false);
  assert.equal(content.result[0].text, payload);
});
