import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { CONTROL_VERSION, RESOURCE_CHUNK_BYTES, controlResponseFitsRelayFrame, controlEventFitsRelayFrame,
  encodeControlEvent, encodeControlResponse, matchesSessionResourceResponse } from '@pi-deck/protocol/control';
import { encodeOuter, LIMITS } from '@pi-deck/protocol/outer';
import { ATTACHMENT_METADATA_TYPE, ATTACHMENT_MESSAGE_TYPE, PUBLISHED_FILE_TYPE } from '@pi-deck/protocol/session';
import { executeControl } from '../dist/daemon/control.js';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { authorizeWorkspace } from '../dist/daemon/workspace.js';
import { SupervisorResources } from '../dist/daemon/supervisor-resources.js';
import { FileReaderRuntime } from '../dist/worker/files/reader.js';
import { TimelineRuntime, TIMELINE_MARKER } from '../dist/worker/timeline/runtime.js';
import { toolDetailStore } from '../dist/worker/timeline/tool_detail_store.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const identity = path => {
  const stat = lstatSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
};
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 1 });
const reference = event_id => ({ type: 'file_reference_open', reference: { event_id, block_index: 0, offset: 0 } });
const read = (transfer_id, offset = 0) => ({ type: 'file_read', transfer_id, offset });
const call = (id, name = 'read') => ({ ...assistant(''), stopReason: 'toolUse', content: [
  { type: 'toolCall', id, name, arguments: { path: 'report.txt' } },
] });
const result = (toolCallId, text, toolName = 'read', details = {}) => ({ role: 'toolResult', toolCallId, toolName,
  content: [{ type: 'text', text }], isError: false, details, timestamp: 2 });
const channel = 'c'.repeat(96);
const routeToken = 'r'.repeat(96);
function assertFits(ct) {
  const device = Buffer.alloc(32).toString('base64');
  const wire = encodeOuter('relayToOwner', { type: 'route', device_id: device, purpose: 'control', traffic_class: 'control',
    target: { kind: 'control', control_runtime_id: randomUUID() }, target_owner_id: device, route_id: routeToken, delivery_id: routeToken, ct });
  const bytes = Buffer.byteLength(wire);
  assert.ok(bytes < LIMITS.controlDownBytes && bytes < 64 * 1024);
  return bytes;
}

