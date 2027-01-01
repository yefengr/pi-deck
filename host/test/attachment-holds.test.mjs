import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_FILE_BYTES, ATTACHMENT_MAX_IN_FLIGHT, FILE_PREVIEW_MAX_BYTES,
  MAX_QUEUED_MESSAGES, messageWithdrawDraftSchema } from '@pi-air/protocol/session';
import { AttachmentStore } from '../dist/worker/attachments/store.js';
import { SessionResources } from '../dist/worker/session-resources.js';

const sessionId = 'session';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const prompt = (channel_id, attachment_ids) => ({ protocol_version: 3, type: 'user_message', session_id: sessionId,
  channel_id, attachment_ids, text: 'check', id: randomUUID(), client_request_id: randomUUID(), leaf_id: null });

function sandbox(t, create) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'air-holds-')));
  const value = create(root);
  t.after(async () => {
    try { await value.dispose(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  return value;
}

async function session(t, changed) {
  const channels = new Map([['a', 'A'], ['b', 'B'], ['b2', 'B']]);
  const manager = { getSessionId: () => sessionId, getBranch: () => [] };
  const records = [];
  const timeline = { appendDeferredCustom: (_manager, type, data) => records.push({ type, data }) };
  let root;
  const resources = sandbox(t, (dir) => {
    root = dir;
    return new SessionResources(manager, dir, (id, owner) => channels.get(id) === owner, changed);
  });
  const request = (channel_id, type, fields = {}) => {
    const { bytes, ...args } = fields;
    const header = { protocol_version: 3, type, session_id: sessionId, channel_id, id: randomUUID(), ...args };
    if (type === 'upload') return resources.writeUpload({ header: { ...header, length: bytes.length }, bytes }, channels.get(channel_id));
    return resources.attachment(header, channels.get(channel_id));
  };
  const capability = (channel) => request(channel, 'attachment_capabilities_request', { leaf_id: null }).then((reply) => reply.upload_scope);
  const upload_scope = await capability('a');
  const bScope = await capability('b');
  const upload = async (data) => {
    const bytes = Buffer.from(data);
    const common = { upload_scope, upload_id: randomUUID() };
    const preview = { mime_type: 'image/jpeg', data: 'AA==', byte_length: 1, width: 1, height: 1 };
    const begin = await request('a', 'attachment_begin', { ...common, file_name: 'image.jpg', mime_type: 'image/jpeg',
      byte_length: bytes.length, sha256: hash(bytes), preview });
    assert.equal(begin.status, 'receiving');
    const chunk = await request('a', 'upload', { ...common, offset: 0, bytes });
    assert.equal(chunk.received_bytes, bytes.length);
    const finish = await request('a', 'attachment_finish', common);
    assert.equal(finish.status, 'complete');
    return finish.attachment;
  };
  const discard = (channel, attachment_id, scope = channels.get(channel) === 'B' ? bScope : upload_scope) =>
    request(channel, 'attachment_discard', { upload_scope: scope, attachment_id });
  return { channels, resources, records, timeline, upload_scope, bScope, capability, request, root, upload, discard };
}

test('整组校验先于持有；共享消息不因上传取消、撤权或释放另一条消息丢失原件', async (t) => {
  const { resources, records, timeline, upload, discard, channels } = await session(t);
  const first = await upload('one');
  const second = await upload('two');
  const ids = [first.attachment_id, second.attachment_id];
  const frame = prompt('a', ids);
  for (const invalid of [[ids[0], 'missing'], [ids[0], ids[0]], []]) {
    assert.throws(() => resources.hold(prompt('a', invalid), 'A', 'first'));
  }
  assert.throws(() => resources.hold({ ...frame, session_id: 'stale' }, 'A', 'first'), { code: 'invalid_scope' });
  assert.throws(() => resources.hold(prompt('b', ids), 'B', 'first'), { code: 'not_found' });
  resources.hold(frame, 'A', 'first');
  assert.throws(() => resources.hold(frame, 'A', 'first'), { code: 'invalid_upload' });
  resources.hold(frame, 'A', 'second');
  assert.equal((await discard('a', ids[0])).status, 'cancelled');
  channels.delete('a');
  await resources.revoke('A');
  resources.release('first');
  resources.release('first');
  assert.throws(() => resources.prepare(frame, 'A', 'ref', timeline, 'first'), { code: 'not_found' });
  assert.throws(() => resources.prepare(prompt('a', [...ids].reverse()), 'A', 'ref', timeline, 'second'), { code: 'invalid_upload' });
  assert.deepEqual(records, []);
  const { body, metadata } = resources.prepare(frame, 'A', 'ref', timeline, 'second');
  assert.deepEqual(metadata.attachments, [first, second]);
  assert.deepEqual(records.map(({ data }) => data), [metadata]);
  const files = body.split('\n').slice(1).map((line) => JSON.parse(line).path);
  resources.release('second');
  await resources.dispose();
  assert.deepEqual(files.map((path) => readFileSync(path, 'utf8')), ['one', 'two']);
  for (const [i, path] of files.entries()) {
    assert.equal(basename(dirname(path)), ids[i]);
    assert.equal(statSync(path).nlink, 1);
  }
});

test('跨端回填只给操作窗口；回滚不覆盖已有引用，重握手后按原件重发且不扩展正式撤回权限', async (t) => {
  const { resources, timeline, upload_scope, bScope, capability, upload, discard, channels } = await session(t);
  assert.notEqual(bScope, upload_scope);
  assert.equal(await capability('b2'), bScope);
  const { preview, ...item } = await upload('original');
  const ids = [item.attachment_id];
  resources.hold(prompt('a', ids), 'A', 'queued');
  await resources.revoke('A');
  assert.throws(() => resources.restoreHeld('queued', 'B', 'a'), { code: 'invalid_scope' });
  const cancelled = resources.restoreHeld('queued', 'B', 'b');
  cancelled.rollback();
  cancelled.rollback();
  assert.throws(() => resources.hold(prompt('b', ids), 'B', 'blocked'), { code: 'not_found' });
  const { attachments } = resources.restoreHeld('queued', 'B', 'b');
  assert.deepEqual(attachments, { upload_scope: bScope, items: [item] });
  messageWithdrawDraftSchema.parse({ attachments, attachments_unavailable: false });
  resources.restoreHeld('queued', 'B', 'b').rollback();
  resources.release('queued');
  assert.equal((await discard('b2', item.attachment_id)).code, 'not_found');
  assert.equal((await discard('b', item.attachment_id, 'old')).code, 'invalid_scope');
  assert.throws(() => resources.hold(prompt('b2', ids), 'B', 'blocked'), { code: 'not_found' });
  assert.throws(() => resources.hold(prompt('b', [...ids, 'bad']), 'B', 'blocked'), { code: 'not_found' });
  assert.throws(() => resources.prepare(prompt('b', ids), 'B', 'ref', timeline), { code: 'not_found' });
  channels.delete('b');
  resources.closeChannel('b');
  channels.set('b', 'B');
  const resend = prompt('b', ids);
  assert.equal(resources.hold(resend, 'B', 'log-failed', () => false), false);
  assert.equal(resources.hold(resend, 'B', 'resent', () => true), true);
  assert.throws(() => resources.hold(resend, 'B', 'twice'), { code: 'not_found' });
  await resources.revoke('B');
  const { metadata, body } = resources.prepare(resend, 'B', 'ref', timeline, 'resent');
  assert.deepEqual(metadata.attachments, [{ ...item, preview }]);
  assert.equal(resources.reusableAttachments('B', sessionId, metadata), undefined);
  const { path } = JSON.parse(body.split('\n')[1]);
  assert.equal(readFileSync(path, 'utf8'), 'original');
  assert.equal(statSync(path).nlink, 1);
});

function storage(t, testHooks, receiving) {
  const store = sandbox(t, (rootDir) => new AttachmentStore({ rootDir, runtimeId: randomUUID(), minFreeBytes: 0, testHooks }, receiving));
  const a = store.scopeFor(sessionId, 'A');
  const b = store.scopeFor(sessionId, 'B');
  const lease = store.leaseFor(sessionId);
  const begin = (scope, byteLength) => store.begin(scope, { uploadId: randomUUID(), fileName: 'one.txt', mimeType: 'text/plain',
    byteLength, sha256: hash('x') });
  const upload = async () => {
    const { uploadId } = await begin(a, 1);
    await store.write(a, uploadId, 0, Buffer.from('x'));
    return (await store.finish(a, uploadId)).attachment.attachment_id;
  };
  return { store, lease, a, b, begin, upload };
}

const uploadIdleMs = 30 * 60_000;

test('相同 Owner 换通道后继续写入才续期；过期只释放未完成文件和磁盘预留', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const tick = (ms) => t.mock.timers.tick(ms);
  const expired = [];
  const { channels, request, resources, root, timeline, upload_scope, bScope, capability, upload } =
    await session(t, () => expired.push(Date.now()));
  const beginFields = { upload_scope, upload_id: 'partial', file_name: 'partial.txt', mime_type: 'text/plain',
    byte_length: 3, sha256: hash('xyz') };
  const common = { upload_scope, upload_id: beginFields.upload_id };
  const chunk = (channel, offset, text) => request(channel, 'upload', {
    ...common, offset, bytes: Buffer.from(text),
  });
  const status = (channel) => request(channel, 'attachment_status_request', {
    ...common, upload_scope: channels.get(channel) === 'B' ? bScope : upload_scope,
  });
  const partials = () => readdirSync(root, { recursive: true }).filter((path) => basename(path) === 'partial.txt');
  const reservations = () => readdirSync(join(root, '.reservations')).length;
  const held = await upload('held');
  const retained = await upload('retained');
  const heldPrompt = prompt('a', [held.attachment_id]);
  resources.hold(heldPrompt, 'A', 'held');
  const keep = resources.prepare(prompt('a', [retained.attachment_id]), 'A', 'ref', timeline);
  const { path: retainedPath } = JSON.parse(keep.body.split('\n')[1]);
  assert.equal(resources.uploadsBusy, false);

  assert.equal((await request('b', 'attachment_begin', beginFields)).code, 'invalid_scope');
  assert.equal((await request('a', 'attachment_begin', beginFields)).status, 'receiving');
  assert.equal((await request('b', 'attachment_begin', { ...beginFields, upload_scope: bScope })).status, 'receiving');
  assert.equal((await chunk('a', 0, 'x')).received_bytes, 1);
  assert.equal(partials().length, 2);
  assert.equal(reservations(), 2);
  channels.delete('a');
  resources.closeChannel('a');
  tick(10 * 60_000);
  channels.set('a2', 'A');
  assert.equal(await capability('a2'), upload_scope);
  assert.equal((await status('a2')).received_bytes, 1);
  assert.equal((await status('b2')).received_bytes, 0);
  assert.equal((await chunk('a2', 1, 'y')).received_bytes, 2);
  tick(20 * 60_000);
  await t.waitFor(() => assert.equal(reservations(), 1));
  assert.equal(expired.length, 0);
  assert.equal((await status('b2')).status, 'cancelled');
  assert.equal((await status('a2')).status, 'receiving');
  assert.equal(resources.uploadsBusy, true);
  assert.equal(partials().length, 1);
  assert.equal(reservations(), 1);
  tick(10 * 60_000 - 1);
  assert.equal((await request('a2', 'attachment_begin', beginFields)).status, 'receiving');
  assert.equal((await chunk('a2', 1, 'y')).received_bytes, 2);
  tick(1);
  await t.waitFor(() => assert.equal(expired.length, 1));
  const result = await status('a2');
  assert.equal(result.status, 'cancelled');
  assert.equal(result.received_bytes, 2);
  assert.equal(resources.uploadsBusy, false);
  assert.deepEqual(partials(), []);
  assert.equal(reservations(), 0);
  assert.equal(readFileSync(retainedPath, 'utf8'), 'retained');
  const draft = resources.restoreHeld('held', 'A', 'a2');
  assert.equal(draft.attachments.items[0].attachment_id, held.attachment_id);
  draft.rollback();
  resources.release('held');
});

test('到期与在途写入串行；撤权和销毁清除期限且不误取消另一 Owner', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const tick = (ms) => t.mock.timers.tick(ms);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let expired = 0;
  const { store, a, b, begin } = storage(t, { beforeWrite: () => { entered.resolve(); return resume.promise; } },
    { idleMs: uploadIdleMs, changed: () => { expired++; } });
  const { uploadId } = await begin(a, 2);
  tick(uploadIdleMs - 1);
  const write = store.write(a, uploadId, 0, Buffer.from('x'));
  await entered.promise;
  tick(1);
  resume.resolve();
  assert.equal((await write).receivedBytes, 1);
  assert.equal((await store.status(a, uploadId)).status, 'receiving');
  assert.equal(store.receivingBusy, true);
  tick(1);
  const other = await begin(b, 2);
  await store.cancelOwner('A');
  await assert.rejects(store.status(a, uploadId), { code: 'invalid_scope' });
  const repaired = store.scopeFor(sessionId, 'A');
  assert.notEqual(repaired.uploadScope, a.uploadScope);
  await assert.rejects(store.status(repaired, uploadId), { code: 'not_found' });
  tick(uploadIdleMs - 1);
  assert.equal((await store.status(b, other.uploadId)).status, 'receiving');
  assert.equal(store.receivingBusy, true);
  await store.dispose();
  tick(uploadIdleMs);
  assert.equal(store.debugCounts().resources, 0);
  assert.equal(store.receivingBusy, false);
  assert.equal(expired, 0);
});

test('到期前已开始的 finish 先结算，旧期限不清理完整文件', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let expired = 0;
  const { store, a, begin } = storage(t, { afterCreate: (handle) => {
    const sync = handle.sync.bind(handle);
    t.mock.method(handle, 'sync', async () => { entered.resolve(); await resume.promise; await sync(); });
  } }, { idleMs: uploadIdleMs, changed: () => { expired++; } });
  const { uploadId } = await begin(a, 1);
  await store.write(a, uploadId, 0, Buffer.from('x'));
  t.mock.timers.tick(uploadIdleMs - 1);
  const finish = store.finish(a, uploadId);
  await entered.promise;
  t.mock.timers.tick(1);
  resume.resolve();
  const { attachment } = await finish;
  assert.equal((await store.status(a, uploadId)).status, 'complete');
  assert.equal(readFileSync(store.resolve(a, [attachment.attachment_id])[0].path, 'utf8'), 'x');
  assert.equal(store.receivingBusy, false);
  assert.equal(expired, 0);
});

