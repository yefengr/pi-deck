import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { MAX_CONTROL_PAGE_ITEMS } from '@pi-deck/protocol/control';
import { decodeServerFrameV2 } from '@pi-deck/protocol/session';
import { executeControl } from '../dist/daemon/control.js';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { Store } from '../dist/daemon/store.js';
import { Supervisor } from '../dist/daemon/supervisor.js';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

function inner(packet) {
  return packet.type === 'route' && packet.purpose === 'session' ? decodeServerFrameV2(Buffer.from(packet.ct, 'base64')) : undefined;
}

async function pushed(owner, match) {
  return inner(await owner.next((packet) => { const frame = inner(packet); return frame && match(frame); }));
}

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
  const host = await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const { owner, generation } = await connectOwner(t, f);
  const { slot } = await control(owner, f, generation, 'start_slot', { project_id: project.project_id });
  return { f, owner, generation, slot, host };
}

const hello = (owner, f, slot, channel_id = 'healthy') => session(owner, f, slot,
  sessionFrame(slot, 'session_hello', { tool_details: 1, channel_id }));
const rename = (owner, f, slot, leaf_id, session_name) => session(owner, f, slot,
  sessionFrame(slot, 'session_name_set', { leaf_id, session_name }));
const listedSlot = async (owner, f, generation, slotId) => (await control(owner, f, generation, 'list_slots')).items.find((item) => item.slot_id === slotId);
const nameEntries = (text) => text.trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.type === 'session_info');
const headerTime = (path) => Date.parse(JSON.parse(readFileSync(path, 'utf8').split('\n', 1)[0]).timestamp);

const extension = `export default (pi) => {
  pi.registerCommand('name', { description: 'reserved fixture', handler: async () => pi.setSessionName('Must not execute') });
};`;

