import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { FILE_BLOCK_BYTES } from '@pi-air/protocol/outer';
import { FileReaderRuntime } from '../dist/worker/files/reader.js';
import { ResumeAnchors } from '../dist/worker/files/resume-anchors.js';

const scope = { ownerId: 'owner', channelId: 'channel', deviceId: 'device', slotId: 'slot', projectId: 'project', sessionId: 'session', aclRevision: 0 };
const publication = { type: 'file_open', id: 'open', publication_id: 'file' };
const attachment = { type: 'file_attachment_open', id: 'attach', attachment_id: 'file' };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function request(reader, frame) {
  return reader.handle({ protocol_version: 3, channel_id: scope.channelId, session_id: scope.sessionId, ...frame }, scope);
}

function read(reader, opened, offset, length = 1) {
  return reader.readRange({ transfer_id: opened.transfer_id, offset, length }, scope);
}

function digest(reader, opened) {
  return request(reader, { type: 'file_digest', id: 'digest', transfer_id: opened.transfer_id });
}

async function fixture(t, { bytes = Buffer.from('abcdef'), resolve = sourcePath => ({ sourcePath }) } = {}) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'pi-air-reader-ranges-'));
  const file = join(directory, 'sample.bin');
  await writeFile(file, bytes);
  const readers = [];
  const options = { isCurrent: () => true, resolve: (_scope, source) => ({ ...resolve(file, source), recheck: async () => {} }) };
  const makeReader = extra => {
    const reader = new FileReaderRuntime({ ...options, ...extra });
    readers.push(reader);
    return reader;
  };
  const handle = await open(file, 'r');
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  t.after(async () => {
    await Promise.all(readers.map(reader => reader.dispose()));
    await rm(directory, { recursive: true, force: true });
  });
  return { makeReader, prototype };
}

async function until(test) {
  for (let i = 0; i < 100 && !test(); i++) await setImmediate();
  assert.ok(test());
}

test('单句柄接受四个在办的显式位置，串行实际读，排队期间不空闲回收', async t => {
  const { makeReader, prototype } = await fixture(t);
  const reader = makeReader({ idleMs: 20 });
  const opened = await request(reader, publication);
  assert.equal(opened.type, 'file_opened');
  const blocked = Promise.withResolvers();
  const began = Promise.withResolvers();
  const positions = [];
  const originalRead = prototype.read;
  t.mock.method(prototype, 'read', async function (buffer, start, length, offset) {
    positions.push(offset);
    if (positions.length === 1) {
      began.resolve();
      await blocked.promise;
    }
    return originalRead.call(this, buffer, start, length, offset);
  });
  t.after(blocked.resolve);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pending = [4, 1, 5, 0].map(offset => read(reader, opened, offset));
  await began.promise;
  assert.deepEqual(await read(reader, opened, 2), { code: 'busy' });
  t.mock.timers.tick(200);
  assert.deepEqual(positions, [4]);
  assert.equal(reader.current(opened.transfer_id, scope), true);
  blocked.resolve();
  assert.deepEqual((await Promise.all(pending)).map(result => result.bytes.toString()), ['e', 'b', 'f', 'a']);
  assert.deepEqual(positions, [4, 1, 5, 0]);
});

test('显式关闭立即拦住在办和排队读，内核读结束前不归还八句柄总额', async t => {
  const { makeReader, prototype } = await fixture(t);
  const reader = makeReader();
  const other = makeReader();
  const opened = await request(reader, publication);
  assert.equal(opened.type, 'file_opened');
  for (let i = 0; i < 7; i++) assert.equal((await request(other, { ...publication, id: `lease-${i}` })).type, 'file_opened');
  const blocked = Promise.withResolvers();
  const began = Promise.withResolvers();
  const originalRead = prototype.read;
  let reads = 0;
  const readFile = t.mock.method(prototype, 'read', async function (...args) {
    if (++reads === 1) {
      began.resolve();
      await blocked.promise;
    }
    return originalRead.apply(this, args);
  });
  t.after(blocked.resolve);
  const active = read(reader, opened, 0);
  const queued = read(reader, opened, 1);
  await began.promise;
  assert.equal((await request(reader, { type: 'file_close', id: 'close', transfer_id: opened.transfer_id })).code, 'busy');
  assert.deepEqual(await Promise.all([active, queued]), [{ code: 'invalid_transfer' }, { code: 'invalid_transfer' }]);
  assert.equal(reader.current(opened.transfer_id, scope), false);
  assert.equal(reader.resourceCount, 1);
  assert.equal((await request(other, { ...publication, id: 'ninth' })).code, 'busy');
  assert.equal(reads, 1);
  const fd = readFile.mock.calls[0].this;
  assert.notEqual(fd.fd, -1);
  blocked.resolve();
  await until(() => reader.resourceCount === 0);
  assert.equal(fd.fd, -1);
  assert.equal(reads, 1);
  assert.equal((await request(other, { ...publication, id: 'ninth' })).type, 'file_opened');
  assert.equal((await request(reader, { ...publication, id: 'closed', resume_anchor: opened.resume_anchor })).code, 'invalid_transfer');
});

