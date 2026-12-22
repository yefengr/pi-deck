import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { WorkspaceLifecycle } from '../dist/worker/workspace-lifecycle.js';

function lifecycle() {
  const session = { sessionId: randomUUID(), model: { provider: 'local', id: 'fixture' }, thinkingLevel: 'high' };
  const cwd = realpathSync.native(process.cwd());
  const file = join(cwd, 'not-read.jsonl');
  const entered = Promise.withResolvers();
  const hook = Promise.withResolvers();
  const messages = [];
  let locked = false;
  const conversation = { leaf: null, ownsExecution: () => true, isCancelling: false, deferWorkspaceFailure: () => false,
    lockSwitch: () => { locked = true; return true; }, unlockSwitch: () => { locked = false; } };
  const runtime = { session, switchSession: () => { entered.resolve(); return hook.promise; } };
  const workspace = new WorkspaceLifecycle({
    current: () => ({ runtime, conversation }),
    send: async message => {
      messages.push(message.request?.action ?? message.type);
      if (message.type === 'workspace') workspace.grant({ id: message.id, allowed: true, cwd, sessionId: randomUUID() });
      if (message.type === 'worktree_request') entered.resolve(message);
    },
    push: async () => true,
  });
  const turn = { id: randomUUID(), owner: 'owner', revoked: false };
  const bus = workspace.bus({ createEventBus: () => new EventEmitter() }, session.sessionId);
  const request = (request, signal) => {
    let claim;
    bus.emit('pi:worktree:request', { request, signal, claim: (reply) => { claim = reply; } });
    assert.ok(claim instanceof Promise);
    return claim;
  };
  return { workspace, turn, messages, entered, hook, bus, cwd, request, session, conversation, locked: () => locked, open: () => workspace.open(session, file) };
}

test('只认领活动回合的工作树请求，绑定真实来源，拒绝自报路径和迟到响应', async () => {
  const w = lifecycle();
  await assert.rejects(w.request({ action: 'list' }), /未获/);
  await w.workspace.run(w.turn, async () => {
    await assert.rejects(w.request({ action: 'list', cwd: w.cwd }), /无效/);
    const request = w.request({ action: 'list' });
    const message = await w.entered.promise;
    assert.equal(message.turnId, w.turn.id);
    assert.equal(message.sessionId, w.session.sessionId);
    assert.deepEqual(message.model, { provider: 'local', model: 'fixture', thinking: 'high' });
    w.workspace.replyWorktree({ id: randomUUID(), text: 'stale' });
    w.workspace.replyWorktree({ id: message.id, text: 'OK', details: { items: [] } });
    assert.deepEqual(await request, { text: 'OK', details: { items: [] } });
  });
  assert.deepEqual(w.messages, ['list']);
});

test('清理期间拒绝并发任务，取消后解锁且只通知一次；有排队任务时不发请求', async () => {
  const w = lifecycle();
  const abort = new AbortController();
  const remove = { action: 'remove', worktreeId: '1'.repeat(64), confirmed: true };
  await w.workspace.run(w.turn, async () => {
    const pending = w.request(remove, abort.signal);
    const message = await w.entered.promise;
    assert.equal(w.locked(), true);
    assert.equal(w.workspace.removing, true);
    await assert.rejects(w.open(), /busy/);
    abort.abort();
    w.workspace.replyWorktree({ id: message.id, text: 'stale' });
    await assert.rejects(pending, /未收到/);
    assert.equal(w.locked(), false);
    assert.equal(w.workspace.removing, false);
    w.conversation.lockSwitch = () => false;
    await assert.rejects(w.request(remove), /其他任务/);
  });
  assert.deepEqual(w.messages, ['remove', 'worktree_cancel']);
});

test('工作树请求超时后通知主机，离开回合前撤销未等待的请求', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = lifecycle();
  let orphan;
  await w.workspace.run(w.turn, async () => {
    const pending = w.request({ action: 'list' });
    await w.entered.promise;
    t.mock.timers.tick(121_000);
    await assert.rejects(pending, /未收到/);
    orphan = w.request({ action: 'list' });
    await Promise.resolve();
  });
  await assert.rejects(orphan, /未收到/);
  assert.deepEqual(w.messages, ['list', 'worktree_cancel', 'list', 'worktree_cancel']);
});

for (const [action, budget, request] of [
  ['create', 225_000, { action: 'create', name: 'test', mode: 'new-branch', branch: 'topic/test', task: 'test' }],
  ['remove', 165_000, { action: 'remove', worktreeId: '1'.repeat(64), confirmed: true }],
]) {
  for (const reply of [true, false]) {
    test(`工作树 ${action} 的 ${budget / 1000} 秒预算${reply ? '可接收临界回包' : '到期才取消'}`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const w = lifecycle();
      await w.workspace.run(w.turn, async () => {
        const pending = w.request(request);
        const message = await w.entered.promise;
        t.mock.timers.tick(budget - 1);
        assert.deepEqual(w.messages, [action]);
        if (reply) {
          w.workspace.replyWorktree({ id: message.id, text: 'OK' });
          assert.deepEqual(await pending, { text: 'OK', details: undefined });
          t.mock.timers.tick(1);
          assert.deepEqual(w.messages, [action]);
        } else {
          t.mock.timers.tick(1);
          await assert.rejects(pending, /未收到/);
          assert.deepEqual(w.messages, [action, 'worktree_cancel']);
        }
      });
    });
  }
}

test('SDK 钩子尚未结算时超时只触发受控停止，不提前解锁或撤销目标预留', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = lifecycle();
  const running = w.workspace.run(w.turn, w.open);
  await w.entered.promise;
  t.mock.timers.tick(31_000);
  assert.deepEqual(w.messages, ['open', 'workspace_fault']);
  assert.equal(w.locked(), true);
  assert.equal(w.workspace.switching, true);
  w.hook.resolve({ cancelled: true });
  await running;
  assert.deepEqual(w.messages, ['open', 'workspace_fault']);
  assert.equal(w.locked(), true);
});

test('移除保护持续到实际操作结束，但不阻塞当前会话的停止和投递', async () => {
  const w = lifecycle();
  await w.workspace.run(w.turn, async () => {
    let request;
    w.bus.emit('pi:workspace:remove', { targetCwd: w.cwd, claim: result => { request = result; },
      remove: () => { w.entered.resolve(); return w.hook.promise; } });
    assert.ok(request);
    await w.entered.promise;
    assert.deepEqual(w.messages, ['remove']);
    assert.equal(w.workspace.switching, false);
    w.hook.resolve('removed');
    assert.equal(await request, 'removed');
    assert.deepEqual(w.messages, ['remove', 'release']);
  });
});

test('没有活动执行许可的回调不能接管；旧对象失效后的失败交给监督器保护', async () => {
  const w = lifecycle();
  await assert.rejects(w.open(), /denied/);
  assert.deepEqual(w.messages, []);
  const running = w.workspace.run(w.turn, w.open);
  await w.entered.promise;
  w.workspace.invalidating();
  w.hook.reject(new Error('target failed'));
  await assert.rejects(running, /target failed/);
  assert.deepEqual(w.messages, ['open', 'workspace_fault']);
  assert.equal(w.locked(), true);
});
