import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync } from 'node:fs';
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

async function session(t) {
  const channels = new Map([['a', 'A'], ['b', 'B'], ['b2', 'B']]);
  const manager = { getSessionId: () => sessionId, getBranch: () => [] };
  const records = [];
  const timeline = { appendDeferredCustom: (_manager, type, data) => records.push({ type, data }) };
  const resources = sandbox(t, (root) => new SessionResources(manager, root, timeline, (id, owner) => channels.get(id) === owner));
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
  return { channels, resources, records, timeline, upload_scope, upload, discard };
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

function storage(t, testHooks) {
  const store = sandbox(t, (rootDir) => new AttachmentStore({ rootDir, runtimeId: randomUUID(), minFreeBytes: 0, testHooks }));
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
