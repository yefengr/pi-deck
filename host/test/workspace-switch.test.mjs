import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { decodeServerFrameV2 } from '@pi-air/protocol/session';
import { Client, eventually, pair, session, sessionFrame, subscribe } from './fixture.mjs';
import { assertQueueResult, smallQueueSnapshot } from './queue-fixture.mjs';
import { workspaceFixture } from './workspace-fixture.mjs';

// 不引用工作树扩展、工具名或命令文本。只用公开的事件总线及命令上下文。
const extension = `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
export default (pi) => {
  const dir = process.env.PI_CODING_AGENT_DIR;
  const path = join(dirname(dir), 'worktrees', 'checked');
  const mark = (name) => join(dir, name);
  const wait = async name => {
    const end = Date.now() + 6000;
    while (existsSync(mark(name)) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 15));
  };
  pi.on('session_start', ({ reason, previousSessionFile }, ctx) => {
    appendFileSync(mark('session-starts'), JSON.stringify({ reason, previousSessionFile,
      cwd: process.cwd(), loginValue: process.env.W52_WORKSPACE_VALUE ?? null }) + '\\n');
    if (ctx.cwd === path && existsSync(mark('break-target'))) throw new Error('private fixture path ' + path);
  });
  pi.on('session_before_switch', async () => {
    writeFileSync(mark('before'), 'yes');
    await wait('freeze');
    if (existsSync(mark('cancel'))) return { cancel: true };
  });
  pi.registerCommand('restore', { handler: async (_, ctx) => {
    await ctx.switchSession(ctx.sessionManager.getHeader().parentSession);
  } });
  pi.registerCommand('move', { handler: async (args, ctx) => {
    await wait('hold');
    let result;
    pi.events.emit('pi:workspace:migrate', { targetCwd: existsSync(mark('nested')) ? join(path, 'app') : path, created: false,
      claim: promise => { result = promise; }, withSession: async next => {
        writeFileSync(mark('cwd'), JSON.stringify([next.cwd, process.cwd(), next.sessionManager.getCwd()]));
        if (args === 'callback-failure') throw new Error('private fixture path ' + path);
        if (args) await next.sendMessage({ customType: 'demo', content: args, display: false }, { triggerTurn: true });
      } });
    if (!result) writeFileSync(mark('unclaimed'), 'unsafe');
    await result;
  } });
  pi.on('agent_settled', () => {
    if (!existsSync(mark('replay')) || existsSync(mark('replayed'))) return;
    writeFileSync(mark('replayed'), 'once');
    pi.sendUserMessage('/move', { expandPromptTemplates: true });
    pi.sendUserMessage('other deferred message');
  });
};`;

function replaceLoginValue(w, next) {
  const home = w.f.world.HOME;
  const sampled = join(home, 'w52-workspace-sampled');
  const value = join(home, 'w52-workspace-value');
  writeFileSync(value, next);
  // 在首个 Worker 就绪后改动启动脚本，后续只有真正启动的 Worker 才能读到。
  for (const rc of ['.zshrc', '.bash_profile']) {
    appendFileSync(join(home, rc), '\nW52_WORKSPACE_VALUE=$(/bin/cat "$HOME/w52-workspace-value")\n' +
      'export W52_WORKSPACE_VALUE\nprintf "%s\\n" "$W52_WORKSPACE_VALUE" >> "$HOME/w52-workspace-sampled"\n');
  }
  return { sampled, value };
}

function sessionStarts(w) {
  return readFileSync(join(w.f.agentDir, 'session-starts'), 'utf8').trim().split('\n').map(JSON.parse);
}