function tree(root, project, sessionsRoot) {
  const cwd = join(root, 'worktrees', 'checked');
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], {
    env: { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' }).trim();
  git(project.cwd, 'init', '-q', '-b', 'main');
  git(project.cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial');
  const create = () => {
    git(project.cwd, 'worktree', 'add', '-q', '--detach', cwd);
    const marker = join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'pi-worktree-manager.json');
    writeFileSync(marker, JSON.stringify({ schemaVersion: 1, createdAt: new Date().toISOString() }));
  };
  create();
  return { cwd, workspace: authorizeWorkspace(project, cwd, sessionsRoot, new PersistentIdentities(() => undefined)),
    replace: () => { git(project.cwd, 'worktree', 'remove', '--force', cwd); create(); } };
}

function fixture(t, { worktree = false } = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'deck-resources-'));
  const agentDir = join(root, 'agent');
  const data = join(root, 'data');
  const sessionsRoot = join(agentDir, 'sessions');
  const main = join(root, 'main');
  mkdirSync(sessionsRoot, { recursive: true });
  mkdirSync(main);
  mkdirSync(data);
  const [dev, ino] = identity(main).split(':');
  const project = { project_id: randomUUID(), cwd: main, name: 'main', dev, ino };
  const { cwd, workspace, replace } = worktree ? tree(root, project, sessionsRoot) : { cwd: main };
  const manager = SessionManager.create(cwd, join(sessionsRoot, 'native'));
  const first = manager.appendMessage({ role: 'user', timestamp: 1, content: 'fixture' });
  const path = manager.getSessionFile();
  const slot = { slot_id: randomUUID(), session_id: manager.getSessionId(), state: 'stopped', sessionPath: path,
    project_id: project.project_id, fileIdentity: identity(path), ...(workspace && { workspace }) };
  const state = { deviceId: 'device', aclRevision: 1, owners: [{ publicKey: 'owner' }, { publicKey: 'other' }],
    projects: [project], slots: [slot] };
  const connection = new AbortController();
  const resources = new SupervisorResources(32);
  const branchChanged = (slotId = slot.slot_id, sessionId = slot.session_id) => resources.branchChanged(undefined, slotId, sessionId);
  const snapshots = [];
  const live = { snapshot: () => ({ leafId: manager.getLeafId() }) };
  const ctx = { agentDir, store: { root: data, state }, accepting: () => true, unavailableProjects: new Set(),
    supervisor: { sessionsRoot, onResourceBranchChanged: listener => resources.onBranchChanged(listener),
      start: () => assert.fail('不应启动会话'), resourceSnapshot: async (...args) => {
        snapshots.push(args);
        assert.deepEqual(args.slice(0, 3), [slot.slot_id, slot.runtime_instance_id, slot.session_id]);
        return live.snapshot(args[3]);
      } } };
  const events = [];
  const push = async event => { events.push(event); return true; };
  const run = async (fields, { owner = 'owner', signal = connection.signal, send = push, address = {}, raw = false } = {}) => {
    const target = { slot_id: slot.slot_id, session_id: slot.session_id, channel_id: channel, ...address };
    const request = { ...target, type: 'session_resource', control_version: CONTROL_VERSION, request_id: routeToken,
      frame: { protocol_version: 2, id: randomUUID(), session_id: target.session_id, channel_id: target.channel_id, ...fields } };
    const reply = await executeControl(ctx, owner, request, signal, send);
    assert.equal(controlResponseFitsRelayFrame(reply), true);
    if (raw) return reply;
    assert.equal(reply.status, 'ok', JSON.stringify(reply));
    assert.equal(matchesSessionResourceResponse(request, reply), true);
    if (reply.result.frame?.type === 'file_chunk') assertFits(encodeControlResponse(reply));
    return reply.result.frame;
  };
  const active = () => Object.assign(slot, { state: 'running', runtime_instance_id: randomUUID() });
  t.after(() => { connection.abort(); rmSync(root, { recursive: true, force: true }); });
  return { root, data, agentDir, cwd, ctx, slot, path, state, manager, first, connection, run, active, live, snapshots, events, replace, branchChanged };
}

function publish(manager, file, bytes, confirmed = true) {
  const id = randomUUID();
  manager.appendMessage(call(id, 'publish_file'));
  const publication_id = manager.appendCustomEntry(PUBLISHED_FILE_TYPE, { source_path: file, file_name: 'report.txt',
    mime_type: 'text/plain', byte_length: bytes.length, tool_call_id: id });
  if (confirmed) manager.appendMessage(result(id, 'published', 'publish_file', { publication_id }));
  return { type: 'file_open', publication_id };
}

function attach(f, bytes) {
  const attachment_id = randomUUID();
  const dir = join(f.data, 'attachments', '2026-12-21', attachment_id);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'report.txt');
  writeFileSync(path, bytes);
  const meta = { version: 1, client_request_id: randomUUID(), sender_ref: 'sender' };
  f.manager.appendCustomEntry(ATTACHMENT_METADATA_TYPE, { ...meta, text: 'attachment', attachments: [{ attachment_id,
    file_name: 'report.txt', mime_type: 'text/plain', byte_length: bytes.length, sha256: sha(bytes) }] });
  const message_id = f.manager.appendCustomEntry(TIMELINE_MARKER, { version: 2, kind: 'user', group_id: 'group',
    origin: 'pwa', delivery: 'normal', sender_ref: meta.sender_ref });
  f.manager.appendMessage({ role: 'user', timestamp: 1, content: 'attachment' });
  f.manager.appendCustomEntry(ATTACHMENT_MESSAGE_TYPE, { ...meta, message_id });
  return { path, request: { type: 'file_attachment_open', attachment_id } };
}

