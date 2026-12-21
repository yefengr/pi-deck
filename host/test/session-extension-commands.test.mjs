import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeServerFrameV2 } from '@pi-deck/protocol/session';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';
import { assertQueueResult, smallQueueSnapshot } from './queue-fixture.mjs';

const EXTENSION = `import { existsSync, appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export default (pi) => {
  const path = (name) => join(process.env.PI_CODING_AGENT_DIR, name);
  const wait = async (name) => {
    const until = Date.now() + 10_000;
    while (!existsSync(path(name)) && Date.now() < until) await new Promise((done) => setTimeout(done, 10));
  };
  pi.registerCommand('fixture-quick', { handler: async () => appendFileSync(path('command-count'), 'ran\\n') });
  pi.registerCommand('fixture-start', { handler: async () => {
    pi.sendUserMessage('extension fixture-hold');
    writeFileSync(path('command-returned'), 'returned');
    // 初次预检结束后再安排第二次，制造已有 group 可取消、子调用仍卡在预检的窗口。
    void wait('start-late-preflight').then(() => pi.sendUserMessage('extension late-preflight fixture-hold', { deliverAs: 'followUp' }));
  } });
  pi.registerCommand('fixture-custom', { handler: async () => {
    pi.sendMessage({ customType: 'fixture', content: 'extension custom fixture-hold', display: true }, { triggerTurn: true });
  } });
  pi.registerCommand('fixture-error', { handler: async () => {
    appendFileSync(path('error-count'), 'ran\\n');
    throw new Error('synthetic private exception detail');
  } });
  pi.registerCommand('fixture-nested', { handler: async () => {
    pi.sendUserMessage('/fixture-error', { expandPromptTemplates: true });
  } });
  pi.registerCommand('fixture-ui', { handler: async (_args, ctx) => {
    await ctx.ui.confirm('synthetic private UI request');
  } });
  pi.registerCommand('fixture-late', { handler: async () => {
    void wait('dispatch-late').then(() => {
      pi.sendUserMessage('/fixture-quick', { expandPromptTemplates: true });
      writeFileSync(path('late-attempted'), 'attempted');
    });
  } });
  pi.on('agent_settled', async (event) => {
    if (event.aborted && existsSync(path('hold-abort'))) {
      writeFileSync(path('abort-entered'), 'entered');
      await wait('release-abort');
    }
    if (event.aborted || !existsSync(path('chain-settled')) || existsSync(path('settled-dispatched'))) return;
    writeFileSync(path('settled-dispatched'), 'dispatched');
    pi.sendUserMessage('extension deferred fixture-hold');
  });
  pi.on('input', async (event) => {
    const gate = event.source === 'extension'
      ? { 'extension fixture-hold': 'preflight', 'extension late-preflight fixture-hold': 'late-preflight', 'extension deferred fixture-hold': 'deferred-preflight' }[event.text]
      : event.streamingBehavior === 'steer' && event.text === 'late ordinary steer' ? 'ordinary-steer' : undefined;
    if (!gate) return;
    writeFileSync(path(gate + '-entered'), 'entered');
    await wait('release-' + gate);
  });
};`;

function decode(packet) {
  return packet.type === 'route' && packet.purpose === 'session' ? decodeServerFrameV2(Buffer.from(packet.ct, 'base64')) : null;
}

async function push(owner, match) {
  const packet = await owner.next((packet) => { const frame = decode(packet); return frame && match(frame); }, 9_000);
  return decode(packet);
}

