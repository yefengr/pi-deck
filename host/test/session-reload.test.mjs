import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { decodeServerFrameV2, SESSION_RELOAD_BUSY, SESSION_RELOAD_FAILED } from '@pi-deck/protocol/session';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

function inner(packet) {
  return packet.type === 'route' && packet.purpose === 'session' ? decodeServerFrameV2(Buffer.from(packet.ct, 'base64')) : undefined;
}

const matching = (match) => (packet) => { const frame = inner(packet); return frame && match(frame); };
const pushed = async (owner, match) => inner(await owner.next(matching(match), 8000));
const absent = (owner, match) => assert.rejects(owner.next(matching(match), 250), /frame timeout/);
const reloaded = (frame) => frame.type === 'session_reloaded';
const forRequest = (request) => (frame) => frame.in_reply_to === request.id;

async function connectOwner(t, f) {
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  await subscribe(owner, f.device);
  return { owner, generation };
}

async function world(t, extension) {
  const f = await fixture(t, { extension });
  const project = await f.cli('project', 'add', f.project);
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const { owner, generation } = await connectOwner(t, f);
  const { slot } = await control(owner, f, generation, 'start_slot', { project_id: project.project_id });
  assert.ok(slot);
  return { f, owner, generation, slot };
}

function endpoint(f, slot, owner, channel_id = 'healthy') {
  const request = (type, fields = {}) => sessionFrame(slot, type, { channel_id, ...fields });
  const send = (frame, options) => session(owner, f, slot, frame, options);
  return { owner, request, send, call: (type, fields) => send(request(type, fields)),
    hello: (advanced = true) => send(request('session_hello', advanced ? { tool_details: 1 } : {})) };
}

function expectedReply(request, outcome) {
  const scope = { protocol_version: 2, in_reply_to: request.id, target_channel_id: request.channel_id, action: 'session_reload' };
  return outcome === 'accepted' || outcome === 'completed'
    ? { ...scope, type: 'action_ok', session_id: request.session_id, phase: outcome }
    : { ...scope, type: 'action_error', error: outcome };
}

async function beginReload(ep, leaf_id) {
  // run_end 已发布不代表原 SDK 回合的 detached turn 已释放。
  return eventually(async () => {
    const request = ep.request('session_reload', { leaf_id });
    const result = await ep.send(request);
    if (result.error === SESSION_RELOAD_BUSY) return;
    assert.deepEqual(result, expectedReply(request, 'accepted'));
    return request;
  });
}

const message = (ep, leaf_id, text) => ep.request('user_message', { leaf_id, text, client_request_id: randomUUID() });
const committed = (ep, request) => pushed(ep.owner, (frame) => frame.type === 'user_message_status' && forRequest(request)(frame) && frame.status === 'committed');
const ended = (ep, receipt) => pushed(ep.owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === receipt.group_id);
const receipt = (ep, request) => ep.call('user_message_status_request', { client_request_id: request.client_request_id, leaf_id: request.leaf_id });

const builtinCollision = `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
export default (pi) => {
  pi.registerCommand('reload', { description: 'reserved fixture', handler: () => { throw Error('must not run'); } });
  pi.on('session_start', async ({ reason }, ctx) => {
    appendFileSync(join(ctx.cwd, 'reload-lifecycle'), JSON.stringify([reason, process.pid]) + '\\n');
    await pi.events.emit('pi-deck:status', { version: 1, key: reason, label: 'Fixture', text: reason });
  });
};`;