test('停机正文引用逐块受控，下行编码整帧小于 64 KiB，分支未变只投影一次，且不改原件、不启动实例', async t => {
  const f = fixture(t);
  const bytes = Buffer.alloc(3 * RESOURCE_CHUNK_BYTES + 7, 'x');
  writeFileSync(join(f.cwd, 'report.txt'), bytes);
  const open = reference(f.manager.appendMessage(assistant('[说明](report.txt)')));
  const before = readFileSync(f.path);
  const recover = t.mock.method(TimelineRuntime.prototype, 'recover');
  const opened = await f.run(open);
  assert.equal(opened.type, 'file_opened');
  for (let offset = 0; offset < bytes.length; offset += RESOURCE_CHUNK_BYTES) {
    const frame = await f.run(read(opened.transfer_id, offset));
    assert.equal(frame.type, 'file_chunk');
    assert.deepEqual(Buffer.from(frame.data_base64, 'base64'), bytes.subarray(offset, offset + RESOURCE_CHUNK_BYTES));
    if (frame.final) assert.equal(frame.sha256, sha(bytes));
    else assert.equal(Buffer.from(frame.data_base64, 'base64').length, RESOURCE_CHUNK_BYTES);
  }
  assert.equal(recover.mock.callCount(), 1);
  assert.deepEqual(f.snapshots, []);
  assert.deepEqual(readFileSync(f.path), before);
});

test('跨 Owner、通道、连接、槽位、设备、会话与重配均不可继续；读后撤权不交付，取消不触发分支查询', async t => {
  const f = fixture(t);
  writeFileSync(join(f.cwd, 'report.txt'), 'test');
  const open = reference(f.manager.appendMessage(assistant('[说明](report.txt)')));
  const { transfer_id } = await f.run(open);
  assert.ok(transfer_id);
  const second = new AbortController();
  t.after(() => second.abort());
  const alias = { ...f.slot, slot_id: randomUUID() };
  f.state.slots.push(alias);
  for (const options of [{ owner: 'other' }, { signal: second.signal }, { address: { slot_id: alias.slot_id } },
    { address: { channel_id: 'other' } }]) assert.equal((await f.run(read(transfer_id), options)).code, 'invalid_transfer');
  for (const frame of [{ ...open, channel_id: 'mismatch' }, { ...open, session_id: randomUUID() }, { ...open, id: routeToken }]) {
    assert.equal((await f.run(frame, { raw: true })).error.code, 'stale');
  }
  f.state.deviceId = 'other-device';
  assert.equal((await f.run(read(transfer_id))).code, 'invalid_transfer');
  f.state.deviceId = 'device';
  f.state.aclRevision++;
  assert.equal((await f.run(read(transfer_id))).code, 'invalid_transfer');
  const next = await f.run(open);
  f.active();
  assert.equal((await f.run({ type: 'file_close', transfer_id: next.transfer_id })).type, 'file_closed');
  assert.equal(f.snapshots.length, 0);
  f.live.snapshot = () => { f.state.owners.shift(); return { leafId: f.manager.getLeafId() }; };
  assert.equal((await f.run(open, { raw: true })).error.code, 'unauthorized');
});

test('只认当前运行代的叶：不读磁盘旁支；正常追加、换代和交接停机不打断已有传输，内存撤回阻断旧块', async t => {
  const f = fixture(t);
  const bytes = Buffer.alloc(3 * RESOURCE_CHUNK_BYTES + 3, 'a');
  writeFileSync(join(f.cwd, 'report.txt'), bytes);
  const leaf = f.manager.appendMessage(assistant('[报告](report.txt)'));
  f.manager.branch(f.first);
  const other = f.manager.appendMessage(assistant('[旁支](report.txt)'));
  f.manager.branch(leaf);
  f.active();
  const { transfer_id } = await f.run(reference(leaf));
  assert.ok(transfer_id);
  assert.equal((await f.run(reference(other))).code, 'not_available');
  f.manager.appendMessage(assistant('正常追加'));
  assert.equal((await f.run(read(transfer_id))).type, 'file_chunk');
  f.active();
  assert.equal((await f.run(read(transfer_id, RESOURCE_CHUNK_BYTES))).type, 'file_chunk');
  f.slot.state = 'stopping';
  const waiting = f.run(read(transfer_id, 2 * RESOURCE_CHUNK_BYTES));
  await delay(90);
  f.slot.state = 'stopped';
  assert.equal((await waiting).type, 'file_chunk');
  f.active();
  f.manager.branch(f.first);
  assert.equal((await f.run(read(transfer_id, 3 * RESOURCE_CHUNK_BYTES))).code, 'not_available');
  assert.equal((await f.run(reference(leaf))).code, 'not_available');
  f.manager.resetLeaf();
  assert.equal((await f.run(reference(other))).code, 'not_available');
  assert.ok(f.snapshots.length > 0);
});