async function world(t) {
  const f = await fixture(t, { extension: EXTENSION });
  const project = await f.cli('project', 'add', f.project);
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  await subscribe(owner, f.device);
  const { slot } = await control(owner, f, generation, 'start_slot', { project_id: project.project_id });
  const { leaf_id } = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const make = (type, fields) => sessionFrame(slot, type, { leaf_id, ...fields });
  const request = (frame, options) => session(owner, f, slot, frame, options);
  const send = async (text) => {
    const frame = make('user_message', { text, client_request_id: randomUUID() });
    assert.equal((await request(frame)).status, 'received');
    return frame;
  };
  const receipt = (requestId) => push(owner, (frame) => frame.type === 'user_message_status' && frame.in_reply_to === requestId);
  const event = (match) => push(owner, (frame) => frame.type === 'timeline_event' && match(frame.event));
  const snapshot = (match) => smallQueueSnapshot((predicate) => push(owner, predicate), slot, match);
  const waiting = async (message) => {
    const state = await snapshot(({ items }) => items.some((item) => item.client_request_id === message.client_request_id));
    return state.items.find((item) => item.client_request_id === message.client_request_id);
  };
  return { f, owner, slot, make, request, send, receipt, event, snapshot, waiting };
}

test('真实 Worker：跨 Owner 停止只影响当前轮，保留 FIFO，旧轮插队不能影响新轮', async (t) => {
  const { f, owner, slot, make, request, send, receipt, event } = await world(t);
  const second = await Client.connect(f.server.port, 'owner');
  t.after(() => second.close());
  await pair(f, second);
  await subscribe(second, f.device);
  const first = await send('first fixture-hold');
  const model = await eventually(() => f.inputs.find(input => input.release));
  try {
    const hello = await session(second, f, slot, sessionFrame(slot, 'session_hello', { channel_id: 'second', tool_details: 1 }));
    const ask = (type, fields) => session(second, f, slot, sessionFrame(slot, type, { channel_id: 'second', leaf_id: hello.leaf_id, ...fields }));
    const { group_id } = hello;
    assert.ok(group_id);
    assert.equal((await receipt(first.id)).group_id, group_id);
    const privateReply = await ask('user_message_status_request', { client_request_id: first.client_request_id });
    assert.equal(privateReply.status, 'unknown_delivery');
    assert.equal(privateReply.group_id, undefined);
    const next = await send('next fixture-hold');
    assert.equal((await ask('user_message', { text: 'tail fixture-hold', client_request_id: randomUUID() })).status, 'received');
    const shared = await smallQueueSnapshot((match) => push(second, match), slot, ({ items }) => items.length === 2);
    assert.deepEqual(shared.items.map(({ text }) => text), ['next fixture-hold', 'tail fixture-hold']);
    assert.equal(Object.hasOwn(shared.items[0], 'client_request_id'), false);
    assert.equal((await ask('cancel', { group_id })).type, 'cancelled');
    assert.equal((await event(e => e.kind === 'run_end' && e.group_id === group_id)).event.status, 'interrupted');
    await eventually(() => model.outputClosed && f.inputs[1]?.release);
    const nextGroup = (await receipt(next.id)).group_id;
    assert.notEqual(nextGroup, group_id);
    for (const peer of [owner, second]) {
      await push(peer, frame => frame.type === 'execution_state' && frame.group_id === nextGroup);
    }
    const tailId = shared.items[1].id;
    const stale = make('queued_message_steer', { channel_id: 'second', leaf_id: hello.leaf_id, target_id: tailId, group_id });
    assertQueueResult(await session(second, f, slot, stale), stale, 'not_applied');
    await smallQueueSnapshot((match) => push(second, match), slot, ({ items, snapshot_id }) =>
      Number(snapshot_id) > Number(shared.snapshot_id) && items.length === 1 && items[0].id === tailId);
    assert.equal((await ask('cancel', { group_id })).type, 'protocol_error');
    assert.equal((await ask('cancel', {})).type, 'protocol_error');
    assert.equal(f.inputs[1].outputClosed, false);
    assert.equal((await request(make('cancel', { group_id: nextGroup }))).type, 'cancelled');
    await eventually(() => f.inputs[1].outputClosed && f.inputs[2]?.release);
    assert.equal(f.inputs.length, 3);
    assert.match(f.inputs[1].text, /next fixture-hold/);
    assert.match(f.inputs[2].text, /tail fixture-hold/);
  } finally { for (const input of f.inputs) input.release?.(); }
});

