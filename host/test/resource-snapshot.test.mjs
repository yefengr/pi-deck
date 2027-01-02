import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { decodeServerFrameV2, encodeClientFrameV2, MAX_TOOL_PREVIEW_BYTES } from '@pi-air/protocol/session';
import { executeControl } from '../dist/daemon/control.js';
import { Store } from '../dist/daemon/store.js';
import { Supervisor } from '../dist/daemon/supervisor.js';
import { parseWorkerMessage, resourceSnapshotRequestSchema, SESSION_TASKS } from '../dist/daemon/supervisor-ipc.js';
import { SupervisorResources } from '../dist/daemon/supervisor-resources.js';
import { WORKER_IDLE_MS } from '../dist/daemon/worker-idle.js';
import { eventually, fixture, sessionFrame } from './fixture.mjs';

const tool = { groupId: 'group', ref: { call_entry_id: 'call-entry', tool_call_id: 'call-id' } };
const preview = { tool_ref: tool.ref, tool: 'read', source: 'preview', status: 'running', args: {}, limited: true };
const unavailable = { code: 'unavailable', terminal: false };
const ownerId = Buffer.alloc(32, 41).toString('base64');

function response({ id, sessionId }, snapshot) {
  return { type: 'resource_snapshot_result', id, sessionId, snapshot };
}

test('资源快照 IPC 严格拒绝未知字段、正式详情、不符生命周期与超预算预览', () => {
  const request = { type: 'resource_snapshot', id: randomUUID(), sessionId: randomUUID(), tool };
  assert.deepEqual(resourceSnapshotRequestSchema.parse(request), request);
  assert.equal(resourceSnapshotRequestSchema.safeParse({ ...request, sessionId: 'invalid' }).success, false);
  assert.equal(resourceSnapshotRequestSchema.safeParse({ ...request, tool: { ...tool, path: '/not-allowed' } }).success, false);
  assert.equal(resourceSnapshotRequestSchema.safeParse({ ...request, tool: { ...tool, ref: { ...tool.ref, fake: true } } }).success, false);
  const snapshot = { leafId: 'native-leaf', detail: { content: preview } };
  const reply = response(request, snapshot);
  assert.deepEqual(parseWorkerMessage(reply), reply);
  for (const content of [
    { ...preview, source: 'session', status: 'complete', limited: false, result: 'saved' },
    { ...preview, limited: false }, { ...preview, status: 'complete' },
    { ...preview, args: 'x'.repeat(MAX_TOOL_PREVIEW_BYTES) },
  ]) assert.equal(parseWorkerMessage(response(request, { ...snapshot, detail: { content } })), null);
  assert.equal(parseWorkerMessage(response(request, { ...snapshot, detail: { ...unavailable, terminal: true } })), null);
  assert.equal(parseWorkerMessage(response(request, { ...snapshot, files: [] })), null);
  assert.equal(parseWorkerMessage(response(request, { leafId: 1 })), null);
  const change = { type: 'resource_branch_changed', sessionId: request.sessionId };
  assert.deepEqual(parseWorkerMessage(change), change);
  assert.equal(parseWorkerMessage({ ...change, sessionId: 'invalid' }), null);
  assert.equal(parseWorkerMessage({ ...change, slotId: randomUUID() }), null);
});

function child() {
  const sent = [];
  return { sent, connected: true, send(message, callback) { sent.push({ message, callback }); } };
}