test('换支阻断未登记和已读字节，并精确隔离槽位、会话及控制代', async t => {
  const f = fixture(t);
  const second = new AbortController();
  t.after(() => second.abort());
  writeFileSync(join(f.cwd, 'report.txt'), 'bytes already read');
  const open = reference(f.manager.appendMessage(assistant('[报告](report.txt)')));
  const opening = f.run(open);
  f.branchChanged();
  assert.partialDeepStrictEqual(await opening, { type: 'file_error', code: 'invalid_transfer' });

  const first = await f.run(open);
  const otherOwner = await f.run(open, { owner: 'other', signal: second.signal });
  const alias = { ...f.slot, slot_id: randomUUID() };
  f.state.slots.push(alias);
  const otherAddress = { address: { slot_id: alias.slot_id } };
  const otherSlot = await f.run(open, otherAddress);
  f.branchChanged(f.slot.slot_id, randomUUID());
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const handle = FileReaderRuntime.prototype.handle;
  t.mock.method(FileReaderRuntime.prototype, 'handle', async function (frame, scope) {
    const reply = await handle.call(this, frame, scope);
    if (frame.transfer_id === first.transfer_id) {
      reached.resolve(reply);
      await resume.promise;
    }
    return reply;
  });
  const reading = f.run(read(first.transfer_id));
  try {
    assert.partialDeepStrictEqual(await reached.promise, { type: 'file_chunk', final: true });
    f.branchChanged();
  } finally { resume.resolve(); }
  assert.partialDeepStrictEqual(await reading, { type: 'file_error', code: 'invalid_transfer', transfer_id: first.transfer_id });
  assert.equal((await f.run(read(otherOwner.transfer_id), { owner: 'other', signal: second.signal })).code, 'invalid_transfer');
  assert.equal((await f.run(read(otherSlot.transfer_id), otherAddress)).type, 'file_chunk');
  assert.equal((await f.run(open)).type, 'file_opened');
});

test('换支不等旧来源核验结束就取消正在创建的文件传输', async t => {
  const f = fixture(t);
  writeFileSync(join(f.cwd, 'report.txt'), 'file');
  const leaf = f.manager.appendMessage(assistant('[报告](report.txt)'));
  f.active();
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  f.live.snapshot = () => { reached.resolve(); return resume.promise; };
  const opening = f.run(reference(leaf));
  try {
    await reached.promise;
    f.branchChanged();
    assert.partialDeepStrictEqual(await opening, { type: 'file_error', code: 'invalid_transfer' });
  } finally { resume.resolve({ leafId: leaf }); }
});

test('发布须有同分支成功回执、附件须有正式绑定及真实摘要；两者都不能跨过内存撤回', async t => {
  const f = fixture(t);
  const bytes = Buffer.alloc(RESOURCE_CHUNK_BYTES + 3, 'a');
  const file = join(f.cwd, 'report.txt');
  writeFileSync(file, bytes);
  const orphan = publish(f.manager, file, bytes, false);
  const publication = publish(f.manager, file, bytes);
  const attachment = attach(f, bytes);
  assert.equal((await f.run(orphan)).code, 'not_available');
  const published = await f.run(publication);
  const sent = await f.run(attachment.request);
  assert.equal(published.type, 'file_opened');
  assert.equal(sent.type, 'file_opened');
  f.active();
  const leaf = f.manager.getLeafId();
  f.manager.branch(f.first);
  for (const frame of [read(published.transfer_id), read(sent.transfer_id), publication, attachment.request]) {
    assert.equal((await f.run(frame)).code, 'not_available');
  }
  f.manager.branch(leaf);
  writeFileSync(attachment.path, Buffer.alloc(bytes.length, 'b'));
  assert.equal((await f.run(attachment.request)).code, 'file_changed');
});

