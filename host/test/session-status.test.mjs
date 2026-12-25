import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeServerFrameV2, encodeServerFrameV2 } from '@pi-deck/protocol/session';
import { readSessionStatus } from '../dist/worker/timeline/session-status-data.js';
import { DISCARD_STATUS, SessionStatusService } from '../dist/worker/timeline/session-status-service.js';

const model = {
  id: 'model-a', name: 'Model A', provider: 'fixture', reasoning: true, contextWindow: 32_768,
  input: ['text', 'image'], baseUrl: 'http://127.0.0.1:1/private', headers: { 'X-Fixture': 'not-for-wire' },
};
const projectedModel = {
  id: 'model-a', name: 'Model A', provider: 'fixture', reasoning: true, context_window: 32_768, vision: true,
};
function context(fields = {}) {
  return {
    sessionManager: { getEntries: () => [], getLeafId: () => 'leaf', getSessionId: () => 'session' },
    getContextUsage: () => undefined,
    ...fields,
  };
}
const snapshot = (ctx) => readSessionStatus(ctx, true, [], null);

test('session status reports only the available SDK model and thinking level', () => {
  const { status } = snapshot(context({ model, thinkingLevel: 'off' }));
  assert.deepEqual(status.model, projectedModel);
  assert.equal(status.thinking_level, 'off');
  const withoutModel = snapshot(context({ thinkingLevel: 'medium' })).status;
  assert.equal(Object.hasOwn(withoutModel, 'model'), false);
  assert.equal(withoutModel.thinking_level, 'medium');
  const unavailable = snapshot(context()).status;
  assert.equal(Object.hasOwn(unavailable, 'model'), false);
  assert.equal(Object.hasOwn(unavailable, 'thinking_level'), false);
});

test('session status pushes model and thinking-only changes without resending identical snapshots', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const session = context({ model, thinkingLevel: 'medium' });
  const service = new SessionStatusService(() => snapshot(session));
  t.after(() => service.dispose());
  const sent = [];
  const binding = service.bind(() => true, (frame) => {
    sent.push(decodeServerFrameV2(encodeServerFrameV2(frame)));
    return true;
  });
  binding.subscribe({ protocol_version: 2, type: 'session_status_subscribe', id: 'status-1',
    channel_id: 'viewer', session_id: 'session', leaf_id: 'leaf' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].in_reply_to, 'status-1');
  assert.deepEqual(sent[0].status.model, projectedModel);
  assert.equal(sent[0].status.thinking_level, 'medium');

  session.thinkingLevel = 'high';
  service.changed();
  t.mock.timers.tick(500);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].in_reply_to, undefined);
  assert.equal(sent[1].status.thinking_level, 'high');

  session.model = { ...model, id: 'model-b', name: 'Model B', input: ['text'] };
  service.changed();
  t.mock.timers.tick(500);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2].status.model, { ...projectedModel, id: 'model-b', name: 'Model B', vision: false });
  assert.equal(sent[2].status.thinking_level, 'high');

  service.changed();
  t.mock.timers.tick(500);
  assert.equal(sent.length, 3);
});

const subscribe = (binding, channel) => binding.subscribe({ protocol_version: 2, type: 'session_status_subscribe',
  id: `status-${channel}`, channel_id: channel, session_id: 'session', leaf_id: 'leaf' });

test('切组期间废弃已在读的状态，不采样中间值，切组结束后向原订阅和新订阅发布实际值', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const slow = Promise.withResolvers();
  const session = context({ model, thinkingLevel: 'medium' });
  const settled = { groupId: 'dea33140-7d68-4e63-982f-77012a1ba840', stale: false, channel: 'settled' };
  let reads = 0;
  const service = new SessionStatusService(() => {
    reads += 1;
    if (reads === 2) return slow.promise;
    const sample = snapshot(session);
    if (reads > 2) sample.status.provider_binding = settled;
    return sample;
  });
  t.after(() => service.dispose());
  const sent = [];
  const binding = service.bind(() => true, (frame) => { sent.push(decodeServerFrameV2(encodeServerFrameV2(frame))); return true; });
  subscribe(binding, 'first');
  service.changed();
  t.mock.timers.tick(500);
  assert.equal(reads, 2);

  const finishChange = service.beginConfigurationChange();
  subscribe(binding, 'second');
  session.model = { ...model, id: 'model-b' };
  const torn = snapshot(session);
  torn.status.provider_binding = { groupId: null, stale: true, channel: 'obsolete' };
  slow.resolve(torn);
  await slow.promise;
  t.mock.timers.tick(2_000);
  assert.equal(reads, 2);
  assert.deepEqual(sent.map(({ target_channel_id }) => target_channel_id), ['first']);

  session.thinkingLevel = 'high';
  finishChange();
  assert.equal(reads, 3);
  assert.deepEqual(sent.slice(1).map((frame) => [frame.type, frame.target_channel_id, frame.in_reply_to,
    frame.status.model.id, frame.status.thinking_level, frame.status.provider_binding]), [
    ['session_status', 'first', undefined, 'model-b', 'high', settled],
    ['session_status', 'second', 'status-second', 'model-b', 'high', settled],
  ]);
  service.changed();
  const finishNextChange = service.beginConfigurationChange();
  t.mock.timers.tick(1_000);
  assert.equal(reads, 3);
  finishNextChange();
  assert.equal(reads, 4);
  assert.equal(sent.length, 3);
});

test('采样丢弃和配置代际变化都会重算；真实读取失败仍报告并关闭订阅', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const stale = Promise.withResolvers();
  const current = snapshot(context({ model, thinkingLevel: 'high' }));
  const samples = [stale.promise, DISCARD_STATUS, current, null];
  const service = new SessionStatusService(() => samples.shift());
  t.after(() => service.dispose());
  const sent = [];
  const binding = service.bind(() => true, (frame) => { sent.push(frame); return true; });
  subscribe(binding, 'viewer');
  service.configurationChanged();
  stale.resolve(snapshot(context({ model, thinkingLevel: 'medium' })));
  await stale.promise;
  assert.deepEqual(sent, []);
  t.mock.timers.tick(500);
  assert.deepEqual(sent, []);
  t.mock.timers.tick(500);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].in_reply_to, 'status-viewer');
  assert.equal(sent[0].status.thinking_level, 'high');

  service.changed();
  t.mock.timers.tick(500);
  assert.deepEqual(sent[1], { protocol_version: 2, type: 'protocol_error', target_channel_id: 'viewer',
    in_reply_to: 'status-viewer', code: 'internal_error', message: 'Session status is unavailable.' });
  service.changed();
  t.mock.timers.tick(500);
  assert.equal(sent.length, 2);
});