test('非工作树扩展：未落盘不伪造；重载后迁移、停止恢复并返回子目录原件', async (t) => {
  const w = await workspaceFixture(t, { extension });
  const marker = w.create();
  const source = w.state();
  const { sampled, value } = replaceLoginValue(w, 'next-worker');
  await w.send('/move');
  assert.equal((await w.transition('failed')).code, 'source_unsaved');
  assert.equal(existsSync(source.sessionPath), false);
  assert.equal(w.f.inputs.length, 0);
  await w.seed();
  const reload = await w.request('session_reload', { leaf_id: w.slot.leaf_id });
  assert.equal(reload.phase, 'accepted');
  await w.push(frame => frame.type === 'session_reloaded');
  await w.hello();
  const original = readFileSync(marker);
  rmSync(marker);
  await w.send('/move');
  assert.equal((await w.transition('failed')).code, 'unavailable');
  assert.equal(w.state().workspaceLease, undefined);
  writeFileSync(marker, original);
  await w.send('/move');
  const moved = await w.confirm();
  assert.equal(moved.workspace_name, 'checked');
  assert.equal(w.state().runtime_instance_id, source.runtime_instance_id);
  assert.equal(w.entries()[0].parentSession, source.sessionPath);
  assert.equal(w.entries()[0].cwd, w.target);
  assert.ok(w.entries().some((entry) => entry.message?.role === 'user'));
  const file = join(w.f.agentDir, 'cwd');
  await eventually(() => existsSync(file));
  assert.deepEqual(JSON.parse(readFileSync(file)), [w.target, w.target, w.target]);
  assert.equal(existsSync(join(w.f.agentDir, 'unclaimed')), false);
  assert.equal(existsSync(sampled), false, '普通消息、重载和原 Worker 迁移不执行登录脚本');
  const targetPath = w.state().sessionPath;
  await w.restart();
  assert.equal(readFileSync(sampled, 'utf8'), 'next-worker\n');
  const restarted = w.state().runtime_instance_id;
  writeFileSync(value, 'must-not-resample-on-return');
  await w.send('/restore');
  await w.confirm();
  assert.equal(w.state().sessionPath, source.sessionPath);
  assert.equal(w.state().runtime_instance_id, restarted);
  assert.deepEqual(sessionStarts(w), [
    { reason: 'startup', cwd: w.cwd, loginValue: null },
    { reason: 'reload', cwd: w.cwd, loginValue: null },
    { reason: 'resume', previousSessionFile: source.sessionPath, cwd: w.target, loginValue: null },
    { reason: 'startup', cwd: w.target, loginValue: 'next-worker' },
    { reason: 'resume', previousSessionFile: targetPath, cwd: w.cwd, loginValue: 'next-worker' },
  ]);
  assert.equal(readFileSync(sampled, 'utf8'), 'next-worker\n', '回切不重取环境');
  assert.equal(w.entries()[0].cwd, w.cwd);
  assert.equal(w.f.inputs.length, 1);
  assert.equal(w.state().workspaceLease, undefined);
});

test('派生独立工作树只采集一次新环境，原 Worker 仍在线', async (t) => {
  const create = 'w52 derive independent workspace';
  const w = await workspaceFixture(t, { extension, modelToolCall(body) {
    const message = body.messages.at(-1);
    if (message.role === 'user' && JSON.stringify(message.content).includes(create)) {
      return { name: 'worktree_create', args: {
        name: 'checked', mode: 'new-branch', branch: 'w52/checked', baseRef: 'main', task: 'w52 isolated worktree task',
      } };
    }
  } });
  const source = w.state();
  const { sampled } = replaceLoginValue(w, 'derived-worker');
  await w.send(create);
  await w.push(frame => frame.type === 'timeline_event' && frame.event.kind === 'run_end');
  const receipt = w.entries().findLast(entry => entry.message?.toolName === 'worktree_create')?.message;
  assert.equal(receipt?.isError, false, JSON.stringify(receipt));
  assert.equal(receipt?.details?.accepted, true, JSON.stringify(receipt));
  assert.equal(w.state().runtime_instance_id, source.runtime_instance_id);
  assert.deepEqual(sessionStarts(w), [
    { reason: 'startup', cwd: w.cwd, loginValue: null },
    { reason: 'startup', cwd: w.target, loginValue: 'derived-worker' },
  ]);
  assert.equal(readFileSync(sampled, 'utf8'), 'derived-worker\n');
});

test('同名子目录：工作树摘要和切换通知使用根名，停止恢复及返回仍使用各自的 app 目录', async (t) => {
  const w = await workspaceFixture(t, { extension });
  w.create();
  writeFileSync(join(w.f.agentDir, 'nested'), '');
  const summary = async () => (await w.call('list_slots', { slot_ids: [w.slot.slot_id] })).items[0].workspace;
  await w.seed();
  assert.equal(await summary(), undefined);
  await w.send('/move');
  assert.equal((await w.confirm()).workspace_name, 'checked');
  const worktree_id = w.state().workspace.worktreeId;
  assert.match(worktree_id, /^[a-f0-9]{64}$/);
  const tree = { kind: 'worktree', name: 'checked', available: true, worktree_id };
  assert.deepEqual(await summary(), tree);
  await w.restart();
  assert.deepEqual(await summary(), tree);
  assert.equal(w.state().workspace.cwd, join(w.target, 'app'));
  await w.send('/restore');
  assert.equal((await w.confirm()).workspace_name, 'app');
  assert.deepEqual(await summary(), { kind: 'main', name: 'app', available: true });
  assert.equal(w.state().workspace.cwd, w.cwd);
});