test('私有根取自 Host 配置；凭据正文链接、别名与发布均被拒，工作树同路径重建不能继承引用', async t => {
  const f = fixture(t, { worktree: true });
  const file = join(f.cwd, 'report.txt');
  writeFileSync(file, 'ok');
  const open = reference(f.manager.appendMessage(assistant('[正文](report.txt)')));
  const privateFile = join(f.agentDir, 'auth.json');
  const state = join(f.data, 'state.json');
  writeFileSync(privateFile, '{}');
  writeFileSync(state, '{}');
  symlinkSync(privateFile, join(f.cwd, 'alias'));
  const blocked = reference(f.manager.appendMessage(assistant('[授权](alias)')));
  const blockedCard = publish(f.manager, state, Buffer.from('{}'));
  const card = publish(f.manager, file, Buffer.from('ok'));
  const other = SessionManager.create(f.cwd, join(f.ctx.supervisor.sessionsRoot, 'other'));
  other.appendMessage(assistant('same worktree, unrelated task'));
  f.state.slots.push({ ...f.slot, slot_id: randomUUID(), session_id: other.getSessionId(), state: 'running',
    sessionPath: other.getSessionFile(), fileIdentity: identity(other.getSessionFile()), runtime_instance_id: randomUUID() });
  assert.equal((await f.run(blocked)).code, 'permission_denied');
  assert.equal((await f.run(blockedCard)).code, 'permission_denied');
  const opened = await f.run(open);
  assert.equal(opened.type, 'file_opened');
  f.replace();
  writeFileSync(file, 'no');
  for (const frame of [read(opened.transfer_id), open, card]) {
    const reply = await f.run(frame);
    assert.equal(reply.type, 'file_error');
    assert.ok(!JSON.stringify(reply).includes(f.root));
  }
  assert.deepEqual(f.snapshots, []);
});

function details(f) {
  const id = 'call';
  const group_id = 'group';
  const call_entry_id = f.manager.appendCustomEntry(TIMELINE_MARKER, { version: 2, kind: 'assistant', group_id });
  const tool_ref = { call_entry_id, tool_call_id: id };
  const leaf_id = f.manager.appendMessage(call(id));
  const open = { id: 'open', type: 'tool_details_open', group_id, tool_ref, leaf_id };
  const finish = text => {
    f.manager.appendCustomEntry(TIMELINE_MARKER, { version: 2, kind: 'tool', group_id });
    f.manager.appendMessage(result(id, text));
  };
  const preview = text => ({ content: { tool_ref, tool: 'read', status: 'running', source: 'preview', limited: true,
    args: {}, result: [{ type: 'text', text }] } });
  return { open, finish, preview };
}

async function until(condition) {
  const deadline = Date.now() + 8000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail('未收到预期详情或未释放订阅');
    await delay(10);
  }
}
function content(events) {
  const parts = events.map((event, index) => {
    assert.equal(controlEventFitsRelayFrame(event), true);
    assertFits(encodeControlEvent(event));
    assert.equal(event.type, 'session_resource_event');
    const frame = event.frame;
    assert.equal(frame.type, 'tool_details_chunk');
    assert.equal(frame.index, index);
    const bytes = Buffer.from(frame.data_base64, 'base64');
    if (!frame.final) assert.equal(bytes.length, RESOURCE_CHUNK_BYTES);
    return bytes;
  });
  const bytes = Buffer.concat(parts);
  assert.equal(events.at(-1).frame.sha256, sha(bytes));
  assert.equal(events.at(-1).frame.total_bytes, bytes.length);
  return JSON.parse(bytes.toString());
}

