import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionRevocations } from '../dist/daemon/session-revocations.js';
import { parseWorkerMessage, revokeSchema } from '../dist/daemon/supervisor-ipc.js';

const a = Buffer.alloc(32, 5).toString('base64');
const b = Buffer.alloc(32, 6).toString('base64');

test('撤权严格匹配 owner 和正序号，无额外字段', () => {
  const message = { type: 'revoke', ownerId: a, serial: 1 };
  const ack = { ...message, type: 'revoke_ack' };
  assert.deepEqual(parseWorkerMessage(ack), ack);
  assert.ok(revokeSchema.safeParse(message).success);
  for (const patch of [{ serial: 0 }, { serial: 1.5 }, { serial: undefined }, { serial: 2 ** 53 }, { ownerId: 'bad' }, { more: true }]) {
    assert.equal(parseWorkerMessage({ ...ack, ...patch }), null);
    assert.equal(revokeSchema.safeParse({ ...message, ...patch }).success, false);
  }
});

test('失去撤权确认仅阻塞该端；有界重送同序号，旧回执不可释放新隔离', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = new SessionRevocations();
  const sent = [];
  const send = message => { assert.ok(gate.blocked(a)); sent.push(message); };
  gate.begin(a, send);
  assert.equal(gate.blocked(b), false);
  gate.begin(a, send);
  gate.acknowledge(a, 1);
  gate.acknowledge(b, 2);
  for (let i = 0; i < 6; i++) t.mock.timers.tick(2000);
  assert.deepEqual(sent.map(message => message.serial), [1, 2, 2, 2]);
  assert.equal(gate.blocked(a), true);
  gate.acknowledge(a, 2);
  assert.equal(gate.blocked(a), false);
  gate.begin(a, send);
  gate.dispose();
  t.mock.timers.tick(5000);
  assert.equal(sent.length, 5);
});
