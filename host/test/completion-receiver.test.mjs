import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { CompletionReceiver } from '../dist/daemon/completion-receiver.js';

function setup() {
  const completions = [], invalidated = [];
  const receiver = new CompletionReceiver((...args) => completions.push(args), (...args) => invalidated.push(args));
  const frame = { type: 'completion_batch', sessionId: randomUUID(), seq: 1, batchId: randomUUID(), executionId: randomUUID(),
    phase: 'running', pending: false, cancelled: false };
  return { receiver, frame, completions, invalidated };
}
const candidate = { kind: 'run', status: 'complete', resultId: 'end', groupId: 'group', empty: false };

test('先 exit 后排空：保留通道中最后的正式结果，丢弃迟到旧序号，只结算一次', () => {
  const { receiver, frame, completions } = setup();
  receiver.receive(frame);
  receiver.exit();
  assert.equal(completions.length, 0);
  receiver.receive({ ...frame, phase: 'settling', seq: 3, candidate });
  receiver.receive({ ...frame, seq: 2, pending: true });
  assert.equal(completions.length, 0);
  receiver.drain();
  receiver.exit();
  receiver.receive({ ...frame, seq: 4, phase: 'settled', candidate });
  assert.deepEqual(completions, [[frame.sessionId, candidate, false]]);
});

test('先断开 IPC 不推定崩溃；已取消的主轮不掩盖尚待交接的工作', () => {
  const { receiver, frame, completions } = setup();
  receiver.receive({ ...frame, phase: 'waiting', cancelled: true, pending: true, candidate });
  receiver.drain();
  assert.equal(completions.length, 0);
  receiver.exit();
  assert.equal(completions.length, 1);
  assert.equal(completions[0][1].reason, 'blocked');
  assert.equal(completions[0][2], false);
});

test('换支、取消、主动停机、证据不明或已经收尾，退出都不重复提醒', () => {
  for (const state of ['invalidated', 'cancelled', 'stop', 'settling', 'settled']) {
    const { receiver, frame, completions, invalidated } = setup();
    receiver.receive(frame);
    if (state === 'stop') receiver.stop();
    else if (state === 'cancelled') receiver.receive({ ...frame, seq: 2, cancelled: true });
    else if (state === 'invalidated') receiver.receive({ ...frame, seq: 2, phase: state, retainedResultIds: ['end'] });
    else receiver.receive({ ...frame, seq: 2, phase: state });
    receiver.drain();
    receiver.exit();
    assert.deepEqual(invalidated, state === 'invalidated' ? [[frame.sessionId, ['end']]] : []);
    assert.equal(completions.length, 0, state);
  }
});
