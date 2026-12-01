import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sequenceTimelineProjections } from '../dist/worker/timeline/sequence.js';

function user(id, timestamp) {
  return { event_id: id, message_id: id, timestamp, session_id: 'session', leaf_id: 'leaf', group_id: 'turn',
    kind: 'user', blocks: [{ type: 'text', text: 'same text' }], origin: 'extension', delivery: 'normal', status: 'committed' };
}

const first = { branchPosition: 2, event: user('user-1', 31) };
const second = { branchPosition: 9, event: user('user-2', 18) };

test('正式事件按原生分支顺序编号，不按时间、文本或恢复的遍历顺序', () => {
  const recovered = sequenceTimelineProjections([second, first]);
  assert.deepEqual(recovered.map(({ event_id, event_seq }) => [event_id, event_seq]), [['user-1', 1], ['user-2', 2]]);
  assert.equal(first.event.event_seq, undefined);
  assert.deepEqual(sequenceTimelineProjections([]), []);
});

test('不同恢复路径指向同一正式目标时拒绝投影', () => {
  assert.throws(() => sequenceTimelineProjections([first, { ...second, branchPosition: first.branchPosition }]), /duplicate formal target/);
  assert.throws(() => sequenceTimelineProjections([first, { ...second, event: first.event }]), /duplicate formal target/);
  assert.throws(() => sequenceTimelineProjections([{ ...first, event: { ...first.event, message_id: 'wrong' } }]));
});
