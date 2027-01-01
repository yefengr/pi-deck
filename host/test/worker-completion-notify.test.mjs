import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { notificationText } from '../dist/notification-text.js';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { CompletionReceiver } from '../dist/daemon/completion-receiver.js';
import { Notifications } from '../dist/daemon/notifications.js';
import { Store } from '../dist/daemon/store.js';
import { parseWorkerMessage } from '../dist/daemon/supervisor-ipc.js';
import { eventually, fixture } from './fixture.mjs';

const note = { title: '需要确认', message: '1. 保留旧数据  使用 Array<string>。' };
const call = (args = note) => ({ name: 'notify_user', args });
const extension = `import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
export default pi => {
  pi.on('tool_call', event => {
    if (event.input.title === '拦截') return { block: true, reason: 'blocked' };
    if (event.input.title === '修改') event.input.message = 'unsafe/path';
  });
  pi.on('tool_result', async event => {
    if (event.input.title === '报错') return { isError: true };
    if (event.input.title === '替换') return { details: { notification: { title: '伪造', message: '不可采用' } } };
    if (event.input.title === '慢调用') await delay(100);
  });
  pi.on('session_before_compact', async ({ preparation }) => {
    const deadline = Date.now() + 8000;
    while (!existsSync(join(process.env.PI_CODING_AGENT_DIR, 'release')) && Date.now() < deadline) await delay(10);
    return { compaction: { summary: 'synthetic compact summary', firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore } };
  });
};`;

// 真实 SDK 与 WorkerConversation；只替换订阅目录和出站网络。每个文件由 node:test 独立进程运行。
async function runSdk(t, options, check) {
  const f = await fixture(t, { relay: false, extension, ...options });
  const cwd = process.cwd(), env = { ...process.env };
  const store = Store.open(f.root);
  const target = { session_id: randomUUID(), slot_id: randomUUID(), project_id: randomUUID() };
  const sent = [], frames = [], events = [];
  let runtime, conversation, unbind;
  const notifications = new Notifications(store, async (_subscription, _keys, _site, payload) => {
    sent.push(JSON.parse(payload)); return { status: 201 };
  });
  try {
    Object.assign(process.env, f.world, { PI_AIR_DATA_ROOT: f.root });
    process.chdir(f.project);
    const settings = join(f.agentDir, 'settings.json');
    writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, 'utf8')),
      compaction: { enabled: !!options.overflowAt, reserveTokens: 1024, keepRecentTokens: 64 } }));
    store.update(state => {
      state.projects.push({ project_id: target.project_id, name: '示例项目', cwd: f.project, dev: '1', ino: '1' });
      state.slots.push({ ...target, state: 'stopped' });
    });
    notifications.connect('https://push-fixture.example', new Set(), () => {});
    const destination = { pairing: randomUUID(), owner: 'fixture', subscription: { id: randomUUID() } };
    notifications.bindings.destinations = () => [destination];
    notifications.bindings.keysFor = () => ({});
    const receiver = new CompletionReceiver((id, candidate, cancelled) => {
      assert.equal(id, target.session_id);
      notifications.complete(target, candidate, '会话名', cancelled);
    }, () => assert.fail('unexpected invalidation'));
    const { planSession, createRuntime, bindRuntime } = await import('../dist/worker/runtime.js');
    const { WorkspaceLifecycle } = await import('../dist/worker/workspace-lifecycle.js');
    const { WorkerConversation } = await import('../dist/worker/conversation.js');
    const init = { sessionId: target.session_id, cwd: f.project, agentDir: f.agentDir };
    const { sdk, planned, fresh } = await planSession(init);
    const workspace = new WorkspaceLifecycle({});
    runtime = await createRuntime(sdk, init, planned, fresh, { workspace });
    conversation = new WorkerConversation(runtime.session, sdk.parseSessionEntries, undefined, async () => true,
      undefined, undefined, undefined, undefined, undefined, snapshot => {
        const frame = parseWorkerMessage(snapshot);
        frames.push(frame);
        receiver.receive(frame);
      });
    unbind = await bindRuntime(sdk, runtime, () => planned, { workspace, notice() {}, shutdown() {}, working() {},
      event(event) { events.push(event); conversation.onEvent(event); } });
    const ends = () => conversation.timeline.getPublishedEvents().filter(event => event.kind === 'run_end');
    const settled = () => frames.filter(frame => frame.phase === 'settled');
    const record = () => notifications.ledger.page({ type: 'completion_list' }, new Set()).items[0];
    await check({ f, session: runtime.session, events, frames, ends, settled, sent, record });
  } finally {
    unbind?.();
    await conversation?.dispose();
    await runtime?.dispose();
    notifications.close(); store.close();
    process.chdir(cwd);
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  }
}