test('上传失败不保活，按原截止点释放部分文件但不重置已有空闲状态', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let expired = 0;
  const { store, a, begin } = storage(t, {}, { idleMs: uploadIdleMs, changed: () => { expired++; } });
  const { uploadId } = await begin(a, 2);
  t.mock.timers.tick(uploadIdleMs - 1);
  await assert.rejects(store.write(a, uploadId, 1, Buffer.from('x')), { code: 'offset_mismatch' });
  assert.equal(store.receivingBusy, false);
  assert.equal((await store.status(a, uploadId)).status, 'receiving');
  t.mock.timers.tick(1);
  await t.waitFor(() => assert.equal(store.debugCounts().resources, 0));
  assert.equal((await store.status(a, uploadId)).status, 'cancelled');
  assert.equal(expired, 0);
});

test('满额排队和待回填不占下一条的活动件数与字节；同一原件不重复记账，磁盘仍独立限额', async (t) => {
  let free = BigInt(ATTACHMENT_MAX_FILE_BYTES * 3);
  const { store, a, begin, upload } = storage(t, { availableBytes: () => free });
  const batch = async () => {
    const ids = [];
    for (let i = 0; i < ATTACHMENT_MAX_COUNT; i++) ids.push(await upload());
    return ids;
  };
  const one = await batch();
  await assert.rejects(begin(a, 1), { code: 'busy', retryable: true });
  store.hold(a, 'a', one, 'q1');
  store.hold(a, 'a', one, 'q2');
  const two = await batch();
  store.hold(a, 'a', two, 'q3');
  store.restoreHeld(a, 'a', 'q3');
  store.release('q3');
  assert.equal(store.debugCounts().resources, 2 * ATTACHMENT_MAX_COUNT);
  assert.throws(() => store.hold(a, 'a', [...one, two[0]], 'overflow'), { code: 'invalid_upload' });
  assert.throws(() => store.hold(a, 'other', two, 'foreign'), { code: 'cancelled' });
  free = 0n;
  await assert.rejects(begin(a, 1), { code: 'no_space' });
  free = BigInt(2 * ATTACHMENT_MAX_FILE_BYTES);
  await begin(a, ATTACHMENT_MAX_FILE_BYTES);
  await begin(a, ATTACHMENT_MAX_FILE_BYTES);
  await assert.rejects(begin(a, 1), { code: 'busy', retryable: true });
  store.hold(a, 'a', two, 'resent');
  await store.cancelOwner('A');
  assert.equal(store.debugCounts().resources, 2 * ATTACHMENT_MAX_COUNT);
});