test('请求限额由在途、子进程、会话和调用绑定；失效、发送错误与退出后及时回收', async () => {
  const resources = new SupervisorResources(SESSION_TASKS + 1);
  const first = child();
  const second = child();
  const sessionId = randomUUID();
  let current = true;
  const read = (worker = first, detail) => resources.read(worker, sessionId, detail, () => current);
  const inFlight = Array.from({ length: SESSION_TASKS }, () => read());
  assert.throws(() => read(), { code: 'capacity' });
  const detail = read(second, tool);
  assert.throws(() => read(child()), { code: 'capacity' });

  const { message } = first.sent[0];
  resources.receive(second, response(message, { leafId: 'wrong-child' }));
  resources.receive(first, response(message, { leafId: 'native-leaf' }));
  assert.deepEqual(await inFlight[0], { leafId: 'native-leaf' });
  const query = second.sent[0].message;
  resources.receive(second, response(query, { leafId: null, detail: { content: { ...preview, tool_ref: { ...tool.ref, tool_call_id: 'different' } } } }));
  await assert.rejects(detail, { code: 'stale' });

  const switched = read(second);
  resources.receive(second, response({ ...second.sent.at(-1).message, sessionId: randomUUID() }, { leafId: null }));
  await assert.rejects(switched, { code: 'stale' });
  const stale = read(second);
  current = false;
  resources.receive(second, response(second.sent.at(-1).message, { leafId: null }));
  await assert.rejects(stale, { code: 'stale' });
  assert.throws(() => read(second), { code: 'stale' });

  resources.clear(first);
  await Promise.all(inFlight.slice(1).map(item => assert.rejects(item, { code: 'stale' })));
  current = true;
  const failed = read(first);
  first.sent.at(-1).callback(new Error('send error'));
  await assert.rejects(failed, { code: 'stale' });
  const fresh = read(first);
  resources.receive(first, response(message, { leafId: 'late' }));
  resources.receive(first, response(first.sent.at(-1).message, { leafId: null }));
  assert.deepEqual(await fresh, { leafId: null });
});

const extension = `import { existsSync } from 'node:fs'; import { join } from 'node:path';
import { Type } from ${JSON.stringify(import.meta.resolve('typebox'))};
export default pi => pi.registerTool({ name: 'held_preview', label: 'Held preview', description: 'Isolated preview fixture',
  parameters: Type.Object({ label: Type.String() }),
  async execute(_id, args, signal, update) {
    const frame = text => ({ content: [{ type: 'text', text }], details: {} });
    update?.(frame('preview: ' + args.label));
    const until = Date.now() + 15_000;
    while (!signal?.aborted && !existsSync(join(process.env.PI_CODING_AGENT_DIR, 'release-preview')) && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const suffix = existsSync(join(process.env.PI_CODING_AGENT_DIR, 'large-preview-result')) ? 'x'.repeat(90_000) : '';
    return frame('saved: ' + args.label + suffix);
  }
});`;

async function openRuntime(t) {
  const f = await fixture(t, { relay: false, extension, modelToolCall: (_body, count) =>
    count === 1 ? { name: 'held_preview', args: { label: 'synthetic' } } : undefined });
  const { project_id } = await f.cli('project', 'add', f.project);
  const store = Store.open(f.root);
  const deadlines = new Map();
  const frames = [];
  let now = 0;
  store.update(state => { state.aclRevision++; state.owners.push({ publicKey: ownerId, permissions: {} }); });
  const supervisor = new Supervisor(store, { agentDir: f.agentDir, env: { ...f.world, PI_AIR_DATA_ROOT: f.root }, onEndpoint() {},
    idleClock: { now: () => now, after(ms, fire) { deadlines.set(fire, now + ms); return () => deadlines.delete(fire); } },
    onSessionPush: async (_slot, _runtime, _owner, ct) => { frames.push(decodeServerFrameV2(Buffer.from(ct, 'base64'))); return true; },
  });
  const close = async () => { await supervisor.shutdown(); store.close(); };
  const advance = ms => {
    now += ms;
    for (const [fire, due] of deadlines) if (due <= now) { deadlines.delete(fire); fire(); }
  };
  try {
    await supervisor.settled;
    const { slot } = await supervisor.start(ownerId, { type: 'start_slot', project_id, request_id: randomUUID() });
    const { slot_id, runtime_instance_id, session_id } = slot;
    const state = () => store.state.slots.find(item => item.slot_id === slot_id);
    const snapshot = tool => supervisor.resourceSnapshot(slot_id, runtime_instance_id, session_id, tool);
    const send = async (type, fields) => {
      const ct = Buffer.from(encodeClientFrameV2(sessionFrame(slot, type, fields))).toString('base64');
      const result = await supervisor.session(slot_id, runtime_instance_id, { ct, ownerId, trafficClass: 'normal', heartbeat: type === 'ping' });
      return decodeServerFrameV2(Buffer.from(result, 'base64'));
    };
    const ctx = { store, supervisor, agentDir: f.agentDir, unavailableProjects: new Set(), accepting: () => true };
    return { f, ctx, supervisor, slot, state, deadlines, frames, snapshot, send, advance, close };
  } catch (error) { await close(); throw error; }
}

