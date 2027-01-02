import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { decodeServerFrameV2, PUBLISHED_FILE_TYPE, SESSION_WITHDRAW_BUSY, SESSION_WITHDRAW_INVALID_TARGET, SESSION_WITHDRAW_QUEUE_NOT_EMPTY } from '@pi-air/protocol/session';
import { Client, control, eventually, fixture, pair, readFileRange, session, sessionFrame, subscribe } from './fixture.mjs';
import { assertQueueResult, smallQueueSnapshot } from './queue-fixture.mjs';

function inner(packet) {
  return packet.type === 'route' && packet.purpose === 'session' ? decodeServerFrameV2(Buffer.from(packet.ct, 'base64')) : undefined;
}

async function connect(t, f) {
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  await subscribe(owner, f.device);
  return { owner, generation };
}

async function world(t, { configureFixture, ...options } = {}) {
  const f = await fixture(t, options);
  await configureFixture?.(f);
  const project = await f.cli('project', 'add', f.project);
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const { owner, generation } = await connect(t, f);
  const { slot } = await control(owner, f, generation, 'start_slot', { project_id: project.project_id });
  assert.ok(slot);
  const first = endpoint(f, slot, { owner, generation }, 'first');
  return { f, slot, first, second: async () => endpoint(f, slot, await connect(t, f), 'second'),
    entries: () => readFileSync(f.state().slots.find(({ slot_id }) => slot_id === slot.slot_id).sessionPath, 'utf8').trim().split('\n').map(JSON.parse) };
}