test('临时引用分通道释放；撤权、静默关页和丢回包均有界回收，不影响普通可续上传', async (t) => {
  const { store, a, b, upload } = storage(t);
  const original = await upload();
  const restored = await upload();
  const ids = [restored];
  const [{ path }] = store.resolve(a, ids);
  store.hold(a, 'a', ids, 'queued');
  store.restoreHeld(b, 'discard', 'queued');
  store.restoreHeld(b, 'revoke', 'queued');
  assert.equal(await store.discard(b, restored, 'discard'), 'cancelled');
  assert.throws(() => store.hold(b, 'discard', ids, 'expired'), { code: 'not_found' });
  await store.cancelOwner('B');
  assert.throws(() => store.hold(b, 'revoke', ids, 'expired'), { code: 'invalid_scope' });
  const repaired = store.scopeFor(sessionId, 'B');
  assert.throws(() => store.hold(repaired, 'revoke', ids, 'expired'), { code: 'not_found' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  store.restoreHeld(repaired, 'lost', 'queued');
  store.restoreHeld(repaired, 'closed', 'queued');
  store.release('queued');
  store.closeChannel('closed', () => false);
  store.closeChannel('lost', () => true);
  t.mock.timers.tick(60_000);
  assert.throws(() => store.hold(repaired, 'closed', ids, 'expired'), { code: 'not_found' });
  assert.equal(existsSync(path), true);
  t.mock.timers.tick(60 * 60_000);
  t.mock.timers.reset();
  assert.throws(() => store.hold(repaired, 'lost', ids, 'expired'), { code: 'not_found' });
  await t.waitFor(() => !existsSync(path) && store.debugCounts().resources === 1);
  assert.equal(store.resolve(a, [original])[0].descriptor.attachment_id, original);
});

test('执行和回填复核原件；清理失败保留实体预算，重试后释放；旧租约引用全部失效', async (t) => {
  const { store, lease, a, b, upload } = storage(t);
  const id = await upload();
  const ids = [id];
  const [{ path }] = store.resolve(a, ids);
  store.hold(a, 'a', ids, 'queued');
  store.restoreHeld(b, 'b', 'queued');
  const linked = `${path}.link`;
  linkSync(path, linked);
  try {
    assert.throws(() => store.restoreHeld(b, 'b', 'queued'), { code: 'invalid_upload' });
    assert.throws(() => store.retain(lease, ids, 'queued'), { code: 'invalid_upload' });
    store.release('queued');
    await assert.rejects(store.discard(b, id, 'b'), { code: 'invalid_upload' });
    assert.equal(store.debugCounts().resources, 1);
    assert.equal(existsSync(path), true);
  } finally { rmSync(linked); }
  assert.throws(() => store.hold(b, 'b', ids, 'denied'), { code: 'not_found' });
  await assert.rejects(store.discard(b, id, 'other'), { code: 'not_found' });
  assert.equal(await store.discard(b, id, 'b'), 'cancelled');
  assert.equal(store.debugCounts().resources, 0);
  assert.equal(existsSync(path), false);
  const next = [await upload()];
  store.hold(a, 'a', next, 'next');
  const [{ path: source }] = store.restoreHeld(b, 'b', 'next').files;
  utimesSync(source, 1, 1);
  assert.throws(() => store.retain(lease, next, 'next'), { code: 'invalid_upload' });
  store.resetScope(sessionId);
  assert.throws(() => store.hold(b, 'b', next, 'stale'), { code: 'invalid_scope' });
  assert.throws(() => store.resolveHeld(lease, next, 'next'), { code: 'invalid_scope' });
  assert.throws(() => store.resolveHeld(store.leaseFor(sessionId), next, 'next'), { code: 'not_found' });
});

test('撤权同步作废在途写入；重配可用同一 upload_id，但无法查旧进度或准入旧原件', async (t) => {
  const pending = Promise.withResolvers();
  const flushed = Promise.withResolvers();
  let blockWrite = false;
  const { store, lease, a, b, upload } = storage(t, {
    afterWrite() { if (blockWrite) { pending.resolve(); return flushed.promise; } },
  });
  const originalId = await upload();
  store.hold(a, 'a', [originalId], 'queued');
  const uploadInput = { uploadId: 'same', fileName: 'one.txt', mimeType: 'text/plain', byteLength: 1, sha256: hash('x') };
  await store.begin(b, uploadInput);
  await store.begin(a, uploadInput);
  blockWrite = true;
  const rejection = assert.rejects(store.write(a, uploadInput.uploadId, 0, Buffer.from('x')), { code: 'invalid_scope' });
  await pending.promise;
  const revocation = store.cancelOwner('A');
  try {
    const repaired = store.scopeFor(sessionId, 'A');
    assert.notEqual(repaired.uploadScope, a.uploadScope);
    assert.equal(repaired.leaseId, lease.leaseId);
    await assert.rejects(store.status(a, uploadInput.uploadId), { code: 'invalid_scope' });
    await assert.rejects(store.status(repaired, uploadInput.uploadId), { code: 'not_found' });
    await assert.rejects(store.discard(repaired, originalId), { code: 'not_found' });
    assert.throws(() => store.hold(repaired, 'a', [originalId], 'replay'), { code: 'not_found' });
    assert.equal(store.resolveHeld(lease, [originalId], 'queued')[0].descriptor.attachment_id, originalId);
    assert.equal((await store.status(b, uploadInput.uploadId)).receivedBytes, 0);
    assert.equal((await store.begin(repaired, uploadInput)).receivedBytes, 0);
  } finally {
    flushed.resolve();
    await Promise.all([rejection, revocation]);
  }
});

test('暂存字节独立计费；跨端回填不双计，失败清理不退额度', async (t) => {
  const { store, a, b, begin, upload } = storage(t, { storedBytesLimit: 2 });
  const id = await upload();
  const [file] = store.resolve(a, [id]);
  store.hold(a, 'a', [id], 'queued');
  store.restoreHeld(b, 'b', 'queued');
  const active = await begin(a, 1);
  const linked = `${file.path}.link`;
  linkSync(file.path, linked);
  store.release('queued');
  try {
    await assert.rejects(store.discard(b, id, 'b'), { code: 'invalid_upload' });
    await assert.rejects(begin(b, 1), { code: 'busy', retryable: true });
    assert.throws(() => store.hold(b, 'b', [id], 'late'), { code: 'not_found' });
    await assert.rejects(store.discard(b, id, 'other'), { code: 'not_found' });
  } finally { rmSync(linked); }
  assert.equal(await store.discard(b, id, 'b'), 'cancelled');
  assert.equal((await begin(b, 1)).status, 'receiving');
  assert.equal((await store.status(a, active.uploadId)).status, 'receiving');
});

test('同公钥换代不继承跨端清理失败后的删除权限', async (t) => {
  const { store, a, b, upload } = storage(t);
  const id = await upload();
  const [{ path }] = store.resolve(a, [id]);
  const linked = `${path}.link`;
  store.hold(a, 'a', [id], 'queued');
  store.restoreHeld(b, 'b', 'queued');
  store.release('queued');
  linkSync(path, linked);
  try {
    await assert.rejects(store.discard(b, id, 'b'), { code: 'invalid_upload' });
    await assert.rejects(store.cancelOwner('B'), { code: 'invalid_upload' });
    await assert.rejects(store.discard(b, id, 'b'), { code: 'invalid_scope' });
    const repaired = store.scopeFor(sessionId, 'B');
    await assert.rejects(store.discard(repaired, id, 'b'), { code: 'not_found' });
    assert.throws(() => store.hold(repaired, 'b', [id], 'replay'), { code: 'not_found' });
    assert.equal(store.debugCounts().resources, 1);
  } finally { rmSync(linked); }
  await store.cancelOwner('B');
  assert.equal(store.debugCounts().resources, 0);
});

test('单 Owner 待办 20 项与单件窗口 4 项分别限流，另一 Owner 仍可操作', async (t) => {
  const gate = Promise.withResolvers();
  const { store, a, b, begin } = storage(t, { beforeWrite: () => gate.promise });
  const files = [];
  for (let index = 0; index < 20 / ATTACHMENT_MAX_IN_FLIGHT; index++) files.push((await begin(a, 2)).uploadId);
  const pending = [];
  try {
    for (const id of files) {
      pending.push(store.write(a, id, 0, Buffer.from('x')));
      for (let i = 1; i < ATTACHMENT_MAX_IN_FLIGHT; i++) pending.push(store.status(a, id));
      await assert.rejects(store.status(a, id), { code: 'busy', retryable: true });
    }
    assert.equal(store.debugCounts().pending, 20);
    await assert.rejects(begin(a, 1), { code: 'busy', retryable: true });
    const other = await begin(b, 1);
    assert.equal((await store.status(b, other.uploadId)).receivedBytes, 0);
  } finally {
    gate.resolve();
    await Promise.all(pending);
  }
  assert.equal(store.debugCounts().pending, 0);
  assert.equal((await begin(a, 1)).status, 'receiving');
});

test('一整队消息、一整队回填、20 件活跃可用满暂存；件数耗尽与活跃上限相互独立', async (t) => {
  const { store, a, b, begin } = storage(t);
  const makeBatch = async () => {
    const ids = [];
    for (let i = 0; i < ATTACHMENT_MAX_COUNT; i++) {
      const { uploadId } = await store.begin(a, { uploadId: randomUUID(), fileName: 'empty.txt', mimeType: 'text/plain', byteLength: 0, sha256: hash('') });
      ids.push((await store.finish(a, uploadId)).attachment.attachment_id);
    }
    return ids;
  };
  for (let i = 0; i < MAX_QUEUED_MESSAGES; i++) {
    store.hold(a, 'a', await makeBatch(), `queue-${i}`);
    const key = `withdraw-${i}`;
    store.hold(a, 'a', await makeBatch(), key);
    store.restoreHeld(b, 'b', key);
    store.release(key);
  }
  const active = [];
  for (let i = 0; i < 20; i++) active.push(await begin(i < ATTACHMENT_MAX_COUNT ? a : b, 1));
  const c = store.scopeFor(sessionId, 'C');
  const fullCount = 2 * MAX_QUEUED_MESSAGES * ATTACHMENT_MAX_COUNT + 20;
  assert.equal(store.debugCounts().resources, fullCount);
  await assert.rejects(begin(c, 0), { code: 'busy', retryable: true });
  const { uploadId } = active[0];
  await store.write(a, uploadId, 0, Buffer.from('x'));
  const { attachment } = await store.finish(a, uploadId);
  store.hold(a, 'a', [attachment.attachment_id], 'count-only');
  // 人工把一件活跃原件交给持有键：活跃少一件，暂存仍满，因此空件也不能准入。
  await assert.rejects(begin(c, 0), { code: 'busy', retryable: true });
  store.release('count-only');
  await store.cancel(a, uploadId);
  assert.equal(store.debugCounts().resources, fullCount - 1);
  assert.equal((await begin(c, 0)).status, 'receiving');
});

test('超限伪 MP4 移除缩略图，按原输入重试 begin/finish 仍返回同一描述符', {
  skip: ATTACHMENT_MAX_FILE_BYTES <= FILE_PREVIEW_MAX_BYTES,
}, async (t) => {
  const { store, a } = storage(t, { availableBytes: () => BigInt(ATTACHMENT_MAX_FILE_BYTES) });
  const length = FILE_PREVIEW_MAX_BYTES + 1;
  const block = Buffer.alloc(ATTACHMENT_CHUNK_BYTES);
  const leading = Buffer.from(block);
  Buffer.from('000000106674797069736f6d00000000', 'hex').copy(leading);
  const blocks = function* () {
    yield leading;
    for (let offset = leading.length; offset < length; offset += block.length) yield block.subarray(0, length - offset);
  };
  const sha = createHash('sha256');
  for (const bytes of blocks()) sha.update(bytes);
  const input = { uploadId: 'preview', fileName: 'fake.mp4', mimeType: 'video/mp4', byteLength: length, sha256: sha.digest('hex'),
    preview: { mime_type: 'image/jpeg', data: 'AA==', byte_length: 1, width: 1, height: 1 } };
  await store.begin(a, input);
  let offset = 0;
  for (const bytes of blocks()) {
    await store.write(a, input.uploadId, offset, bytes);
    offset += bytes.length;
  }
  const finished = await store.finish(a, input.uploadId);
  assert.equal(finished.status, 'complete');
  assert.equal(finished.attachment.preview, undefined);
  assert.ok(Object.isFrozen(finished.attachment));
  assert.deepEqual(await store.begin(a, input), finished);
  assert.deepEqual(await store.finish(a, input.uploadId), finished);
  await assert.rejects(store.begin(a, { ...input, preview: undefined }), { code: 'invalid_upload' });
});