test('真实 Worker：普通回复停止收尾时拒绝新插队，保留原队列和投递回执', async (t) => {
  const { f, make, request, send, receipt, waiting } = await world(t);
  const mark = name => writeFileSync(join(f.agentDir, name), 'release');
  mark('hold-abort');
  const first = await send('ordinary fixture-hold');
  const model = await eventually(() => f.inputs.find(input => input.release));
  try {
    const { group_id } = await receipt(first.id);
    const next = await send('still queued');
    const target_id = (await waiting(next)).id;
    assert.equal((await request(make('cancel', { group_id }))).type, 'cancelled');
    await eventually(() => existsSync(join(f.agentDir, 'abort-entered')));
    const insert = make('queued_message_steer', { target_id, group_id });
    assertQueueResult(await request(insert), insert, 'not_applied');
    const direct = make('user_message', { text: 'too late', streaming_behavior: 'steer', group_id, client_request_id: randomUUID() });
    assert.equal((await request(direct)).code, 'unsupported_type');
    mark('release-abort');
    assert.equal((await receipt(next.id)).status, 'committed');
    const original = await request(make('user_message_status_request', { client_request_id: first.client_request_id }));
    assert.equal(original.status, 'committed');
    await eventually(() => f.inputs[1]?.text.includes('still queued'));
    assert.equal(f.inputs[1].text.includes('too late'), false);
  } finally { mark('release-abort'); model.release(); }
});

test('真实 Worker：普通回复停止前已进入输入钩子的插队不泄入下一轮', async (t) => {
  const { f, make, request, send, receipt, event } = await world(t);
  const first = await send('ordinary fixture-hold');
  const model = await eventually(() => f.inputs.find(input => input.release));
  const release = () => writeFileSync(join(f.agentDir, 'release-ordinary-steer'), 'release');
  try {
    const { group_id } = await receipt(first.id);
    const late = make('user_message', { text: 'late ordinary steer', streaming_behavior: 'steer', group_id, client_request_id: randomUUID() });
    assert.equal((await request(late)).status, 'received');
    await eventually(() => existsSync(join(f.agentDir, 'ordinary-steer-entered')));
    const next = await send('independent follow-up');
    assert.equal((await request(make('cancel', { group_id }))).type, 'cancelled');
    await event(e => e.kind === 'run_end' && e.group_id === group_id);
    await eventually(() => model.outputClosed);
    await request(make('ping'));
    assert.equal(f.inputs.length, 1, '插队预检尚未退出，下一轮不能接手 SDK 队列');
    release();
    assert.equal((await receipt(next.id)).status, 'committed');
    await event(e => e.kind === 'run_end' && e.group_id !== group_id);
    assert.equal(f.inputs.length, 2);
    assert.equal(f.inputs.some(input => input.text.includes('late ordinary steer')), false);
    const status = await request(make('user_message_status_request', { client_request_id: late.client_request_id }));
    assert.equal(status.status, 'unknown_delivery');
  } finally { release(); model.release(); }
});

