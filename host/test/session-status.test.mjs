import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeServerFrameV2, encodeServerFrameV2 } from '@pi-deck/protocol/session';
import { readSessionStatus } from '../dist/worker/timeline/session-status-data.js';
import { SessionStatusService } from '../dist/worker/timeline/session-status-service.js';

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