test('真实运行代只提供原生叶和当前工具预览，完成后不返正式详情，读取不推迟安全回收', { timeout: 30_000 }, async t => {
  const w = await openRuntime(t);
  const release = () => writeFileSync(join(w.f.agentDir, 'release-preview'), '');
  const connection = new AbortController();
  try {
    const { slot_id, runtime_instance_id, session_id } = w.slot;
    await assert.rejects(w.supervisor.resourceSnapshot(slot_id, randomUUID(), session_id), { code: 'stale' });
    await assert.rejects(w.supervisor.resourceSnapshot(slot_id, runtime_instance_id, randomUUID()), { code: 'stale' });
    const ready = await w.send('session_hello', { tool_details: 1 });
    assert.deepEqual(await w.snapshot(), { leafId: ready.leaf_id });
    assert.equal((await w.send('user_message', { leaf_id: ready.leaf_id, text: 'snapshot fixture', client_request_id: randomUUID() })).status, 'received');
    const partial = await eventually(() => w.frames.find(frame => frame.type === 'timeline_partial' && frame.kind === 'tool' && frame.status === 'delta'));
    const target = { groupId: partial.group_id, ref: partial.tool_ref };
    const queried = await w.snapshot(target);
    const tail = JSON.parse(readFileSync(w.state().sessionPath, 'utf8').trim().split('\n').at(-1)).id;
    assert.equal(queried.leafId, tail);
    assert.partialDeepStrictEqual(queried.detail?.content, { tool_ref: partial.tool_ref, tool: 'held_preview', source: 'preview',
      limited: true, args: { label: 'synthetic' }, result: [{ type: 'text', text: 'preview: synthetic' }] });
    assert.deepEqual((await w.snapshot({ ...target, groupId: 'different' })).detail, unavailable);

    const open = sessionFrame(w.slot, 'tool_details_open', { leaf_id: partial.leaf_id, group_id: target.groupId, tool_ref: target.ref });
    const details = [];
    const next = index => eventually(() => details[index]).then(frame => {
      assert.partialDeepStrictEqual(frame, { type: 'tool_details_chunk', in_reply_to: open.id, target_channel_id: open.channel_id, final: true });
      return JSON.parse(Buffer.from(frame.data_base64, 'base64').toString());
    });
    const result = await executeControl(w.ctx, ownerId, { type: 'session_resource', control_version: 3, request_id: randomUUID(),
      slot_id, session_id, channel_id: open.channel_id, frame: open }, connection.signal, async event => {
      assert.partialDeepStrictEqual(event, { type: 'session_resource_event', slot_id, session_id, target_channel_id: open.channel_id });
      details.push(event.frame);
      return true;
    });
    assert.partialDeepStrictEqual(result, { status: 'ok', result: { slot_id, session_id } });
    assert.deepEqual(await next(0), queried.detail.content);
    release();
    const end = await eventually(() => w.frames.find(frame => frame.type === 'timeline_event' && frame.event.kind === 'run_end'));
    assert.deepEqual(await w.snapshot(target), { leafId: end.leaf_id, detail: unavailable });
    assert.partialDeepStrictEqual(await next(1), { source: 'session', limited: false, status: 'complete',
      result: [{ type: 'text', text: 'saved: synthetic' }] });
    assert.ok(details[1].revision > details[0].revision);
    await eventually(() => w.deadlines.size === 1);
    const deadline = [...w.deadlines];
    w.advance(WORKER_IDLE_MS - 1);
    assert.deepEqual(await w.snapshot(), { leafId: end.leaf_id });
    assert.deepEqual([...w.deadlines], deadline);
    w.advance(1);
    await eventually(() => w.state().state === 'stopped');
    await assert.rejects(w.snapshot(), { code: 'stale' });
  } finally { connection.abort(); release(); await w.close(); }
});