test('跨端慢插队：操作端撤权不打断交接，竞争操作不复用队位，第二条仍可撤回', { timeout: 35_000 }, async t => {
  const { f, owner, slot, make, send, request, receipt, waiting } = await world(t);
  const [{ short_id }] = await f.cli('owners');
  const peer = await Client.connect(f.server.port, 'owner');
  t.after(() => peer.close());
  await pair(f, peer); await subscribe(peer, f.device);
  const channel_id = 'survivor';
  const active = await send('fixture-hold');
  const model = await eventually(() => f.inputs[0]?.release && f.inputs[0]);
  const { group_id } = await receipt(active.id);
  const { leaf_id } = await session(peer, f, slot, sessionFrame(slot, 'session_hello', { channel_id, tool_details: 1 }));
  const ask = (type, fields) => session(peer, f, slot, sessionFrame(slot, type, { channel_id, leaf_id, ...fields }));
  const release = () => writeFileSync(join(f.agentDir, 'release-ordinary-steer'), 'release');
  try {
    const id = randomUUID();
    assert.equal((await ask('user_message', { text: 'late ordinary steer', client_request_id: id })).status, 'received');
    const first = await smallQueueSnapshot(match => push(owner, match), slot, frame => frame.items.length === 1);
    const target_id = first.items[0].id;
    const second = await waiting(await send('second from revoked owner'));
    const insert = make('queued_message_steer', { target_id, group_id });
    assert.equal(await request(insert, { awaitResult: false }), 'accepted');
    await eventually(() => existsSync(join(f.agentDir, 'ordinary-steer-entered')));
    await f.cli('revoke', short_id);
    await delay(2200);
    assert.equal(model.outputClosed, false);
    release();
    assert.equal((await ask('queued_message_clear', { target_id })).status, 'not_applied');
    assert.equal((await ask('queued_message_steer', { target_id: second.id, group_id })).status, 'not_applied');
    assert.equal((await ask('queued_message_clear', { target_id: second.id })).status, 'cancelled');
    model.release();
    const committed = await push(peer, frame => frame.type === 'user_message_status' && frame.client_request_id === id && frame.status === 'committed');
    assert.equal(committed.group_id, group_id);
    await push(peer, frame => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === group_id);
    assert.equal(f.inputs.length, 2);
    assert.match(f.inputs[1].text, /late ordinary steer/);
    assert.equal(owner.frames.map(decode).some(frame => frame?.in_reply_to === insert.id), false);
  } finally { release(); model.release(); }
});

test('真实 Worker：扩展 handler 返回后，异步预检和启动的模型任务仍属于同一个运行许可', async (t) => {
  const { f, make, request, send, receipt, event, waiting } = await world(t);
  const command = await send('/fixture-start');
  const mark = (name) => writeFileSync(join(f.agentDir, name), 'release');
  const entered = (name) => eventually(() => existsSync(join(f.agentDir, name)));
  try {
    await eventually(() => existsSync(join(f.agentDir, 'command-returned')) && existsSync(join(f.agentDir, 'preflight-entered')));
    const next = await send('同一使用者的下一条消息');
    const item = await waiting(next);
    assert.equal(item.editable, true);
    // 预检没有正在执行的模型轮；窗口未观察到 group 时伪造一个也不能插队。
    const premature = make('queued_message_steer', { target_id: item.id, group_id: randomUUID() });
    assertQueueResult(await request(premature), premature, 'not_applied');
    await request(make('ping'));
    assert.equal(f.inputs.length, 0, '排队消息不能越过扩展发起的预检');
    mark('release-preflight');
    const model = await eventually(() => f.inputs.find((input) => input.text.includes('extension fixture-hold') && input.release));
    const actual = (await event((event) => event.kind === 'user' && event.blocks.some((part) => part.text === 'extension fixture-hold'))).event;
    assert.notEqual(actual.origin, 'pwa');
    assert.equal(actual.sender_ref, undefined);
    assert.equal(f.inputs.length, 1, '只运行扩展发起的模型任务');
    mark('start-late-preflight');
    await entered('late-preflight-entered');
    const stopped = await request(make('cancel', { group_id: actual.group_id }));
    assert.equal(stopped.type, 'cancelled');
    await eventually(() => model.outputClosed);
    assert.equal((await receipt(command.id)).status, 'handled');
    await request(make('ping'));
    assert.equal(f.inputs.length, 1, '已停止的回合仍须等待先前接纳的预检收尾');
    mark('release-late-preflight');
    assert.equal((await receipt(next.id)).status, 'committed');
    await eventually(() => f.inputs.some((input) => input.text.includes('同一使用者的下一条消息')));
    assert.equal(f.inputs.some((input) => input.text.includes('extension late-preflight')), false);
  } finally {
    for (const name of ['release-preflight', 'start-late-preflight', 'release-late-preflight']) mark(name);
    for (const model of f.inputs) model.release?.();
  }
});