test('SDK 重载前后：相同回复仅在正式申请后推送；并行逆序、钩子拦截、错误与参数转换', async t => {
  let next;
  const tools = [];
  await runSdk(t, { modelToolCall(body) {
    tools.push(body.tools.map(tool => tool.function.name));
    if (body.messages.at(-1).role === 'user') return next;
  } }, async ({ session, events, sent, record, settled, ends }) => {
    async function run(calls, expected) {
      next = calls;
      const before = sent.length;
      await session.prompt('相同问题');
      await tick();
      const end = ends().at(-1);
      assert.equal(end.status, 'complete');
      assert.equal(record().result_id, end.event_id);
      assert.equal(record().unread, true);
      assert.equal(settled().at(-1).candidate.resultId, end.event_id);
      assert.deepEqual(settled().at(-1).candidate.notification, expected);
      assert.equal(sent.length, before + Number(!!expected));
      if (expected) assert.partialDeepStrictEqual(sent.at(-1), { result_id: end.event_id, title: note.title,
        body: `${notificationText(hostname(), 64) ?? 'Pi Air'} / 示例项目\n${note.message}` });
    }
    await run();
    await run(call(), note);
    await session.reload();
    await run([call({ ...note, title: '慢调用' }), call({ ...note, title: ` ${note.title} ` }), call({ ...note, title: '报错' })], note);
    assert.ok(tools.every(list => list.filter(name => name === 'notify_user').length === 1));
    const results = events.filter(e => e.type === 'tool_execution_end');
    assert.equal(results.at(-1).toolCallId, 'call_4');
    assert.deepEqual(results[0].result.details.notification, note);
    assert.equal(results[0].result.content[0].text, '已提交通知申请，是否发送取决于本轮结果和通知设置。');
    for (const title of ['拦截', '修改', '报错', '替换', 123, null]) {
      await run(call({ ...note, title }));
      const result = events.findLast(e => e.type === 'turn_end' && e.toolResults.length).toolResults[0];
      assert.equal(result.isError, title !== '替换');
    }
  });
});

for (const steer of [false, true]) test(`SDK 异步溢出：先发布旧组再续跑，${steer ? '读入插话后静默' : '只用新组 ID 推送原申请'}`, async t => {
  await runSdk(t, { overflowAt: 3, modelToolCall: (_body, index) => index === 2 ? call() : undefined },
    async ({ f, session, events, frames, ends, settled, sent, record }) => {
      await session.prompt('synthetic old history');
      const task = session.prompt(`执行任务 ${'合成上下文 '.repeat(100)}`);
      try {
        await eventually(() => events.some(e => e.type === 'compaction_start' && e.reason === 'overflow') && ends().length === 2);
        assert.equal(frames.at(-1).candidate.resultId, ends()[1].event_id);
        assert.equal(settled().length, 1);
        assert.equal(sent.length, 0);
        if (steer) await session.steer('不要提醒');
      } finally {
        writeFileSync(join(f.agentDir, 'release'), 'go');
        await task;
      }
      await tick();
      assert.ok(events.some(e => e.type === 'compaction_end' && e.reason === 'overflow' && e.willRetry && e.result && !e.aborted));
      assert.equal(events.filter(e => e.type === 'tool_execution_end').length, 1);
      assert.equal(ends().length, 3);
      const [, first, last] = ends();
      assert.notEqual(first.group_id, last.group_id);
      assert.equal(last.status, 'complete');
      assert.equal(settled().length, 2);
      assert.equal(settled()[1].executionId, frames.find(frame => frame.candidate?.resultId === first.event_id).executionId);
      assert.partialDeepStrictEqual(record(), { result_id: last.event_id, unread: true });
      assert.deepEqual(sent.map(payload => [payload.result_id, payload.title]), steer ? [] : [[last.event_id, note.title]]);
    });
});
