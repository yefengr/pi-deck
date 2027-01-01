import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { decodeControlEvent } from '@pi-air/protocol/control';
import { decodeServerFrameV2 } from '@pi-air/protocol/session';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

// 退出只发生在临时 HOME 中加载本扩展的隔离 Worker。用文件栅栏让父进程先核实目标阶段。
const extension = `import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
export default pi => {
  const path = name => join(process.env.PI_CODING_AGENT_DIR, name);
  async function exitAt(stage) {
    writeFileSync(path(stage), 'ready');
    const deadline = Date.now() + 12000;
    while (!existsSync(path('exit')) && Date.now() < deadline) await delay(10);
    if (existsSync(path('exit'))) process.exit(23);
  }
  pi.on('input', async event => {
    if (event.text === 'exit-preflight') await exitAt('preflight');
  });
  pi.on('agent_settled', async () => {
    if (existsSync(path('exit-settling'))) await exitAt('settling');
    if (!existsSync(path('chain')) || existsSync(path('replayed'))) return;
    writeFileSync(path('replayed'), 'yes');
    pi.sendUserMessage('deferred fixture-hold');
  });
};`;

function decode(packet) {
  if (packet.type === 'route' && packet.purpose === 'session') return decodeServerFrameV2(Buffer.from(packet.ct, 'base64'));
}

async function world(t, retry = false) {
  const f = await fixture(t, { extension });
  const mark = name => writeFileSync(join(f.agentDir, name), 'yes');
  const entered = name => eventually(() => existsSync(join(f.agentDir, name)));
  if (retry) {
    const path = join(f.agentDir, 'settings.json');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')),
      retry: { enabled: true, maxRetries: 2, baseDelayMs: 4000, maxAgentDelayMs: 5000, provider: { maxRetries: 0 } } }));
  }
  const { project_id } = await f.cli('project', 'add', f.project);
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  await subscribe(owner, f.device);
  const command = (type, fields) => control(owner, f, generation, type, fields);
  const { slot } = await command('start_slot', { project_id });
  const { leaf_id } = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1 }));
  const request = (type, fields, opts) => session(owner, f, slot, sessionFrame(slot, type, { leaf_id, ...fields }), opts);
  const send = async text => {
    const client_request_id = randomUUID();
    assert.equal((await request('user_message', { text, client_request_id })).status, 'received');
    return client_request_id;
  };
  const push = async match => decode(await owner.next(packet => {
    const frame = decode(packet);
    return !!frame && match(frame);
  }, 8000));
  const end = async () => (await push(frame => frame.type === 'timeline_event' && frame.event.kind === 'run_end')).event;
  const receipt = id => push(frame => frame.type === 'user_message_status' && frame.client_request_id === id && frame.status === 'committed');
  const page = () => command('completion_list', { slot_ids: [slot.slot_id] });
  const changed = revision => owner.next(packet => {
    if (packet.type !== 'route' || packet.purpose !== 'control') return false;
    try {
      const event = decodeControlEvent(packet.ct);
      return event.type === 'completions_changed' && event.revision === revision;
    } catch { return false; }
  }, 8000);
  const record = async () => {
    await changed(1);
    const [result] = (await page()).items;
    assert.partialDeepStrictEqual(result, { project_id, slot_id: slot.slot_id, session_id: slot.session_id, revision: 1, unread: true });
    assert.equal(Object.hasOwn(result, 'preview'), false);
    assert.equal(Object.hasOwn(result, 'notification'), false);
    return result;
  };
  const saved = () => f.state().slots.find(candidate => candidate.slot_id === slot.slot_id);
  return { f, slot, mark, entered, send, request, push, end, receipt, page, record, saved, command, changed };
}

test('真实 Worker：settled 回放、FIFO 与已读控制链只提交最后一个正式结果', { timeout: 35000 }, async t => {
  const w = await world(t);
  w.mark('chain');
  try {
    const first = await w.receipt(await w.send('first fixture-hold'));
    const initial = await eventually(() => w.f.inputs[0]?.release);
    const tail = await w.send('tail fixture-hold');
    initial();
    assert.equal((await w.end()).group_id, first.group_id);
    const deferred = await eventually(() => w.f.inputs[1]?.release);
    assert.match(w.f.inputs[1].text, /deferred/);
    assert.deepEqual(await w.page(), { revision: 0, items: [] });
    deferred();
    const replay = await w.end();
    const last = await w.receipt(tail);
    assert.notEqual(last.group_id, replay.group_id);
    const release = await eventually(() => w.f.inputs[2]?.release);
    assert.deepEqual(await w.page(), { revision: 0, items: [] });
    release();
    const end = await w.end();
    const record = await w.record();
    assert.partialDeepStrictEqual(record, { kind: 'run', group_id: last.group_id, result_id: end.event_id, status: 'complete', empty: false });
    const { slot_id, session_id, result_id, revision } = record;
    const [, read] = await Promise.all([w.changed(2), w.command('completion_read', { slot_id, session_id, result_id, revision })]);
    assert.deepEqual(read, { revision: 2, items: [{ ...record, unread: false, revision: 2 }] });
    assert.deepEqual(await w.page(), read);
  } finally { for (const input of w.f.inputs) if (!input.outputClosed) input.release?.(); }
});

test('真实 Worker：取消重试只生成可见的中断结果，不把中间模型失败当作最终错误', { timeout: 30000 }, async t => {
  const w = await world(t, true);
  assert.equal(await w.request('retry_subscribe', {}, { awaitResult: false }), 'accepted');
  const { group_id } = await w.receipt(await w.send('fixture-retry-twice'));
  const { subscription_id, retry_id } = await w.push(frame => frame.type === 'retry_state' && frame.status === 'waiting');
  assert.deepEqual(await w.page(), { revision: 0, items: [] });
  assert.equal((await w.request('retry_cancel', { subscription_id, retry_id })).result, 'accepted');
  const end = await w.end();
  assert.equal(end.status, 'interrupted');
  assert.partialDeepStrictEqual(await w.record(), { kind: 'run', group_id, result_id: end.event_id, status: 'interrupted', empty: false });
  assert.equal(w.f.inputs.length, 1);
});

for (const stage of ['preflight', 'settling', 'cancelled-with-queue']) {
  test(`真实 Worker 意外退出：${stage} 按清理前最后一份快照结算`, { timeout: 30000 }, async t => {
    const w = await world(t);
    let end;
    try {
      if (stage === 'preflight') {
        await w.send('exit-preflight');
        await w.entered('preflight');
        assert.equal(w.f.inputs.length, 0);
      } else {
        w.mark('exit-settling');
        const cancel = stage === 'cancelled-with-queue';
        const { group_id } = await w.receipt(await w.send(cancel ? 'cancel fixture-hold' : 'normal'));
        if (cancel) {
          await eventually(() => w.f.inputs[0]?.release);
          await w.send('pending');
          assert.equal((await w.request('cancel', { group_id })).type, 'cancelled');
        }
        await w.entered('settling');
        end = await w.end();
        assert.equal(end.status, cancel ? 'interrupted' : 'complete');
      }
      assert.deepEqual(await w.page(), { revision: 0, items: [] });
    } finally { w.mark('exit'); }
    await eventually(() => w.saved().state === 'unknown');
    const record = await w.record();
    if (stage === 'settling') assert.partialDeepStrictEqual(record, { kind: 'run', status: 'complete', result_id: end.event_id });
    else assert.partialDeepStrictEqual(record, { kind: 'fault', reason: 'blocked' });
    assert.deepEqual(await w.page(), { revision: 1, items: [record] });
  });
}