test('真实 Worker：扩展触发的模型轮已经结束时，迟到的普通插队不泄入下一轮', async (t) => {
  const { f, owner, make, request, send, receipt, event, waiting } = await world(t);
  await send('/fixture-custom');
  const model = await eventually(() => f.inputs.find((input) => input.release));
  const releaseSteer = () => writeFileSync(join(f.agentDir, 'release-ordinary-steer'), 'release');
  try {
    const late = await send('late ordinary steer');
    const next = await send('independent after extension');
    const { group_id } = await push(owner, frame => frame.type === 'execution_state' && frame.group_id);
    assert.ok(group_id);
    const insert = make('queued_message_steer', { target_id: (await waiting(late)).id, group_id });
    assert.equal(await request(insert, { awaitResult: false }), 'accepted');
    await eventually(() => existsSync(join(f.agentDir, 'ordinary-steer-entered')));
    model.release();
    await event((event) => event.kind === 'run_end' && event.group_id === group_id);
    releaseSteer();
    assertQueueResult(await push(owner, (frame) => frame.in_reply_to === insert.id), insert, 'unknown_delivery');
    assert.equal((await receipt(next.id)).status, 'committed');
    const status = await request(make('user_message_status_request', { client_request_id: late.client_request_id }));
    assert.equal(status.status, 'unknown_delivery');
    assert.equal(f.inputs.some((input) => input.text.includes('late ordinary steer')), false);
  } finally { releaseSteer(); model.release(); }
});

test('真实 Worker：扩展命令不能插队，仍可撤回；已处理回执可重查而不执行两次', async (t) => {
  const { f, slot, make, request, send, receipt, snapshot, waiting } = await world(t);
  const other = await Client.connect(f.server.port, 'owner');
  t.after(() => other.close());
  await pair(f, other);
  await subscribe(other, f.device);
  const channel_id = 'other';
  const active = await send('normal fixture-hold');
  const model = await eventually(() => f.inputs.find((input) => input.release));
  try {
    const { group_id } = await receipt(active.id);
    const queued = await send('/fixture-quick');
    const current = await snapshot(({ items }) => items.some((item) => item.client_request_id === queued.client_request_id));
    const [item] = current.items;
    assert.partialDeepStrictEqual(item, { client_request_id: queued.client_request_id, editable: true, insertable: false });
    const direct = make('user_message', { text: '/fixture-quick direct', streaming_behavior: 'steer', group_id, client_request_id: randomUUID() });
    assert.equal((await request(direct)).code, 'unsupported_type');
    assert.equal((await request({ ...direct, id: randomUUID(), text: '/fixture-quick', client_request_id: queued.client_request_id })).code,
      'invalid_message', '新插队规则不覆盖指纹冲突');
    const steer = make('queued_message_steer', { target_id: item.id, group_id });
    assertQueueResult(await request(steer), steer, 'not_applied');
    // 通过另一端握手查看未改变的队列，拒绝本身不用依赖是否重推快照。
    const refreshed = await session(other, f, slot, sessionFrame(slot, 'session_hello', { channel_id, tool_details: 1 }));
    assert.equal(refreshed.group_id, group_id);
    const peerQueue = await smallQueueSnapshot((match) => push(other, match), slot, ({ items }) => items.some(candidate => candidate.id === item.id));
    const otherItem = peerQueue.items.find((candidate) => candidate.id === item.id);
    assert.partialDeepStrictEqual(otherItem, { editable: true, insertable: false });
    const otherSteer = make('queued_message_steer', { channel_id, leaf_id: refreshed.leaf_id, target_id: otherItem.id, group_id });
    assertQueueResult(await session(other, f, slot, otherSteer), otherSteer, 'not_applied');
    const clear = make('queued_message_clear', { channel_id, leaf_id: refreshed.leaf_id, target_id: otherItem.id });
    assertQueueResult(await session(other, f, slot, clear), clear, 'cancelled');
    assert.equal((await receipt(queued.id)).status, 'cancelled');
    assert.equal(existsSync(join(f.agentDir, 'command-count')), false);
    const command = await send('/fixture-quick');
    const finalItem = await waiting(command);
    model.release();
    const handled = await receipt(command.id);
    assert.equal(handled.status, 'handled');
    assert.equal('message_id' in handled, false);
    assert.equal((await request(make('user_message_status_request', { client_request_id: command.client_request_id }))).status, 'handled');
    assert.equal((await request({ ...command, id: randomUUID() })).status, 'handled');
    assert.equal(readFileSync(join(f.agentDir, 'command-count'), 'utf8'), 'ran\n');
    const expired = make('queued_message_steer', { target_id: finalItem.id, group_id });
    assertQueueResult(await request(expired), expired, 'not_applied');
    const normal = make('user_message', { text: direct.text, client_request_id: direct.client_request_id });
    assert.equal((await request(normal)).status, 'received',
      '直接插队被拒绝没有占用投递日志');
  } finally { model.release(); }
});

