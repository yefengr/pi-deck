import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FILE_BLOCK_BYTES, FILE_TRANSFER_MAX_BYTES, uploadHeaderSchema } from '@pi-air/protocol/outer';
import { decodeServerFrameV2, encodeClientFrameV2, PROTOCOL_VERSION } from '@pi-air/protocol/session';
import { Store } from '../dist/daemon/store.js';
import { Supervisor } from '../dist/daemon/supervisor.js';
import { ownsUploadBytes, parentTaskSchema } from '../dist/daemon/supervisor-ipc.js';
import { resolveWorkerEntry, spawnWorker } from '../dist/daemon/supervisor-process.js';
import { eventually, fixture } from './fixture.mjs';

const ownerId = Buffer.alloc(32, 41).toString('base64');
const otherOwnerId = Buffer.alloc(32, 42).toString('base64');
const wireVersion = uploadHeaderSchema.shape.protocol_version.value;
const uploadTask = ({ bytes = new Uint8Array([255, 0, 128]), ...header } = {}) => ({ type: 'task', id: randomUUID(), ownerId,
  trafficClass: 'bulk', upload: { header: { type: 'upload', protocol_version: wireVersion, id: randomUUID(), channel_id: 'upload-a',
    session_id: randomUUID(), upload_scope: 'scope', upload_id: 'file', offset: 0, length: bytes.byteLength, ...header }, bytes } });

const invalidTasks = [
  task => ({ ...task, ct: 'cGluZw==' }),
  task => ({ ...task, ct: undefined }),
  task => ({ ...task, trafficClass: 'normal' }),
  task => ({ ...task, surplus: true }),
  task => ({ ...task, ownerId: '?'.repeat(44) }),
  task => ({ ...task, upload: undefined }),
  task => ({ ...task, upload: { ...task.upload, bytes: Buffer.from(task.upload.bytes) } }),
  task => ({ ...task, upload: { ...task.upload, bytes: task.upload.bytes.buffer } }),
  task => ({ ...task, upload: { ...task.upload, bytes: [...task.upload.bytes] } }),
  task => ({ ...task, upload: { ...task.upload, bytes: new Uint8Array(new SharedArrayBuffer(task.upload.bytes.length)) } }),
];
const invalidHeaders = [
  { length: 0 }, { length: 2 }, { length: 4 }, { length: FILE_BLOCK_BYTES + 1 }, { length: 3.5 },
  { offset: -0 }, { offset: -1 }, { offset: FILE_TRANSFER_MAX_BYTES - 2 },
  { protocol_version: wireVersion - 1 }, { type: 'read' }, { extension: true },
];

test('任务 IPC 严格区分 ct 与二进制，并核对业务头和实际长度', () => {
  const original = uploadTask();
  assert.deepEqual(parentTaskSchema.parse(original), original);
  const { id, type } = original;
  assert.deepEqual(parentTaskSchema.parse({ type, id, ownerId, ct: 'cGluZw==', trafficClass: 'normal' }),
    { type, id, ownerId, ct: 'cGluZw==', trafficClass: 'normal' });
  assert.equal(parentTaskSchema.safeParse(uploadTask({ bytes: new Uint8Array(FILE_BLOCK_BYTES), offset: FILE_TRANSFER_MAX_BYTES - FILE_BLOCK_BYTES })).success, true);
  for (const change of invalidTasks) assert.equal(parentTaskSchema.safeParse(change(original)).success, false);
  for (const patch of invalidHeaders) assert.equal(parentTaskSchema.safeParse(uploadTask(patch)).success, false);
  assert.equal(ownsUploadBytes(original.upload.bytes), true);
  assert.equal(ownsUploadBytes(new Uint8Array(6).subarray(2, 5)), false);
});

for (const [name, patch] of [['合法但 Worker 未就绪', x => x], ['长度不匹配', () => uploadTask({ length: 2 })],
  ['同时携带 ct', invalidTasks[0]]]) test(`业务 Worker 入站：${name}`, { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'air-upload-ipc-'));
  const child = spawnWorker(resolveWorkerEntry(undefined), home, { HOME: home, PI_OFFLINE: '1' }, [], 'advanced');
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
    rmSync(home, { recursive: true, force: true });
  });
  const task = patch(uploadTask());
  const message = once(child, 'message');
  child.send(task);
  if (name === '合法但 Worker 未就绪') {
    assert.deepEqual((await message)[0], { type: 'result', id: task.id });
    child.send({ type: 'stop' });
  } else assert.deepEqual((await message)[0], { type: 'disposed' });
  assert.deepEqual(await exit, [0, null]);
});

