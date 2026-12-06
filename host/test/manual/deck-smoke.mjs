import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { decodeServerFrameV2 } from '@pi-deck/protocol/session';
import { Client, control, eventually, pair, session, sessionFrame, subscribe } from '../fixture.mjs';

export async function pairAndTalk(f, port, { beforeStart } = {}) {
  await eventually(async () => (await f.cli('status')).relay_online, 15_000);
  const project = await f.cli('project', 'add', f.project);
  const owner = await Client.connect(port, 'owner');
  try {
    const { generation } = await pair(f, owner);
    const state = await subscribe(owner, f.device);
    assert.equal(state.online, true);
    assert.equal(state.control_runtime_id, generation);
    assert.equal(state.endpoints.length, 0);
    const request = (type) => control(owner, f, generation, type, { project_id: project.project_id });
    await beforeStart?.(request);
    const { slot } = await request('start_slot');
    assert.ok(slot?.runtime_instance_id, 'real SDK Worker must start');
    await talkOnSlot(owner, f, slot);
    assert.equal(f.inputs.length, 1);
    return { who: owner.who, generation, slot };
  } finally { await owner.close(); }
}

export async function talkOnSlot(owner, f, slot) {
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  assert.equal(ready.type, 'session_ready');
  const requestId = randomUUID();
  const request = sessionFrame(slot, 'user_message', {
    leaf_id: ready.leaf_id, text: 'deck-isolated-smoke-turn', client_request_id: requestId,
  });
  assert.equal((await session(owner, f, slot, request)).status, 'received');
  const committed = await nextSession(owner, (frame) => frame.type === 'user_message_status' &&
    frame.client_request_id === requestId && frame.status !== 'received');
  assert.equal(committed.status, 'committed');
  const reply = await nextSession(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'assistant');
  assert.ok(JSON.stringify(reply.event).includes('local fixture'), 'assistant must return the loopback model response');
  await nextSession(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end');
}

async function nextSession(owner, match) {
  const payload = (packet) => decodeServerFrameV2(Buffer.from(packet.ct, 'base64'));
  return payload(await owner.next((packet) => packet.type === 'route' && packet.purpose === 'session' && match(payload(packet)), 12_000));
}