test('真实 Host 重载按原会话原 Worker 发现新资源并刷新扩展状态，保留历史与回执', async (t) => {
  const { f, owner, slot } = await world(t, builtinCollision);
  const ep = endpoint(f, slot, owner);
  const ready = await ep.hello();
  const minimal = endpoint(f, slot, owner, 'minimal');
  const legacy = await minimal.hello(false);
  const closed = await ep.call('list_commands', { leaf_id: ready.leaf_id });
  assert.equal(closed.commands.some(({ name }) => ['reload', 'fresh-template', 'skill:fresh-skill'].includes(name)), false);
  for (const [channel, text] of [[ep, '/reload'], [ep, '/reload '], [ep, '/reload forbidden'], [minimal, '/reload']]) {
    const request = message(channel, channel === minimal ? legacy.leaf_id : ready.leaf_id, text);
    assert.partialDeepStrictEqual(await channel.send(request), { type: 'protocol_error', code: 'unsupported_type' });
    assert.equal((await receipt(channel, request)).status, 'unknown_delivery');
  }
  assert.deepEqual(f.inputs, []);

  const sent = message(ep, ready.leaf_id, '/reload-other ordinary input');
  assert.equal((await ep.send(sent)).status, 'received');
  const saved = await committed(ep, sent);
  const end = await ended(ep, saved);
  const slotPath = f.state().slots.find((entry) => entry.slot_id === slot.slot_id).sessionPath;
  const nativeBeforeReload = readFileSync(slotPath, 'utf8');
  const status = ep.request('session_status_subscribe', { leaf_id: end.leaf_id });
  assert.equal(await ep.send(status, { awaitResult: false }), 'accepted');
  const snapshot = (frame) => frame.type === 'session_status' && frame.subscription_id === status.id;
  assert.deepEqual((await pushed(owner, snapshot)).status.extensions.map(({ key }) => key), ['startup']);
  const skill = join(f.agentDir, 'skills', 'fresh-skill');
  const prompts = join(f.agentDir, 'prompts');
  for (const path of [skill, prompts]) mkdirSync(path, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: fresh-skill\ndescription: isolated fixture skill\n---\nFixture skill body\n');
  writeFileSync(join(prompts, 'fresh-template.md'), 'Synthetic template $1\n');
  assert.deepEqual((await ep.call('list_commands', { leaf_id: end.leaf_id })).commands, closed.commands);

  const reload = await beginReload(ep, end.leaf_id);
  assert.deepEqual(await pushed(owner, forRequest(reload)), expectedReply(reload, 'completed'));
  assert.deepEqual(await pushed(owner, reloaded), { protocol_version: 2, type: 'session_reloaded', session_id: slot.session_id, leaf_id: end.leaf_id });
  assert.deepEqual((await pushed(owner, snapshot)).status.extensions.map(({ key }) => key), ['reload']);
  const commands = await ep.call('list_commands', { leaf_id: end.leaf_id });
  assert.equal(commands.commands.some(({ name }) => name === 'reload'), false);
  assert.ok(commands.commands.some(({ name, source }) => name === 'skill:fresh-skill' && source === 'skill'));
  assert.ok(commands.commands.some(({ name, source }) => name === 'fresh-template' && source === 'prompt'));
  const [before, after] = readFileSync(join(f.project, 'reload-lifecycle'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(after[1], before[1]);
  assert.deepEqual([before[0], after[0]], ['startup', 'reload']);
  assert.equal(readFileSync(slotPath, 'utf8'), nativeBeforeReload);
  assert.equal((await receipt(ep, sent)).message_id, saved.message_id);
  const hello = await ep.hello();
  assert.equal(hello.session_id, slot.session_id);
  assert.equal(hello.leaf_id, end.leaf_id);
  assert.equal(f.inputs.length, 1);
});

const gatedReload = `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
export default (pi) => pi.on('session_start', async ({ reason }, ctx) => {
  if (reason !== 'reload') return;
  writeFileSync(join(ctx.cwd, 'reload-entered'), 'entered');
  const release = join(ctx.cwd, 'reload-release');
  for (let i = 0; i < 160; i++) {
    if (existsSync(release)) return;
    await delay(25);
  }
  throw Error('fixture reload gate timed out');
});`;

test('真实 Host 在运行或排队时拒绝重载，重载期间跨 Owner 拒绝写入且旧回执仍可查', async (t) => {
  const { f, owner, generation, slot } = await world(t, gatedReload);
  const first = endpoint(f, slot, owner);
  const second = endpoint(f, slot, (await connectOwner(t, f)).owner, 'other');
  const minimal = endpoint(f, slot, second.owner, 'minimal');
  const ready = await first.hello();
  await second.hello();
  await minimal.hello(false);
  const held = message(first, ready.leaf_id, 'fixture-hold reload test');
  assert.equal((await first.send(held)).status, 'received');
  const firstReceipt = await committed(first, held);
  await eventually(() => f.inputs[0]?.release);
  const queued = message(second, ready.leaf_id, 'queued fixture text');
  assert.equal((await second.send(queued)).status, 'received');
  const queue = await pushed(second.owner, (frame) => frame.type === 'queued_message_state' &&
    frame.items.some(item => item.client_request_id === queued.client_request_id));
  const [item] = queue.items;
  assert.notEqual(item.id, queued.client_request_id);
  assert.equal(item.editable, true);
  const busy = first.request('session_reload', { leaf_id: ready.leaf_id });
  assert.deepEqual(await first.send(busy), expectedReply(busy, SESSION_RELOAD_BUSY));
  assert.equal((await receipt(second, queued)).status, 'unknown_delivery');
  f.inputs[0].release();
  const queuedReceipt = await committed(second, queued);
  const end = await ended(second, queuedReceipt);
  assert.equal(f.inputs.length, 2);
  assert.match(f.inputs[1].text, /queued fixture text/);

  const entered = join(f.project, 'reload-entered');
  const release = join(f.project, 'reload-release');
  const reload = await beginReload(first, end.leaf_id);
  try {
    await eventually(() => existsSync(entered));
    const competing = second.request('session_reload', { leaf_id: end.leaf_id });
    assert.deepEqual(await second.send(competing), expectedReply(competing, SESSION_RELOAD_BUSY));
    const { slot: independent } = await control(second.owner, f, generation, 'start_slot', { project_id: slot.project_id });
    assert.notEqual(independent.session_id, slot.session_id);
    assert.notEqual(independent.runtime_instance_id, slot.runtime_instance_id);
    assert.equal((await endpoint(f, independent, second.owner, 'independent').hello()).head_seq, 0);
    await control(second.owner, f, generation, 'stop_slot', { slot_id: independent.slot_id, runtime_instance_id: independent.runtime_instance_id });
    assert.equal((await second.call('session_compact', { leaf_id: end.leaf_id })).type, 'action_error');
    assert.equal((await second.call('list_commands', { leaf_id: end.leaf_id })).message, SESSION_RELOAD_BUSY);
    assert.equal((await second.call('model_set', { leaf_id: end.leaf_id, provider: 'fixture', model_id: 'synthetic-2' })).message, SESSION_RELOAD_BUSY);
    assert.equal((await second.call('thinking_set', { leaf_id: end.leaf_id, provider: 'fixture', model_id: 'synthetic-1', level: 'off' })).message, SESSION_RELOAD_BUSY);
    assert.equal((await second.call('session_name_set', { leaf_id: end.leaf_id, session_name: 'not written' })).message, SESSION_RELOAD_BUSY);
    assert.equal((await second.call('ping', { leaf_id: end.leaf_id })).type, 'pong');
    const sync = second.request('session_sync', { leaf_id: end.leaf_id, before: null });
    assert.equal(await second.send(sync, { awaitResult: false }), 'accepted');
    const history = await pushed(second.owner, forRequest(sync));
    assert.equal(history.type, 'session_history_chunk');
    assert.deepEqual(history.events.filter(({ kind }) => kind === 'user').map(({ event_id }) => event_id),
      [firstReceipt.message_id, queuedReceipt.message_id]);
    const duplicate = await first.send({ ...held, id: randomUUID() });
    assert.equal(duplicate.message_id, firstReceipt.message_id);
    assert.equal((await receipt(second, queued)).message_id, queuedReceipt.message_id);
    for (const [ep, leaf] of [[second, end.leaf_id], [minimal, null]]) {
      const dropped = message(ep, leaf, 'do not retain this delivery');
      assert.partialDeepStrictEqual(await ep.send(dropped), { type: 'user_message_status', status: 'rejected', code: 'unavailable', retryable: true });
      assert.equal((await receipt(ep, dropped)).status, 'unknown_delivery');
    }
    assert.equal(f.inputs.length, 2);
  } finally { writeFileSync(release, 'released'); }
  assert.deepEqual(await pushed(owner, forRequest(reload)), expectedReply(reload, 'completed'));
  assert.deepEqual(await pushed(second.owner, reloaded), await pushed(owner, reloaded));
  await absent(second.owner, forRequest(reload));

  // 同 Owner 重开 channel 不接收旧请求的迟到回执，但其他 Owner 仍看到真实重载。
  rmSync(entered); rmSync(release);
  const obsolete = await beginReload(first, end.leaf_id);
  try {
    await eventually(() => existsSync(entered));
    assert.equal((await first.hello()).type, 'session_ready');
  } finally { writeFileSync(release, 'released'); }
  assert.deepEqual(await pushed(second.owner, reloaded), { protocol_version: 2, type: 'session_reloaded',
    session_id: slot.session_id, leaf_id: end.leaf_id });
  assert.equal((await second.call('list_commands', { leaf_id: end.leaf_id })).type, 'commands_list');
  await Promise.all([absent(owner, forRequest(obsolete)), absent(second.owner, forRequest(obsolete))]);
  assert.equal(f.inputs.length, 2);
});

test('真实 Host 将加载错误、生命周期异常和不支持的弹窗收敛为固定失败结果', async (t) => {
  const { f, owner, slot } = await world(t);
  const ep = endpoint(f, slot, owner);
  const ready = await ep.hello();
  const path = join(f.agentDir, 'extensions', 'fixture-reload-failure.ts');
  for (const payload of [
    `throw Error(${JSON.stringify(path)});`,
    `export default (pi) => pi.on('session_start', () => { throw Error(${JSON.stringify(path)}); });`,
    `export default (pi) => pi.on('session_start', async (_event, ctx) => { await ctx.ui.confirm('fixture', 'not interactive'); });`,
  ]) {
    writeFileSync(path, payload);
    const reload = await beginReload(ep, ready.leaf_id);
    assert.deepEqual(await pushed(owner, forRequest(reload)), expectedReply(reload, SESSION_RELOAD_FAILED));
    await absent(owner, reloaded);
  }
  rmSync(path);
  const recovered = await beginReload(ep, ready.leaf_id);
  assert.deepEqual(await pushed(owner, forRequest(recovered)), expectedReply(recovered, 'completed'));
  assert.equal((await pushed(owner, reloaded)).session_id, slot.session_id);
  assert.deepEqual(f.inputs, []);
});

test('真实 Host 拒绝被 SDK 丢弃的技能和模板，但允许已加载警告与同名优先级', async (t) => {
  const { f, owner, slot } = await world(t);
  const ep = endpoint(f, slot, owner);
  const { leaf_id } = await ep.hello();
  const projectSkill = join(f.project, '.pi', 'skills', 'reload-fixture');
  const userSkill = join(f.agentDir, 'skills', 'reload-fixture');
  const prompts = join(f.project, '.pi', 'prompts');
  for (const dir of [projectSkill, userSkill, prompts]) mkdirSync(dir, { recursive: true });
  const skill = join(projectSkill, 'SKILL.md');
  const prompt = join(prompts, 'reload-template.md');
  const expectFailed = async () => {
    const request = await beginReload(ep, leaf_id);
    assert.deepEqual(await pushed(owner, forRequest(request)), expectedReply(request, SESSION_RELOAD_FAILED));
    await absent(owner, reloaded);
  };
  writeFileSync(skill, '---\nname: reload-fixture\n---\nSynthetic fixture without description\n');
  await expectFailed();

  // SDK 将超长描述标注为 warning，但两个同名资源都可加载，再由同名规则选出一个。
  const validSkill = `---\nname: reload-fixture\ndescription: ${'x'.repeat(1025)}\n---\nSynthetic fixture\n`;
  writeFileSync(skill, validSkill);
  writeFileSync(join(userSkill, 'SKILL.md'), validSkill);
  writeFileSync(prompt, '---\ndescription: [unclosed\n---\nSynthetic fixture\n');
  await expectFailed();

  writeFileSync(prompt, 'Synthetic fixture\n');
  const recovered = await beginReload(ep, leaf_id);
  assert.deepEqual(await pushed(owner, forRequest(recovered)), expectedReply(recovered, 'completed'));
  assert.equal((await pushed(owner, reloaded)).session_id, slot.session_id);
  const { commands } = await ep.call('list_commands', { leaf_id });
  assert.deepEqual(commands.filter(({ name }) => name === 'skill:reload-fixture' || name === 'reload-template'), [
    { name: 'skill:reload-fixture', source: 'skill' }, { name: 'reload-template', source: 'prompt' },
  ]);
});