test('Supervisor 与真实 Worker：原始块通过许可写入，结果按请求通道定向', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { relay: false });
  const { project_id } = await f.cli('project', 'add', f.project);
  const store = Store.open(f.root);
  store.update(state => {
    state.aclRevision++;
    for (const publicKey of [ownerId, otherOwnerId]) state.owners.push({ publicKey, permissions: {} });
  });
  const root = join(f.root, 'attachments');
  const supervisor = new Supervisor(store, { agentDir: f.agentDir,
    env: { ...f.world, PI_AIR_DATA_ROOT: f.root, PI_AIR_ATTACHMENT_ROOT: root }, onEndpoint() {} });
  try {
    await supervisor.settled;
    const { slot } = await supervisor.start(ownerId, { type: 'start_slot', request_id: randomUUID(), project_id });
    assert.equal(slot.state, 'ready');
    const { session_id, slot_id, runtime_instance_id } = slot;
    const submit = (input, runtime = runtime_instance_id) => supervisor.session(slot_id, runtime, input);
    const channel_id = 'upload-a';
    const reply = async (pending, request) => {
      const frame = decodeServerFrameV2(Buffer.from(await pending, 'base64'));
      assert.equal(frame.target_channel_id, request.channel_id);
      assert.equal(frame.in_reply_to, request.id);
      return frame;
    };
    const text = (type, args = {}) => {
      const request = { type, id: randomUUID(), protocol_version: PROTOCOL_VERSION, channel_id, ...args };
      const ct = Buffer.from(encodeClientFrameV2(request)).toString('base64');
      return reply(submit({ ownerId, ct, trafficClass: 'normal', heartbeat: false }), request);
    };
    const ready = await text('session_hello', { tool_details: 1 });
    assert.equal((await text('attachment_capabilities_request', { session_id, leaf_id: ready.leaf_id, channel_id: 'unopened' })).type, 'protocol_error');
    const capabilities = await text('attachment_capabilities_request', { session_id, leaf_id: ready.leaf_id });
    assert.equal(capabilities.type, 'attachment_capabilities');
    const { upload_scope, chunk_bytes } = capabilities;
    const bytes = new Uint8Array(chunk_bytes + 3).map((_, index) => index % 251);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const upload_id = randomUUID();
    const base = { upload_scope, upload_id, session_id };
    const begin = await text('attachment_begin', { ...base, file_name: 'payload.bin', mime_type: 'application/octet-stream', byte_length: bytes.byteLength, sha256 });
    assert.equal(begin.status, 'receiving');
    const block = (offset, slice, extras = {}) => ({ ownerId, trafficClass: 'bulk', heartbeat: false,
      upload: uploadTask({ ...base, offset, bytes: slice, ...extras }).upload });
    const send = (input) => reply(submit(input), input.upload.header);
    const first = block(0, bytes.slice(0, chunk_bytes));
    const last = block(chunk_bytes, bytes.slice(chunk_bytes));
    assert.throws(() => submit(first, randomUUID()), { code: 'stale' });
    for (const bad of [{ ...first, ct: 'cGluZw==' }, block(0, bytes.subarray(0, chunk_bytes)), block(0, bytes.slice(0, 2), { length: 3 })]) {
      assert.throws(() => submit(bad), { code: 'invalid_message' });
    }
    for (const bad of [{ ...first, ownerId: otherOwnerId }, block(0, bytes.slice(0, 3), { session_id: randomUUID() }),
      block(0, bytes.slice(0, 3), { upload_scope: randomUUID() })]) {
      assert.partialDeepStrictEqual(await send(bad), { type: 'attachment_error', code: 'invalid_scope',
        ...Object.fromEntries(['upload_id', 'upload_scope', 'session_id'].map(key => [key, bad.upload.header[key]])) });
    }
    assert.partialDeepStrictEqual(await text('attachment_status_request', { ...base, channel_id: 'unopened' }), {
      type: 'attachment_error', code: 'invalid_scope', ...base,
    });
    assert.partialDeepStrictEqual(await send(last), { type: 'attachment_error', code: 'offset_mismatch' });
    assert.partialDeepStrictEqual(await send(first), { type: 'attachment_state', received_bytes: chunk_bytes });
    assert.partialDeepStrictEqual(await send(last), { type: 'attachment_state', received_bytes: bytes.length });
    assert.partialDeepStrictEqual(await send(first), { type: 'attachment_state', received_bytes: bytes.length });
    const finish = await text('attachment_finish', base);
    assert.partialDeepStrictEqual(finish, { type: 'attachment_state', status: 'complete', received_bytes: bytes.length, attachment: { sha256 } });
    const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(file => file.name === 'payload.bin');
    assert.equal(files.length, 1);
    assert.deepEqual(readFileSync(join(files[0].parentPath, files[0].name)), Buffer.from(bytes));
    assert.equal((await text('ping', { session_id, leaf_id: ready.leaf_id })).type, 'pong');
  } finally { await supervisor.shutdown(); store.close(); }
});

