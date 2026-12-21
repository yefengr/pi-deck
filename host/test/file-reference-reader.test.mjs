import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { FILE_CHUNK_BYTES, FILE_MAX_BYTES } from '@pi-deck/protocol/session';
import { FileReaderRuntime } from '../dist/worker/files/reader.js';
import { FileAccessError } from '../dist/worker/files/safe-open.js';

const scope = { ownerId: 'owner', channelId: 'channel', deviceId: 'device', slotId: 'slot', projectId: 'project', sessionId: 'session', aclRevision: 0 };
const reference = { event_id: 'message', block_index: 2, offset: 12 };
const openReference = { type: 'file_reference_open', id: 'open', reference };

async function fixture(t, { resolve = (sourcePath) => ({ sourcePath }), isCurrent = () => true, recheck = async () => {} } = {}) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'pi-deck-file-reference-'));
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
  return reader.handle({ protocol_version: 2, channel_id: fileScope.channelId, session_id: fileScope.sessionId, ...frame }, fileScope);
}

function read(reader, transfer_id, offset = 0, fileScope = scope) {
  return request(reader, { type: 'file_read', id: `read-${offset}`, transfer_id, offset }, fileScope);
}

function assertError(result, code) {
  assert.equal(result.type, 'file_error');
  assert.equal(result.code, code);
}

test('同一引用传输并发重放、已打开重放和后续分块只解析一次，新打开读取磁盘当前内容', async (t) => {
  const resolution = Promise.withResolvers();
  const { reader, file, seen } = await fixture(t, { resolve: () => resolution.promise });
  const bytes = Buffer.alloc(FILE_CHUNK_BYTES + 3, 'a');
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
  assert.equal(opened.type, 'file_opened');
  assert.deepEqual(opened.reference, reference);
  assert.equal(opened.file_name, '说明.txt');
  assert.equal(opened.byte_length, bytes.length);
  assert.ok(!('publication_id' in opened) && !('attachment_id' in opened));
  assert.deepEqual(await concurrent, opened);
  assert.deepEqual(await request(reader, openReference), opened);

  for (const override of [{ ownerId: 'other' }, { channelId: 'other' }, { deviceId: 'other' }, { slotId: 'other' },
    { projectId: 'other' }, { sessionId: 'other' }, { aclRevision: 1 }]) {
    assertError(await read(reader, opened.transfer_id, 0, { ...scope, ...override }), 'invalid_transfer');
  }
  const part = await read(reader, opened.transfer_id);
  assert.equal(part.type, 'file_chunk');
  assert.equal(part.final, false);
  const last = await read(reader, opened.transfer_id, FILE_CHUNK_BYTES);
  assert.equal(last.type, 'file_chunk');
  assert.equal(last.final, true);
  assert.equal(last.total_bytes, bytes.length);
  assert.equal(last.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(Buffer.concat([part, last].map((chunk) => Buffer.from(chunk.data_base64, 'base64'))), bytes);
  assert.equal(seen.length, 1);
  assert.equal(reader.resourceCount, 0);

  await writeFile(file, 'current content');
  const reopened = await request(reader, { ...openReference, id: 'reopen' });
  assert.equal(reopened.type, 'file_opened');
  assert.notEqual(reopened.transfer_id, opened.transfer_id);
  const current = await read(reader, reopened.transfer_id);
  assert.equal(current.type, 'file_chunk');
  assert.equal(Buffer.from(current.data_base64, 'base64').toString(), 'current content');
  assert.equal(seen.length, 2);
});

test('打开重放和分块都拒绝磁盘路径换成另一文件', async (t) => {
  const { reader, file, seen } = await fixture(t);
  await writeFile(file, 'old');
  const replay = await request(reader, openReference);
  const chunk = await request(reader, { ...openReference, id: 'second' });
  assert.equal(replay.type, 'file_opened');
  assert.equal(chunk.type, 'file_opened');
  assert.match(chunk.file_version, /^[0-9a-f]{64}$/);
  assert.equal(chunk.file_version, replay.file_version);
  await writeFile(`${file}.replacement`, 'new');
  await rename(`${file}.replacement`, file);
  assertError(await request(reader, openReference), 'file_changed');
  assertError(await read(reader, chunk.transfer_id), 'file_changed');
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
  assert.equal(publication.type, 'file_opened');
  const pending = request(reader, openReference);
  const replay = request(reader, openReference);
  await reader.closeWhere((_scope, source) => source?.kind === 'reference');
  assertError(await pending, 'invalid_transfer');
  assertError(await replay, 'invalid_transfer');
  assert.equal(reader.resourceCount, 2);
  resolution.resolve({ sourcePath: file });
  await setImmediate();
  assert.equal(reader.resourceCount, 1);
  assert.equal(seen.filter(({ kind }) => kind === 'reference').length, 1);
  assert.equal((await read(reader, publication.transfer_id)).type, 'file_chunk');
});

test('通道销毁后同标识重开也不能恢复旧传输，Owner 撤销清理其余引用', async (t) => {
  let channelValid = true;
  const { reader, file } = await fixture(t, { isCurrent: (candidate) => candidate.channelId !== scope.channelId || channelValid });
  await writeFile(file, 'contents');
  const opened = await request(reader, openReference);
  const anotherScope = { ...scope, channelId: 'another' };
  const another = await request(reader, openReference, anotherScope);
  assert.equal(opened.type, 'file_opened');
  assert.equal(another.type, 'file_opened');
  channelValid = false;
  const closing = reader.closeWhere((candidate, source) => candidate.channelId === scope.channelId && source?.kind === 'reference');
  channelValid = true;
  assertError(await read(reader, opened.transfer_id), 'invalid_transfer');
  await closing;
  assert.equal(reader.resourceCount, 1);
  await reader.cancelOwner(scope.ownerId);
  assertError(await read(reader, another.transfer_id, 0, anotherScope), 'invalid_transfer');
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

test('发布及附件打开后仍在读取时复核各自的来源资格', async (t) => {
  let allowed = true;
  const { reader, file } = await fixture(t, {
    recheck: async () => { if (!allowed) throw new FileAccessError('not_available'); },
  });
  await writeFile(file, 'contents');
  const publication = await request(reader, { type: 'file_open', id: 'publication', publication_id: 'file' });
  const attachment = await request(reader, { type: 'file_attachment_open', id: 'attachment', attachment_id: 'file' });
  assert.equal(publication.type, 'file_opened');
  assert.equal(attachment.type, 'file_opened');
  allowed = false;
  assertError(await read(reader, publication.transfer_id), 'not_available');
  assertError(await read(reader, attachment.transfer_id), 'not_available');
});