test('重建目标项目的命令和规则，返回后不保留目标资源', async (t) => {
  const prompts = [];
  const w = await workspaceFixture(t, { extension, modelToolCall: (body) => { prompts.push(body.messages); } });
  w.create();
  const dir = join(w.target, '.pi', 'prompts');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'only-in-workspace.md'), 'target-only prompt');
  writeFileSync(join(w.target, 'AGENTS.md'), 'workspace-rule-564');
  const hasCommand = async () => (await w.request('list_commands', { leaf_id: w.slot.leaf_id })).commands.some(c => c.name === 'only-in-workspace');
  await w.seed();
  assert.equal(await hasCommand(), false);
  await w.send('/move continue');
  await w.confirm();
  await eventually(() => prompts.length === 2 && w.state().state === 'ready');
  assert.equal(await hasCommand(), true);
  assert.match(JSON.stringify(prompts[1]), /workspace-rule-564/);
  await w.send('/restore');
  await w.confirm();
  assert.equal(await hasCommand(), false);
  assert.equal(prompts.length, 2);
});

test('目标 session_start 出错时不宣称完成、不续跑，按实际退出结算', async (t) => {
  const w = await workspaceFixture(t, { extension });
  w.create();
  await w.seed();
  writeFileSync(join(w.f.agentDir, 'break-target'), '');
  await w.send('/move continue');
  const result = await w.push(frame => frame.type === 'workspace_switch' && frame.status !== 'started');
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'switch_failed');
  assert.ok(!JSON.stringify(result).includes(w.target));
  await eventually(() => w.state().state === 'stopped');
  assert.equal(w.f.inputs.length, 1);
  assert.equal(w.state().workspace.cwd, w.target);
  assert.equal(w.state().workspaceLease, undefined);
});

test('不越过其他扩展在 settled 登记的消息或用户排队消息，拒绝后继续原队列', async (t) => {
  const w = await workspaceFixture(t, { extension });
  w.create();
  writeFileSync(join(w.f.agentDir, 'replay'), '');
  await w.send('first');
  assert.equal((await w.transition('failed')).code, 'busy');
  await eventually(() => w.f.inputs.some((input) => input.text.includes('other deferred message') && input.outputClosed));
  await w.hello();
  const hold = join(w.f.agentDir, 'hold');
  writeFileSync(hold, '');
  await w.send('/move');
  await w.send('queued behind command');
  rmSync(hold);
  assert.equal((await w.transition('failed')).code, 'busy');
  await eventually(() => w.f.inputs.some((input) => input.text.includes('queued behind command')));
  assert.equal(w.state().session_id, w.slot.session_id);
  assert.equal(w.state().workspaceLease, undefined);
});

test('SDK 钩子等待期间保留预留、拒绝新投递；取消后保留派生文件但不切换', async (t) => {
  const w = await workspaceFixture(t, { extension });
  w.create();
  await w.seed();
  const freeze = join(w.f.agentDir, 'freeze');
  writeFileSync(freeze, '');
  writeFileSync(join(w.f.agentDir, 'cancel'), '');
  await w.send('/move');
  await eventually(() => existsSync(join(w.f.agentDir, 'before')));
  const lease = w.state().workspaceLease;
  assert.equal(lease.action, 'open');
  const rejected = await w.request('user_message', { client_request_id: 'late', text: 'late', leaf_id: w.slot.leaf_id });
  assert.equal(rejected.status, 'rejected');
  rmSync(freeze);
  assert.equal((await w.transition('failed')).code, 'fork_retained');
  await eventually(() => !w.state().workspaceLease);
  assert.equal(w.state().session_id, w.slot.session_id);
  assert.ok(existsSync(lease.sessionPath));
  assert.equal(dirname(lease.sessionPath).startsWith(join(w.f.agentDir, 'sessions')), true);
});

test('续跑不推迟切换确认；同一发起人可以停止任务，排队输入随后投递', async (t) => {
  const w = await workspaceFixture(t, { extension });
  w.create();
  await w.seed();
  await w.send('/move fixture-hold');
  const moved = await w.confirm();
  assert.equal((await w.transition('completed', 'started')).operation_id, moved.operation_id);
  const model = await eventually(() => w.f.inputs.find(input => input.release));
  try {
    assert.equal((await w.hello()).group_id, moved.operation_id);
    const queued = await w.send('after continuation');
    await smallQueueSnapshot(w.push, w.slot, ({ items }) => items.some(item => item.client_request_id === queued && item.editable));
    const stopped = await w.request('cancel', { group_id: moved.operation_id, leaf_id: w.slot.leaf_id });
    assert.equal(stopped.type, 'cancelled');
    await eventually(() => model.outputClosed && w.f.inputs.some((input) => input.text.includes('after continuation')));
    assert.equal(w.f.inputs.filter(input => input.release).length, 1);
  } finally { model.release(); }
});