test('真实 Host：名称走授权动作和 Owner 广播，不进模型、不重复写原生记录、不重置时间线', async (t) => {
  const beforeStart = Date.now();
  const { f, owner, generation, slot } = await world(t, extension);
  assert.equal('created_at' in slot, false);
  const empty = await listedSlot(owner, f, generation, slot.slot_id);
  assert.ok(empty.created_at >= beforeStart && empty.created_at <= Date.now());
  const { owner: other } = await connectOwner(t, f);
  const started = await hello(owner, f, slot);
  assert.equal('session_name' in started, false);
  await hello(other, f, slot, 'second');
  const slotPath = f.state().slots.find((item) => item.slot_id === slot.slot_id).sessionPath;
  assert.equal(existsSync(slotPath), false);
  const unexpected = JSON.stringify({ type: 'session', id: slot.session_id, cwd: f.project, timestamp: new Date(0).toISOString() });
  mkdirSync(dirname(slotPath), { recursive: true });
  writeFileSync(slotPath, unexpected);
  assert.equal('created_at' in await listedSlot(owner, f, generation, slot.slot_id), false);
  assert.equal(readFileSync(slotPath, 'utf8'), unexpected);
  rmSync(slotPath);
  assert.equal((await session(other, f, slot, sessionFrame(slot, 'session_name_set', {
    leaf_id: started.leaf_id, session_name: 'Wrong Owner channel',
  }))).code, 'invalid_channel');
  const wrongSession = { ...sessionFrame(slot, 'session_name_set', { leaf_id: started.leaf_id, session_name: 'Wrong session' }), session_id: randomUUID() };
  assert.equal((await session(owner, f, slot, wrongSession)).code, 'invalid_leaf');
  const wrongLeaf = sessionFrame(slot, 'session_name_set', { leaf_id: randomUUID(), session_name: 'Wrong branch' });
  assert.equal(await session(owner, f, slot, wrongLeaf, { awaitResult: false }), 'accepted');
  assert.equal((await pushed(owner, (frame) => frame.type === 'reset')).reason, 'branch_changed');
  assert.equal('session_name' in await listedSlot(owner, f, generation, slot.slot_id), false);

  const commands = await session(owner, f, slot, sessionFrame(slot, 'list_commands', { leaf_id: started.leaf_id }));
  assert.equal(commands.commands.some((command) => command.name === 'name'), false);
  for (const text of ['/name', '/name Reserved']) {
    const client_request_id = randomUUID();
    const frame = sessionFrame(slot, 'user_message', { leaf_id: started.leaf_id, text, client_request_id });
    assert.partialDeepStrictEqual(await session(owner, f, slot, frame), { type: 'protocol_error', code: 'unsupported_type' });
    const receipt = await session(owner, f, slot, sessionFrame(slot, 'user_message_status_request', { leaf_id: started.leaf_id, client_request_id }));
    assert.equal(receipt.status, 'unknown_delivery');
  }
  assert.deepEqual(f.inputs, []);
  const initialName = '首轮前命名';
  const requested = sessionFrame(slot, 'session_name_set', { leaf_id: started.leaf_id, session_name: ` ${initialName} ` });
  assert.partialDeepStrictEqual(await session(owner, f, slot, requested), {
    type: 'action_ok', action: 'session_name_set', in_reply_to: requested.id, target_channel_id: requested.channel_id,
    session_id: slot.session_id, session_name: initialName,
  });
  const firstBroadcast = await pushed(owner, (frame) => frame.type === 'session_name_changed');
  assert.partialDeepStrictEqual(firstBroadcast, { session_id: slot.session_id, session_name: initialName });
  assert.notEqual(firstBroadcast.leaf_id, started.leaf_id);
  assert.deepEqual(await pushed(other, (frame) => frame.type === 'session_name_changed'), firstBroadcast);
  assert.partialDeepStrictEqual(await listedSlot(owner, f, generation, slot.slot_id), { session_name: initialName, created_at: empty.created_at });
  assert.equal(existsSync(slotPath), false);
  assert.equal((await rename(owner, f, slot, started.leaf_id, initialName)).type, 'action_ok');
  assert.equal((await hello(other, f, slot, 'second')).leaf_id, firstBroadcast.leaf_id);

  // 仍用改名前的同分支祖先发消息，不要求重新握手。
  const message = sessionFrame(slot, 'user_message', { leaf_id: started.leaf_id, client_request_id: randomUUID(), text: '/names is ordinary input' });
  assert.equal((await session(owner, f, slot, message)).status, 'received');
  const end = await pushed(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end');
  assert.equal(f.inputs.length, 1);
  // 改名没有创建原件；首条对话落盘后即登记身份，不再等到停机。
  const { dev, ino } = statSync(slotPath, { bigint: true });
  assert.equal(f.state().slots.find((item) => item.slot_id === slot.slot_id).fileIdentity, `${dev}:${ino}`);
  const future = new Date(Date.now() + 60_000);
  utimesSync(slotPath, future, future);
  assert.equal(headerTime(slotPath), empty.created_at);
  assert.equal((await listedSlot(owner, f, generation, slot.slot_id)).created_at, empty.created_at);
  const beforeFailure = `${slotPath}.before-failure`;
  renameSync(slotPath, beforeFailure);
  mkdirSync(slotPath);
  assert.equal('created_at' in await listedSlot(owner, f, generation, slot.slot_id), false);
  assert.partialDeepStrictEqual(await rename(owner, f, slot, end.leaf_id, 'Fixture write fails'), {
    type: 'action_error', action: 'session_name_set', error: '会话重命名未完成',
  });
  rmSync(slotPath, { recursive: true });
  renameSync(beforeFailure, slotPath);
  const finalName = '新的正式会话名';
  assert.equal((await rename(owner, f, slot, end.leaf_id, finalName)).session_name, finalName);
  const latest = await pushed(owner, (frame) => frame.type === 'session_name_changed' && frame.session_name === finalName);
  assert.notEqual(latest.leaf_id, end.leaf_id);
  const sync = sessionFrame(slot, 'session_sync', { leaf_id: end.leaf_id, before: null });
  assert.equal(await session(owner, f, slot, sync, { awaitResult: false }), 'accepted');
  const history = await pushed(owner, (frame) => frame.type === 'reset' || frame.in_reply_to === sync.id);
  assert.partialDeepStrictEqual(history, { type: 'session_history_chunk', leaf_id: end.leaf_id, final_chunk: true });
  assert.equal(history.events.filter((event) => event.kind === 'user').length, 1);
  assert.equal((await hello(owner, f, slot)).head_seq, history.events.length);
  assert.deepEqual(nameEntries(readFileSync(slotPath, 'utf8')).map((entry) => entry.name), [initialName, finalName]);
  assert.equal((await listedSlot(owner, f, generation, slot.slot_id)).created_at, empty.created_at);
});

test('真实 Host：只在首条可展示正文提交时命名，重发与后续消息保留原名', async (t) => {
  const { f, owner, generation, slot } = await world(t);
  const send = async (text) => {
    const { leaf_id } = await hello(owner, f, slot);
    const message = sessionFrame(slot, 'user_message', { leaf_id, text, client_request_id: randomUUID() });
    assert.equal((await session(owner, f, slot, message)).status, 'received');
    await pushed(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end');
    return message;
  };
  await send('API_KEY=fixture');
  assert.equal((await listedSlot(owner, f, generation, slot.slot_id)).session_name, undefined);
  const first = await send('## **核对**\n   独立任务');
  assert.equal((await listedSlot(owner, f, generation, slot.slot_id)).session_name, '核对 独立任务');
  assert.equal((await session(owner, f, slot, { ...first, id: randomUUID() })).status, 'committed');
  await send('下一轮不能改名');
  const path = f.state().slots.find((item) => item.slot_id === slot.slot_id).sessionPath;
  assert.deepEqual(nameEntries(readFileSync(path, 'utf8')).map(entry => entry.name), ['核对 独立任务']);
  assert.equal(f.inputs.length, 3);
  await control(owner, f, generation, 'stop_slot', { slot_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id });
  const { owner: fresh, generation: freshGeneration } = await connectOwner(t, f);
  assert.equal((await listedSlot(fresh, f, freshGeneration, slot.slot_id)).session_name, '核对 独立任务');
  assert.equal((await f.cli('status')).active_workers, 0);
});

test('真实 Host：恢复未命名历史后继续对话不会自动改名', async (t) => {
  const { f, owner, generation, slot } = await world(t);
  const send = async (target, text) => {
    const { leaf_id } = await hello(owner, f, target);
    const message = sessionFrame(target, 'user_message', { leaf_id, text, client_request_id: randomUUID() });
    assert.equal((await session(owner, f, target, message)).status, 'received');
    await pushed(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end');
  };
  await send(slot, 'API_KEY=fixture');
  await control(owner, f, generation, 'stop_slot', { slot_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id });
  const { slot: resumed } = await control(owner, f, generation, 'resume_slot', { slot_id: slot.slot_id, session_id: slot.session_id });
  await send(resumed, '继续之前的工作');
  assert.equal((await listedSlot(owner, f, generation, slot.slot_id)).session_name, undefined);
});

test('真实 Host：只读已登记原件，恢复、重启与独立新建保持创建时间和会话隔离', async (t) => {
  const { f, owner, generation, slot, host } = await world(t);
  const started = await hello(owner, f, slot);
  const message = sessionFrame(slot, 'user_message', { leaf_id: started.leaf_id, client_request_id: randomUUID(), text: 'saved fixture message' });
  assert.equal((await session(owner, f, slot, message)).status, 'received');
  const end = await pushed(owner, (frame) => frame.type === 'timeline_event' && frame.event.kind === 'run_end');
  const { owner: observer, generation: observerGeneration } = await connectOwner(t, f);
  assert.equal((await listedSlot(observer, f, observerGeneration, slot.slot_id)).session_name, message.text);
  assert.equal((await pushed(owner, (frame) => frame.type === 'session_name_changed')).session_name, message.text);
  assert.equal(f.inputs.length, 1);
  const name = '已持久化的名称';
  assert.equal((await rename(owner, f, slot, end.leaf_id, name)).session_name, name);
  const slotPath = f.state().slots.find((item) => item.slot_id === slot.slot_id).sessionPath;
  const createdAt = headerTime(slotPath);
  const stopped = await control(owner, f, generation, 'stop_slot', { slot_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id });
  assert.equal('created_at' in stopped, false);
  const original = readFileSync(slotPath, 'utf8');
  const { owner: fresh } = await connectOwner(t, f);
  assert.partialDeepStrictEqual(await listedSlot(fresh, f, generation, slot.slot_id), {
    state: 'stopped', session_id: slot.session_id, session_name: name, created_at: createdAt,
  });
  assert.equal((await f.cli('status')).active_workers, 0);
  assert.equal(readFileSync(slotPath, 'utf8'), original);
  assert.equal('session_name' in f.state().slots.find((item) => item.slot_id === slot.slot_id), false);

  const rewritten = (changed) => `${JSON.stringify({ ...JSON.parse(original.split('\n')[0]), ...changed })}${original.slice(original.indexOf('\n'))}`;
  const legacy = rewritten({ version: 2 });
  writeFileSync(slotPath, legacy);
  assert.partialDeepStrictEqual(await listedSlot(fresh, f, generation, slot.slot_id), { session_name: name, created_at: createdAt });
  assert.equal(readFileSync(slotPath, 'utf8'), legacy);
  writeFileSync(slotPath, rewritten({ id: randomUUID() }));
  const mismatched = await listedSlot(fresh, f, generation, slot.slot_id);
  assert.equal('session_name' in mismatched || 'created_at' in mismatched, false);
  for (const timestamp of [undefined, '0', '2026-02-31T01:00:00.000Z', '1969-12-31T23:59:59.999Z']) {
    const malformed = rewritten({ timestamp });
    writeFileSync(slotPath, malformed);
    assert.equal('created_at' in await listedSlot(fresh, f, generation, slot.slot_id), false);
    assert.equal(readFileSync(slotPath, 'utf8'), malformed);
  }
  writeFileSync(slotPath, rewritten({ timestamp: new Date(0).toISOString() }));
  assert.equal((await listedSlot(fresh, f, generation, slot.slot_id)).created_at, 0);
  writeFileSync(slotPath, original);
  const entries = original.trimEnd().split('\n').map((line) => JSON.parse(line));
  const giant = { ...entries.find((entry) => entry.type === 'message'), id: 'big00001', parentId: entries.at(-1).id };
  giant.message = { ...giant.message, content: [{ type: 'text', text: 'x'.repeat(17 * 1024 * 1024) }] };
  const giantLine = JSON.stringify(giant);
  const chunkBytes = 64 * 1024;
  const afterGiant = Buffer.byteLength(original) + Buffer.byteLength(giantLine) + 1;
  const padding = (chunkBytes - (afterGiant + 5) % chunkBytes) % chunkBytes;
  // 让随后追加的名称记录跨读取块，覆盖大正文后的断点恢复。
  appendFileSync(slotPath, `${giantLine}${' '.repeat(padding)}\n`);
  assert.equal((await listedSlot(fresh, f, generation, slot.slot_id)).session_name, name);
  const renameRecord = { ...entries.at(-1), id: 'big00002', parentId: giant.id, name: '大文件末尾命名' };
  assert.equal(renameRecord.type, 'session_info');
  appendFileSync(slotPath, `${JSON.stringify(renameRecord)}\n{"type":"session_info",]\n`);
  assert.equal((await listedSlot(fresh, f, generation, slot.slot_id)).session_name, renameRecord.name);
  for (const latestName of ['', '/private/fixture', 'x'.repeat(96 * 1024)]) {
    appendFileSync(slotPath, `${JSON.stringify({ ...renameRecord, id: randomUUID(), name: latestName })}\n`);
    assert.equal('session_name' in await listedSlot(fresh, f, generation, slot.slot_id), false);
  }
  writeFileSync(slotPath, original);
  const moved = `${slotPath}.saved`;
  renameSync(slotPath, moved);
  symlinkSync(moved, slotPath);
  const linked = await listedSlot(fresh, f, generation, slot.slot_id);
  assert.equal('session_name' in linked || 'created_at' in linked, false);
  rmSync(slotPath);
  writeFileSync(slotPath, original);
  const substituted = await listedSlot(fresh, f, generation, slot.slot_id);
  assert.equal('session_name' in substituted || 'created_at' in substituted, false);
  rmSync(slotPath);
  renameSync(moved, slotPath);
  assert.equal((await f.cli('status')).active_workers, 0);

  const { slot: resumed } = await control(fresh, f, generation, 'resume_slot', { slot_id: slot.slot_id, session_id: slot.session_id });
  const resumedList = await listedSlot(fresh, f, generation, slot.slot_id);
  assert.partialDeepStrictEqual(resumedList, { session_name: name, created_at: createdAt });
  const future = new Date(Date.now() + 60_000);
  utimesSync(slotPath, future, future);
  assert.equal((await listedSlot(fresh, f, generation, slot.slot_id)).created_at, createdAt);
  const ready = await hello(fresh, f, resumed);
  assert.equal(ready.session_name, name);
  await hello(observer, f, resumed, 'observing-original');
  const beforeStart = Date.now();
  assert.equal((await f.cli('status')).active_workers, 1);
  const { slot: independent } = await control(fresh, f, generation, 'start_slot', { project_id: slot.project_id });
  assert.notEqual(independent.slot_id, slot.slot_id);
  assert.notEqual(independent.session_id, slot.session_id);
  assert.notEqual(independent.runtime_instance_id, resumed.runtime_instance_id);
  const nextSlot = await listedSlot(fresh, f, generation, independent.slot_id);
  assert.equal(nextSlot.session_id, independent.session_id);
  assert.equal(nextSlot.runtime_instance_id, independent.runtime_instance_id);
  assert.equal('session_name' in nextSlot, false);
  assert.ok(nextSlot.created_at >= beforeStart && nextSlot.created_at <= Date.now());
  assert.ok(nextSlot.created_at > createdAt);
  assert.deepEqual((await control(fresh, f, generation, 'list_slots')).items.map((item) => item.slot_id), [independent.slot_id, slot.slot_id]);
  const newPath = f.state().slots.find((item) => item.slot_id === independent.slot_id).sessionPath;
  assert.notEqual(newPath, slotPath);
  assert.equal(existsSync(newPath), false);
  const next = await hello(fresh, f, nextSlot, 'independent');
  assert.equal('session_name' in next, false);
  assert.equal(next.head_seq, 0);
  assert.equal(readFileSync(slotPath, 'utf8'), original);
  const newMessage = sessionFrame(independent, 'user_message', { channel_id: 'independent', leaf_id: next.leaf_id,
    client_request_id: randomUUID(), text: '独立新会话的正文' });
  assert.equal((await session(fresh, f, independent, newMessage)).status, 'received');
  const independentEnd = await pushed(fresh, (frame) => frame.type === 'timeline_event' && frame.session_id === independent.session_id && frame.event.kind === 'run_end');
  assert.equal((await listedSlot(fresh, f, generation, independent.slot_id)).session_name, newMessage.text);
  assert.equal((await listedSlot(observer, f, observerGeneration, slot.slot_id)).session_name, name);
  assert.equal((await session(observer, f, resumed, sessionFrame(resumed, 'ping', { channel_id: 'observing-original', leaf_id: ready.leaf_id }))).type, 'pong');
  assert.equal(observer.frames.map(inner).some((frame) => frame?.type === 'bye' && frame.session_id === slot.session_id), false);
  assert.equal(readFileSync(slotPath, 'utf8'), original);
  const independentOriginal = readFileSync(newPath, 'utf8');
  await control(fresh, f, generation, 'stop_slot', { slot_id: slot.slot_id, runtime_instance_id: resumed.runtime_instance_id });
  assert.equal((await f.cli('status')).active_workers, 1);
  assert.equal((await session(fresh, f, independent, sessionFrame(independent, 'ping', { channel_id: 'independent', leaf_id: independentEnd.leaf_id }))).type, 'pong');
  const { slot: restored } = await control(fresh, f, generation, 'resume_slot', { slot_id: slot.slot_id, session_id: slot.session_id });
  assert.equal(restored.session_id, slot.session_id);
  assert.notEqual(restored.runtime_instance_id, resumed.runtime_instance_id);
  assert.equal((await hello(observer, f, restored, 'observing-restored')).session_name, name);
  const stillIndependent = await hello(fresh, f, independent, 'independent');
  assert.equal(stillIndependent.session_name, newMessage.text);
  assert.equal(stillIndependent.leaf_id, independentEnd.leaf_id);
  assert.equal(readFileSync(newPath, 'utf8'), independentOriginal);
  assert.equal(readFileSync(slotPath, 'utf8'), original);
  assert.equal((await f.cli('status')).active_workers, 2);
  assert.deepEqual(await host.stop(), [0, null]);
  await f.host();
  await eventually(async () => {
    const status = await f.cli('status');
    return status.relay_online && status.active_workers === 2;
  }, 15_000);
  const restartedOwner = await connectOwner(t, f);
  const restarted = (await control(restartedOwner.owner, f, restartedOwner.generation, 'list_slots')).items;
  assert.deepEqual(restarted.map(({ slot_id, created_at }) => [slot_id, created_at]), [
    [independent.slot_id, nextSlot.created_at], [slot.slot_id, createdAt],
  ]);
  assert.notEqual(restarted[0].runtime_instance_id, independent.runtime_instance_id);
  assert.notEqual(restarted[1].runtime_instance_id, restored.runtime_instance_id);
  assert.equal(readFileSync(slotPath, 'utf8'), original);
  assert.equal(readFileSync(newPath, 'utf8'), independentOriginal);
});

test('真实 Worker：握手读取扩展设置的原生名称，原生非法展示名广播为缺省', async (t) => {
  const seed = `export default (pi) => {
    pi.on('session_start', () => pi.setSessionName('扩展首次命名'));
    pi.registerCommand('fixture-unsafe-name', { description: 'fixture', handler: async () => pi.setSessionName('/private/fixture') });
  };`;
  const { f, owner, generation, slot } = await world(t, seed);
  assert.equal((await listedSlot(owner, f, generation, slot.slot_id)).session_name, '扩展首次命名');
  const ready = await hello(owner, f, slot);
  assert.equal(ready.session_name, '扩展首次命名');
  const cmd = sessionFrame(slot, 'user_message', { leaf_id: ready.leaf_id, client_request_id: randomUUID(), text: '/fixture-unsafe-name' });
  assert.equal((await session(owner, f, slot, cmd)).status, 'received');
  const changed = await pushed(owner, (frame) => frame.type === 'session_name_changed');
  assert.equal(changed.session_id, slot.session_id);
  assert.equal('session_name' in changed, false);
  assert.equal('session_name' in await hello(owner, f, slot), false);
  assert.equal('session_name' in await listedSlot(owner, f, generation, slot.slot_id), false);
  assert.deepEqual(f.inputs, []);
});

test('离线列表按同步批次核验卷身份，保留逐文件核验并拒绝阶段间换卷的名称', async (t) => {
  const f = await fixture(t, { relay: false });
  await f.cli('project', 'add', f.project);
  const store = Store.open(f.root);
  t.after(() => store.close());
  const root = join(f.agentDir, 'sessions');
  mkdirSync(root);
  const owner = Buffer.alloc(32, 7).toString('base64');
  const registeredVolume = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const otherVolume = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let volume = registeredVolume;
  let lookups = 0;
  const identities = new PersistentIdentities(() => { lookups++; return volume; });
  const snapshot = (path) => {
    const { dev, ino, birthtimeNs } = statSync(path, { bigint: true });
    return { raw: `${dev}:${ino}`, persistent: { volumeUuid: registeredVolume, ino: String(ino), birthtimeNs: String(birthtimeNs) } };
  };
  store.update((draft) => {
    draft.owners.push({ publicKey: owner, permissions: {} });
    draft.aclRevision++;
    const project = draft.projects[0];
    project.persistentIdentity = snapshot(f.project).persistent;
    for (const [index, name] of ['One', 'Two', 'Wrong inode birthtime', 'Unknown slot'].entries()) {
      const session_id = randomUUID();
      const sessionPath = join(root, `${session_id}.jsonl`);
      const timestamp = new Date(index * 1000).toISOString();
      writeFileSync(sessionPath, `${JSON.stringify({ type: 'session', version: 3, id: session_id, cwd: f.project, timestamp })}\n` +
        `${JSON.stringify({ type: 'session_info', id: 'fixture', parentId: null, name, timestamp })}\n`);
      const { raw, persistent } = snapshot(sessionPath);
      if (index === 2) persistent.birthtimeNs = String(BigInt(persistent.birthtimeNs) + 1n);
      draft.slots.push({ slot_id: randomUUID(), project_id: project.project_id, session_id, sessionPath,
        state: name === 'Unknown slot' ? 'unknown' : 'stopped', fileIdentity: raw, persistentFileIdentity: persistent });
    }
  });
  const supervisor = new Supervisor(store, { agentDir: f.agentDir, onEndpoint() {}, persistentIdentities: identities });
  const ctx = { store, supervisor, accepting: () => true, unavailableProjects: new Set() };
  const request = { type: 'list_slots', request_id: 'request', channel_id: 'channel', control_version: 1 };
  const first = await executeControl(ctx, owner, request);
  assert.deepEqual(first.result.items.flatMap(({ session_name }) => session_name ? [session_name] : []).sort(), ['One', 'Two']);
  assert.deepEqual(first.result.items.filter((slot) => slot.created_at !== undefined).map((slot) => slot.session_name).sort(), ['One', 'Two']);
  assert.equal(lookups, 2);
  const original = first.result.items.find((slot) => slot.session_name === 'One');

  const readNames = supervisor.slotSessionNames.bind(supervisor);
  supervisor.slotSessionNames = async (...args) => {
    assert.equal(lookups, 3); // 创建时间预检已完成，同卷只查了一次。
    // 仅改变查卷结果；设备号、inode 和出生时间保持不变。
    volume = otherVolume;
    return readNames(...args);
  };
  const switchedBetweenReads = await executeControl(ctx, owner, { ...request, request_id: 'switched-between-reads' });
  assert.ok(switchedBetweenReads.result.items.every((slot) => !('session_name' in slot)));
  assert.equal(lookups, 4); // 名称预检独立查一次同卷，没有沿用创建时间的卷 UUID。
  supervisor.slotSessionNames = readNames;
  volume = registeredVolume;

  store.update((draft) => {
    const project = draft.projects[0];
    project.dev = String(BigInt(project.dev) + 1n);
    for (const slot of draft.slots) {
      const [dev, ino] = slot.fileIdentity.split(':');
      slot.fileIdentity = `${BigInt(dev) + 1n}:${ino}`;
    }
  });
  const driftedRegistration = f.state();
  const drifted = await executeControl(ctx, owner, { ...request, request_id: 'drifted' });
  assert.deepEqual(drifted.result.items.slice(0, 2).map(({ session_name, created_at }) => [session_name, created_at]),
    [['Two', 1000], ['One', 0]]);
  assert.ok(drifted.result.items.slice(2).every((slot) => !('created_at' in slot) && !('session_name' in slot)));
  assert.deepEqual(f.state(), driftedRegistration);
  assert.equal(lookups, 6);

  volume = otherVolume;
  const differentVolume = await executeControl(ctx, owner, { ...request, request_id: 'different-volume' });
  assert.ok(differentVolume.result.items.every((slot) => !('created_at' in slot) && !('session_name' in slot)));
  assert.equal(lookups, 8);
  ctx.unavailableProjects.add(original.project_id);
  const gated = await executeControl(ctx, owner, { ...request, request_id: 'gated' });
  assert.ok(gated.result.items.every((slot) => !('created_at' in slot) && !('session_name' in slot)));
  assert.equal(lookups, 8);

  ctx.unavailableProjects.clear();
  volume = registeredVolume;
  const restored = await executeControl(ctx, owner, { ...request, slot_ids: [original.slot_id] });
  assert.partialDeepStrictEqual(restored.result.items[0], { session_name: 'One', created_at: 0 });
  assert.equal(lookups, 10);
  const { sessionPath } = store.state.slots.find((slot) => slot.slot_id === original.slot_id);
  // 排序预检通过后、名称阶段返回前替换同路径文件，不能发布旧身份读到的时间。
  supervisor.slotSessionNames = async () => {
    renameSync(sessionPath, `${sessionPath}.saved`);
    writeFileSync(sessionPath, readFileSync(`${sessionPath}.saved`));
    return new Map();
  };
  const replaced = await executeControl(ctx, owner, { ...request, slot_ids: [original.slot_id] });
  assert.equal('created_at' in replaced.result.items[0], false);
  assert.equal(lookups, 11);
});

test('list_slots 只为已授权请求的返回页读取名称', async () => {
  const owner = Buffer.alloc(32, 4).toString('base64');
  const calls = [];
  const slots = Array.from({ length: MAX_CONTROL_PAGE_ITEMS + 1 }, (_, index) => ({
    slot_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, project_id: 'project', session_id: `session-${index}`, state: 'stopped',
  }));
  const ctx = {
    accepting: () => true, unavailableProjects: new Set(), store: { state: { slots: [...slots].reverse(), owners: [{ publicKey: owner }] } },
    supervisor: { slotCreationTimes: async () => new Map(), slotSessionNames: async (page, canRead) => new Map(page.filter(canRead).map((slot) => {
      calls.push(slot.slot_id); return [slot.slot_id, 'Named'];
    })) },
  };
  const request = { type: 'list_slots', request_id: 'request', channel_id: 'channel', control_version: 1 };
  const first = await executeControl(ctx, owner, request);
  assert.deepEqual(calls, slots.slice(0, -1).map((slot) => slot.slot_id));
  assert.equal(first.result.items.length, MAX_CONTROL_PAGE_ITEMS);
  assert.ok(first.result.items.every((item) => item.session_name === 'Named'));
  calls.length = 0;
  const second = await executeControl(ctx, owner, { ...request, cursor: first.result.next_cursor });
  assert.deepEqual(calls, [slots.at(-1).slot_id]);
  assert.equal(second.result.items[0].session_name, 'Named');
  calls.length = 0;
  assert.equal((await executeControl(ctx, 'unknown', request)).error.code, 'unauthorized');
  assert.deepEqual(calls, []);
});
