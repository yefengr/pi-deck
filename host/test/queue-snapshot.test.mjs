import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { decodeServerFrameV2, encodeServerFrameV2 } from '@pi-deck/protocol/session';
import { QueuePublisher, queueFrames } from '../dist/worker/queue-snapshot.js';
import { PushQueue } from '../dist/worker/push-queue.js';

const scope = { session_id: 's', leaf_id: null };
const row = { id: 'q', sender_ref: 'source', editable: true, insertable: true, created_at: 1, attachment_count: 0 };
const long = '文本🍪'.repeat(40960);

for (const text of [long, '\u0000'.repeat(240 * 1024)]) {
  test(`单条 ${Buffer.byteLength(text)} 字节经实际推送队列分片、解码和无损组装`, async () => {
    const received = [];
    const transport = new PushQueue(async ({ id, ct }) => {
      received.push(decodeServerFrameV2(Buffer.from(ct, 'base64')));
      transport.acknowledge(id, true);
    });
    const items = [{ ...row, text }, { ...row, id: 'tail', text: '尾项' }];
    for (const frame of queueFrames(scope, 1, items)) assert.ok(await transport.output('a', frame));
    assert.ok(received.length > 2);
    assert.ok(received.every((frame, index) => frame.chunk_index === index && frame.final === (index === received.length - 1)));
    assert.ok(received.slice(0, -2).every(frame => frame.items[0].more && frame.items[0].text.isWellFormed()));
    assert.equal(received.slice(0, -1).map(frame => frame.items[0].text).join(''), text);
    assert.deepEqual(received.at(-1).items, [items[1]]);
    transport.dispose();
  });
}

test('慢端只接收最新一轮，失败在心跳补齐；撤权不再续传旧片', async () => {
  const sent = [];
  let text = long;
  let pending;
  const pub = new QueuePublisher((_, rev) => queueFrames(scope, rev, [{ ...row, text }]), async (_, frame) => {
    sent.push(frame);
    return new Promise(resolve => { pending = resolve; });
  });
  pub.publish('a');
  for (let i = 0; i < 20; i++) { text = String(i); pub.publish('a'); }
  assert.equal(sent.length, 1);
  pending(true); await tick();
  assert.equal(sent[1].items[0].text, '19');
  pending(false); await tick();
  pub.renew('a');
  assert.deepEqual(sent.map(f => f.snapshot_id), ['1', '2', '3']);
  assert.ok(encodeServerFrameV2(sent.at(-1)));
  pub.publish('a'); pub.forget('a'); pending(true); await tick();
  pub.renew('a');
  assert.equal(sent.length, 3);
});
