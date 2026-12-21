import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import { idleSnapshot, monitorBusy, nativeMatches, pristineLeaf, sdkIdle, SessionIdle, sessionWork } from '../dist/worker/session-idle.js';
import { SessionResources } from '../dist/worker/session-resources.js';
import { WorkspaceActivity } from '../dist/worker/workspace-activity.js';

function managerFor(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'deck-idle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manager = SessionManager.create(process.cwd(), root);
  manager.appendModelChange('fixture', 'model');
  manager.appendThinkingLevelChange('off');
  return manager;
}

const append = (manager, content) => manager.appendMessage({ role: 'user', content, timestamp: Date.now() });
const matches = state => nativeMatches(state, parseSessionEntries, () => true);

test('SDK 原件最后一叶和会话名必须能还原：空会话改名、无摘要导航、原件缺失均不收', async t => {
  const manager = managerFor(t);
  const pristine = pristineLeaf(manager);
  const path = manager.getSessionFile();
  const snapshot = () => idleSnapshot(manager, path, pristine);
  assert.equal(snapshot().version, null);
  assert.equal(idleSnapshot(manager, path), undefined);
  manager.appendSessionInfo('before-commit');
  assert.equal(snapshot(), undefined);
  const first = append(manager, 'first');
  append(manager, 'second');
  assert.equal(await matches(snapshot()), true);
  manager.branch(first);
  assert.equal(snapshot(), undefined);
  manager.resetLeaf();
  assert.equal(snapshot(), undefined);
  append(manager, 'new branch');
  const saved = snapshot();
  assert.equal(await matches(saved), true);
  const original = readFileSync(path, 'utf8');
  writeFileSync(path, original.replace('before-commit', 'other-name'));
  assert.equal(await matches(saved), false);
  assert.equal(await matches(snapshot()), false);
  writeFileSync(path, original.trim().split('\n').slice(0, -1).join('\n') + '\n');
  assert.equal(await matches(snapshot()), false);
  rmSync(path);
  assert.equal(snapshot(), undefined);
});

test('仅紧随默认模型和思考级别的未选分组标记可以随空会话重建', t => {
  const type = 'provider-manager.selection';
  const noSelection = { version: 1, groupId: null };
  const state = managerFor(t);
  const pristine = pristineLeaf(state);
  state.appendCustomEntry(type, noSelection);
  assert.equal(idleSnapshot(state, state.getSessionFile(), pristine)?.version, null);
  assert.equal(idleSnapshot(state, state.getSessionFile()), undefined);
  state.appendCustomEntry(type, noSelection);
  assert.equal(idleSnapshot(state, state.getSessionFile(), pristine), undefined);
  state.branch(pristine);
  state.appendCustomEntry(type, noSelection);
  assert.equal(idleSnapshot(state, state.getSessionFile(), pristine), undefined);
  for (const [entryType, data] of [[type, { ...noSelection, groupId: 'selected' }], [type, { ...noSelection, version: 2 }],
    [type, { ...noSelection, extra: true }], ['unknown-extension', noSelection],
    ['monitor-state', { version: 1, record: { id: 'one', status: 'running', pending: [] } }]]) {
    const manager = managerFor(t);
    const initial = pristineLeaf(manager);
    manager.appendCustomEntry(entryType, data);
    assert.equal(idleSnapshot(manager, manager.getSessionFile(), initial), undefined, entryType);
  }
});

test('Monitor 只按当前分支每个监听最后一条状态保活，损坏状态不能证明空闲', t => {
  const manager = managerFor(t);
  const state = (id, status, pending = []) => manager.appendCustomEntry('monitor-state', { version: 1, record: { id, status, pending } });
  const busy = () => monitorBusy(manager.getBranch());
  const parent = append(manager, 'first');
  assert.equal(busy(), false);
  state('a', 'running');
  state('b', 'completed', [{}]);
  state('a', 'paused');
  assert.equal(busy(), true);
  state('b', 'stopped');
  assert.equal(busy(), false);
  state('a', 'running');
  assert.equal(busy(), true);
  manager.branch(parent);
  state('c', 'expired');
  assert.equal(busy(), false);
  state('c', 'invalid');
  assert.equal(busy(), true);
  manager.appendCustomEntry('monitor-state', {});
  assert.equal(busy(), true);
});

