import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { decodeServerFrameV2 } from '@pi-deck/protocol/session';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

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
  const open = () => session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const { leaf_id } = await open();
  const make = (type, fields) => sessionFrame(slot, type, { leaf_id, ...fields });
  const request = (frame, options) => session(owner, f, slot, frame, options);
  const send = async (text) => {
    const frame = make('user_message', { text, client_request_id: randomUUID() });
    assert.equal((await request(frame)).status, 'received');
    return frame;
  };
  const receipt = (requestId) => push(owner, (frame) => frame.type === 'user_message_status' && frame.in_reply_to === requestId);
  const event = (match) => push(owner, (frame) => frame.type === 'timeline_event' && match(frame.event));
  return { f, owner, slot, make, request, send, receipt, event };
}

test('真实 Worker：跨 Owner 停止与接续只共享主轮，不共享插队、撤回和投递回执', async (t) => {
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
    for (const type of ['queued_message_clear', 'queued_message_steer']) {
      assert.equal((await ask(type, { target_id: next.client_request_id })).type, 'protocol_error');
    }
    assert.equal((await ask('cancel', { group_id })).type, 'cancelled');
    assert.equal((await event(e => e.kind === 'run_end' && e.group_id === group_id)).event.status, 'interrupted');
    await eventually(() => model.outputClosed && f.inputs[1]?.release);
    const nextGroup = (await receipt(next.id)).group_id;
    assert.notEqual(nextGroup, group_id);
    for (const peer of [owner, second]) {
      await push(peer, frame => frame.type === 'execution_state' && frame.group_id === nextGroup);
    }
    assert.equal((await ask('cancel', { group_id })).type, 'protocol_error');
    assert.equal((await ask('cancel', {})).type, 'protocol_error');
    assert.equal(f.inputs[1].outputClosed, false);
    assert.equal((await request(make('cancel', { group_id: nextGroup }))).type, 'cancelled');
    await eventually(() => f.inputs[1].outputClosed);
    assert.equal(f.inputs.length, 2);
  } finally { for (const input of f.inputs) input.release?.(); }
});