test('停机工具详情按组和引用鉴权；初始大快照走 Control 事件、逐片 ACK、终态释放', async t => {
  const f = fixture(t);
  const { open, finish } = details(f);
  const text = '工具记录'.repeat(16000);
  finish(text);
  const before = readFileSync(f.path);
  const ack = Promise.withResolvers();
  const send = async event => { f.events.push(event); return f.events.length === 1 ? ack.promise : true; };
  assert.equal(await f.run(open, { send }), undefined);
  await until(() => f.events.length > 0);
  await delay(50);
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].frame.final, false);
  ack.resolve(true);
  await until(() => f.events.at(-1).frame.final && !toolDetailStore.stats.subscriptions);
  const detail = content(f.events);
  assert.equal(detail.source, 'session');
  assert.equal(detail.result[0].text, text);
  f.events.length = 0;
  await f.run({ ...open, group_id: 'invalid' });
  await until(() => f.events.length && !toolDetailStore.stats.subscriptions);
  assert.equal(f.events[0].frame.code, 'not_found');
  assert.deepEqual(f.snapshots, []);
  assert.deepEqual(readFileSync(f.path), before);
});

test('实时预览去重、续租绑定原订阅；追加正式结果后从原件原位替换，不再轮询', async t => {
  const f = fixture(t);
  const { open, finish, preview } = details(f);
  f.active();
  let value = 'first';
  f.live.snapshot = tool => ({ leafId: f.manager.getLeafId(), ...(tool && { detail: preview(value) }) });
  await f.run(open);
  await until(() => f.events.length > 0);
  assert.equal(content(f.events).source, 'preview');
  assert.deepEqual(f.snapshots[0][3], { groupId: open.group_id, ref: open.tool_ref });
  const ping = { id: `${open.id}:renew`, type: 'ping', leaf_id: open.leaf_id };
  assert.equal((await f.run(ping)).type, 'pong');
  assert.equal((await f.run(ping, { owner: 'other', raw: true })).error.code, 'stale');
  assert.equal((await f.run({ ...ping, id: 'old:renew' }, { raw: true })).error.code, 'stale');
  await delay(550);
  assert.equal(f.events.length, 1);
  value = 'second';
  await until(() => f.events.length === 2);
  assert.equal(content(f.events.slice(1)).result[0].text, value);
  finish('saved');
  await until(() => f.events.length > 2 && !toolDetailStore.stats.subscriptions);
  const final = content(f.events.slice(2));
  assert.equal(final.source, 'session');
  assert.equal(final.result[0].text, 'saved');
  assert.deepEqual(f.events.map(event => event.frame.revision), [1, 2, 3]);
  const count = f.snapshots.length;
  await delay(350);
  assert.equal(f.snapshots.length, count);
});

test('详情 ACK 等待中撤权或关闭后不再发送；其他 Owner、通道、订阅和控制代不能关闭', async t => {
  const f = fixture(t);
  const { open, finish } = details(f);
  finish('result'.repeat(18000));
  const second = new AbortController();
  t.after(() => second.abort());
  const close = { type: 'tool_details_close', subscription_id: open.id, leaf_id: open.leaf_id };
  for (const stop of ['close', 'revoke']) {
    const ack = Promise.withResolvers();
    f.events.length = 0;
    await f.run(open, { send: async event => { f.events.push(event); return ack.promise; } });
    await until(() => f.events.length > 0);
    for (const options of [{ owner: 'other' }, { signal: second.signal }, { address: { channel_id: 'another' } }]) await f.run(close, options);
    await f.run({ ...close, subscription_id: 'other' });
    assert.equal(toolDetailStore.stats.subscriptions, 1);
    if (stop === 'close') await f.run(close);
    else f.state.owners.shift();
    ack.resolve(true);
    await until(() => !toolDetailStore.stats.subscriptions);
    assert.equal(f.events.length, 1);
  }
});