test('真实撤回先作废等待 ACK 的旧详情，保留分支的工具可重新订阅', { timeout: 30_000 }, async t => {
  const w = await openRuntime(t);
  const connection = new AbortController();
  const ack = Promise.withResolvers();
  const changes = [];
  const detach = w.supervisor.onResourceBranchChanged((slot_id, session_id) => {
    const terminalSeen = w.frames.some(frame => frame.action === 'session_message_withdraw' && frame.phase === 'completed');
    changes.push({ slot_id, session_id, terminalSeen });
  });
  try {
    writeFileSync(join(w.f.agentDir, 'large-preview-result'), '');
    const { slot_id, session_id } = w.slot;
    const ready = await w.send('session_hello', { tool_details: 1 });
    const submit = async (leaf_id, text, beforeEnd) => {
      const frame = await w.send('user_message', { leaf_id, text, client_request_id: randomUUID() });
      assert.equal(frame.status, 'received');
      const receipt = await eventually(() => w.frames.find(item => item.type === 'user_message_status' &&
        item.in_reply_to === frame.in_reply_to && item.status === 'committed'));
      await beforeEnd?.();
      const end = await eventually(() => w.frames.find(item => item.type === 'timeline_event' &&
        item.event.kind === 'run_end' && item.event.group_id === receipt.group_id));
      return { receipt, end };
    };
    let partial;
    const kept = await submit(ready.leaf_id, 'keep tool result', async () => {
      partial = await eventually(() => w.frames.find(frame => frame.type === 'timeline_partial' && frame.kind === 'tool' && frame.status === 'delta'));
      writeFileSync(join(w.f.agentDir, 'release-preview'), '');
    });
    const open = sessionFrame(w.slot, 'tool_details_open', {
      leaf_id: kept.end.leaf_id, group_id: partial.group_id, tool_ref: partial.tool_ref,
    });
    const request = (frame, push) => executeControl(w.ctx, ownerId, { type: 'session_resource', control_version: 3,
      request_id: randomUUID(), slot_id, session_id, channel_id: open.channel_id, frame }, connection.signal, push);
    const old = [];
    assert.equal((await request(open, async event => { old.push(event.frame); return ack.promise; })).status, 'ok');
    await eventually(() => old.length);
    assert.partialDeepStrictEqual(old[0], { type: 'tool_details_chunk', index: 0, final: false });
    const ping = sessionFrame(w.slot, 'ping', { leaf_id: open.leaf_id }, `${open.id}:renew`);
    assert.equal((await request(ping)).result.frame.type, 'pong');
    const removed = await submit(kept.end.leaf_id, 'remove next turn');
    assert.deepEqual(changes, []);
    const accepted = await w.send('session_message_withdraw', { leaf_id: removed.end.leaf_id, message_id: removed.receipt.message_id });
    assert.partialDeepStrictEqual(accepted, { type: 'action_ok', phase: 'accepted' });
    const completed = await eventually(() => w.frames.find(frame => frame.in_reply_to === accepted.in_reply_to && frame.phase === 'completed'));
    assert.deepEqual(changes, [{ slot_id, session_id, terminalSeen: false }]);
    assert.equal((await request(ping)).error.code, 'stale');
    // 记录 completed 时 Host 还未回推送 ACK；等 Worker 通知本通道换支后才读取新快照。
    const reset = await eventually(() => w.frames.find(frame => frame.type === 'reset' && frame.reason === 'branch_changed' &&
      frame.session_id === session_id && frame.target_channel_id === open.channel_id));
    assert.ok(w.frames.indexOf(reset) > w.frames.indexOf(completed));
    const snapshot = await w.snapshot();
    assert.equal(snapshot.leafId, reset.leaf_id);
    assert.notEqual(snapshot.leafId, removed.end.leaf_id);
    ack.resolve(true);
    const fresh = [];
    assert.equal((await request({ ...open, id: randomUUID() }, async event => { fresh.push(event.frame); return true; })).status, 'ok');
    await eventually(() => fresh.at(-1)?.final === true);
    assert.equal(old.length, 1);
    const details = JSON.parse(Buffer.concat(fresh.map(frame => Buffer.from(frame.data_base64, 'base64'))).toString());
    assert.equal(details.result[0].text, 'saved: synthetic' + 'x'.repeat(90_000));
  } finally { ack.resolve(false); connection.abort(); detach(); await w.close(); }
});
