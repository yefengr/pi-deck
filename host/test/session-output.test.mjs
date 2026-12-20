import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeServerFrameV2, getUtf8ByteLengthV2, MAX_FRAME_BYTES } from '@pi-deck/protocol/session';
import { SessionOutput } from '../dist/worker/session-output.js';

const QUEUE_FRAMES = 128;
const QUEUE_BYTES = 1024 * 1024;
const DELTA_CHARS = 64 * 1024;
const scope = { session_id: 'session', leaf_id: 'leaf' };

function partial(delta, fields) {
  return Object.freeze({ protocol_version: 2, type: 'timeline_partial', ...scope,
    group_id: 'run', partial_id: 'block', kind: 'assistant', status: 'delta',
    ...(delta === undefined ? {} : { delta }), ...fields });
}

function slowOutput(hold = 1) {
  const gates = Array.from({ length: hold }, () => Promise.withResolvers());
  const emitted = [];
  let overflows = 0;
  const output = new SessionOutput(frame => {
    emitted.push(frame);
    return gates[emitted.length - 1]?.promise ?? Promise.resolve(true);
  }, () => { overflows += 1; });
  return { output, emitted, gates, get overflows() { return overflows; } };
}

test('首帧立即发送，多批高速增量只合并未派发队尾且逐字保留', async () => {
  for (const kind of ['assistant', 'thinking']) {
    const slow = slowOutput(2);
    const { output, emitted, gates } = slow;
    const lead = partial('即时', { kind });
    output.output(lead);
    assert.strictEqual(emitted[0], lead);

    const text = ['中', '\\"', '\u0000\n', '\uD83D', '', '\uDE00', '\uDC00\uD800'];
    const batch = Array.from({ length: 700 }, (_, i) => partial(text[i % text.length], { kind }));
    const firstText = batch.map(frame => frame.delta).join('');
    for (const frame of batch) output.output(frame);
    assert.deepEqual(emitted, [lead]);
    gates[0].resolve(true);
    await Promise.resolve();
    assert.equal(emitted.length, 2);
    const inFlight = emitted[1];
    assert.equal(inFlight.delta, firstText);

    for (const frame of batch) output.output(frame);
    assert.strictEqual(emitted[1], inFlight);
    assert.equal(inFlight.delta, firstText);
    assert.deepEqual(batch.map(frame => frame.delta), Array.from({ length: batch.length }, (_, i) => text[i % text.length]));
    const flushed = output.flush();
    gates[1].resolve(true);
    assert.equal(await flushed, true);
    assert.equal(slow.overflows, 0);
    assert.deepEqual(emitted, [lead, partial(firstText, { kind }), partial(firstText, { kind })]);
  }
});

test('不同身份、状态、工具、内容和正式事件保留各自帧及相对顺序', async (t) => {
  const tool = { kind: 'tool', tool: 'read', tool_call_id: 'call' };
  const formal = { ...scope, event_id: 'done', event_seq: 1, group_id: 'run', kind: 'run_end', status: 'complete', timestamp: 0 };
  const formalFrame = { protocol_version: 2, type: 'timeline_event', ...scope, event: formal };
  const cases = [
    ['会话', [partial('隔离', { session_id: 'other' })]],
    ['分支末端', [partial('隔离', { leaf_id: null })]],
    ['运行', [partial('隔离', { group_id: 'next-run' })]],
    ['内容槽', [partial('隔离', { partial_id: 'other-block' })]],
    ['增量类型', [partial('隔离', { kind: 'thinking' })]],
    ['状态', [partial('隔离', { status: 'running' }), partial('仍在运行', { status: 'running' })]],
    ['工具', [partial('隔离', tool), partial('工具继续', tool)]],
    ['结构化内容', [partial('隔离', { blocks: [] }), partial('结构化内容继续', { blocks: [] })]],
    ['无文本增量', [partial(undefined), partial(undefined)]],
    ['正式事件', [formalFrame]],
  ];
  for (const [name, barrier] of cases) {
    await t.test(name, async () => {
      const { output, emitted, gates } = slowOutput();
      const lead = partial('首帧');
      const before = partial('之前');
      const after = partial('之后');
      output.output(lead);
      output.output(before);
      for (const frame of barrier) {
        if (frame === formalFrame) output.timeline(formal);
        else output.output(frame);
      }
      output.output(after);
      gates[0].resolve(true);
      assert.equal(await output.flush(), true);
      assert.deepEqual(emitted, [lead, before, ...barrier, after]);
    });
  }
});

test('合并不会掩盖协议拒绝的未知字段', async () => {
  const { output, emitted, gates } = slowOutput();
  const lead = partial('首帧');
  const valid = partial('合法增量');
  for (const frame of [lead, valid, partial('非法增量', { unknown: true })]) output.output(frame);
  gates[0].resolve(true);
  assert.equal(await output.flush(), false);
  assert.deepEqual(emitted, [lead, valid]);
});

