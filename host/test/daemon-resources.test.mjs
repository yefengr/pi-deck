import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { CONTROL_VERSION, RESOURCE_CHUNK_BYTES, controlResponseFitsRelayFrame, controlEventFitsRelayFrame,
  encodeControlEvent, matchesSessionResourceResponse } from '@pi-air/protocol/control';
import { encodeOuter, FILE_BLOCK_BYTES, LIMITS } from '@pi-air/protocol/outer';
import { ATTACHMENT_METADATA_TYPE, ATTACHMENT_MESSAGE_TYPE, PUBLISHED_FILE_TYPE } from '@pi-air/protocol/session';
import { executeControl } from '../dist/daemon/control.js';
import { fileAccess } from '../dist/daemon/file-access.js';
import { executeLocal } from '../dist/daemon/local.js';
import { notificationsFor } from '../dist/daemon/notifications.js';
import { RelayLink } from '../dist/daemon/relay.js';
import { captureScope } from '../dist/daemon/resource-authorization.js';
import { Store } from '../dist/daemon/store.js';
import { readSessionRange } from '../dist/daemon/session-resources.js';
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
const assertRange = (range, expected) => {
  assert.ok('bytes' in range, JSON.stringify(range));
  assert.deepEqual(Buffer.from(range.bytes), expected);
  assert.equal(range.sha256, sha(expected));
  assert.equal(range.current(), true);
};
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

function fixture(t, { worktree = false, persistent = false } = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'air-resources-'));
  const agentDir = join(root, 'agent');
  const data = join(root, 'data');
  const sessionsRoot = join(agentDir, 'sessions');
  const main = join(root, 'main');
  mkdirSync(sessionsRoot, { recursive: true });
  mkdirSync(main);
  if (!persistent) mkdirSync(data);
  const [dev, ino] = identity(main).split(':');
  const project = { project_id: randomUUID(), cwd: main, name: 'main', dev, ino };
  const { cwd, workspace, replace } = worktree ? tree(root, project, sessionsRoot) : { cwd: main };
  const manager = SessionManager.create(cwd, join(sessionsRoot, 'native'));
  const first = manager.appendMessage({ role: 'user', timestamp: 1, content: 'fixture' });
  const path = manager.getSessionFile();
  const slot = { slot_id: randomUUID(), session_id: manager.getSessionId(), state: 'stopped', sessionPath: path,
    project_id: project.project_id, fileIdentity: identity(path), ...(workspace && { workspace }) };
  const owners = persistent ? [1, 2].map(byte => ({ publicKey: Buffer.alloc(32, byte).toString('base64'), permissions: {} }))
    : [{ publicKey: 'owner' }, { publicKey: 'other' }];
  const [ownerId, otherId] = owners.map(owner => owner.publicKey);
  const store = persistent ? Store.init(data) : { root: data,
    state: { deviceId: 'device', aclRevision: 1, owners, projects: [project], slots: [slot] } };
  const connections = new Set();
  const connect = () => {
    const connection = new AbortController();
    connections.add(connection);
    return connection;
  };
  const connection = connect();
  const resources = new SupervisorResources(32);
  const branchChanged = (slotId = slot.slot_id, sessionId = slot.session_id) => resources.branchChanged(undefined, slotId, sessionId);
  const snapshots = [];
  const live = { snapshot: () => ({ leafId: manager.getLeafId() }) };
  const ctx = { agentDir, store, accepting: () => true, unavailableProjects: new Set(),
    supervisor: { sessionsRoot, onResourceBranchChanged: listener => resources.onBranchChanged(listener),
      start: () => assert.fail('不应启动会话'), resourceSnapshot: async (...args) => {
        snapshots.push(args);
        assert.deepEqual(args.slice(0, 3), [slot.slot_id, store.state.slots[0].runtime_instance_id, slot.session_id]);
        return live.snapshot(args[3]);
      } } };
  const events = [];
  const push = async event => { events.push(event); return true; };
  const scope = address => ({ slot_id: slot.slot_id, session_id: slot.session_id, channel_id: channel, ...address });
  const run = async (fields, { owner = ownerId, signal = connection.signal, send = push, address = {}, raw = false } = {}) => {
    const target = scope(address);
    const request = { ...target, type: 'session_resource', control_version: CONTROL_VERSION, request_id: routeToken,
      frame: { protocol_version: 3, id: randomUUID(), session_id: target.session_id, channel_id: target.channel_id, ...fields } };
    const reply = await executeControl(ctx, owner, request, signal, send);
    assert.equal(controlResponseFitsRelayFrame(reply), true);
    if (raw) return reply;
    assert.equal(reply.status, 'ok', JSON.stringify(reply));
    assert.equal(matchesSessionResourceResponse(request, reply), true);
    return reply.result.frame;
  };
  const read = (transfer_id, { offset = 0, length = 1, owner = ownerId, signal = connection.signal, address } = {}) =>
    readSessionRange(ctx, owner, { ...scope(address), type: 'read', protocol_version: CONTROL_VERSION,
      id: randomUUID(), transfer_id, offset, length }, signal);
  const active = () => {
    const fields = { state: 'running', runtime_instance_id: randomUUID() };
    if (persistent) store.update(draft => Object.assign(draft.slots[0], fields));
    else Object.assign(slot, fields);
  };
  t.after(async () => {
    const readers = [];
    for (const connection of connections) {
      if (connection.signal.aborted) continue;
      const reader = ctx.fileAccess?.generation(connection.signal).files;
      if (reader) readers.push(reader);
      connection.abort();
    }
    try { await until(() => readers.every(reader => reader.resourceCount === 0)); }
    finally {
      store.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  });
  if (persistent) store.update(draft => Object.assign(draft, { aclRevision: 1, owners, projects: [project], slots: [slot] }));
  return { root, data, agentDir, cwd, ctx, slot, path, get state() { return store.state; }, ownerId, otherId, manager, first,
    connection, connect, run, read, active, live, snapshots, events, replace, branchChanged };
}

