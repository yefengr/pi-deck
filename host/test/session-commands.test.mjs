import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { decodeServerFrameV2 } from '@pi-deck/protocol/session';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';
import { bulkRoute } from '../../relay/test/client.mjs';

const SKILL_BODY = 'private skill fixture body';
const AMBIGUOUS_SKILL_BODY = `${SKILL_BODY}\n</skill>\n\nprivate text after a false closing tag`;
const extension = `export default (pi) => {
  for (const name of ['skill:extension-win', 'blocked-template', 'variant', 'invalid extension', 'compact', 'new']) {
    pi.registerCommand(name, { description: 'synthetic extension metadata', handler: async () => {} });
  }
};`;

function inner(packet) {
  return packet.type === 'route' && packet.purpose === 'session' ? decodeServerFrameV2(Buffer.from(packet.ct, 'base64')) : null;
}

async function waitPush(owner, match) {
  return inner(await owner.next((packet) => {
    const frame = inner(packet);
    return frame && match(frame);
  }, 8000));
}

function seedResources(f, extraPrompts) {
  for (const name of ['b-collide', 'a-display', 'extension-win']) {
    const folder = join(f.agentDir, 'skills', name);
    mkdirSync(folder, { recursive: true });
    const body = name === 'b-collide' ? AMBIGUOUS_SKILL_BODY : SKILL_BODY;
    writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: synthetic skill metadata\n---\n${body}\n`);
  }
  const prompts = join(f.agentDir, 'prompts');
  mkdirSync(prompts);
  for (const name of ['new', 'compact', 'skill:b-collide', 'skill:extension-win', 'blocked-template',
    'variant', 'variant:1', 'variant:2', 'a-template', 'B-template', '变-template', 'invalid name', ...extraPrompts]) {
    writeFileSync(join(prompts, `${name}.md`), '---\ndescription: synthetic prompt metadata\nargument-hint: synthetic hint\n---\nordinary prompt expansion $1\n');
  }
  writeFileSync(join(f.agentDir, 'extensions', 'test-extra.ts'), `export default (pi) => {
    pi.registerCommand('variant', { description: 'synthetic duplicate', handler: async () => {} });
  };`);
}

async function world(t, { enableSkillCommands = true, extraPrompts = [] } = {}) {
  const f = await fixture(t, { extension });
  seedResources(f, extraPrompts);
  const config = join(f.agentDir, 'settings.json');
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), enableSkillCommands,
    compaction: { enabled: false } }));
  const project = await f.cli('project', 'add', f.project);
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  await subscribe(owner, f.device);
  const { slot } = await control(owner, f, generation, 'start_slot', { project_id: project.project_id });
  assert.ok(slot);
  return { f, owner, slot, generation };
}

function open(owner, f, slot, fields = {}) {
  return session(owner, f, slot, sessionFrame(slot, 'session_hello', { tool_details: 1, ...fields }));
}

async function sendMessage(owner, f, slot, leaf, text) {
  const request = sessionFrame(slot, 'user_message', { leaf_id: leaf, text, client_request_id: randomUUID() });
  assert.equal((await session(owner, f, slot, request)).status, 'received');
  const receipt = await waitPush(owner, (frame) => frame.type === 'user_message_status' && frame.in_reply_to === request.id);
  assert.equal(receipt.status, 'committed');
  const event = await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.event_id === receipt.message_id);
  const end = await waitPush(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end' && frame.event.group_id === receipt.group_id);
  return { receipt, event: event.event, leaf: end.leaf_id };
}

const VISIBLE_TEMPLATES = ['B-template', 'a-template', 'variant', '变-template'].map((name) => ({ name, source: 'prompt', description: 'synthetic prompt metadata' }));
const VISIBLE_EXTENSIONS = ['blocked-template', 'mcp', 'skill:extension-win', 'variant:1', 'variant:2'].map((name) => ({
  name, source: 'extension', description: name === 'mcp' ? 'Manage MCP servers: sign in, reconnect, enable or disable, and change exposure'
    : name === 'variant:1' ? 'synthetic duplicate' : 'synthetic extension metadata',
}));

test('真实 Worker 只向正式通道返回按 SDK 实际派发去重的技能、模板和扩展', async (t) => {
  const { f, owner, slot } = await world(t);
  const unopened = await session(owner, f, slot, sessionFrame(slot, 'list_commands', { channel_id: 'unopened' }));
  assert.equal(unopened.code, 'invalid_channel');
  const legacy = await session(owner, f, slot, sessionFrame(slot, 'session_hello', { channel_id: 'legacy' }));
  assert.equal(legacy.tool_details, undefined);
  const unsupported = await session(owner, f, slot, sessionFrame(slot, 'list_commands', { channel_id: 'legacy' }));
  assert.equal(unsupported.code, 'unsupported_type');

  const ready = await open(owner, f, slot);
  const request = sessionFrame(slot, 'list_commands', { leaf_id: ready.leaf_id });
  const wrongSession = await session(owner, f, slot, { ...request, id: randomUUID(), session_id: 'other-session' });
  assert.equal(wrongSession.code, 'invalid_leaf');
  const wrongLeaf = { ...request, id: randomUUID(), leaf_id: 'other-leaf' };
  assert.equal(await session(owner, f, slot, wrongLeaf, { awaitResult: false }), 'accepted');
  const reset = await waitPush(owner, (frame) => frame.type === 'reset' && frame.target_channel_id === request.channel_id);
  assert.equal(reset.reason, 'branch_changed');

  const response = await session(owner, f, slot, request);
  assert.deepEqual(response, { protocol_version: 2, type: 'commands_list', target_channel_id: request.channel_id, in_reply_to: request.id,
    commands: [...['skill:a-display', 'skill:b-collide'].map((name) => ({ name, source: 'skill', description: 'synthetic skill metadata' })),
      ...VISIBLE_TEMPLATES, ...VISIBLE_EXTENSIONS], truncated: false });
  assert.equal(f.inputs.length, 0);
  const prompt = await sendMessage(owner, f, slot, ready.leaf_id, '/B-template example');
  assert.match(prompt.event.blocks[0].text, /ordinary prompt expansion example/);

  const args = 'synthetic argument\nsecond line';
  const skill = await sendMessage(owner, f, slot, prompt.leaf, `/skill:a-display   ${args} `);
  assert.deepEqual(skill.event.blocks, [{ type: 'text', text: `/skill:a-display ${args}` }]);
  assert.equal(skill.event.skill_ref, true);
  assert.ok(!('skill_ref' in prompt.event));
  assert.ok(f.inputs[1]?.text.includes(join(f.agentDir, 'skills', 'a-display', 'SKILL.md')));
  assert.ok(f.inputs[1]?.text.includes(SKILL_BODY));
  const history = await session(owner, f, slot, sessionFrame(slot, 'session_sync', { leaf_id: skill.leaf, before: null }));
  assert.equal(history.type, 'session_history_chunk');
  const replayed = history.events.find((event) => event.event_id === skill.receipt.message_id);
  assert.deepEqual(replayed.blocks, skill.event.blocks);
  assert.equal(replayed.skill_ref, true);
});

test('冷、热目录隐藏同名命令，旧请求和手输 /new 均不能替换受管会话', async (t) => {
  const { f, owner, slot, generation } = await world(t);
  const cold = await control(owner, f, generation, 'list_project_commands', { project_id: slot.project_id });
  assert.ok(cold.commands.some(({ name }) => name === 'B-template'));
  assert.ok(!cold.commands.some(({ name }) => name === 'new'));
  const ready = await open(owner, f, slot);
  const hot = await session(owner, f, slot, sessionFrame(slot, 'list_commands', { leaf_id: ready.leaf_id }));
  assert.ok(!hot.commands.some(({ name }) => name === 'new'));
  assert.deepEqual(cold.commands, hot.commands.filter(({ source }) => source !== 'extension'));

  // 绕过新客户端编码器，模拟旧客户端发送曾经有效的帧。后续同通道命令作处理屏障。
  const previous = sessionFrame(slot, 'session_new', { leaf_id: ready.leaf_id });
  const endpoint = { endpoint_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id };
  const packet = bulkRoute(f.device, endpoint, Buffer.from(JSON.stringify(previous)).toString('base64'));
  assert.equal(await owner.route(packet), 'accepted');
  const text = sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, client_request_id: randomUUID(), text: '/new' });
  assert.equal((await session(owner, f, slot, text)).status, 'received');
  const receipt = await waitPush(owner, frame => frame.type === 'user_message_status' && frame.in_reply_to === text.id);
  assert.equal(receipt.status, 'handled');
  assert.equal((await open(owner, f, slot)).session_id, slot.session_id);
  assert.deepEqual(f.state().slots.map(row => [row.slot_id, row.session_id, row.runtime_instance_id]),
    [[slot.slot_id, slot.session_id, slot.runtime_instance_id]]);
  assert.equal(owner.frames.map(inner).some(frame => frame?.type === 'bye' || frame?.in_reply_to === previous.id), false);
  assert.equal(f.inputs.length, 0);
});

test('隐藏 Skill 仍遮蔽模板；真实展开只在模型与原生历史保留路径和正文', async (t) => {
  const { f, owner, slot, generation } = await world(t, { enableSkillCommands: false });
  const ready = await open(owner, f, slot);
  const response = await session(owner, f, slot, sessionFrame(slot, 'list_commands', { leaf_id: ready.leaf_id }));
  assert.equal(response.type, 'commands_list');
  assert.deepEqual(response.commands, [...VISIBLE_TEMPLATES, ...VISIBLE_EXTENSIONS]);
  assert.equal(response.truncated, false);

  const rawPath = join(f.agentDir, 'skills', 'b-collide', 'SKILL.md');
  const result = await sendMessage(owner, f, slot, ready.leaf_id, '/skill:b-collide synthetic-argument');
  assert.deepEqual(result.event.blocks, [{ type: 'text', text: '/skill:b-collide' }]);
  assert.ok(!('skill_ref' in result.event), '闭合边界有歧义，不标引用');
  assert.equal(result.event.event_id, result.receipt.message_id);
  assert.equal(result.event.sender_ref, ready.self_sender_ref);
  const modelInput = f.inputs[0]?.text;
  for (const text of [rawPath, 'private skill fixture body', 'private text after a false closing tag', 'synthetic-argument']) {
    assert.ok(modelInput?.includes(text), `missing synthetic SDK input: ${text}`);
  }

  await control(owner, f, generation, 'stop_slot', { slot_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id });
  const stored = f.state().slots.find((entry) => entry.slot_id === slot.slot_id);
  const manager = SessionManager.open(stored.sessionPath);
  const branch = manager.getBranch();
  const marker = branch.findIndex((entry) => entry.id === result.receipt.message_id);
  assert.ok(marker >= 0);
  const native = branch.slice(marker + 1).find((entry) => entry.type === 'message');
  assert.equal(native?.message.role, 'user');
  const rawContent = JSON.stringify(native.message.content);
  assert.ok(rawContent.includes(rawPath) && rawContent.includes('private text after a false closing tag'));

  const { slot: resumed } = await control(owner, f, generation, 'resume_slot', { slot_id: slot.slot_id, session_id: slot.session_id });
  const reopened = await open(owner, f, resumed);
  const history = await session(owner, f, resumed, sessionFrame(resumed, 'session_sync', { leaf_id: reopened.leaf_id, before: null }));
  assert.equal(history.type, 'session_history_chunk');
  assert.equal(history.final_chunk, true);
  const user = history.events.filter((event) => event.kind === 'user');
  assert.equal(user.length, 1);
  assert.equal(user[0].event_id, result.event.event_id);
  assert.equal(user[0].group_id, result.event.group_id);
  assert.deepEqual(user[0].blocks, result.event.blocks);
  assert.equal(JSON.stringify(user).includes(rawPath), false);
  assert.equal(f.inputs.length, 1);
});

test('真实 Worker 只按有效去重后的命令数量截断目录', async (t) => {
  const names = Array.from({ length: 248 }, (_, index) => `目录-${index.toString().padStart(3, '0')}`);
  const { f, owner, slot } = await world(t, { extraPrompts: names });
  const ready = await open(owner, f, slot);
  const response = await session(owner, f, slot, sessionFrame(slot, 'list_commands', { leaf_id: ready.leaf_id }));
  assert.equal(response.type, 'commands_list');
  assert.equal(response.truncated, true); // 2 技能 + 4 个常规模板 + 248 个额外模板 + 5 个扩展命令。
  assert.equal(response.commands.length, 256);
  assert.deepEqual(response.commands.slice(-3), [{ name: names.at(-1), source: 'prompt', description: 'synthetic prompt metadata' }, ...VISIBLE_EXTENSIONS.slice(0, 2)]);
});