test('合并帧达到 64 Ki UTF-16 上限后立即退回普通排队', async () => {
  const { output, emitted, gates } = slowOutput();
  const content = '中'.repeat(DELTA_CHARS - 2);
  for (const delta of ['首帧', content, '\uD83D', '\uDE00', '超出一帧']) output.output(partial(delta));
  gates[0].resolve(true);
  assert.equal(await output.flush(), true);
  assert.deepEqual(emitted.map(frame => frame.delta), ['首帧', content + '😀', '超出一帧']);
  assert.equal(emitted[1].delta.length, DELTA_CHARS);
  assert.ok(encodeServerFrameV2(emitted[1]).byteLength <= MAX_FRAME_BYTES);
});

test('大量转义字符保持分帧，不合并成超出下游推送额度的大帧', async () => {
  const { output, emitted, gates } = slowOutput();
  const escaped = partial('\u0000'.repeat(DELTA_CHARS / 2));
  const frames = [partial('首帧'), escaped, escaped];
  for (const frame of frames) output.output(frame);
  gates[0].resolve(true);
  assert.equal(await output.flush(), true);
  assert.deepEqual(emitted, frames);
});

function fillByteBudget(output) {
  const large = '\u0000'.repeat(42_000);
  const fillers = Array.from({ length: 4 }, (_, i) => partial(large, { partial_id: `filler-${i}` }));
  const tail = partial('\uD83D');
  const padFields = { partial_id: 'pad' };
  const padBytes = QUEUE_BYTES - [...fillers, tail, partial('', padFields)]
    .reduce((bytes, frame) => bytes + getUtf8ByteLengthV2(frame), 0);
  const pad = partial('\u0000'.repeat(Math.floor(padBytes / 6)) + 'a'.repeat(padBytes % 6), padFields);
  const frames = [...fillers, pad, tail];
  assert.equal(frames.reduce((bytes, frame) => bytes + getUtf8ByteLengthV2(frame), 0), QUEUE_BYTES);
  for (const frame of frames) output.output(frame);
  return frames;
}

test('总字节按 JSON 实际大小计算：在途占预算，跨片段代理对回收转义字节', async () => {
  const within = slowOutput();
  const frames = fillByteBudget(within.output);
  within.output.output(partial('\uDE00"')); // 合成代理对节省 2 字节，恰好容纳一个转义引号。
  assert.equal(within.overflows, 0);
  within.gates[0].resolve(true);
  assert.equal(await within.output.flush(), true);
  assert.deepEqual(within.emitted, [...frames.slice(0, -1), partial('😀"')]);
  assert.equal(within.emitted.reduce((bytes, frame) => bytes + encodeServerFrameV2(frame).byteLength, 0), QUEUE_BYTES);

  const beyond = slowOutput();
  const [inFlight] = fillByteBudget(beyond.output);
  beyond.output.output(partial('\uDE00"a'));
  assert.equal(beyond.overflows, 1);
  beyond.gates[0].resolve(true);
  assert.equal(await beyond.output.flush(), false);
  assert.deepEqual(beyond.emitted, [inFlight]);
});

test('满 128 个待发送槽仍允许队尾合并，新增帧则保留 overflow 回退', async () => {
  for (const merge of [true, false]) {
    const slow = slowOutput();
    const lead = partial('首帧');
    const frames = Array.from({ length: QUEUE_FRAMES }, (_, i) => partial('积压', { partial_id: String(i) }));
    slow.output.output(lead);
    for (const frame of frames) slow.output.output(frame);
    assert.equal(slow.overflows, 0);
    const last = { partial_id: String(QUEUE_FRAMES - 1) };
    slow.output.output(partial('后续', merge ? last : { partial_id: 'different' }));
    assert.equal(slow.overflows, merge ? 0 : 1);
    slow.gates[0].resolve(true);
    assert.equal(await slow.output.flush(), merge);
    assert.deepEqual(slow.emitted, merge ? [lead, ...frames.slice(0, -1), partial('积压后续', last)] : [lead]);
  }
});

test('主动 stop 或发送失败都清空待发送增量，且不触发 overflow', async () => {
  for (const stop of [true, false]) {
    const slow = slowOutput();
    const lead = partial('在途');
    for (const frame of [lead, partial('待发送'), partial('合并')]) slow.output.output(frame);
    if (stop) slow.output.stop();
    slow.gates[0].resolve(stop);
    assert.equal(await slow.output.flush(), false);
    slow.output.output(partial('停止后'));
    assert.deepEqual(slow.emitted, [lead]);
    assert.equal(slow.overflows, 0);
  }
});
