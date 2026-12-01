import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { decodeServerFrameV2 } from '@pi-deck/protocol/session';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

const extension = `export default (pi) => {
  pi.on('input', (event) => {
    if (event.text === 'transform fixture') return { action: 'transform', text: 'transformed fixture' };
    if (event.text === 'consume fixture') return { action: 'handled' };
    return { action: 'continue' };
  });
  pi.registerCommand('fixture-only', { description: 'isolated command', handler: async () => {} });
  pi.on('session_before_compact', (event) => ({ compaction: { summary: 'synthetic compact summary',
    firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } }));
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

test('双 Owner：运行中保留控制、状态和隔离队列，提交事件一起推送', async (t) => {
  const { f, owner, slot } = await world(t);
  const second = await Client.connect(f.server.port, 'owner'); t.after(() => second.close());
  await pair(f, second); await subscribe(second, f.device);
  const a = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const b = await session(second, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1, channel_id: 'second' }));
  const active = sessionFrame(slot, 'user_message', { leaf_id: a.leaf_id, text: 'fixture-hold', client_request_id: randomUUID() });
  assert.equal((await session(owner, f, slot, active)).status, 'received');
  const held = await eventually(() => f.inputs.find((input) => input.release));
  const queued = sessionFrame(slot, 'user_message', { leaf_id: a.leaf_id, text: 'queued fixture', client_request_id: randomUUID() });
  assert.equal((await session(owner, f, slot, queued)).status, 'received');
  const waiting = await waitPush(owner, (frame) => frame.type === 'queued_message_state' && frame.items.some((item) => item.id === queued.client_request_id));
  assert.equal(waiting.items[0].editable, true);
  const forbidden = await session(second, f, slot, sessionFrame(slot, 'queued_message_clear', { channel_id: 'second', leaf_id: b.leaf_id, target_id: queued.client_request_id }));
  assert.equal(forbidden.code, 'invalid_message');
  const status = sessionFrame(slot, 'session_status_subscribe', { channel_id: 'second', leaf_id: b.leaf_id });
  await session(second, f, slot, status, { awaitResult: false });
  const snapshot = await waitPush(second, (frame) => frame.type === 'session_status' && frame.subscription_id === status.id);
  assert.equal(snapshot.target_channel_id, 'second');
  assert.equal((await session(second, f, slot, sessionFrame(slot, 'ping', { leaf_id: b.leaf_id, channel_id: 'second' }))).type, 'pong');
  assert.ok(second.frames.every((packet) => inner(packet)?.type !== 'queued_message_state' || inner(packet).items.length === 0));
  const cancelled = await session(owner, f, slot, sessionFrame(slot, 'queued_message_clear', { leaf_id: a.leaf_id, target_id: queued.client_request_id }));
  assert.equal(cancelled.status, 'cancelled');
  held.release();
  const formal = await waitPush(second, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'assistant');
  assert.ok(formal.event.blocks.some((block) => block.type === 'text' && block.text === 'local fixture'));
  assert.equal((await waitPush(owner, (frame) => frame.type === 'user_message_status' && frame.in_reply_to === active.id)).status, 'committed');
  assert.equal(f.inputs.length, 1);
});

test('真实 SDK publish_file 通过成功 toolResult 确认，并可查询工具详情与下载文件', async (t) => {
  const { f, owner, slot } = await world(t);
  const fileContents = 'only synthetic file payload';
  const actualPath = join(f.project, 'phase3-sample.txt');
  writeFileSync(actualPath, fileContents);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const message = sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, client_request_id: randomUUID(), text: 'fixture-publish' });
  const result = await submit(owner, f, slot, message);
  assert.equal(result.status, 'committed');
  const { events } = await readHistory(owner, f, slot, result.leaf_id);
  const publication = events.find((event) => event.kind === 'custom' && event.payload.custom_type === 'pi-reach:published-file-v1');
  assert.ok(publication);
  assert.equal(publication.payload.data.file_name, 'phase3-sample.txt');
  assert.ok(!JSON.stringify(events).includes(actualPath));
  const tool = events.find((event) => event.kind === 'tool' && event.tool_ref);
  assert.ok(tool);
  const request = sessionFrame(slot, 'tool_details_open', { leaf_id: result.leaf_id, group_id: tool.group_id, tool_ref: tool.tool_ref });
  await session(owner, f, slot, request, { awaitResult: false });
  const details = await waitPush(owner, (frame) => frame.in_reply_to === request.id);
  assert.equal(details.type, 'tool_details_chunk');
  assert.equal(details.final, true);
  const content = JSON.parse(Buffer.from(details.data_base64, 'base64').toString());
  assert.equal(content.source, 'session');
  assert.equal(content.tool, 'publish_file');
  assert.ok(!JSON.stringify(content).includes(actualPath));
  const open = { protocol_version: 2, type: 'file_open', id: randomUUID(), channel_id: 'healthy', session_id: slot.session_id, publication_id: publication.event_id };
  const opened = await session(owner, f, slot, open);
  assert.equal(opened.type, 'file_opened');
  assert.ok(!JSON.stringify(opened).includes(actualPath));
  const read = { protocol_version: 2, type: 'file_read', id: randomUUID(), channel_id: 'healthy', session_id: slot.session_id, transfer_id: opened.transfer_id, offset: 0 };
  const chunk = await session(owner, f, slot, read);
  assert.equal(chunk.type, 'file_chunk');
  assert.equal(Buffer.from(chunk.data_base64, 'base64').toString(), fileContents);
});

test('思考流使用真实 SDK 事件，手动压缩有活动信号和正式原生条目', async (t) => {
  const { f, owner, slot } = await world(t);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const model = await session(owner, f, slot, sessionFrame(slot, 'model_set', { leaf_id: ready.leaf_id, provider: 'fixture', model_id: 'synthetic-thinking' }));
  assert.equal(model.type, 'action_ok');
  const level = await session(owner, f, slot, sessionFrame(slot, 'thinking_set', { leaf_id: ready.leaf_id, level: 'low' }));
  assert.equal(level.thinking_level, 'low');
  let leaf = ready.leaf_id;
  for (let index = 0; index < 3; index++) {
    const request = sessionFrame(slot, 'user_message', { leaf_id: leaf, text: `fixture-reasoning ${'synthetic context '.repeat(100)}`, client_request_id: randomUUID() });
    const response = await submit(owner, f, slot, request);
    assert.equal(response.status, 'committed');
    leaf = response.leaf_id;
  }
  const reasoning = await waitPush(owner, (frame) => frame.type === 'timeline_partial' && frame.kind === 'thinking' && frame.delta?.includes('synthetic reasoning'));
  assert.equal(reasoning.status, 'delta');
  const response = await session(owner, f, slot, sessionFrame(slot, 'session_compact', { leaf_id: leaf }));
  assert.equal(response.type, 'action_ok'); assert.equal(response.phase, 'completed');
  const formal = await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'compaction');
  assert.equal(formal.event.payload.summary, 'synthetic compact summary');
  const activity = await waitPush(owner, (frame) => frame.type === 'compaction_activity' && frame.status === 'completed');
  assert.equal(activity.reason, 'manual');
  const persisted = f.state().slots.find((entry) => entry.slot_id === slot.slot_id).sessionPath;
  assert.equal(SessionManager.open(persisted).getEntry(formal.event.event_id).type, 'compaction');
});

test('新建会话先换持久租约，同槽同 runtime，旧原生文件完整保留', async (t) => {
  const { f, owner, generation, slot } = await world(t);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const oldMessage = await submit(owner, f, slot, sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, text: 'old fixture conversation', client_request_id: randomUUID() }));
  assert.equal(oldMessage.status, 'committed');
  const oldPath = f.state().slots.find((entry) => entry.slot_id === slot.slot_id).sessionPath;
  const original = readFileSync(oldPath, 'utf8');
  const action = await session(owner, f, slot, sessionFrame(slot, 'session_new', { leaf_id: oldMessage.leaf_id }));
  assert.equal(action.type, 'action_ok');
  const replacement = (await f.cli('ps'))[0];
  assert.equal(replacement.slot_id, slot.slot_id);
  assert.equal(replacement.runtime_instance_id, slot.runtime_instance_id);
  assert.equal(replacement.session_id, action.session_id);
  assert.notEqual(replacement.session_id, slot.session_id);
  await waitPush(owner, (frame) => frame.type === 'bye' && frame.reason === 'session_replaced' && frame.session_id === slot.session_id);
  const next = await session(owner, f, replacement, sessionFrame(replacement, 'session_hello', { tool_details: 1 }));
  assert.equal(next.head_seq, 0);
  const nextMessage = await submit(owner, f, replacement, sessionFrame(replacement, 'user_message', { leaf_id: next.leaf_id, text: 'new fixture conversation', client_request_id: randomUUID() }));
  assert.equal(nextMessage.status, 'committed');
  assert.equal(readFileSync(oldPath, 'utf8'), original);
  const listed = await control(owner, f, generation, 'list_slots');
  assert.equal(listed.items[0].session_id, replacement.session_id);
  const history = await readHistory(owner, f, replacement, nextMessage.leaf_id);
  assert.deepEqual(history.events.filter((event) => event.kind === 'user').map((event) => event.blocks[0].text), ['new fixture conversation']);
});

test('异步开始投递的 Owner 被撤销，卡死扩展不能绕过 Worker 有界停机', { timeout: 22_000 }, async (t) => {
  const blocking = `import { writeFileSync } from 'node:fs'; import { join } from 'node:path';
    export default (pi) => { pi.on('before_agent_start', () => {
      writeFileSync(join(process.env.PI_CODING_AGENT_DIR, 'blocking-fixture'), 'running');
      const until = Date.now() + 20_000;
      while (Date.now() < until) {} // 自有临时 Worker，故意阻止它处理 revoke IPC。
    }); };`;
  const { f, owner, slot } = await world(t, blocking);
  const ready = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const request = sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, text: 'blocking fixture', client_request_id: randomUUID() });
  assert.equal((await session(owner, f, slot, request)).status, 'received');
  await eventually(() => { try { return readFileSync(join(f.agentDir, 'blocking-fixture'), 'utf8') === 'running'; } catch { return false; } });
  const entries = await f.cli('owners');
  await f.cli('revoke', entries[0].short_id);
  await eventually(async () => (await f.cli('status')).active_workers === 0, 12_000);
  assert.equal(f.inputs.length, 0);
});