test('真实 Worker：自定义消息触发运行后，settled 延迟发送仍先于下一条 FIFO 消息', async (t) => {
  const { f, make, request, send, receipt, waiting } = await world(t);
  const mark = (name) => writeFileSync(join(f.agentDir, name), 'release');
  mark('chain-settled');
  try {
    const command = await send('/fixture-custom');
    assert.equal((await receipt(command.id)).status, 'handled');
    const first = await eventually(() => f.inputs.find((input) => input.text.includes('extension custom') && input.release));
    const next = await send('natural next message');
    assert.equal((await waiting(next)).editable, true);
    first.release();
    await eventually(() => existsSync(join(f.agentDir, 'deferred-preflight-entered')));
    await request(make('ping'));
    assert.equal(f.inputs.length, 1, 'SDK settled 和空闲均不代表 deferred 预检结束');
    mark('release-deferred-preflight');
    const deferred = await eventually(() => f.inputs.find((input) => input.text.includes('extension deferred') && input.release));
    assert.equal(f.inputs.length, 2);
    deferred.release();
    assert.equal((await receipt(next.id)).status, 'committed');
    await eventually(() => f.inputs.some((input) => input.text.includes('natural next message')));
  } finally {
    mark('release-deferred-preflight');
    for (const model of f.inputs) model.release?.();
  }
});

test('真实 Worker：外层错误与不支持 UI 无处理回执，内层异名错误不污染外层', async (t) => {
  const { f, owner, make, request, send, receipt } = await world(t);
  const error = await send('/fixture-error');
  const failure = await push(owner, (frame) => frame.type === 'protocol_error' && frame.in_reply_to === error.id);
  assert.equal(failure.code, 'invalid_message');
  assert.equal(failure.message, '扩展命令未完成');
  assert.equal((await request(make('user_message_status_request', { client_request_id: error.client_request_id }))).status, 'unknown_delivery');
  const nested = await send('/fixture-nested');
  assert.equal((await receipt(nested.id)).status, 'handled');
  assert.equal(readFileSync(join(f.agentDir, 'error-count'), 'utf8'), 'ran\nran\n');
  const ui = await send('/fixture-ui');
  const notice = await push(owner, (frame) => frame.type === 'protocol_error' && frame.in_reply_to === ui.id);
  assert.equal(notice.message, 'extension_ui_unsupported');
  assert.equal((await request(make('user_message_status_request', { client_request_id: ui.client_request_id }))).status, 'unknown_delivery');
  assert.equal(f.inputs.length, 0);
});

test('真实 Worker：已结清扩展的旧异步作用域不能借下一回合发送', async (t) => {
  const { f, make, request, send, receipt } = await world(t);
  const command = await send('/fixture-late');
  assert.equal((await receipt(command.id)).status, 'handled');
  await send('new owner turn fixture-hold');
  const model = await eventually(() => f.inputs.find((input) => input.release));
  try {
    writeFileSync(join(f.agentDir, 'dispatch-late'), 'release');
    await eventually(() => existsSync(join(f.agentDir, 'late-attempted')));
    await request(make('ping'));
    assert.equal(existsSync(join(f.agentDir, 'command-count')), false);
  } finally { model.release(); }
});
