import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_FILE_BYTES, messageWithdrawDraftSchema } from '@pi-deck/protocol/session';
import { AttachmentStore } from '../dist/worker/attachments/store.js';
import { SessionResources } from '../dist/worker/session-resources.js';

const sessionId = 'session';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const prompt = (channel_id, attachment_ids) => ({ protocol_version: 2, type: 'user_message', session_id: sessionId,
  channel_id, attachment_ids, text: 'check', id: randomUUID(), client_request_id: randomUUID(), leaf_id: null });

function sandbox(t, create) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'deck-holds-')));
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
  const request = (channel_id, type, fields = {}) => resources.attachment({ protocol_version: 2, type, session_id: sessionId,
    channel_id, id: randomUUID(), ...fields }, channels.get(channel_id));
  const { upload_scope } = await request('a', 'attachment_capabilities_request', { leaf_id: null });
  const upload = async (data) => {
    const bytes = Buffer.from(data);
    const common = { upload_scope, upload_id: randomUUID() };
    const preview = { mime_type: 'image/jpeg', data: 'AA==', byte_length: 1, width: 1, height: 1 };
    const begin = await request('a', 'attachment_begin', { ...common, file_name: 'image.jpg', mime_type: 'image/jpeg',
      byte_length: bytes.length, sha256: hash(bytes), preview });
    assert.equal(begin.status, 'receiving');
    const chunk = await request('a', 'attachment_chunk', { ...common, offset: 0, data_base64: bytes.toString('base64') });
    assert.equal(chunk.received_bytes, bytes.length);
    const finish = await request('a', 'attachment_finish', common);
    assert.equal(finish.status, 'complete');
    return finish.attachment;
  };
  const discard = (channel, attachment_id, scope = upload_scope) => request(channel, 'attachment_discard', { upload_scope: scope, attachment_id });
  return { channels, resources, records, timeline, upload_scope, request, root, upload, discard };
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
  const { resources, timeline, upload_scope, upload, discard, channels } = await session(t);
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
  assert.deepEqual(attachments, { upload_scope, items: [item] });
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
  const a = { ownerId: 'A', sessionId, uploadScope: store.scopeFor(sessionId) };
  const b = { ...a, ownerId: 'B' };
  const begin = (scope, byteLength) => store.begin(scope, { uploadId: randomUUID(), fileName: 'one.txt', mimeType: 'text/plain',
    byteLength, sha256: hash('x') });
  const upload = async () => {
    const { uploadId } = await begin(a, 1);
    await store.write(a, uploadId, 0, Buffer.from('x'));
    return (await store.finish(a, uploadId)).attachment.attachment_id;
  };
  return { store, a, b, begin, upload };
}

const uploadIdleMs = 30 * 60_000;

test('相同 Owner 换通道后继续写入才续期；过期只释放未完成文件和磁盘预留', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const tick = (ms) => t.mock.timers.tick(ms);
  const expired = [];
  const { channels, request, resources, root, timeline, upload_scope, upload } = await session(t, () => expired.push(Date.now()));
  const beginFields = { upload_scope, upload_id: 'partial', file_name: 'partial.txt', mime_type: 'text/plain',
    byte_length: 3, sha256: hash('xyz') };
  const common = { upload_scope, upload_id: beginFields.upload_id };
  const chunk = (channel, offset, text) => request(channel, 'attachment_chunk', {
    ...common, offset, data_base64: Buffer.from(text).toString('base64'),
  });
  const status = (channel) => request(channel, 'attachment_status_request', common);
  const partials = () => readdirSync(root, { recursive: true }).filter((path) => basename(path) === 'partial.txt');
  const reservations = () => readdirSync(join(root, '.reservations')).length;
  const held = await upload('held');
  const retained = await upload('retained');
  const heldPrompt = prompt('a', [held.attachment_id]);
  resources.hold(heldPrompt, 'A', 'held');
  const keep = resources.prepare(prompt('a', [retained.attachment_id]), 'A', 'ref', timeline);
  const { path: retainedPath } = JSON.parse(keep.body.split('\n')[1]);
  assert.equal(resources.uploadsBusy, false);

  for (const channel of ['a', 'b']) assert.equal((await request(channel, 'attachment_begin', beginFields)).status, 'receiving');
  assert.equal((await chunk('a', 0, 'x')).received_bytes, 1);
  assert.equal(partials().length, 2);
  assert.equal(reservations(), 2);
  channels.delete('a');
  resources.closeChannel('a');
  tick(10 * 60_000);
  channels.set('a2', 'A');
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
  assert.equal((await store.status(a, uploadId)).status, 'cancelled');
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
  await assert.rejects(begin(a, 1), { code: 'too_large' });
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
  await assert.rejects(begin(a, 1), { code: 'too_large' });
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
  assert.throws(() => store.hold(b, 'revoke', ids, 'expired'), { code: 'not_found' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  store.restoreHeld(b, 'lost', 'queued');
  store.restoreHeld(b, 'closed', 'queued');
  store.release('queued');
  store.closeChannel('closed', () => false);
  store.closeChannel('lost', () => true);
  t.mock.timers.tick(60_000);
  assert.throws(() => store.hold(b, 'closed', ids, 'expired'), { code: 'not_found' });
  assert.equal(existsSync(path), true);
  t.mock.timers.tick(60 * 60_000);
  t.mock.timers.reset();
  assert.throws(() => store.hold(b, 'lost', ids, 'expired'), { code: 'not_found' });
  await t.waitFor(() => !existsSync(path) && store.debugCounts().resources === 1);
  assert.equal(store.resolve(a, [original])[0].descriptor.attachment_id, original);
});

test('执行和回填复核原件；清理失败保留实体预算，重试后释放；旧租约引用全部失效', async (t) => {
  const { store, a, b, upload } = storage(t);
  const id = await upload();
  const ids = [id];
  const [{ path }] = store.resolve(a, ids);
  store.hold(a, 'a', ids, 'queued');
  store.restoreHeld(b, 'b', 'queued');
  const linked = `${path}.link`;
  linkSync(path, linked);
  try {
    assert.throws(() => store.restoreHeld(b, 'b', 'queued'), { code: 'invalid_upload' });
    assert.throws(() => store.retain(a, ids, 'queued'), { code: 'invalid_upload' });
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
  assert.throws(() => store.retain(a, next, 'next'), { code: 'invalid_upload' });
  store.resetScope(sessionId);
  assert.throws(() => store.hold(b, 'b', next, 'stale'), { code: 'invalid_scope' });
  assert.throws(() => store.resolveHeld({ ...a, uploadScope: store.scopeFor(sessionId) }, next, 'next'), { code: 'not_found' });
});