// 一条真实 IPC 管道：固定首个 admit 的时点，从而可检查排队计费和撤权先于 permit。
const gatedWorker = `import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
let init, task;
const send = msg => process.send(msg);
const mark = (name, text) => writeFileSync(join(init.agentDir, name), text);
const wait = admit => existsSync(join(init.agentDir, 'release')) ? admit() : setTimeout(() => wait(admit), 10);
process.on('message', msg => {
  if (msg.type === 'init') {
    init = msg;
    send({ type: 'environment_ready' });
    send({ type: 'plan', sessionPath: join(init.agentDir, 'sessions', init.sessionId + '.jsonl') });
  } else if (msg.type === 'grant') send({ type: 'ready', sessionId: init.sessionId, sessionPath: msg.sessionPath });
  else if (msg.type === 'task') {
    task = msg;
    const name = task.upload?.header.id ?? task.ct;
    mark('seen-' + name, 'true');
    const admit = () => send({ type: 'admit', id: task.id });
    if (name === 'held') wait(admit); else admit();
  } else if (msg.type === 'permit') {
    const { upload, ct } = task;
    mark('permit-' + (upload?.header.id ?? ct), String(msg.allowed));
    // 即使被拒绝也故意回结果，让父进程独立验证结果不能越过许可。
    const reply = upload ? [upload.header.id, upload.bytes.constructor.name, upload.bytes.length, upload.bytes[0]].join(':') : ct;
    send({ type: 'result', id: msg.id, ct: reply });
  } else if (msg.type === 'stop') process.send({ type: 'disposed' }, () => process.exit(0));
});`;

test('排队按原始字节加业务头计费，撤权隔离在途和排队任务，普通请求可先前进', { timeout: 25_000 }, async t => {
  const f = await fixture(t, { relay: false });
  const { project_id } = await f.cli('project', 'add', f.project);
  const store = Store.open(f.root);
  store.update(state => {
    state.aclRevision++;
    for (const publicKey of [ownerId, otherOwnerId]) state.owners.push({ publicKey, permissions: {} });
  });
  const workerEntry = join(f.scratch, 'gated-worker.mjs');
  writeFileSync(workerEntry, gatedWorker);
  const supervisor = new Supervisor(store, { agentDir: f.agentDir, env: f.world, workerEntry, onEndpoint() {} });
  try {
    await supervisor.settled;
    const { slot } = await supervisor.start(ownerId, { type: 'start_slot', request_id: randomUUID(), project_id });
    const submit = input => supervisor.session(slot.slot_id, slot.runtime_instance_id, input);
    const bytes = new Uint8Array(FILE_BLOCK_BYTES).fill(129);
    const bulk = (id, owner) => submit({ ownerId: owner, trafficClass: 'bulk', heartbeat: false,
      upload: uploadTask({ id, bytes, session_id: slot.session_id }).upload });
    const held = bulk('held', ownerId);
    const revoked = bulk('revoked', ownerId);
    const waiting = Array.from({ length: 13 }, (_, index) => bulk(`wait-${index}`, otherOwnerId));
    // 16 个原始块恰好 4 MiB，但额外业务头应使第 16 个块拒绝。
    assert.throws(() => bulk('overflow', otherOwnerId), { code: 'capacity' });
    bytes.fill(88);
    await eventually(() => existsSync(join(f.agentDir, 'seen-held')));
    store.update(state => { state.aclRevision++; state.owners = state.owners.filter(owner => owner.publicKey !== ownerId); });
    supervisor.revoke(ownerId);
    assert.equal(await revoked, undefined);
    assert.throws(() => bulk('denied', ownerId), { code: 'unauthorized' });
    const replenished = bulk('replenished', otherOwnerId);
    const normal = submit({ ownerId: otherOwnerId, ct: 'normal', trafficClass: 'normal', heartbeat: false });
    const order = [];
    void normal.then(() => order.push('normal'));
    void waiting[0].then(() => order.push('bulk'));
    writeFileSync(join(f.agentDir, 'release'), 'true');
    assert.equal(await held, undefined);
    assert.equal(readFileSync(join(f.agentDir, 'permit-held'), 'utf8'), 'false');
    assert.equal(existsSync(join(f.agentDir, 'seen-revoked')), false);
    assert.equal(await normal, 'normal');
    for (const [index, result] of (await Promise.all(waiting)).entries()) {
      assert.equal(result, `wait-${index}:Uint8Array:${FILE_BLOCK_BYTES}:129`);
    }
    assert.equal(await replenished, `replenished:Uint8Array:${FILE_BLOCK_BYTES}:88`);
    assert.deepEqual(order, ['normal', 'bulk']);
  } finally { await supervisor.shutdown(); store.close(); }
});
