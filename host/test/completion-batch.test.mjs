import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { parseWorkerMessage } from '../dist/daemon/supervisor-ipc.js';
import { CompletionTracker } from '../dist/worker/completion-tracker.js';
import { WorkspaceActivity } from '../dist/worker/workspace-activity.js';

test('批次 IPC 严格拒绝多余字段、过长预览、不可能的结算状态和越界换支证据', () => {
  const candidate = { kind: 'run', resultId: 'end', groupId: 'group', status: 'complete', empty: false, preview: '正文' };
  const valid = { type: 'completion_batch', sessionId: randomUUID(), seq: 1, batchId: randomUUID(), executionId: randomUUID(),
    phase: 'settled', cancelled: false, pending: false, candidate };
  assert.deepEqual(parseWorkerMessage(valid), valid);
  const validFault = { ...valid, candidate: { kind: 'fault', resultId: randomUUID(), reason: 'startup' } };
  assert.deepEqual(parseWorkerMessage(validFault), validFault);
  for (const extra of [{ seq: 0 }, { seq: 1.5 }, { pending: true }, { input: 'private' }, { retainedResultIds: [] },
    { candidate: { ...candidate, owner: 'private' } }, { candidate: { ...candidate, preview: 'a\nb' } },
    { candidate: { ...candidate, preview: '🌎'.repeat(251) } }, { phase: 'invalidated', retainedResultIds: Array(129).fill('a') },
    { candidate: { ...validFault.candidate, reason: 'blocked' } }, { candidate: { ...validFault.candidate, resultId: 'plain' } }]) {
    assert.equal(parseWorkerMessage({ ...valid, ...extra }), null);
  }
});

test('已到 SDK 结算但正式结束标记未发布时继续等待；只接受本次登记的 ID，明确失效才可空结算', () => {
  const messages = [];
  const sessionId = randomUUID();
  const tracker = new CompletionTracker(sessionId, () => ({ pending: false, busy: false }), snapshot => messages.push(snapshot));
  const end = { kind: 'run_end', event_id: 'current', group_id: 'group', session_id: sessionId, status: 'complete' };
  tracker.start(end.group_id);
  tracker.ending(end.group_id, end.event_id);
  tracker.settled();
  tracker.published({ ...end, event_id: 'history' }, []);
  assert.equal(messages.some(message => message.phase === 'settled'), false);
  tracker.published(end, [{ kind: 'assistant', group_id: 'group', status: 'complete', blocks: [{ type: 'text', text: '中途' }] },
    { kind: 'tool', group_id: 'group' }, { kind: 'assistant', group_id: 'group', status: 'complete',
      blocks: [{ type: 'thinking', text: '不外发' }] }, end]);
  assert.equal(messages.at(-1).phase, 'settled');
  assert.deepEqual(messages.at(-1).candidate, { kind: 'run', resultId: 'current', groupId: 'group', status: 'complete', empty: false });
  tracker.published(end, []);
  tracker.start('next');
  tracker.ending('next', 'lost');
  tracker.settled();
  tracker.discarded('lost');
  assert.equal(messages.filter(message => message.phase === 'settled').length, 2);
  assert.equal(messages.at(-1).candidate, undefined);
});

test('回放链提前退出只归还本链待回放数，不能解除仍在并发预检的工作区忙闲保护', async () => {
  const activity = new WorkspaceActivity({ isStreaming: false });
  const other = Promise.withResolvers();
  const parallel = activity.track(() => other.promise);
  try {
    await assert.rejects(activity.track(async () => {
      activity.observe({ type: 'agent_start' });
      activity.observe({ type: 'agent_end' });
      await activity.track(async () => {});
      await activity.track(async () => {});
      activity.observe({ type: 'agent_settled' });
      await activity.track(async () => { throw new Error('replay rejected'); });
    }), /replay rejected/);
    assert.equal(activity.hasPendingRun, true);
    assert.equal(activity.busy, true);
  } finally { other.resolve(); await parallel; }
  assert.equal(activity.busy, false);
});