function localFixture(t) {
  const f = fixture(t, { persistent: true });
  const { store, supervisor } = f.ctx;
  // 同正式启动，让本机命令与文件请求共用进程级授权管理器；不启动任何网络或 Worker。
  const access = fileAccess(f.ctx);
  const revokeWorker = t.mock.fn();
  supervisor.revoke = revokeWorker;
  const revoke = (owner = f.ownerId, link) => executeLocal(f.ctx, { command: 'revoke', shortId: sha(owner).slice(0, 12) }, link);
  const repair = (owner = f.ownerId) => store.update(draft => {
    draft.owners.push({ publicKey: owner, permissions: {} });
    draft.aclRevision++;
  });
  const persisted = () => JSON.parse(readFileSync(join(f.data, 'state.json'), 'utf8'));
  return Object.assign(f, { access, revoke, revokeWorker, repair, persisted });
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

test('停机正文引用按二进制块读取、分支未变只投影一次，且不改原件、不启动实例', async t => {
  const f = fixture(t);
  const bytes = Buffer.concat([Buffer.alloc(FILE_BLOCK_BYTES, 'x'), Buffer.alloc(FILE_BLOCK_BYTES, 'y'),
    Buffer.alloc(FILE_BLOCK_BYTES, 'z'), Buffer.from('endfile')]);
  const path = join(f.cwd, 'report.txt');
  writeFileSync(path, bytes);
  const open = reference(f.manager.appendMessage(assistant('[说明](report.txt)')));
  const before = readFileSync(f.path);
  const recover = t.mock.method(TimelineRuntime.prototype, 'recover');
  const opened = await f.run(open);
  assert.equal(opened.type, 'file_opened');
  const { transfer_id, file_version } = opened;
  assert.partialDeepStrictEqual(await f.run({ type: 'file_digest', transfer_id }),
    { type: 'file_digest_result', transfer_id, file_version, byte_length: bytes.length, sha256: sha(bytes) });
  for (const offset of [2 * FILE_BLOCK_BYTES, 0, FILE_BLOCK_BYTES, 3 * FILE_BLOCK_BYTES]) {
    const expected = bytes.subarray(offset, offset + FILE_BLOCK_BYTES);
    assertRange(await f.read(transfer_id, { offset, length: expected.length }), expected);
  }
  assert.deepEqual(await f.read(transfer_id, { offset: bytes.length - 1, length: 2 }), { code: 'offset_mismatch' });
  assert.equal((await f.run({ type: 'file_close', transfer_id })).type, 'file_closed');
  assert.deepEqual(await f.read(transfer_id), { code: 'invalid_transfer' });
  assert.equal(recover.mock.callCount(), 1);
  assert.deepEqual(f.snapshots, []);
  assert.deepEqual(readFileSync(path), bytes);
  assert.deepEqual(readFileSync(f.path), before);
});

test('句柄隔离 Owner、通道、连接、槽位、设备与会话；关闭不触发分支查询', async t => {
  const f = fixture(t);
  writeFileSync(join(f.cwd, 'report.txt'), 'test');
  const open = reference(f.manager.appendMessage(assistant('[说明](report.txt)')));
  const { transfer_id } = await f.run(open);
  assert.ok(transfer_id);
  const second = f.connect();
  const alias = { ...f.slot, slot_id: randomUUID() };
  f.state.slots.push(alias);
  for (const options of [{ owner: 'other' }, { signal: second.signal }, { address: { slot_id: alias.slot_id } },
    { address: { channel_id: 'other' } }]) assert.deepEqual(await f.read(transfer_id, options), { code: 'invalid_transfer' });
  await assert.rejects(f.read(transfer_id, { address: { session_id: randomUUID() } }), { code: 'stale' });
  for (const frame of [{ ...open, channel_id: 'mismatch' }, { ...open, session_id: randomUUID() }, { ...open, id: routeToken }]) {
    assert.equal((await f.run(frame, { raw: true })).error.code, 'stale');
  }
  f.state.deviceId = 'other-device';
  assert.deepEqual(await f.read(transfer_id), { code: 'invalid_transfer' });
  f.state.deviceId = 'device';
  const next = await f.run(open);
  f.active();
  assert.equal((await f.run({ type: 'file_close', transfer_id: next.transfer_id })).type, 'file_closed');
  assert.equal(f.snapshots.length, 0);
  f.live.snapshot = () => { f.state.owners.shift(); return { leafId: f.manager.getLeafId() }; };
  assert.equal((await f.run(open, { raw: true })).error.code, 'unauthorized');
});

test('本机撤权：另一 Owner 重新配对不打断读取；通知异常也切断本人的旧回包、句柄和锚', { timeout: 15_000 }, async t => {
  const f = localFixture(t);
  const expected = Buffer.from('test');
  writeFileSync(join(f.cwd, 'report.txt'), expected);
  const open = reference(f.manager.appendMessage(assistant('[说明](report.txt)')));
  f.active();
  const mine = await f.run(open);
  const other = await f.run(open, { owner: f.otherId });
  const usable = await f.read(mine.transfer_id, { length: expected.length });
  assertRange(usable, expected);

  const myGrant = f.access.grant(f.ownerId);
  const otherGrant = f.access.grant(f.otherId);
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  f.live.snapshot = async () => {
    reached.resolve();
    await resume.promise;
    return { leafId: f.manager.getLeafId() };
  };
  const whileOtherChanges = f.read(mine.transfer_id, { length: expected.length });
  try {
    await reached.promise;
    assert.deepEqual(await f.revoke(f.otherId), { acl_revision: 2 });
    assert.equal(f.access.valid(f.otherId, otherGrant), false);
    assert.equal(usable.current(), true);
    f.repair(f.otherId);
    assert.notEqual(f.access.grant(f.otherId), otherGrant);
    assert.equal(f.access.grant(f.ownerId), myGrant);
    assert.equal(usable.current(), true);
  } finally { resume.resolve(); }
  assertRange(await whileOtherChanges, expected);
  assert.deepEqual(await f.read(other.transfer_id, { owner: f.otherId }), { code: 'invalid_transfer' });
  const otherNow = await f.run(open, { owner: f.otherId });
  assert.equal(otherNow.type, 'file_opened');
  const otherNowGrant = f.access.grant(f.otherId);
  const notificationFailure = new Error('通知模块故障（fixture）');
  t.mock.method(notificationsFor(f.ctx.store), 'forget', () => { throw notificationFailure; });

  const { signal } = f.connect();
  const digestTarget = await f.run(open, { signal });
  const digestReady = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  const returnResults = Promise.withResolvers();
  const handle = FileReaderRuntime.prototype.handle;
  t.mock.method(FileReaderRuntime.prototype, 'handle', async function (frame, scope) {
    const result = await handle.call(this, frame, scope);
    if (frame.type === 'file_digest' && frame.transfer_id === digestTarget.transfer_id) {
      digestReady.resolve(result);
      await returnResults.promise;
    }
    return result;
  });
  const readRange = FileReaderRuntime.prototype.readRange;
  t.mock.method(FileReaderRuntime.prototype, 'readRange', async function (frame, scope) {
    const result = await readRange.call(this, frame, scope);
    if (frame.transfer_id === mine.transfer_id) {
      delivered.resolve(result);
      await returnResults.promise;
    }
    return result;
  });
  const reading = assert.rejects(f.read(mine.transfer_id, { length: expected.length }), { code: 'unauthorized' });
  const digesting = f.run({ type: 'file_digest', transfer_id: digestTarget.transfer_id }, { signal, raw: true });
  const generations = [f.connection.signal, signal].map(signal => f.access.generation(signal));
  try {
    const [ready, digest] = await Promise.all([delivered.promise, digestReady.promise]);
    assert.partialDeepStrictEqual(digest, { type: 'file_digest_result', sha256: sha(expected) });
    assert.ok('bytes' in ready, JSON.stringify(ready));
    assert.deepEqual(Buffer.from(ready.bytes), expected);
    const pending = generations.map(generation => {
      assert.equal(generation.pending.size, 1);
      const [operation] = generation.pending;
      assert.equal(operation.scope.fileGrant, myGrant);
      assert.equal(operation.invalid, false);
      return operation;
    });
    const revoked = assert.rejects(f.revoke(), error => error === notificationFailure);
    // 本机入口必须在同步调用内作废待交付操作，不能等通知或底层关闭。
    assert.ok(pending.every(operation => operation.invalid));
    assert.equal(usable.current(), false);
    assert.equal(f.access.valid(f.ownerId, myGrant), false);
    assert.equal(f.access.valid(f.otherId, otherNowGrant), true);
    await revoked;
    assert.equal(f.persisted().aclRevision, 4);
    assert.deepEqual(f.persisted().owners.map(owner => owner.publicKey), [f.otherId]);
    assert.deepEqual(f.revokeWorker.mock.calls.map(call => call.arguments), [[f.otherId], [f.ownerId]]);
    f.repair();
    assert.notEqual(f.access.grant(f.ownerId), myGrant);
    const next = await f.run(open);
    assert.equal(next.type, 'file_opened');
    assertRange(await f.read(next.transfer_id, { length: expected.length }), expected);
    assert.equal(usable.current(), false);
  } finally { returnResults.resolve(); }
  await reading;
  assert.partialDeepStrictEqual(await digesting, { status: 'error', error: { code: 'unauthorized' } });
  assert.ok(generations.every(generation => generation.pending.size === 0));
  await until(() => generations[0].files.resourceCount === 2 && generations[1].files.resourceCount === 0);
  assert.deepEqual(await f.read(mine.transfer_id), { code: 'invalid_transfer' });
  assert.partialDeepStrictEqual(await f.run({ ...open, resume_anchor: mine.resume_anchor }), { type: 'file_error', code: 'invalid_transfer' });
  assertRange(await f.read(otherNow.transfer_id, { owner: f.otherId, length: expected.length }), expected);
});

for (const workerNotificationFails of [false, true]) test(
  `Host 与 Relay 断线时本机撤权${workerNotificationFails ? '（Worker 通知失败）' : ''}：只删除本人的锚`, async t => {
    const f = localFixture(t);
    const bytes = Buffer.from('offline fixture');
    writeFileSync(join(f.cwd, 'report.txt'), bytes);
    const open = reference(f.manager.appendMessage(assistant('[说明](report.txt)')));
    const source = { kind: 'reference', reference: open.reference };
    const mine = await f.run(open);
    const other = await f.run(open, { owner: f.otherId });
    const target = { slot_id: f.slot.slot_id, session_id: f.slot.session_id, channel_id: channel };
    const scope = captureScope(f.ctx, f.ownerId, target, f.connection.signal, true);
    const anchor = f.access.anchors.get(mine.resume_anchor, scope, source);
    assert.ok(anchor);
    const { files } = f.access.generation(f.connection.signal);
    assert.equal(files.resourceCount, 2);
    f.connection.abort();
    await until(() => files.resourceCount === 0);
    assert.ok(f.access.anchors.current(anchor, mine.transfer_id));
    assert.equal(f.access.valid(f.ownerId, scope.fileGrant), true);

    // 只用真实 RelayLink 的断线分支，不启动或连接 socket。
    const link = new RelayLink(new URL('ws://127.0.0.1'), f.ctx);
    t.after(() => link.close());
    assert.equal(link.ready, false);
    const relayRevoke = t.mock.method(link, 'revoke');
    if (workerNotificationFails) {
      const fault = new Error('Worker 撤权通知故障（fixture）');
      f.revokeWorker.mock.mockImplementation(() => { throw fault; });
      await assert.rejects(f.revoke(f.ownerId, link), error => error === fault);
    } else {
      assert.deepEqual(await f.revoke(f.ownerId, link), { acl_revision: 2 });
    }
    assert.deepEqual(f.revokeWorker.mock.calls.map(call => call.arguments), [[f.ownerId]]);
    assert.deepEqual(relayRevoke.mock.calls.map(call => call.arguments), [[f.ownerId]]);
    assert.equal(f.persisted().aclRevision, 2);
    assert.deepEqual(f.persisted().owners.map(owner => owner.publicKey), [f.otherId]);
    assert.equal(f.access.anchors.current(anchor, mine.transfer_id), false);
    assert.equal(f.access.valid(f.ownerId, scope.fileGrant), false);

    f.repair();
    assert.notEqual(f.access.grant(f.ownerId), scope.fileGrant);
    const { signal } = f.connect();
    assert.partialDeepStrictEqual(await f.run({ ...open, resume_anchor: mine.resume_anchor }, { signal }),
      { type: 'file_error', code: 'invalid_transfer' });
    const reopened = await f.run({ ...open, resume_anchor: other.resume_anchor }, { owner: f.otherId, signal });
    assert.partialDeepStrictEqual(reopened, { type: 'file_opened', resume_anchor: other.resume_anchor });
    assertRange(await f.read(reopened.transfer_id, { owner: f.otherId, signal, length: bytes.length }), bytes);
  });

test('本机撤权在查找或持久提交前失败，不销毁仍有效的授权、句柄和锚', async t => {
  const f = localFixture(t);
  const bytes = Buffer.from('still authorized');
  writeFileSync(join(f.cwd, 'report.txt'), bytes);
  const open = reference(f.manager.appendMessage(assistant('[说明](report.txt)')));
  // 令真实 Store 在落盘前拒绝下一次 ACL 修订，保留可用的原 ACL 快照。
  f.ctx.store.update(draft => { draft.aclRevision = Number.MAX_SAFE_INTEGER; });
  const before = f.persisted();
  const grant = f.access.grant(f.ownerId);
  const opened = await f.run(open);
  const range = await f.read(opened.transfer_id, { length: bytes.length });
  assertRange(range, bytes);

  await assert.rejects(f.revoke('unknown-owner'), { code: 'not_found' });
  await assert.rejects(f.revoke(), { code: 'invalid_state' });
  assert.deepEqual(f.persisted(), before);
  assert.deepEqual(f.state, before);
  assert.equal(f.revokeWorker.mock.callCount(), 0);
  assert.equal(f.access.grant(f.ownerId), grant);
  assertRange(range, bytes);
  const reopened = await f.run({ ...open, resume_anchor: opened.resume_anchor }, { signal: f.connect().signal });
  assert.partialDeepStrictEqual(reopened, { type: 'file_opened', resume_anchor: opened.resume_anchor });
});

test('短断线释放旧读句柄，原逻辑通道可带同一锚重开并从缺口继续', async t => {
  const f = fixture(t);
  const bytes = Buffer.from('prefix then tail');
  writeFileSync(join(f.cwd, 'report.txt'), bytes);
  const open = reference(f.manager.appendMessage(assistant('[说明](report.txt)')));
  const original = await f.run(open);
  assert.equal(original.type, 'file_opened');
  const prefix = await f.read(original.transfer_id, { length: 7 });
  assertRange(prefix, bytes.subarray(0, 7));
  const oldReader = fileAccess(f.ctx).generation(f.connection.signal).files;
  assert.equal(oldReader?.resourceCount, 1);
  f.connection.abort();
  assert.equal(prefix.current(), false);

  const { signal } = f.connect();
  const resume = { ...open, resume_anchor: original.resume_anchor };
  assert.deepEqual(await f.read(original.transfer_id, { signal }), { code: 'invalid_transfer' });
  assert.partialDeepStrictEqual(await f.run(resume, { signal, address: { channel_id: 'other' } }),
    { type: 'file_error', code: 'invalid_transfer' });
  const reopened = await f.run(resume, { signal });
  assert.partialDeepStrictEqual(reopened, { type: 'file_opened', resume_anchor: original.resume_anchor,
    file_version: original.file_version, byte_length: bytes.length });
  assert.notEqual(reopened.transfer_id, original.transfer_id);
  await until(() => oldReader.resourceCount === 0);
  assert.deepEqual(await f.read(original.transfer_id, { signal }), { code: 'invalid_transfer' });
  assertRange(await f.read(reopened.transfer_id, { signal, offset: 7, length: bytes.length - 7 }), bytes.subarray(7));
  assert.equal((await f.run({ type: 'file_close', transfer_id: reopened.transfer_id }, { signal })).type, 'file_closed');
  assert.partialDeepStrictEqual(await f.run(resume, { signal }), { type: 'file_error', code: 'invalid_transfer' });
});

test('只认当前运行代的叶：不读磁盘旁支；正常追加、换代和交接停机不打断已有传输，内存撤回阻断旧块', async t => {
  const f = fixture(t);
  const bytes = Buffer.alloc(3 * FILE_BLOCK_BYTES + 3, 'a');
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
  assertRange(await f.read(transfer_id, { length: FILE_BLOCK_BYTES }), bytes.subarray(0, FILE_BLOCK_BYTES));
  f.active();
  assertRange(await f.read(transfer_id, { offset: FILE_BLOCK_BYTES, length: FILE_BLOCK_BYTES }), bytes.subarray(FILE_BLOCK_BYTES, 2 * FILE_BLOCK_BYTES));
  f.slot.state = 'stopping';
  const waiting = f.read(transfer_id, { offset: 2 * FILE_BLOCK_BYTES, length: FILE_BLOCK_BYTES });
  await delay(90);
  f.slot.state = 'stopped';
  assertRange(await waiting, bytes.subarray(2 * FILE_BLOCK_BYTES, 3 * FILE_BLOCK_BYTES));
  f.active();
  f.manager.branch(f.first);
  assert.deepEqual(await f.read(transfer_id, { offset: 3 * FILE_BLOCK_BYTES, length: 3 }), { code: 'not_available' });
  assert.equal((await f.run(reference(leaf))).code, 'not_available');
  f.manager.resetLeaf();
  assert.equal((await f.run(reference(other))).code, 'not_available');
  assert.ok(f.snapshots.length > 0);
});

test('换支阻断未登记和已读字节，并精确隔离槽位、会话及控制代', async t => {
  const f = fixture(t);
  const second = f.connect();
  const bytes = Buffer.from('bytes already read');
  writeFileSync(join(f.cwd, 'report.txt'), bytes);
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
  const readRange = FileReaderRuntime.prototype.readRange;
  t.mock.method(FileReaderRuntime.prototype, 'readRange', async function (frame, scope) {
    const reply = await readRange.call(this, frame, scope);
    if (frame.transfer_id === first.transfer_id) {
      reached.resolve(reply);
      await resume.promise;
    }
    return reply;
  });
  const reading = f.read(first.transfer_id, { length: bytes.length });
  try {
    const ready = await reached.promise;
    assert.ok('bytes' in ready, JSON.stringify(ready));
    assert.deepEqual(Buffer.from(ready.bytes), bytes);
    assert.equal(ready.sha256, sha(bytes));
    f.branchChanged();
  } finally { resume.resolve(); }
  assert.deepEqual(await reading, { code: 'invalid_transfer' });
  assert.deepEqual(await f.read(otherOwner.transfer_id, { owner: 'other', signal: second.signal }), { code: 'invalid_transfer' });
  assertRange(await f.read(otherSlot.transfer_id, { ...otherAddress, length: bytes.length }), bytes);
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
  const bytes = Buffer.alloc(FILE_BLOCK_BYTES + 3, 'a');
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
  assert.partialDeepStrictEqual(await f.run({ type: 'file_digest', transfer_id: sent.transfer_id }),
    { type: 'file_digest_result', transfer_id: sent.transfer_id, file_version: sent.file_version, byte_length: bytes.length, sha256: sha(bytes) });
  f.active();
  const leaf = f.manager.getLeafId();
  f.manager.branch(f.first);
  for (const transfer_id of [published.transfer_id, sent.transfer_id]) {
    assert.deepEqual(await f.read(transfer_id), { code: 'not_available' });
  }
  for (const frame of [publication, attachment.request]) assert.equal((await f.run(frame)).code, 'not_available');
  f.manager.branch(leaf);
  const replacement = `${attachment.path}.replacement`;
  writeFileSync(replacement, Buffer.alloc(bytes.length, 'b'));
  renameSync(replacement, attachment.path);
  const replaced = await f.run(attachment.request);
  assert.partialDeepStrictEqual(replaced, { type: 'file_opened', byte_length: bytes.length });
  assert.notEqual(replaced.file_version, sent.file_version);
  assert.deepEqual(await f.read(replaced.transfer_id), { code: 'permission_denied' });
  assert.partialDeepStrictEqual(await f.run({ type: 'file_digest', transfer_id: replaced.transfer_id }),
    { type: 'file_error', code: 'file_changed' });
  assert.deepEqual(await f.read(replaced.transfer_id), { code: 'invalid_transfer' });
});

test('等长改写的小附件仍可打开元数据，但正式摘要不符时不能读取一字节', async t => {
  const f = fixture(t);
  const attachment = attach(f, Buffer.from('good'));
  writeFileSync(attachment.path, 'evil');
  const opened = await f.run(attachment.request);
  assert.partialDeepStrictEqual(opened, { type: 'file_opened', byte_length: 4 });
  const { transfer_id } = opened;
  assert.deepEqual(await f.read(transfer_id), { code: 'permission_denied' });
  assert.partialDeepStrictEqual(await f.run({ type: 'file_digest', transfer_id }), { type: 'file_error', code: 'file_changed' });
  assert.deepEqual(await f.read(transfer_id), { code: 'invalid_transfer' });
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
  const blockedRange = await f.read(opened.transfer_id);
  assert.ok('code' in blockedRange && !JSON.stringify(blockedRange).includes(f.root));
  for (const frame of [open, card]) {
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

test('详情 ACK 等待中本机撤权或主动关闭后不再发送；其他作用域不能关闭', async t => {
  const f = localFixture(t);
  const { open, finish } = details(f);
  finish('result'.repeat(18000));
  const second = f.connect();
  const close = { type: 'tool_details_close', subscription_id: open.id, leaf_id: open.leaf_id };
  for (const stop of ['close', 'revoke']) {
    const ack = Promise.withResolvers();
    f.events.length = 0;
    try {
      await f.run(open, { send: async event => { f.events.push(event); return ack.promise; } });
      await until(() => f.events.length > 0);
      for (const options of [{ owner: f.otherId }, { signal: second.signal }, { address: { channel_id: 'another' } }]) {
        await f.run(close, options);
      }
      await f.run({ ...close, subscription_id: 'other' });
      assert.equal(toolDetailStore.stats.subscriptions, 1);
      if (stop === 'close') await f.run(close);
      else {
        const revoked = f.revoke();
        assert.equal(toolDetailStore.stats.subscriptions, 0);
        assert.deepEqual(await revoked, { acl_revision: 2 });
      }
    } finally { ack.resolve(true); }
    await until(() => !toolDetailStore.stats.subscriptions);
    assert.equal(f.events.length, 1);
  }
});