test('真实 Worker：普通回复停止收尾时拒绝新插队，保留原队列和投递回执', async (t) => {
  const { f, make, request, send, receipt } = await world(t);
  const mark = name => writeFileSync(join(f.agentDir, name), 'release');
  mark('hold-abort');
  const first = await send('ordinary fixture-hold');
  const model = await eventually(() => f.inputs.find(input => input.release));
  try {
    const { group_id } = await receipt(first.id);
    const next = await send('still queued');
    assert.equal((await request(make('cancel', { group_id }))).type, 'cancelled');
    await eventually(() => existsSync(join(f.agentDir, 'abort-entered')));
    const insert = make('queued_message_steer', { target_id: next.client_request_id });
    assert.equal((await request(insert)).code, 'queued_insert_not_applied');
    const direct = make('user_message', { text: 'too late', streaming_behavior: 'steer', client_request_id: randomUUID() });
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
    const late = make('user_message', { text: 'late ordinary steer', streaming_behavior: 'steer', client_request_id: randomUUID() });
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

test('真实 Worker：扩展 handler 返回后，异步预检和启动的模型任务仍属于同一个运行许可', async (t) => {
  const { f, owner, make, request, send, receipt, event } = await world(t);
  const command = await send('/fixture-start');
  const mark = (name) => writeFileSync(join(f.agentDir, name), 'release');
  const entered = (name) => eventually(() => existsSync(join(f.agentDir, name)));
  try {
    await eventually(() => existsSync(join(f.agentDir, 'command-returned')) && existsSync(join(f.agentDir, 'preflight-entered')));
    const next = await send('同一使用者的下一条消息');
    const snapshot = await push(owner, (frame) => frame.type === 'queued_message_state' && frame.items.some((item) => item.id === next.client_request_id));
    assert.equal(snapshot.items.find((item) => item.id === next.client_request_id).editable, true);
    // 命令还在预检，SDK 还没有当前模型轮可接收普通消息的插队。
    const premature = await request(make('queued_message_steer', { target_id: next.client_request_id }));
    assert.equal(premature.code, 'queued_insert_not_applied');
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
  const { f, make, request, send, receipt, event } = await world(t);
  await send('/fixture-custom');
  const model = await eventually(() => f.inputs.find((input) => input.release));
  const releaseSteer = () => writeFileSync(join(f.agentDir, 'release-ordinary-steer'), 'release');
  try {
    const late = await send('late ordinary steer');
    const next = await send('independent after extension');
    const insert = request(make('queued_message_steer', { target_id: late.client_request_id }));
    await eventually(() => existsSync(join(f.agentDir, 'ordinary-steer-entered')));
    model.release();
    await event((event) => event.kind === 'run_end');
    releaseSteer();
    await insert;
    assert.equal((await receipt(next.id)).status, 'committed');
    const status = await request(make('user_message_status_request', { client_request_id: late.client_request_id }));
    assert.equal(status.status, 'unknown_delivery');
    assert.equal(f.inputs.some((input) => input.text.includes('late ordinary steer')), false);
  } finally { releaseSteer(); model.release(); }
});

test('真实 Worker：扩展命令不能插队，仍可撤回；已处理回执可重查而不执行两次', async (t) => {
  const { f, owner, slot, make, request, send, receipt } = await world(t);
  const other = await Client.connect(f.server.port, 'owner');
  t.after(() => other.close());
  await pair(f, other);
  await subscribe(other, f.device);
  const channel_id = 'other';
  const ready = await session(other, f, slot, sessionFrame(slot, 'session_hello', { channel_id, tool_details: 1 }));
  const otherRequest = (type, fields) => session(other, f, slot, make(type, { channel_id, leaf_id: ready.leaf_id, ...fields }));
  await send('normal fixture-hold');
  const model = await eventually(() => f.inputs.find((input) => input.release));
  try {
    const queued = await send('/fixture-quick');
    const snapshot = await push(owner, (frame) => frame.type === 'queued_message_state' && frame.items.some((item) => item.id === queued.client_request_id));
    assert.deepEqual(snapshot.items.filter((item) => item.id === queued.client_request_id).map((item) => [item.editable, item.insertable]), [[true, false]]);
    const direct = make('user_message', { text: '/fixture-quick direct', streaming_behavior: 'steer', client_request_id: randomUUID() });
    assert.equal((await request(direct)).code, 'unsupported_type');
    assert.equal((await request({ ...direct, id: randomUUID(), text: '/fixture-quick', client_request_id: queued.client_request_id })).code,
      'invalid_message', '新插队规则不覆盖指纹冲突');
    const steer = make('queued_message_steer', { target_id: queued.client_request_id });
    const refreshed = (frame) => frame.type === 'queued_message_state' && frame.snapshot_id !== snapshot.snapshot_id
      && frame.items.some((item) => item.id === queued.client_request_id);
    assert.equal(await request(steer, { awaitResult: false }), 'accepted');
    const denied = await push(owner, (frame) => frame.in_reply_to === steer.id || refreshed(frame));
    assert.equal(denied.code, 'queued_insert_not_applied', '先回复拒绝，再同步当前队列');
    assert.equal(denied.target_channel_id, steer.channel_id);
    const resynced = await push(owner, refreshed);
    assert.equal(resynced.items.find((item) => item.id === queued.client_request_id).editable, true);

    const otherId = randomUUID();
    assert.equal((await otherRequest('user_message', { text: '/fixture-quick', client_request_id: otherId })).status, 'received');
    assert.equal((await request(make('queued_message_steer', { target_id: otherId }))).code, 'invalid_message', '不能指定别的 Owner 的队列项');
    assert.equal((await otherRequest('queued_message_steer', { target_id: otherId })).code, 'queued_insert_not_applied',
      '队列项属于发起 Owner 即可权威确认未移除，不要求当前回合也属于发起人');
    assert.equal((await otherRequest('queued_message_clear', { target_id: otherId })).status, 'cancelled');
    const withdrawn = await request(make('queued_message_clear', { target_id: queued.client_request_id }));
    assert.equal(withdrawn.status, 'cancelled');
    assert.equal(existsSync(join(f.agentDir, 'command-count')), false);
    const command = await send('/fixture-quick');
    model.release();
    const handled = await receipt(command.id);
    assert.equal(handled.status, 'handled');
    assert.equal('message_id' in handled, false);
    assert.equal((await request(make('user_message_status_request', { client_request_id: command.client_request_id }))).status, 'handled');
    assert.equal((await request({ ...command, id: randomUUID() })).status, 'handled');
    assert.equal(readFileSync(join(f.agentDir, 'command-count'), 'utf8'), 'ran\n');
    assert.equal((await request(make('queued_message_steer', { target_id: command.client_request_id }))).code, 'invalid_message');
    assert.equal((await request({ ...direct, id: randomUUID(), streaming_behavior: undefined })).status, 'received',
      '直接插队被拒绝没有占用投递日志');
  } finally { model.release(); }
});

test('真实 Worker：自定义消息触发运行后，settled 延迟发送仍先于下一条 FIFO 消息', async (t) => {
  const { f, owner, make, request, send, receipt } = await world(t);
  const mark = (name) => writeFileSync(join(f.agentDir, name), 'release');
  mark('chain-settled');
  try {
    const command = await send('/fixture-custom');
    assert.equal((await receipt(command.id)).status, 'handled');
    const first = await eventually(() => f.inputs.find((input) => input.text.includes('extension custom') && input.release));
    const next = await send('natural next message');
    await push(owner, (frame) => frame.type === 'queued_message_state'
      && frame.items.some((item) => item.id === next.client_request_id && item.editable));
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