test('延迟投递、重试、压缩、工具和 SDK 私有队列均阻止回收；只读请求不改业务时钟', async () => {
  const session = { isIdle: true, agent: { state: {}, hasQueuedMessages: () => false } };
  assert.equal(sdkIdle(session), true);
  for (const key of ['isStreaming', 'isRetrying', 'isCompacting', 'isBashRunning', 'hasPendingBashMessages', 'pendingMessageCount']) {
    assert.equal(sdkIdle({ ...session, [key]: true }), false, key);
  }
  assert.equal(sdkIdle({ ...session, agent: { state: {}, hasQueuedMessages: () => true } }), false);
  const activity = new WorkspaceActivity(session);
  await activity.track(async () => {}, 'nextTurn');
  assert.equal(activity.busy, true);
  activity.observe({ type: 'agent_start' });
  activity.observe({ type: 'agent_end' });
  await activity.track(async () => {});
  activity.observe({ type: 'agent_settled' });
  assert.equal(activity.busy, true);
  await activity.track(async () => { assert.equal(activity.busy, true); });
  assert.equal(activity.busy, false);
  for (const type of ['session_hello', 'session_sync', 'ping', 'retry_subscribe', 'session_status_subscribe', 'attachment_status_request',
    'attachment_capabilities_request', 'attachment_discard', 'list_models', 'user_message_status_request']) assert.equal(sessionWork({ type }), false, type);
  for (const type of ['session_name_set', 'user_message', 'session_reload', 'model_set', 'thinking_set', 'session_message_withdraw',
    'queued_message_steer', 'attachment_chunk']) assert.equal(sessionWork({ type }), true, type);
});

test('放弃的上传过期后，无新请求也会重新宣布会话空闲', async t => {
  const uploadIdleMs = 30 * 60_000;
  const manager = managerFor(t);
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'deck-idle-upload-'));
  const sent = [];
  const resources = new SessionResources(manager, root, () => true, () => idle.changed());
  const pristine = pristineLeaf(manager);
  const idle = new SessionIdle(() => resources.uploadsBusy ? undefined : idleSnapshot(manager, manager.getSessionFile(), pristine),
    () => {}, message => sent.push(message), parseSessionEntries);
  t.after(async () => { try { await resources.dispose(); } finally { rmSync(root, { recursive: true, force: true }); } });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const request = (type, fields = {}) => resources.attachment({ protocol_version: 2, type, id: randomUUID(), channel_id: 'channel',
    session_id: manager.getSessionId(), ...fields }, 'owner');
  const { upload_scope } = await request('attachment_capabilities_request');
  const common = { upload_scope, upload_id: 'partial' };
  assert.equal((await request('attachment_begin', { ...common, file_name: 'one.txt', mime_type: 'text/plain', byte_length: 1,
    sha256: createHash('sha256').update('x').digest('hex') })).status, 'receiving');
  idle.refresh();
  assert.deepEqual(sent, []);
  t.mock.timers.tick(uploadIdleMs - 1);
  assert.equal((await request('attachment_status_request', common)).status, 'receiving');
  assert.deepEqual(sent, []);
  t.mock.timers.tick(1);
  await t.waitFor(() => assert.ok(sent.some(message => message.idle)));
  assert.equal(resources.uploadsBusy, false);
  assert.equal((await request('attachment_status_request', common)).status, 'cancelled');
});

test('异步复核期间任何新业务使令牌失效；旧解锁不能打开新锁', async t => {
  const manager = managerFor(t);
  append(manager, 'start');
  const sent = [], locks = [];
  const idle = new SessionIdle(() => idleSnapshot(manager, manager.getSessionFile()), value => locks.push(value), msg => sent.push(msg), parseSessionEntries);
  idle.refresh();
  const request = () => ({ type: 'idle_lock', id: randomUUID(), token: sent.at(-1).idle.token, sessionId: manager.getSessionId() });
  const first = request();
  const stale = idle.acquire(first);
  idle.changed();
  await stale;
  assert.equal(sent.find(msg => msg.id === first.id).allowed, false);
  idle.refresh();
  const second = { ...first, id: randomUUID(), token: sent.findLast(msg => msg.idle)?.idle.token };
  assert.notEqual(second.token, first.token);
  await idle.acquire(second);
  assert.equal(sent.at(-1).allowed, true);
  idle.release(first.id);
  assert.equal(idle.locked, true);
  idle.release(second.id);
  assert.deepEqual(locks, [true, false]);
});
