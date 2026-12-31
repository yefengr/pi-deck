import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decodeServerFrameV2, encodeClientFrameV2 } from '@pi-air/protocol/session';

const ownerId = Buffer.alloc(32, 1).toString('base64');
const otherOwnerId = Buffer.alloc(32, 2).toString('base64');
const groupA = '6fe4de76-714f-4d7f-8c2b-a6e098b8e378';
const groupB = '27051962-3aec-435c-b0f6-fe2f4ee68bde';
const decode = (ct) => decodeServerFrameV2(Buffer.from(ct, 'base64'));

function injectPartialWrites() {
  // 只在隔离 Worker 内模拟 SDK 后半段失败；仍走真实的任务准入、执行、错误回包与推送。
  const source = `
    import { managers } from ${JSON.stringify(new URL('../dist/worker/runtime.js', import.meta.url).href)};
    const record = managers.set.bind(managers);
    managers.set = (session, controller) => {
      let groupId = ${JSON.stringify(groupA)};
      session.setModel = async (model) => {
        session.agent.state.model = model;
        throw new Error('fixture model change failed after applying');
      };
      return record(session, {
        ...controller,
        async binding() { return { groupId, stale: false }; },
        async select(selection) {
          groupId = selection.groupId;
          throw new Error('fixture model refresh failed after group selection');
        },
      });
    };
  `;
  return ['--import', `data:text/javascript,${encodeURIComponent(source)}`];
}

async function startWorker(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'air-status-consistency-'));
  const cwd = join(home, 'project');
  const agentDir = join(home, 'profile');
  mkdirSync(cwd);
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: { api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture-only', models: [{ id: 'model-a' }, { id: 'model-b' }] } } }));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'model-a', enabledModels: ['fixture/*'] }));
  const child = fork(new URL('../dist/worker/main.js', import.meta.url), [], { cwd, silent: true, execArgv: injectPartialWrites(),
    env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin', PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', JITI_FS_CACHE: '0' } });
  const closed = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    rmSync(home, { force: true, recursive: true });
  });
  const messages = [];
  const send = (message) => child.send(message);
  child.on('message', (message) => {
    messages.push(message);
    if (message.type === 'admit') send({ type: 'permit', id: message.id, allowed: true });
    if (message.type === 'push') send({ type: 'push_ack', id: message.id, accepted: true });
  });
  const next = async (type, match = () => true) => {
    const signal = AbortSignal.timeout(5_000);
    for (;;) {
      const index = messages.findIndex((message) => message.type === type && match(message));
      if (index >= 0) return messages.splice(index, 1)[0];
      assert.ok(child.connected && !messages.some(({ type }) => type === 'failed'), `Worker 未返回 ${type}`);
      await once(child, 'message', { signal });
    }
  };
  const sessionId = randomUUID();
  const { dev, ino } = statSync(cwd, { bigint: true });
  send({ type: 'init', cwd, dev: String(dev), ino: String(ino), agentDir, sessionId });
  const { sessionPath } = await next('plan');
  send({ type: 'grant', sessionPath });
  await next('ready');
  const task = async (type, fields = {}, sender = ownerId) => {
    const id = randomUUID();
    const frame = { protocol_version: 2, id, channel_id: 'viewer', type,
      ...(type !== 'session_hello' && { session_id: sessionId }), ...fields };
    send({ type: 'task', id, ownerId: sender, trafficClass: 'normal', ct: Buffer.from(encodeClientFrameV2(frame)).toString('base64') });
    const { ct } = await next('result', (message) => message.id === id);
    return ct ? decode(ct) : undefined;
  };
  const nextStatus = async () => {
    const push = await next('push', (message) => decode(message.ct).type === 'session_status');
    return decode(push.ct);
  };
  return { task, next, nextStatus, messages };
}

test('切组和模型部分生效报错后，Worker 同步父进程和原状态订阅，保留普通 ping 与通道权限', { timeout: 15_000 }, async (t) => {
  const worker = await startWorker(t);
  assert.equal((await worker.next('provider_state')).groupId, groupA);
  const ready = await worker.task('session_hello', { tool_details: 1 });
  assert.equal(ready.type, 'session_ready');
  const scope = { leaf_id: ready.leaf_id };
  assert.equal((await worker.task('ping', scope)).type, 'pong');
  await worker.task('session_status_subscribe', scope);
  const initial = await worker.nextStatus();
  assert.equal(initial.status.provider_binding.groupId, groupA);
  assert.equal(initial.status.model.id, 'model-a');

  const switchGroup = { ...scope, provider_selection: { groupId: groupB, revision: 'b'.repeat(64) } };
  const denied = await worker.task('provider_select', switchGroup, otherOwnerId);
  assert.equal(denied.code, 'invalid_channel');
  assert.equal(worker.messages.some(({ type }) => type === 'provider_state'), false);
  const groupFailure = await worker.task('provider_select', switchGroup);
  assert.equal(groupFailure.type, 'action_error');
  assert.equal(groupFailure.action, 'provider_select');
  assert.equal((await worker.next('provider_state')).groupId, groupB);
  const groupStatus = await worker.nextStatus();
  assert.equal(groupStatus.subscription_id, initial.subscription_id);
  assert.equal(groupStatus.status.provider_binding.groupId, groupB);
  assert.equal(groupStatus.status.model.id, 'model-a');

  const modelFailure = await worker.task('model_set', { ...scope, provider: 'fixture', model_id: 'model-b' });
  assert.equal(modelFailure.type, 'protocol_error');
  assert.equal(modelFailure.code, 'internal_error');
  assert.equal((await worker.next('provider_state')).groupId, groupB);
  const modelStatus = await worker.nextStatus();
  assert.equal(modelStatus.subscription_id, initial.subscription_id);
  assert.equal(modelStatus.status.provider_binding.groupId, groupB);
  assert.equal(modelStatus.status.model.id, 'model-b');

  await worker.task('session_hello', { channel_id: 'minimal' });
  assert.equal((await worker.task('ping', { channel_id: 'minimal', leaf_id: null })).type, 'pong');
  const minimal = await worker.task('session_status_subscribe', { channel_id: 'minimal', leaf_id: null });
  assert.equal(minimal.code, 'unsupported_type');
});
