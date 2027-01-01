import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { parseWorkerMessage } from '../dist/daemon/supervisor-ipc.js';
import { CompletionTracker } from '../dist/worker/completion-tracker.js';
import { WorkspaceActivity } from '../dist/worker/workspace-activity.js';

const notification = { title: '确认方案', message: '正文' };
const toolCall = (id, args = notification) => ({ type: 'toolCall', name: 'notify_user', id, arguments: args });
const assistant = (...content) => ({ role: 'assistant', stopReason: 'toolUse', content });
const result = (id, value = notification) => ({ role: 'toolResult', toolName: 'notify_user', toolCallId: id,
  isError: false, details: { notification: value } });

test('批次 IPC 严格拒绝多余字段、不合法申请、不可能的结算状态和越界换支证据', () => {
  const candidate = { kind: 'run', resultId: 'end', groupId: 'group', status: 'complete', empty: false, notification };
  const valid = { type: 'completion_batch', sessionId: randomUUID(), seq: 1, batchId: randomUUID(), executionId: randomUUID(),
    phase: 'settled', cancelled: false, pending: false, candidate };
  assert.deepEqual(parseWorkerMessage(valid), valid);
  const validFault = { ...valid, candidate: { kind: 'fault', resultId: randomUUID(), reason: 'startup' } };
  assert.deepEqual(parseWorkerMessage(validFault), validFault);
  for (const extra of [{ seq: 0 }, { seq: 1.5 }, { pending: true }, { input: 'private' }, { retainedResultIds: [] },
    { candidate: { ...candidate, owner: 'private' } }, { candidate: { ...candidate, preview: 'a\nb' } },
    ...['error', 'interrupted'].map(status => ({ candidate: { ...candidate, status } })),
    { candidate: { ...validFault.candidate, notification } },
    ...[null, { title: '标题' }, { ...notification, unknown: true }, { ...notification, message: 'a\nb' },
      { ...notification, title: ' 标题' }, { ...notification, title: '不安全/路径' }, { ...notification, message: '🌎'.repeat(251) }]
      .map(value => ({ candidate: { ...candidate, notification: value } })),
    { phase: 'invalidated', retainedResultIds: Array(129).fill('a') },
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
  tracker.turnEnded('group', assistant(toolCall('n')), [result('n')]);
  tracker.ending(end.group_id, end.event_id);
  tracker.settled();
  tracker.published({ ...end, event_id: 'history' }, []);
  assert.equal(messages.some(message => message.phase === 'settled'), false);
  tracker.published(end, [{ kind: 'assistant', group_id: 'group', status: 'complete', blocks: [{ type: 'text', text: '中途' }] },
    { kind: 'tool', group_id: 'group' }, { kind: 'assistant', group_id: 'group', status: 'complete',
      blocks: [{ type: 'thinking', text: '不外发' }] }, end]);
  assert.equal(messages.at(-1).phase, 'settled');
  assert.deepEqual(messages.at(-1).candidate, { kind: 'run', resultId: 'current', groupId: 'group', status: 'complete', empty: false, notification });
  tracker.published(end, []);
  tracker.start('next');
  tracker.ending('next', 'lost');
  tracker.settled();
  tracker.discarded('lost');
  assert.equal(messages.filter(message => message.phase === 'settled').length, 2);
  assert.equal(messages.at(-1).candidate, undefined);
});

test('只按当前组直接调用顺序核对成功的同名同 ID 回执；坏结果、普通工具和空轮不覆盖有效值', () => {
  const frames = [];
  const tracker = new CompletionTracker('session', () => ({ pending: false, busy: false }), frame => frames.push(frame));
  const other = { title: '其他', message: '不要使用' };
  const wrong = toolCall('x', other), receipt = result('x', other);
  tracker.start('group');
  tracker.turnEnded('group', assistant(wrong, toolCall('ok'), toolCall('failed', other)),
    [result('ok'), { ...result('failed', other), isError: true }, receipt]);
  tracker.turnEnded('other', assistant(wrong), [receipt]);
  for (const stopReason of ['error', 'aborted', 'length']) {
    tracker.turnEnded('group', { ...assistant(wrong), stopReason }, [receipt]);
  }
  for (const field of [{ isError: undefined }, { role: 'user' }, { toolName: 'other' }, { toolCallId: 'other' },
    { details: null }, { details: { notification: { ...other, message: '非原参数' } } }, { details: { notification: { ...other, title: ' 其他' } } }]) {
    tracker.turnEnded('group', assistant(wrong), [{ ...receipt, ...field }]);
  }
  tracker.turnEnded('group', assistant({ ...wrong, name: 'another_tool' }), [receipt]);
  tracker.turnEnded('group', assistant(wrong), []);
  tracker.turnEnded('group', assistant(), [receipt]);
  tracker.turnEnded('group', assistant(wrong, wrong), [receipt]);
  tracker.turnEnded('group', assistant(wrong), [receipt, receipt]);
  tracker.ending('group', 'end');
  tracker.published({ group_id: 'group', session_id: 'session', event_id: 'end', status: 'complete' }, []);
  tracker.settled();
  assert.deepEqual(frames.at(-1).candidate.notification, notification);
  assert.equal(frames.at(-1).candidate.empty, true);
});

test('仅实际读入同组用户消息才清掉申请，允许后续重新申请；不明或撤销后不复用', () => {
  for (const step of ['other', 'user', 'replace', 'cancel', 'unknown', 'invalidate', 'freeze']) {
    const frames = [];
    const tracker = new CompletionTracker('s', () => ({ pending: false, busy: false }), frame => frames.push(frame));
    const apply = value => tracker.turnEnded('g', assistant(toolCall('a', value)), [result('a', value)]);
    tracker.start('g');
    apply(notification);
    const fresh = { ...notification, title: '新申请' };
    if (['other', 'user', 'replace'].includes(step)) tracker.userStarted(step === 'other' ? 'different' : 'g');
    else tracker[step]();
    if (step === 'replace' || step === 'cancel' || step === 'unknown') apply(fresh);
    tracker.ending('g', 'end');
    tracker.published({ group_id: 'g', session_id: 's', event_id: 'end', status: 'complete' }, []);
    tracker.settled();
    assert.deepEqual(frames.at(-1).candidate?.notification, step === 'other' ? notification : step === 'replace' ? fresh : undefined);
  }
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