test('切换后回调失败单独结算，不回滚、不串出内部异常', async (t) => {
  const w = await workspaceFixture(t, { extension });
  w.create();
  await w.seed();
  await w.send('/move callback-failure');
  const moved = await w.confirm();
  const failure = await w.transition('completed', 'failed');
  assert.equal(failure.operation_id, moved.operation_id);
  assert.equal(JSON.stringify(failure).includes(w.f.scratch), false);
  assert.equal(w.state().session_id, moved.target_session_id);
  assert.equal(w.f.inputs.length, 1);
});

test('续跑允许跨 Owner 插队，撤权不停止续跑或移除已接收的等待项', async (t) => {
  const w = await workspaceFixture(t, { extension });
  w.create();
  await w.seed();
  const [{ short_id }] = await w.f.cli('owners');
  const second = await Client.connect(w.f.server.port, 'owner');
  t.after(() => second.close());
  await pair(w.f, second);
  await subscribe(second, w.f.device);
  const make = (type, fields) => sessionFrame(w.slot, type, { channel_id: 'second', ...fields });
  const ask = (type, fields) => session(second, w.f, w.slot, make(type, fields));
  const inner = (packet) => packet.type === 'route' && packet.purpose === 'session' && packet.target.endpoint_id === w.slot.slot_id
    ? decodeServerFrameV2(Buffer.from(packet.ct, 'base64')) : null;
  const pull = async (match) => inner(await second.next((packet) => {
    const frame = inner(packet);
    return frame && match(frame);
  }, 10_000));
  const snapshot = (match) => smallQueueSnapshot(pull, w.slot, match);
  await ask('session_hello', { tool_details: 1 });
  await w.send('/move fixture-hold');
  const moved = await w.confirm();
  const model = await eventually(() => w.f.inputs.find(input => input.release));
  try {
    const b = await ask('session_hello', { tool_details: 1 });
    assert.equal(b.session_id, moved.target_session_id);
    assert.equal(b.group_id, moved.operation_id);
    assert.equal((await ask('cancel', { leaf_id: b.leaf_id })).type, 'protocol_error');
    const a = await w.hello();
    await w.send('insert now');
    const waiting = await snapshot(({ items }) => items.some(({ text }) => text === 'insert now'));
    const [candidate] = waiting.items;
    assert.partialDeepStrictEqual(candidate, { sender_ref: a.self_sender_ref, text: 'insert now', insertable: true });
    assert.equal(Object.hasOwn(candidate, 'client_request_id'), false);
    const steer = make('queued_message_steer', { leaf_id: b.leaf_id, target_id: candidate.id, group_id: b.group_id });
    assertQueueResult(await session(second, w.f, w.slot, steer), steer, 'accepted');
    await w.send('revoked owner queued');
    assert.equal((await ask('user_message', { client_request_id: 'other', leaf_id: b.leaf_id, text: 'other owner queued' })).status, 'received');
    const before = await snapshot(({ items }) => items.length === 2);
    assert.deepEqual(before.items.map(({ text }) => text), ['revoked owner queued', 'other owner queued']);
    await w.f.cli('revoke', short_id);
    const denied = sessionFrame(w.slot, 'ping', { leaf_id: a.leaf_id });
    await eventually(async () => await session(w.owner, w.f, w.slot, denied, { awaitResult: false }) === 'denied');
    const observer = await ask('session_hello', { tool_details: 1 });
    assert.equal(observer.group_id, moved.operation_id);
    assert.equal(model.outputClosed, false);
    const after = await snapshot(({ snapshot_id }) => Number(snapshot_id) > Number(before.snapshot_id));
    assert.deepEqual(after.items, before.items);

    model.release();
    const inserted = await pull((frame) => frame.type === 'timeline_event' && frame.event.kind === 'user'
      && frame.event.blocks.some(({ text }) => text === 'insert now'));
    assert.equal(inserted.event.group_id, moved.operation_id);
    assert.equal(inserted.event.sender_ref, a.self_sender_ref);
    await eventually(() => w.f.inputs[4]?.outputClosed);
    assert.equal(w.f.inputs.length, 5);
    for (const [i, text] of ['insert now', 'revoked owner queued', 'other owner queued'].entries()) {
      assert.ok(w.f.inputs[i + 2].text.includes(text));
    }
  } finally { model.release(); }
});
