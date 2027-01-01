import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { FILE_BLOCK_BYTES } from '@pi-air/protocol/outer';
import { FILE_MAX_BYTES } from '@pi-air/protocol/session';
import { FileReaderRuntime } from '../dist/worker/files/reader.js';
import { FileAccessError } from '../dist/worker/files/safe-open.js';

const scope = { ownerId: 'owner', channelId: 'channel', deviceId: 'device', slotId: 'slot', projectId: 'project', sessionId: 'session', aclRevision: 0 };
const reference = { event_id: 'message', block_index: 2, offset: 12 };
const openReference = { type: 'file_reference_open', id: 'open', reference };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(t, { resolve = (sourcePath) => ({ sourcePath }), isCurrent = () => true, recheck = async () => {} } = {}) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'pi-air-file-reference-'));
  const file = join(directory, '说明.txt');
  const seen = [];
  const reader = new FileReaderRuntime({
    isCurrent,
    resolve: async (_scope, source) => {
      seen.push(source);
      const resolved = await resolve(file, source);
      return resolved && { ...resolved, recheck };
    },
  });
  t.after(async () => {
    await reader.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  return { reader, file, seen };
}

function request(reader, frame, fileScope = scope) {
  return reader.handle({ protocol_version: 3, channel_id: fileScope.channelId, session_id: fileScope.sessionId, ...frame }, fileScope);
}

function read(reader, transfer_id, offset = 0, length = 1, fileScope = scope) {
  return reader.readRange({ transfer_id, offset, length }, fileScope);
}

function assertError(result, code) {
  assert.equal(result.type, 'file_error');
  assert.equal(result.code, code);
}

function assertOpened(result) {
  assert.equal(result.type, 'file_opened');
  assert.match(result.file_version, /^[0-9a-f]{64}$/);
  assert.match(result.resume_anchor, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
}

test('引用并发重放只解析一次，乱序取精确范围和摘要，显式关闭归还句柄', async (t) => {
  const resolution = Promise.withResolvers();
  const { reader, file, seen } = await fixture(t, { resolve: () => resolution.promise });
  const bytes = Buffer.concat([Buffer.alloc(FILE_BLOCK_BYTES, 'a'), Buffer.from('尾')]);
  await writeFile(file, bytes);
  const first = request(reader, openReference);
  const concurrent = request(reader, { ...openReference, reference: { ...reference } });
  for (const override of [{ event_id: 'other' }, { block_index: 3 }, { offset: 13 }]) {
    assertError(await request(reader, { ...openReference, reference: { ...reference, ...override } }), 'invalid_transfer');
  }
  assertError(await request(reader, { type: 'file_open', id: openReference.id, publication_id: 'other' }), 'invalid_transfer');
  assert.deepEqual(seen, [{ kind: 'reference', reference }]);
  resolution.resolve({ sourcePath: file });
  const opened = await first;
  assertOpened(opened);
  assert.deepEqual(opened.reference, reference);
  assert.equal(opened.file_name, '说明.txt');
  assert.equal(opened.byte_length, bytes.length);
  assert.ok(!('publication_id' in opened) && !('attachment_id' in opened));
  assert.deepEqual(await concurrent, opened);
  assert.deepEqual(await request(reader, openReference), opened);
  assertError(await request(reader, { ...openReference, protocol_version: 2 }), 'invalid_transfer');
  assertError(await request(reader, { type: 'file_read', id: 'old', transfer_id: opened.transfer_id, offset: 0 }), 'invalid_transfer');

  for (const override of [{ ownerId: 'other' }, { channelId: 'other' }, { deviceId: 'other' }, { slotId: 'other' },
    { projectId: 'other' }, { sessionId: 'other' }, { aclRevision: 1 }]) {
    const other = { ...scope, ...override };
    assert.deepEqual(await read(reader, opened.transfer_id, 0, 1, other), { code: 'invalid_transfer' });
    assert.equal(reader.current(opened.transfer_id, other), false);
  }
  for (const [offset, length] of [[bytes.length, 1], [-1, 1], [0, 0], [0, FILE_BLOCK_BYTES + 1], [0.5, 1], [Infinity, 1]]) {
    assert.deepEqual(await read(reader, opened.transfer_id, offset, length), { code: 'offset_mismatch' });
  }
  const tail = await read(reader, opened.transfer_id, FILE_BLOCK_BYTES, 3);
  const head = await read(reader, opened.transfer_id, 0, FILE_BLOCK_BYTES);
  assert.deepEqual(Buffer.concat([head.bytes, tail.bytes]), bytes);
  assert.equal(head.sha256, sha256(bytes.subarray(0, FILE_BLOCK_BYTES)));
  assert.equal(tail.sha256, sha256('尾'));
  const digest = await request(reader, { type: 'file_digest', id: 'digest', transfer_id: opened.transfer_id });
  assert.deepEqual(digest, { protocol_version: 3, type: 'file_digest_result', in_reply_to: 'digest', target_channel_id: scope.channelId,
    session_id: scope.sessionId, transfer_id: opened.transfer_id, file_version: opened.file_version, byte_length: bytes.length, sha256: sha256(bytes) });
  assert.equal(seen.length, 1);
  assert.equal(reader.current(opened.transfer_id, scope), true);
  assert.equal(reader.resourceCount, 1);
  assert.equal((await request(reader, { type: 'file_close', id: 'close', transfer_id: opened.transfer_id })).type, 'file_closed');
  assert.equal(reader.resourceCount, 0);
  assert.equal(reader.current(opened.transfer_id, scope), false);
  assertError(await request(reader, { ...openReference, id: 'closed-anchor', resume_anchor: opened.resume_anchor }), 'invalid_transfer');

  await writeFile(file, 'current content');
  const reopened = await request(reader, { ...openReference, id: 'reopen' });
  assertOpened(reopened);
  assert.notEqual(reopened.transfer_id, opened.transfer_id);
  assert.equal((await read(reader, reopened.transfer_id, 0, 15)).bytes.toString(), 'current content');
  assert.equal(seen.length, 2);
});

test('打开重放、范围读取及发出前复核拒绝同名同长替换', async (t) => {
  const { reader, file, seen } = await fixture(t);
  await writeFile(file, 'old');
  const replay = await request(reader, openReference);
  const chunk = await request(reader, { ...openReference, id: 'second' });
  assertOpened(replay);
  assertOpened(chunk);
  assert.equal(chunk.file_version, replay.file_version);
  await writeFile(`${file}.replacement`, 'new');
  await rename(`${file}.replacement`, file);
  assert.equal(reader.current(chunk.transfer_id, scope), false);
  assertError(await request(reader, openReference), 'file_changed');
  assert.deepEqual(await read(reader, chunk.transfer_id), { code: 'file_changed' });
  const changed = await request(reader, { ...openReference, id: 'replaced' });
  assert.equal(changed.byte_length, chunk.byte_length);
  assert.notEqual(changed.file_version, chunk.file_version);
  assert.equal(seen.length, 3);
});

test('分支失效立即取消正在解析的引用及并发重放，且不影响同 scope 的发布传输', async (t) => {
  const resolution = Promise.withResolvers();
  const { reader, file, seen } = await fixture(t, {
    resolve: (path, source) => source.kind === 'reference' ? resolution.promise : { sourcePath: path },
  });
  await writeFile(file, 'contents');
  const publication = await request(reader, { type: 'file_open', id: 'publication', publication_id: 'file' });
  assertOpened(publication);
  const pending = request(reader, openReference);
  const replay = request(reader, openReference);
  await reader.closeWhere((_scope, source) => source.kind === 'reference');
  assertError(await pending, 'invalid_transfer');
  assertError(await replay, 'invalid_transfer');
  assert.equal(reader.resourceCount, 2);
  resolution.resolve({ sourcePath: file });
  await setImmediate();
  assert.equal(reader.resourceCount, 1);
  assert.equal(seen.filter(({ kind }) => kind === 'reference').length, 1);
  assert.equal((await read(reader, publication.transfer_id, 0, 8)).bytes.toString(), 'contents');
});

test('通道销毁后同标识重开也不能恢复旧传输，Owner 撤销清理其余引用', async (t) => {
  let channelValid = true;
  const { reader, file } = await fixture(t, { isCurrent: (candidate) => candidate.channelId !== scope.channelId || channelValid });
  await writeFile(file, 'contents');
  const opened = await request(reader, openReference);
  const anotherScope = { ...scope, channelId: 'another' };
  const another = await request(reader, openReference, anotherScope);
  assertOpened(opened);
  assertOpened(another);
  channelValid = false;
  const closing = reader.closeWhere((candidate, source) => candidate.channelId === scope.channelId && source.kind === 'reference');
  channelValid = true;
  assert.deepEqual(await read(reader, opened.transfer_id), { code: 'invalid_transfer' });
  await closing;
  assert.equal(reader.resourceCount, 1);
  await reader.cancelOwner(scope.ownerId);
  assert.deepEqual(await read(reader, another.transfer_id, 0, 1, anotherScope), { code: 'invalid_transfer' });
  assert.equal(reader.resourceCount, 0);
});

test('引用未解析成功不会留下可用传输，同时沿用普通文件大小和类型检查', async (t) => {
  let allowed = false;
  const directoryOffset = reference.offset + 1;
  const { reader, file, seen } = await fixture(t, {
    resolve: (path, source) => allowed ? { sourcePath: source.reference.offset === directoryOffset ? dirname(path) : path } : null,
  });
  await writeFile(file, 'contents');
  assertError(await request(reader, openReference), 'not_available');
  allowed = true;
  await truncate(file, FILE_MAX_BYTES + 1);
  assertError(await request(reader, { ...openReference, id: 'oversized' }), 'too_large');
  assertError(await request(reader, { ...openReference, id: 'directory', reference: { ...reference, offset: directoryOffset } }), 'not_regular_file');
  assert.equal(seen.length, 3);
});

test('发布及已验附件仍在每次读取时复核来源资格', async (t) => {
  let allowed = true;
  const { reader, file } = await fixture(t, {
    resolve: (sourcePath, source) => ({ sourcePath, ...(source.kind === 'attachment' && { byteLength: 8, sha256: sha256('contents') }) }),
    recheck: async () => { if (!allowed) throw new FileAccessError('not_available'); },
  });
  await writeFile(file, 'contents');
  const publication = await request(reader, { type: 'file_open', id: 'publication', publication_id: 'file' });
  const attachment = await request(reader, { type: 'file_attachment_open', id: 'attachment', attachment_id: 'file' });
  assertOpened(publication);
  assertOpened(attachment);
  assert.equal((await request(reader, { type: 'file_digest', id: 'digest', transfer_id: attachment.transfer_id })).type, 'file_digest_result');
  allowed = false;
  assert.deepEqual(await read(reader, publication.transfer_id), { code: 'not_available' });
  assert.deepEqual(await read(reader, attachment.transfer_id), { code: 'not_available' });
});