test('附件打开不扫全件，正式摘要前不交付任何块，同版本重开可复用核验', async t => {
  const bytes = Buffer.alloc(2 * FILE_BLOCK_BYTES + 5, 'x');
  const expected = sha256(bytes);
  const { makeReader, prototype } = await fixture(t, { bytes, resolve: sourcePath => ({ sourcePath, byteLength: bytes.length, sha256: expected }) });
  const anchors = new ResumeAnchors();
  const reader = makeReader({ anchors });
  const calls = [];
  const originalRead = prototype.read;
  t.mock.method(prototype, 'read', async function (buffer, start, length, offset) {
    calls.push([offset, length]);
    return originalRead.call(this, buffer, start, length, offset);
  });
  const opened = await request(reader, attachment);
  assert.equal(opened.type, 'file_opened');
  assert.ok(calls.reduce((sum, [, length]) => sum + length, 0) < bytes.length);
  calls.length = 0;
  assert.deepEqual(await read(reader, opened, bytes.length - 1), { code: 'permission_denied' });
  assert.deepEqual(calls, []);
  assert.equal((await digest(reader, opened)).sha256, expected);
  assert.deepEqual(calls, [[0, FILE_BLOCK_BYTES], [FILE_BLOCK_BYTES, FILE_BLOCK_BYTES], [2 * FILE_BLOCK_BYTES, 5]]);
  assert.equal((await read(reader, opened, bytes.length - 1)).sha256, sha256('x'));
  await reader.dispose();

  const other = makeReader({ anchors });
  const resumed = await request(other, { ...attachment, id: 'reopened', resume_anchor: opened.resume_anchor });
  assert.equal(resumed.type, 'file_opened');
  assert.notEqual(resumed.transfer_id, opened.transfer_id);
  calls.length = 0;
  assert.equal((await digest(other, resumed)).sha256, expected);
  assert.deepEqual(calls, []);
  assert.equal((await read(other, resumed, 0)).sha256, sha256('x'));
});

test('同长替换的附件在正式摘要失败前后都不能返回字节；空件也核对正式摘要', async t => {
  const { makeReader } = await fixture(t, {
    resolve: sourcePath => ({ sourcePath, byteLength: 6, sha256: sha256('same!?') }),
  });
  const reader = makeReader();
  const opened = await request(reader, attachment);
  assert.equal(opened.type, 'file_opened');
  assert.deepEqual(await read(reader, opened, 0), { code: 'permission_denied' });
  assert.equal((await digest(reader, opened)).code, 'file_changed');
  assert.deepEqual(await read(reader, opened, 0), { code: 'invalid_transfer' });
  await reader.dispose();
  assert.deepEqual(await read(reader, opened, 0), { code: 'invalid_transfer' });

  const empty = await fixture(t, { bytes: Buffer.alloc(0), resolve: sourcePath => ({ sourcePath, byteLength: 0, sha256: sha256('') }) });
  const emptyReader = empty.makeReader();
  const emptyOpened = await request(emptyReader, attachment);
  assert.equal(emptyOpened.byte_length, 0);
  const result = await digest(emptyReader, emptyOpened);
  assert.equal(result.type, 'file_digest_result');
  assert.equal(result.byte_length, 0);
  assert.equal(result.sha256, sha256(''));
  assert.deepEqual(await read(emptyReader, emptyOpened, 0), { code: 'offset_mismatch' });
});

test('独立 90 秒摘要超时不等内核读结束，且不再读后续块', async t => {
  const bytes = Buffer.alloc(FILE_BLOCK_BYTES * 2, 'a');
  const { makeReader, prototype } = await fixture(t, { bytes });
  const reader = makeReader();
  const opened = await request(reader, publication);
  assert.equal(opened.type, 'file_opened');
  const blocked = Promise.withResolvers();
  const began = Promise.withResolvers();
  let calls = 0;
  const originalRead = prototype.read;
  t.mock.method(prototype, 'read', async function (...args) {
    calls++;
    began.resolve();
    await blocked.promise;
    return originalRead.apply(this, args);
  });
  t.after(blocked.resolve);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  let result;
  const pending = digest(reader, opened).then(reply => { result = reply; });
  await began.promise;
  t.mock.timers.tick(89_999);
  await setImmediate();
  assert.equal(result, undefined);
  assert.equal(reader.current(opened.transfer_id, scope), true);
  t.mock.timers.tick(1);
  await pending;
  assert.equal(result.code, 'io_error');
  assert.equal(reader.current(opened.transfer_id, scope), false);
  assert.equal(reader.resourceCount, 1);
  blocked.resolve();
  await until(() => reader.resourceCount === 0);
  assert.equal(calls, 1);
});