function endpoint(f, slot, { owner, generation }, channel_id) {
  const request = (type, fields = {}) => sessionFrame(slot, type, { channel_id, ...fields });
  const send = (frame, options) => session(owner, f, slot, frame, options);
  const pull = async (match, timeout = 8000) => inner(await owner.next((packet) => {
    const frame = inner(packet);
    return frame && match(frame);
  }, timeout));
  const reply = (query) => pull((frame) => frame.in_reply_to === query.id);
  const reset = (frame) => frame.type === 'reset' && frame.target_channel_id === channel_id && frame.reason === 'branch_changed';
  const hello = () => send(request('session_hello', { tool_details: 1 }));
  const message = (text, leaf_id, fields) => request('user_message', { text, leaf_id, client_request_id: randomUUID(), ...fields });
  const end = ({ group_id }) => pull((frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === group_id);
  const submit = async (text, leaf_id, fields) => {
    const msg = message(text, leaf_id, fields);
    assert.equal((await send(msg)).status, 'received');
    const receipt = await reply(msg);
    assert.equal(receipt.status, 'committed');
    return { msg, receipt };
  };
  const start = async (message_id, leaf_id) => {
    const query = request('session_message_withdraw', { message_id, leaf_id });
    assert.partialDeepStrictEqual(await send(query), { type: 'action_ok', action: 'session_message_withdraw', phase: 'accepted', message_id });
    return query;
  };
  const done = async (query, draft, { maxBytes } = {}) => {
    const terminal = await pull((frame) => frame.in_reply_to === query.id || reset(frame));
    assert.partialDeepStrictEqual(terminal, { type: 'action_ok', action: 'session_message_withdraw', phase: 'completed',
      target_channel_id: channel_id, in_reply_to: query.id, session_id: slot.session_id, message_id: query.message_id });
    assert.deepEqual(terminal.draft, draft);
    if (maxBytes !== undefined) assert.ok(Buffer.byteLength(JSON.stringify(terminal)) < maxBytes);
    const changed = await pull(reset);
    assert.equal(changed.session_id, slot.session_id);
    return changed;
  };
  const history = async (leaf_id) => {
    const query = request('session_sync', { leaf_id, before: null });
    const events = [];
    assert.equal(await send(query, { awaitResult: false }), 'accepted');
    for (let index = 0; index < 20; index++) {
      const chunk = await reply(query);
      assert.equal(chunk.type, 'session_history_chunk');
      events.push(...chunk.events);
      if (chunk.final_chunk) return events;
    }
    assert.fail('History missing terminal chunk');
  };
  const direct = (type, fields = {}) => ({ protocol_version: 3, type, id: randomUUID(), channel_id, session_id: slot.session_id, ...fields });
  const upload = (type, fields) => send(direct(type, fields));
  const resource = async (type, fields) => {
    const frame = direct(type, fields);
    const reply = await control(owner, f, generation, 'session_resource', { slot_id: slot.slot_id, session_id: slot.session_id, frame }, { channel: channel_id });
    assert.equal(reply.frame?.in_reply_to, frame.id, JSON.stringify(reply));
    return reply.frame;
  };
  const read = (transfer_id, length) => readFileRange(owner, f, generation, slot, { transfer_id, length }, { channel: channel_id });
  return { owner, request, send, pull, reply, reset, hello, message, end, submit, start, done, history, upload, resource, read };
}

const plain = { attachments_unavailable: false };
const userEvent = (events, id) => events.find(({ kind, message_id }) => kind === 'user' && message_id === id);
const users = (events) => events.filter(({ kind }) => kind === 'user').map(({ message_id }) => message_id);

test('真实 Host 撤回最后、中间、首条，按新分支发送并保留原生旧分支', async (t) => {
  const contexts = [];
  const { first, entries, slot } = await world(t, { modelToolCall: (body) => { contexts.push(JSON.stringify(body.messages)); } });
  let { leaf_id: leaf } = await first.hello();
  const delivered = [];
  for (const text of ['withdraw-alpha', 'withdraw-beta', 'withdraw-gamma']) {
    const delivery = await first.submit(text, leaf);
    delivered.push(delivery);
    leaf = (await first.end(delivery.receipt)).leaf_id;
  }
  const [alpha, beta, gamma] = delivered.map(({ receipt }) => receipt.message_id);
  const nativeBefore = entries();
  const gammaNative = nativeBefore.find((entry) => entry.type === 'message' && JSON.stringify(entry.message).includes('withdraw-gamma') && entry.message.role === 'user');
  assert.ok(gammaNative);
  for (const message_id of [gammaNative.id, 'missing-message']) {
    assert.partialDeepStrictEqual(await first.send(first.request('session_message_withdraw', { message_id, leaf_id: leaf })),
      { type: 'action_error', error: SESSION_WITHDRAW_INVALID_TARGET });
  }
  const initial = await first.history(leaf);
  assert.deepEqual(users(initial), [alpha, beta, gamma]);
  for (const { receipt, msg } of delivered) assert.deepEqual(userEvent(initial, receipt.message_id).blocks, [{ type: 'text', text: msg.text }]);
  const rewind = async (id, retained) => {
    const changed = await first.done(await first.start(id, leaf), plain);
    assert.equal(await first.send(first.request('ping', { leaf_id: changed.leaf_id }), { awaitResult: false }), 'accepted');
    assert.equal((await first.pull(first.reset)).leaf_id, changed.leaf_id);
    const ready = await first.hello();
    assert.equal(ready.session_id, slot.session_id);
    assert.equal(ready.leaf_id, changed.leaf_id);
    assert.deepEqual(users(await first.history(ready.leaf_id)), retained);
    leaf = ready.leaf_id;
  };
  await rewind(gamma, [alpha, beta]);
  const edited = await first.submit('withdraw-edited', leaf);
  leaf = (await first.end(edited.receipt)).leaf_id;
  assert.match(contexts.at(-1), /withdraw-alpha.*withdraw-beta.*withdraw-edited/);
  assert.doesNotMatch(contexts.at(-1), /withdraw-gamma/);
  await rewind(beta, [alpha]);
  await rewind(alpha, []);
  const afterFirst = await first.submit('withdraw-root-edit', leaf);
  await first.end(afterFirst.receipt);
  assert.match(contexts.at(-1), /withdraw-root-edit/);
  assert.doesNotMatch(contexts.at(-1), /withdraw-alpha|withdraw-beta|withdraw-gamma|withdraw-edited/);
  const nativeAfter = entries();
  assert.deepEqual(nativeAfter.slice(0, nativeBefore.length), nativeBefore);
  const byId = new Map(nativeAfter.map((entry) => [entry.id, entry]));
  const editedNative = nativeAfter.find((entry) => entry.type === 'message' && entry.message.role === 'user'
    && JSON.stringify(entry.message.content).includes('withdraw-edited'));
  assert.ok(editedNative);
  const ancestry = new Set();
  for (let entry = editedNative; entry; entry = byId.get(entry.parentId)) ancestry.add(entry.id);
  assert.ok(ancestry.has(gammaNative.parentId));
  assert.ok(!ancestry.has(gammaNative.id));
});

test('他端有排队时正式撤回不停止当前轮；跨端清除排队后可正式撤回并定向回填', async (t) => {
  const { f, slot, first, second } = await world(t);
  const other = await second();
  const ready = await first.hello();
  const otherReady = await other.hello();
  const held = await first.submit('fixture-hold withdraw running', ready.leaf_id);
  const model = await eventually(() => f.inputs[0]?.release && f.inputs[0]);
  try {
    const pending = other.message('queued by other owner', otherReady.leaf_id);
    assert.equal((await other.send(pending)).status, 'received');
    const queued = await smallQueueSnapshot(first.pull, slot, ({ items }) => items.some(({ text }) => text === pending.text));
    const [item] = queued.items;
    assert.partialDeepStrictEqual(item, { sender_ref: otherReady.self_sender_ref, text: pending.text, editable: true });
    assert.equal(Object.hasOwn(item, 'client_request_id'), false);
    assert.partialDeepStrictEqual(await first.send(first.request('session_message_withdraw', { leaf_id: ready.leaf_id, message_id: held.receipt.message_id })),
      { type: 'action_error', error: SESSION_WITHDRAW_QUEUE_NOT_EMPTY });
    assert.equal(model.outputClosed, false);
    const clear = first.request('queued_message_clear', { target_id: item.id, leaf_id: ready.leaf_id });
    assertQueueResult(await first.send(clear), clear, 'cancelled');
    assert.partialDeepStrictEqual(await other.reply(pending), { type: 'user_message_status', status: 'cancelled', target_channel_id: 'second',
      client_request_id: pending.client_request_id });
    await smallQueueSnapshot(first.pull, slot, ({ items, snapshot_id }) => Number(snapshot_id) > Number(queued.snapshot_id) && !items.length);
    assert.equal(model.outputClosed, false);
    const query = await other.start(held.receipt.message_id, held.receipt.leaf_id);
    const oldEnd = await first.end(held.receipt);
    assert.notEqual(oldEnd.leaf_id, held.receipt.leaf_id);
    assert.equal(oldEnd.event.status, 'interrupted');
    await eventually(() => model.outputClosed);
    const changed = await other.done(query, plain);
    const observer = await first.pull((frame) => first.reset(frame) || frame.in_reply_to === query.id);
    assert.ok(first.reset(observer), '其他 Owner 只收到重同步');
    assert.equal(observer.leaf_id, changed.leaf_id);
    assert.equal(first.owner.frames.map(inner).some((frame) => frame?.in_reply_to === pending.id), false);
    assert.equal(other.owner.frames.map(inner).some((frame) => frame?.in_reply_to === clear.id), false);
    assert.equal(f.inputs.length, 1);
  } finally { model.release(); }
});

test('普通消息仍在 SDK 输入预检时拒绝撤回，不停任务；开始执行后可正常撤回', async (t) => {
  const extension = `import { existsSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    export default (pi) => {
      const mark = name => join(process.env.PI_CODING_AGENT_DIR, name);
      pi.events.on('pi:background:stop', () => writeFileSync(mark('stopped'), 'yes'));
      pi.on('input', async ({ text }) => {
        if (!text.includes('fixture-hold')) return;
        writeFileSync(mark('entered'), 'yes');
        for (let i = 0; i < 400 && !existsSync(mark('release')); i++) await delay(20);
        return { action: 'continue' };
      });
    };`;
  const { f, first, second } = await world(t, { extension });
  const { receipt } = await first.submit('withdraw previous', (await first.hello()).leaf_id);
  const { leaf_id } = await first.end(receipt);
  const other = await second(); await other.hello();
  const next = other.message('fixture-hold input preflight', leaf_id);
  assert.equal((await other.send(next)).status, 'received');
  try {
    await eventually(() => existsSync(join(f.agentDir, 'entered')));
    const query = first.request('session_message_withdraw', { message_id: receipt.message_id, leaf_id });
    assert.partialDeepStrictEqual(await first.send(query), { type: 'action_error', error: SESSION_WITHDRAW_QUEUE_NOT_EMPTY });
    assert.equal(existsSync(join(f.agentDir, 'stopped')), false);
    assert.equal(f.inputs.length, 1);
  } finally { writeFileSync(join(f.agentDir, 'release'), 'yes'); }
  const running = await other.reply(next);
  assert.equal(running.status, 'committed');
  await eventually(() => f.inputs[1]?.release);
  await first.done(await first.start(receipt.message_id, running.leaf_id), plain);
  await eventually(() => f.inputs[1].outputClosed);
  assert.equal(existsSync(join(f.agentDir, 'stopped')), true);
});

const gatedTree = `
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
export default (pi) => pi.on('session_before_tree', async ({ preparation, signal }, ctx) => {
  // 测试进程看到标记就会读取内容，写完再改名，避免读到空文件。
  const enter = join(ctx.cwd, 'tree-enter');
  writeFileSync(enter + '.tmp', String(preparation.userWantsSummary));
  renameSync(enter + '.tmp', enter);
  for (let i = 0; i < 200; i++) {
    if (signal.aborted) writeFileSync(join(ctx.cwd, 'tree-abort'), 'observed');
    if (existsSync(join(ctx.cwd, 'tree-release'))) return { cancel: existsSync(join(ctx.cwd, 'tree-cancel')) };
    await delay(20);
  }
  return { cancel: true };
});`;

test('原生扩展可取消；导航期间拒绝新投递；重握手后撤销协议回填但其他端跟随实际分支', async (t) => {
  const { f, first, second } = await world(t, { extension: gatedTree });
  const other = await second();
  const ready = await first.hello(); await other.hello();
  const delivery = await first.submit('withdraw hook cancellation', ready.leaf_id);
  const { leaf_id: leaf } = await first.end(delivery.receipt);
  const enter = join(f.project, 'tree-enter');
  const release = join(f.project, 'tree-release');
  const cancel = join(f.project, 'tree-cancel');
  const query = await first.start(delivery.receipt.message_id, leaf);
  try {
    await eventually(() => existsSync(enter));
    assert.equal(readFileSync(enter, 'utf8'), 'false');
    assert.partialDeepStrictEqual(await other.send(other.message('must not start during tree hook', leaf)),
      { type: 'user_message_status', status: 'rejected', code: 'unavailable' });
    writeFileSync(cancel, 'cancel');
  } finally { writeFileSync(release, 'release'); }
  const cancelled = await first.pull((frame) => frame.in_reply_to === query.id || first.reset(frame));
  assert.partialDeepStrictEqual(cancelled, { type: 'action_ok', phase: 'cancelled', message_id: delivery.receipt.message_id });
  assert.deepEqual(users(await other.history(leaf)), [delivery.receipt.message_id]);
  for (const path of [enter, release, cancel]) rmSync(path);
  const obsolete = await first.start(delivery.receipt.message_id, leaf);
  try {
    await eventually(() => existsSync(enter));
    assert.equal((await first.hello()).leaf_id, leaf);
    await eventually(() => existsSync(join(f.project, 'tree-abort')));
  } finally { writeFileSync(release, 'release'); }
  await other.pull(other.reset);
  const reset = await first.pull((frame) => first.reset(frame) || frame.in_reply_to === obsolete.id);
  assert.ok(first.reset(reset));
  assert.deepEqual(users(await other.history((await other.hello()).leaf_id)), []);
});

const gatedPostTree = `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
export default (pi) => pi.on('session_tree', async (_event, ctx) => {
  writeFileSync(join(ctx.cwd, 'post-tree-enter'), 'entered');
  for (let i = 0; i < 400 && !existsSync(join(ctx.cwd, 'post-tree-release')); i++) await delay(20);
});`;

test('后置树钩子等待时 ping 和历史不会抢先 reset，也不阻塞写请求立即被拒绝', async (t) => {
  const { f, first, second, entries } = await world(t, { extension: gatedPostTree });
  const other = await second();
  const ready = await first.hello(); await other.hello();
  const sent = await first.submit('withdraw post-tree gating', ready.leaf_id);
  const { leaf_id } = await first.end(sent.receipt);
  const query = await first.start(sent.receipt.message_id, leaf_id);
  try {
    await eventually(() => existsSync(join(f.project, 'post-tree-enter')));
    const during = async (type, fields) => {
      const request = first.request(type, fields);
      assert.equal(await first.send(request, { awaitResult: false }), 'accepted');
      const reply = await first.pull((frame) => first.reset(frame) || frame.in_reply_to === request.id, 2500);
      assert.ok(!first.reset(reply), `${type} 抢先触发旧通道 reset`);
      return reply;
    };
    assert.equal((await during('ping', { leaf_id })).type, 'pong');
    assert.partialDeepStrictEqual(await during('session_sync', { leaf_id, before: null }),
      { type: 'protocol_error', message: SESSION_WITHDRAW_BUSY });
    assert.partialDeepStrictEqual(await during('session_sync', { leaf_id: null, before: 2000 }),
      { type: 'protocol_error', message: SESSION_WITHDRAW_BUSY });
    assert.partialDeepStrictEqual(await other.send(other.message('post-tree must never execute', leaf_id)),
      { type: 'user_message_status', status: 'rejected', code: 'unavailable' });
    assert.partialDeepStrictEqual(await during('session_message_withdraw', { leaf_id, message_id: sent.receipt.message_id }),
      { type: 'action_error', error: SESSION_WITHDRAW_BUSY });
  } finally { writeFileSync(join(f.project, 'post-tree-release'), 'release'); }
  await first.done(query, plain);
  await other.pull(other.reset);
  assert.equal(f.inputs.length, 1);
  assert.ok(!entries().some(({ type, message }) => type === 'message' && JSON.stringify(message.content).includes('post-tree must never execute')));
});

test('400 KiB 合法正文保留正式安全投影，轻量撤回终态可经现有推送链路承载', async (t) => {
  const { first } = await world(t, { configureFixture: ({ agentDir }) => {
    const path = join(agentDir, 'models.json');
    const models = JSON.parse(readFileSync(path, 'utf8'));
    models.providers.fixture.models[0].contextWindow = 1024 * 1024;
    writeFileSync(path, JSON.stringify(models));
  } });
  const { leaf_id } = await first.hello();
  const text = 'x'.repeat(400 * 1024);
  const sent = await first.submit(text, leaf_id);
  const end = await first.end(sent.receipt);
  assert.deepEqual(userEvent(await first.history(end.leaf_id), sent.receipt.message_id).blocks, [{ type: 'text', text }]);
  await first.done(await first.start(sent.receipt.message_id, end.leaf_id), plain, { maxBytes: 1024 });
  assert.deepEqual(users(await first.history((await first.hello()).leaf_id)), []);
});

test('文件链接只接受当前分支正式助手原文的精确位置，撤回同时作废引用与在途传输', async (t) => {
  const text = '🔎 [脚本](<中文 脚本.py>) 与 [同名](../other.py)\n\n`[内联](../other.py)`\n\n[网页](https://example.com)';
  const { f, first } = await world(t, { modelReply: () => text });
  writeFileSync(join(f.project, '中文 脚本.py'), 'first');
  writeFileSync(join(f.scratch, 'other.py'), 'second');
  const ready = await first.hello();
  const { receipt } = await first.submit(text, ready.leaf_id);
  const end = await first.end(receipt);
  const events = await first.history(end.leaf_id);
  const event = events.find(item => item.kind === 'assistant');
  assert.equal(event.blocks[0].text, text);
  const reference = { event_id: event.event_id, block_index: 0, offset: text.indexOf('[脚本]') };
  const open = (fields = {}) => first.resource('file_reference_open', { reference: { ...reference, ...fields } });
  for (const fields of [{ event_id: receipt.message_id }, { block_index: 1 }, { offset: reference.offset + 1 },
    { offset: text.indexOf('[内联]') }, { offset: text.indexOf('[网页]') }]) {
    assert.partialDeepStrictEqual(await open(fields), { type: 'file_error', code: 'not_available' });
  }
  const other = await open({ offset: text.indexOf('[同名]') });
  assert.equal(other.file_name, 'other.py');
  const chunk = await first.read(other.transfer_id, Buffer.byteLength('second'));
  assert.equal(chunk.header.type, 'data');
  assert.equal(Buffer.from(chunk.bytes).toString(), 'second');
  assert.equal((await first.resource('file_close', { transfer_id: other.transfer_id })).type, 'file_closed');
  const opened = await open();
  assert.partialDeepStrictEqual(opened, { type: 'file_opened', file_name: '中文 脚本.py', reference });
  await first.done(await first.start(receipt.message_id, end.leaf_id), plain);
  await first.hello();
  assert.partialDeepStrictEqual((await first.read(opened.transfer_id, 1)).header,
    { type: 'read_error', code: 'invalid_transfer' });
  assert.partialDeepStrictEqual(await open(), { type: 'file_error', code: 'not_available' });
  assert.partialDeepStrictEqual(await first.resource('file_reference_open', { reference, resume_anchor: opened.resume_anchor }),
    { type: 'file_error', code: 'invalid_transfer' });
});

test('撤回清理两位 Owner 的旧文件传输和共享额度，重新握手仍能打开保留分支的原件', async (t) => {
  const { f, first, second } = await world(t);
  const other = await second();
  const path = join(f.project, 'phase3-sample.txt');
  const content = 'fixture publication survives withdrawal';
  writeFileSync(path, content);
  const ready = await first.hello(); await other.hello();
  const published = await first.submit('fixture-publish', ready.leaf_id);
  const publishedEnd = await first.end(published.receipt);
  const events = await first.history(publishedEnd.leaf_id);
  const publication = events.find(({ kind, payload }) => kind === 'custom' && payload.custom_type === PUBLISHED_FILE_TYPE);
  assert.ok(publication);
  const open = (ep) => ep.resource('file_open', { publication_id: publication.event_id });
  const transfers = [];
  for (let i = 0; i < 8; i++) {
    const ep = i % 2 === 0 ? first : other;
    const opened = await open(ep);
    assert.equal(opened.type, 'file_opened');
    transfers.push({ ep, id: opened.transfer_id });
  }
  assert.partialDeepStrictEqual(await open(first), { type: 'file_error', code: 'busy' });
  const removed = await first.submit('withdraw after publication', publishedEnd.leaf_id);
  const removedEnd = await first.end(removed.receipt);
  await first.done(await first.start(removed.receipt.message_id, removedEnd.leaf_id), plain);
  await other.pull(other.reset);
  await first.hello(); await other.hello();
  for (const { ep, id } of transfers) {
    assert.partialDeepStrictEqual((await ep.read(id, 1)).header,
      { type: 'read_error', code: 'invalid_transfer', transfer_id: id });
  }
  const reopened = [];
  for (const { ep } of transfers) {
    const result = await open(ep);
    assert.equal(result.type, 'file_opened');
    reopened.push({ ep, id: result.transfer_id });
  }
  const chunk = await reopened[0].ep.read(reopened[0].id, Buffer.byteLength(content));
  assert.equal(chunk.header.type, 'data');
  assert.equal(Buffer.from(chunk.bytes).toString(), content);
  for (const { ep, id } of reopened) {
    assert.partialDeepStrictEqual(await ep.resource('file_close', { transfer_id: id }), { type: 'file_closed', transfer_id: id });
  }
  assert.equal(readFileSync(path, 'utf8'), content);
});

async function upload(ep, upload_scope, file_name, preview) {
  const data = Buffer.from(`fixture file ${file_name}`);
  const upload_id = randomUUID();
  assert.equal((await ep.upload('attachment_begin', { upload_scope, upload_id, file_name, mime_type: preview ? 'image/jpeg' : 'text/plain', byte_length: data.length,
    sha256: createHash('sha256').update(data).digest('hex'), ...(preview ? { preview } : {}) })).status, 'receiving');
  assert.equal((await ep.upload('upload', { upload_scope, upload_id, offset: 0, bytes: data })).status, 'receiving');
  const result = await ep.upload('attachment_finish', { upload_scope, upload_id });
  assert.equal(result.status, 'complete');
  return result.attachment;
}

test('附件只回填发起 Owner 仍持有的合法引用，部分不可用和跨 Owner 均可继续导航', async (t) => {
  const { f, first, second, entries } = await world(t);
  const other = await second();
  const ready = await first.hello(); await other.hello();
  const { upload_scope } = await first.send(first.request('attachment_capabilities_request', { leaf_id: ready.leaf_id }));
  const preview = { mime_type: 'image/jpeg', data: 'AA==', byte_length: 1, width: 1, height: 1 };
  const { preview: keptPreview, ...kept } = await upload(first, upload_scope, 'kept.jpg', preview);
  assert.deepEqual(keptPreview, preview);
  const removed = await upload(first, upload_scope, 'removed.txt');
  const text = 'public attachment draft';
  const sent = await first.submit(text, ready.leaf_id, { attachment_ids: [kept.attachment_id, removed.attachment_id] });
  const { leaf_id } = await first.end(sent.receipt);
  const nativeEntry = entries().findLast((entry) => entry.type === 'message' && entry.message.role === 'user');
  const nativeText = typeof nativeEntry.message.content === 'string' ? nativeEntry.message.content : nativeEntry.message.content.find(({ type }) => type === 'text').text;
  const path = nativeText.split('\n').slice(1).map(JSON.parse).find(({ file_name }) => file_name === removed.file_name).path;
  assert.ok(path.startsWith(f.scratch + '/'));
  rmSync(path);
  const projected = userEvent(await first.history(leaf_id), sent.receipt.message_id);
  assert.deepEqual(projected.blocks, [{ type: 'text', text: `${text}\n${kept.file_name}\n${removed.file_name}` }]);
  const user = await first.start(sent.receipt.message_id, leaf_id);
  await first.done(user, { attachments_unavailable: true, attachments: { upload_scope, items: [kept] } });
  await other.pull(other.reset);
  const fresh = await first.hello(); await other.hello();
  const resent = await first.submit(text, fresh.leaf_id, { attachment_ids: [kept.attachment_id] });
  const resentEnd = await first.end(resent.receipt);
  const foreign = await other.start(resent.receipt.message_id, resentEnd.leaf_id);
  await other.done(foreign, { attachments_unavailable: true });
  assert.ok(first.reset(await first.pull((frame) => first.reset(frame) || frame.in_reply_to === foreign.id)));
  assert.equal(f.inputs.length, 2);
});

test('撤回附件后当前分支不再同步原文或提供原件；保留的附件仍可读，改发不带回旧记录', async (t) => {
  const { first, second, entries } = await world(t);
  const ready = await first.hello();
  const { upload_scope } = await first.send(first.request('attachment_capabilities_request', { leaf_id: ready.leaf_id }));
  const kept = await upload(first, upload_scope, 'kept.txt');
  const removed = await upload(first, upload_scope, 'withdrawn.txt');
  const initial = await first.submit('keep', ready.leaf_id, { attachment_ids: [kept.attachment_id] });
  const previous = await first.end(initial.receipt);
  const sent = await first.submit('withdrawn-original', previous.leaf_id, { attachment_ids: [removed.attachment_id] });
  const end = await first.end(sent.receipt);
  const oldEntries = entries();
  await first.done(await first.start(sent.receipt.message_id, end.leaf_id), {
    attachments_unavailable: false, attachments: { upload_scope, items: [removed] },
  });
  const other = await second();
  const open = ({ attachment_id }) => other.resource('file_attachment_open', { attachment_id });
  const checkBranch = async (expected) => {
    const { leaf_id, head_seq } = await other.hello();
    const events = await other.history(leaf_id);
    assert.deepEqual(users(events), expected);
    assert.deepEqual(events.map(event => event.event_seq), Array.from({ length: head_seq }, (_, i) => i + 1));
    const wire = JSON.stringify(events);
    assert.ok(!wire.includes('withdrawn-original') && !wire.includes(removed.attachment_id) && !wire.includes(sent.receipt.message_id));
    assert.ok(wire.includes(kept.attachment_id));
    assert.partialDeepStrictEqual(await open(removed), { type: 'file_error', code: 'not_available' });
    assert.equal((await open(kept)).type, 'file_opened');
  };
  await checkBranch([initial.receipt.message_id]);
  const edited = await first.submit('new-only', (await first.hello()).leaf_id);
  await first.end(edited.receipt);
  await checkBranch([initial.receipt.message_id, edited.receipt.message_id]);
  assert.deepEqual(entries().slice(0, oldEntries.length), oldEntries);
});

test('真实 Skill 回填使用展示投影，不下发原生路径和 Skill 文件内容', async (t) => {
  const { f, first } = await world(t);
  const skill = join(f.agentDir, 'skills', 'withdraw-fixture');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: withdraw-fixture\ndescription: isolated fixture skill\n---\nPrivate fixture skill definition\n');
  const ready = await first.hello();
  assert.equal((await first.send(first.request('session_reload', { leaf_id: ready.leaf_id }))).phase, 'accepted');
  await first.pull(({ type }) => type === 'session_reloaded');
  const input = '/skill:withdraw-fixture with args';
  const sent = await first.submit(input, ready.leaf_id);
  const end = await first.end(sent.receipt);
  assert.match(f.inputs[0].text, /Private fixture skill definition/);
  const event = userEvent(await first.history(end.leaf_id), sent.receipt.message_id);
  assert.deepEqual(event.blocks, [{ type: 'text', text: input }]);
  await first.done(await first.start(sent.receipt.message_id, end.leaf_id), plain);
});
