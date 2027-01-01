import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { AgentSession, createEventBus, parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import { parseWorkerMessage } from '../dist/daemon/supervisor-ipc.js';
import { WorkerConversation } from '../dist/worker/conversation.js';
import { sessionBuses } from '../dist/worker/runtime.js';

const owner = Buffer.alloc(32, 1).toString('base64');

const note = title => ({ title, message: '这是独立通知正文' });

// 使用 1.10.0 原 prompt 和 settled 回放链，只替换模型、输入/鉴权与扩展钩子；SessionManager 只在内存中运行。
async function harness(t, options = {}) {
  const manager = SessionManager.inMemory(process.cwd());
  const frames = [], pushed = [], calls = [], branches = [];
  const sessionId = manager.getSessionId();
  const bus = createEventBus();
  const event = (type, data) => conversation.onEvent({ type, ...data });
  const message = value => {
    event('message_start', { message: value });
    event('message_end', { message: value });
    manager.appendMessage(value);
  };
  const notify = title => {
    const id = randomUUID(), args = note(title);
    event('turn_end', { message: { role: 'assistant', stopReason: 'toolUse',
      content: [{ type: 'toolCall', name: 'notify_user', id, arguments: args }] },
      toolResults: [{ role: 'toolResult', toolCallId: id, toolName: 'notify_user', isError: false, details: { notification: args } }] });
  };
  const reply = (text, stopReason = 'stop', willRetry = false) => {
    const assistant = { role: 'assistant', timestamp: Date.now(), stopReason, errorMessage: 'private exception',
      content: typeof text === 'string' ? [{ type: 'text', text }] : text };
    message(assistant);
    event('turn_end', { message: assistant, toolResults: [] });
    event('agent_end', { messages: [assistant], willRetry });
  };
  const sdk = {
    sessionManager: manager, sessionId, isStreaming: false, isRetrying: false, isIdle: true,
    agent: { state: {}, peekQueuedMessages: () => [], hasQueuedMessages: () => false },
    getSteeringMessages: () => [], getFollowUpMessages: () => [], clearQueue() {}, waitForIdle: async () => {},
    extensionRunner: { getCommand: name => name === 'quick' ? { invocationName: name } : undefined },
    _tryExecuteExtensionCommand: async text => text === '/quick',
    _promptPreflightCount: 0, _deferredSettledActions: [], _resolveIdleWaitIfIdle() {},
    _emit: value => conversation.onEvent(value), _extensionRunner: { emit: async () => options.settling?.(w) },
    async _preparePrompt(text, opts) {
      calls.push(text);
      if (text === 'startup') throw new Error('synthetic private preflight exception');
      if (text === 'aborted') throw new DOMException('synthetic', 'AbortError');
      if (text === 'handled') { opts.preflightResult('handled'); return; }
      return { text };
    },
    async _validateModelAndAuth() {},
    async _startRun({ prompt }, started) {
      started();
      if (prompt === 'uncertain-start') throw new Error('after preflight');
      this.isStreaming = this.agent.state.isStreaming = true;
      this.isIdle = false;
      event('agent_start');
      if (options.run) await options.run(w, prompt);
      else {
        if (prompt !== '静默') notify(prompt);
        if (prompt === 'error') reply('private error', 'error');
        else reply(prompt);
      }
      this.isStreaming = this.agent.state.isStreaming = false;
      this.isIdle = true;
      await AgentSession.prototype._emitAgentSettled.call(this);
    },
    prompt(text, opts) {
      if (text === 'sync-throw') throw new Error('not a rejected SDK promise');
      if (text === 'unknown') return Promise.resolve();
      if (text === 'queued') { opts.preflightResult('queued'); return Promise.reject(new Error('queued elsewhere')); }
      return AgentSession.prototype.prompt.call(this, text, opts);
    },
  };
  sessionBuses.set(sdk, bus);
  const conversation = new WorkerConversation(sdk, parseSessionEntries, undefined, async (_owner, frame) => {
    pushed.push(frame);
    if (options.push) await options.push(frame);
    return true;
  }, undefined, options.permit, undefined, undefined, id => branches.push(id), snapshot => frames.push(snapshot));
  t.after(async () => {
    await conversation.dispose();
    for (const [index, snapshot] of frames.entries()) {
      assert.deepEqual(parseWorkerMessage(snapshot), snapshot);
      if (index) assert.ok(frames[index - 1].seq < snapshot.seq);
    }
  });
  const request = (type, fields) => conversation.handle({ protocol_version: 2, type, channel_id: 'channel', session_id: sessionId,
    leaf_id: null, id: randomUUID(), ...fields }, owner, async () => true);
  const send = async text => {
    const id = randomUUID();
    const result = await request('user_message', { id, text, client_request_id: id });
    assert.equal(result.status, 'received');
    assert.equal(frames.at(-1).pending, true, '快照须在 received 前交接');
    return id;
  };
  const settled = () => frames.filter(frame => frame.phase === 'settled');
  const w = { sdk, conversation, bus, event, reply, message, notify, request, send, manager, calls, frames, pushed, settled, branches };
  await request('session_hello', { tool_details: 1 });
  await tick();
  return w;
}

for (const [tail, expected] of [
  [['startup'], 'fault'], [['startup', 'startup', 'startup'], 'fault'], [['startup', '最终'], '最终'],
  [['静默'], '静默'], [['handled'], '首轮'], [['/quick'], '首轮'], [['error', '最终'], '最终'], [['error'], 'error'],
  [['sync-throw'], null], [['unknown'], null], [['aborted'], null], [['queued'], null], [['uncertain-start'], null],
]) test(`连续队列只结算最后一项：${tail.join(' → ')}`, async t => {
  const w = await harness(t);
  const ids = [];
  for (const input of ['首轮', ...tail]) ids.push(await w.send(input));
  await tick();
  assert.equal(w.settled().length, 1);
  const [final] = w.settled();
  assert.equal(final.pending, false);
  assert.equal(new Set(w.frames.map(frame => frame.batchId)).size, 1);
  assert.equal(w.frames.find(frame => frame.candidate)?.pending, true);
  const ends = w.conversation.timeline.getPublishedEvents().filter(event => event.kind === 'run_end');
  if (expected === null) assert.equal(final.candidate, undefined);
  else if (expected === 'fault') {
    assert.partialDeepStrictEqual(final.candidate, { kind: 'fault', reason: 'startup' });
    assert.equal(ends.length, 1, '不能虚构 timeline 错误');
  } else {
    const end = ends.at(-1);
    assert.deepEqual(final.candidate, { kind: 'run', status: expected === 'error' ? 'error' : 'complete', empty: false,
      resultId: end.event_id, groupId: end.group_id, ...(expected === 'error' || expected === '静默' ? {} : { notification: note(expected) }) });
  }
  assert.doesNotMatch(JSON.stringify(w.frames), /private/);
  assert.equal(w.pushed.find(frame => frame.in_reply_to === ids.at(-1))?.status, tail.at(-1) === '/quick' ? 'handled' : 'unknown_delivery');
});

test('正式候选先于输出 ACK；等待项明确撤销后结算本轮，后台监听结束不补发，下一次唤醒独立成批', async t => {
  const wait = Promise.withResolvers();
  const w = await harness(t, { push: frame => frame.event?.kind === 'run_end' ? wait.promise : undefined,
    run: ({ notify, reply }, prompt) => { notify('交付提醒'); reply(prompt); } });
  w.bus.emit('pi:background:state', { source: 'watch', active: true });
  try {
    await w.send('**完成** [详情](https://example.org/report)');
    await w.send('waiting');
    await tick();
    const held = w.frames.at(-1);
    assert.equal(held.pending, true);
    assert.deepEqual(held.candidate.notification, note('交付提醒'));
    const target_id = w.pushed.find(frame => frame.type === 'queued_message_state' && frame.items.length)?.items[0].id;
    assert.equal((await w.request('queued_message_clear', { target_id })).status, 'cancelled');
    assert.equal(w.frames.at(-1).pending, false);
    assert.equal(w.settled().length, 0);
  } finally { wait.resolve(); }
  await tick();
  assert.equal(w.settled().length, 1);
  assert.deepEqual(w.settled()[0].candidate.notification, note('交付提醒'));
  assert.equal(w.conversation.canRetire, false);
  w.bus.emit('pi:background:state', { source: 'watch', active: false });
  await tick();
  assert.equal(w.settled().length, 1);
  w.event('agent_start');
  w.reply([{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: '唤醒' }]);
  w.event('agent_settled', { aborted: false });
  assert.equal(w.settled().length, 2);
  assert.equal(w.settled().at(-1).candidate.notification, undefined);
  assert.notEqual(w.settled()[0].batchId, w.settled()[1].batchId);
  assert.doesNotMatch(JSON.stringify(w.frames), /hidden/);
});

test('普通和无预约的扩展重试按一次逻辑执行结算，即使扩展另开一组', async t => {
  const groups = [];
  const w = await harness(t, { run: ({ conversation, event, reply, notify }) => {
    notify('重试前的申请');
    const before = conversation.timeline.currentGroupId;
    reply('第一次失败', 'error', true);
    event('auto_retry_start', { delayMs: 10, attempt: 1, maxAttempts: 2 });
    event('agent_start');
    groups.push([before, conversation.timeline.currentGroupId]);
    event('auto_retry_end', { success: true, attempt: 1 });
    reply('重试成功');
  } });
  await w.send('普通');
  await tick();
  await w.sdk.prompt('扩展', { source: 'extension' });
  assert.equal(groups[0][0], groups[0][1]);
  assert.notEqual(groups[1][0], groups[1][1]);
  assert.equal(w.settled().length, 2);
  w.settled().forEach((final, index) => {
    assert.equal(final.candidate.groupId, groups[index][1]);
    assert.deepEqual(final.candidate.notification, note('重试前的申请'));
    const running = w.frames.filter(frame => frame.batchId === final.batchId && frame.phase === 'running');
    assert.deepEqual([...new Set(running.map(frame => frame.executionId))], [final.executionId]);
  });
});

for (const rejected of [false, true]) test(`SDK settled 登记多项、首项${rejected ? '拒绝放弃余项' : '成功逐个回放'}，不抢结算也不阻塞新批`, async t => {
  let once = false;
  const w = await harness(t, { settling: async ({ sdk }) => {
    if (once) return;
    once = true;
    await sdk.prompt(rejected ? 'startup' : '第一条', { source: 'extension' });
    await sdk.prompt('第二条', { source: 'extension' });
  } });
  await w.send('原回复');
  await tick();
  assert.deepEqual(w.calls, rejected ? ['原回复', 'startup'] : ['原回复', '第一条', '第二条']);
  assert.equal(w.settled().length, 1);
  assert.deepEqual(w.settled()[0].candidate.notification, note(rejected ? '原回复' : '第二条'));
  assert.equal(w.conversation.canRetire, true);
  await w.send('新一批');
  await tick();
  assert.equal(w.settled().length, 2);
  assert.deepEqual(w.settled()[1].candidate.notification, note('新一批'));
});

test('出队仍未获许可时保留 waiting；拒绝许可不伪造故障，断开发起端不打断 FIFO', async t => {
  let permits = 0;
  const gate = Promise.withResolvers();
  const w = await harness(t, { permit: async (_owner, execute) => {
    if (++permits === 2) return gate.promise;
    await execute(); return true;
  } });
  try {
    await w.send('第一条');
    await w.send('不获许可');
    w.conversation.revoke(owner);
    await tick();
    assert.equal(permits, 2);
    assert.partialDeepStrictEqual(w.frames.at(-1), { pending: true, phase: 'waiting', candidate: { notification: note('第一条') } });
    assert.equal(w.settled().length, 0);
  } finally { gate.resolve(false); }
  await tick();
  assert.deepEqual(w.calls, ['第一条']);
  assert.deepEqual(w.settled()[0].candidate.notification, note('第一条'));
});

for (const visible of [true, false]) test(`主动停止本轮${visible ? '有可见中断' : '无输出'}，不能补报旧候选`, async t => {
  const gate = Promise.withResolvers();
  const w = await harness(t, { run: async ({ reply, notify }, text) => {
    notify(text);
    if (text === '旧候选') return reply(text);
    await gate.promise;
    reply(visible ? '中断前已发布' : '', 'aborted');
  } });
  let atAbort;
  w.sdk.abort = async () => { atAbort = w.frames.at(-1); };
  try {
    await w.send('旧候选'); await w.send('要停止'); await tick();
    const group_id = w.conversation.timeline.currentGroupId;
    assert.equal((await w.request('cancel', { group_id: 'stale' })).code, 'invalid_message');
    assert.equal(w.frames.at(-1).cancelled, false);
    assert.equal((await w.request('cancel', { group_id })).type, 'cancelled');
    assert.partialDeepStrictEqual(atAbort, { cancelled: true, pending: false });
    assert.equal(atAbort.candidate, undefined);
  } finally { gate.resolve(); }
  await tick();
  assert.equal(w.settled().length, 1);
  assert.equal(w.settled()[0].cancelled, true);
  assert.equal(w.settled()[0].candidate?.notification, undefined);
  if (visible) assert.partialDeepStrictEqual(w.settled()[0].candidate, { status: 'interrupted', empty: false });
  else assert.equal(w.settled()[0].candidate, undefined);
});

for (const fields of [{ reason: 'threshold' }, { reason: 'manual' }, { willRetry: false }, { result: undefined }, { aborted: true }]) {
  test(`非溢出续跑不得继承申请：${Object.keys(fields)}=${Object.values(fields)}`, async t => {
    const w = await harness(t, { run: ({ event, reply, notify }) => {
      notify('已失效');
      reply('旧轮结束');
      event('compaction_end', { reason: 'overflow', result: {}, willRetry: true, aborted: false, ...fields });
      event('agent_start');
      reply('独立执行');
    } });
    await w.send('普通');
    await tick();
    const [final] = w.settled();
    assert.notEqual(final.executionId, w.frames.find(frame => frame.phase === 'running').executionId);
    assert.equal(final.candidate.status, 'complete');
    assert.equal(final.candidate.notification, undefined);
  });
}

test('撤回后只交接仍在新分支上的正式结果 ID；正常追加不清理已完成蓝点', async t => {
  const w = await harness(t);
  await w.send('保留'); await tick();
  const retained = w.settled()[0].candidate.resultId;
  const message_id = w.manager.appendMessage({ role: 'user', content: '撤回这条', timestamp: Date.now() });
  await w.send('被移除'); await tick();
  assert.equal(w.settled().length, 2);
  assert.equal(w.frames.some(frame => frame.phase === 'invalidated'), false);
  w.sdk.navigateTree = async () => { w.manager.branch(retained); return { cancelled: false }; };
  assert.equal((await w.request('session_message_withdraw', { message_id })).phase, 'accepted');
  await tick();
  assert.deepEqual(w.branches, [w.sdk.sessionId]);
  assert.partialDeepStrictEqual(w.frames.at(-1), { phase: 'invalidated', retainedResultIds: [retained] });
  assert.equal(w.frames.at(-1).candidate, undefined);
});
