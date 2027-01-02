import assert from 'node:assert/strict';
import { mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileReaderRuntime } from '../dist/worker/files/reader.js';
import { ResumeAnchors } from '../dist/worker/files/resume-anchors.js';

const RETAIN_MS = 30 * 60 * 1000;
const scope = { ownerId: 'owner-a', channelId: 'channel', deviceId: 'device', slotId: 'slot', projectId: 'project', sessionId: 'session',
  aclRevision: 0, fileGrant: 'grant-a' };
const publication = { type: 'file_open', id: 'open', publication_id: 'file' };

async function fixture(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'pi-air-resume-anchors-'));
  const file = join(directory, 'sample.bin');
  await writeFile(file, 'source');
  const anchors = new ResumeAnchors();
  const readers = [];
  let identity = 'session-file-and-workspace';
  let branch = ['leaf-1'];
  const makeReader = extra => {
    const reader = new FileReaderRuntime({ anchors, isCurrent: () => true, resolve: () => {
      const leaves = branch.slice();
      return { sourcePath: file, branch: { identity, leaf: leaves.at(-1) ?? null, contains: leaf => leaves.includes(leaf) }, recheck: async () => {} };
    }, ...extra });
    readers.push(reader);
    return reader;
  };
  t.after(async () => {
    await Promise.all(readers.map(reader => reader.dispose()));
    await rm(directory, { recursive: true, force: true });
  });
  return { file, anchors, makeReader, setBranch: value => { branch = value; }, setIdentity: value => { identity = value; } };
}

function request(reader, frame, fileScope = scope) {
  return reader.handle({ protocol_version: 3, channel_id: fileScope.channelId, session_id: fileScope.sessionId, ...frame }, fileScope);
}

function resume(reader, opened, id, fileScope = scope) {
  return request(reader, { ...publication, id, resume_anchor: opened.resume_anchor }, fileScope);
}

function read(reader, opened, fileScope = scope) {
  return reader.readRange({ transfer_id: opened.transfer_id, offset: 0, length: 6 }, fileScope);
}

test('短断线重开可容忍普通分支追加和其他 Owner 授权修订；同锚重试换句柄', async t => {
  const { makeReader, setBranch } = await fixture(t);
  const first = makeReader();
  const original = await request(first, publication);
  assert.equal(original.type, 'file_opened');
  const updated = { ...scope, aclRevision: 7 };
  assert.equal((await read(first, original, updated)).bytes.toString(), 'source');
  await first.dispose();
  assert.equal(first.resourceCount, 0);
  setBranch(['leaf-1', 'leaf-2']);
  const second = makeReader();
  for (const override of [{ fileGrant: 'new-grant' }, { channelId: 'different' }, { ownerId: 'different' },
    { projectId: 'different' }, { slotId: 'different' }, { sessionId: 'different' }, { deviceId: 'different' }]) {
    assert.equal((await resume(second, original, 'wrong-scope', { ...updated, ...override })).code, 'invalid_transfer');
  }
  for (const wrongSource of [{ ...publication, publication_id: 'different' }, { type: 'file_attachment_open', attachment_id: publication.publication_id }]) {
    assert.equal((await request(second, { ...wrongSource, id: 'wrong-source', resume_anchor: original.resume_anchor })).code, 'invalid_transfer');
  }
  const reopened = await resume(second, original, 'reconnected', updated);
  assert.equal(reopened.type, 'file_opened');
  assert.equal(reopened.resume_anchor, original.resume_anchor);
  assert.equal(reopened.file_version, original.file_version);
  assert.notEqual(reopened.transfer_id, original.transfer_id);
  assert.deepEqual(await resume(second, reopened, 'reconnected', updated), reopened);

  const again = await resume(second, original, 'response-lost', updated);
  assert.equal(again.type, 'file_opened');
  assert.notEqual(again.transfer_id, reopened.transfer_id);
  assert.equal(again.resume_anchor, original.resume_anchor);
  assert.equal(second.current(reopened.transfer_id, updated), false);
  assert.deepEqual(await read(second, reopened), { code: 'invalid_transfer' });
  await request(second, { type: 'file_close', id: 'late-close', transfer_id: reopened.transfer_id });
  assert.equal((await read(second, again)).bytes.toString(), 'source');
});

test('分支原叶消失、原会话身份变化及同长度磁盘替换均不可续旧传输', async t => {
  const { makeReader, setBranch, setIdentity, file } = await fixture(t);
  const reader = makeReader();
  const opened = await request(reader, publication);
  setBranch(['other-leaf']);
  assert.equal((await resume(reader, opened, 'switched')).code, 'invalid_transfer');
  setBranch(['leaf-1']);
  assert.equal((await resume(reader, opened, 'old-leaf-back')).code, 'invalid_transfer');

  const second = await request(reader, { ...publication, id: 'identity-start' });
  assert.equal(second.type, 'file_opened');
  setIdentity('different-worktree');
  assert.equal((await resume(reader, second, 'identity-change')).code, 'invalid_transfer');

  const third = await request(reader, { ...publication, id: 'file-start' });
  assert.equal(third.type, 'file_opened');
  await writeFile(`${file}.other`, 'other!');
  await rename(`${file}.other`, file);
  assert.equal((await resume(reader, third, 'file-change')).code, 'file_changed');
  assert.equal((await resume(reader, third, 'file-change-again')).code, 'invalid_transfer');
});

test('断线期间只清理命中的 Owner/分支锚，Host 重启或重新配对不能沿用旧锚', async t => {
  const { makeReader, anchors } = await fixture(t);
  const first = makeReader();
  const otherScope = { ...scope, ownerId: 'owner-b', fileGrant: 'grant-b' };
  const otherSlot = { ...otherScope, slotId: 'other-slot' };
  const a = await request(first, publication);
  const b = await request(first, publication, otherScope);
  const c = await request(first, publication, otherSlot);
  await first.dispose();
  anchors.closeWhere(candidate => candidate.ownerId === scope.ownerId);
  anchors.closeWhere(candidate => candidate.slotId === otherSlot.slotId);
  const second = makeReader();
  assert.equal((await resume(second, a, 'revoked')).code, 'invalid_transfer');
  assert.equal((await resume(second, a, 'repaired', { ...scope, fileGrant: 'new-grant' })).code, 'invalid_transfer');
  assert.equal((await resume(second, c, 'branch-changed', otherSlot)).code, 'invalid_transfer');
  assert.equal((await resume(second, b, 'unaffected', otherScope)).type, 'file_opened');
  assert.equal((await resume(makeReader({ anchors: new ResumeAnchors() }), b, 'host-restart', otherScope)).code, 'invalid_transfer');
});

test('空闲释放句柄保留锚，重开未读块不延长原 30 分钟保留期', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { makeReader } = await fixture(t);
  const reader = makeReader({ idleMs: 10 });
  const opened = await request(reader, publication);
  assert.equal(opened.type, 'file_opened');
  t.mock.timers.tick(10);
  assert.equal(reader.current(opened.transfer_id, scope), false);
  // 空闲计时器同步撤销读取权，文件系统实际关闭后才归还句柄额度。
  await t.waitFor(() => assert.equal(reader.resourceCount, 0));
  t.mock.timers.tick(RETAIN_MS - 1);
  const reopened = await resume(reader, opened, 'nearly-expired');
  assert.equal(reopened.type, 'file_opened');
  t.mock.timers.tick(1);
  assert.equal(reader.current(reopened.transfer_id, scope), false);
  assert.equal((await resume(reader, reopened, 'expired')).code, 'invalid_transfer');
});

test('主动关闭可以删除已无句柄的锚，其他 scope 无法代为关闭', async t => {
  const { makeReader } = await fixture(t);
  const reader = makeReader();
  const opened = await request(reader, publication);
  assert.equal(opened.type, 'file_opened');
  await reader.dispose();
  const second = makeReader();
  const close = { type: 'file_close', id: 'close', transfer_id: opened.transfer_id };
  assert.equal((await request(second, close, { ...scope, channelId: 'other' })).code, 'invalid_transfer');
  assert.equal((await request(second, close)).type, 'file_closed');
  assert.equal((await resume(second, opened, 'closed-while-detached')).code, 'invalid_transfer');
});

test('锚表满时不挤掉活跃和未过期断线锚；到期才给新锚让位', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { makeReader, anchors } = await fixture(t);
  const reader = makeReader();
  const active = await request(reader, publication);
  const holders = [];
  for (let i = 0; i < 127; i++) {
    const record = anchors.reserve(scope, { kind: 'publication', id: `file-${i}` }, `transfer-${i}`);
    assert.ok(record);
    record.file = { version: active.file_version, byteLength: 6 };
    anchors.detach(record, record.transferId);
    holders.push(record);
  }
  assert.equal((await request(reader, { ...publication, id: 'overflow' })).code, 'busy');
  assert.equal(reader.current(active.transfer_id, scope), true);
  assert.equal(anchors.get(holders[0].id, scope, holders[0].source), holders[0]);
  assert.equal(anchors.get(holders.at(-1).id, scope, holders.at(-1).source), holders.at(-1));
  t.mock.timers.tick(RETAIN_MS);
  assert.equal(anchors.get(holders[0].id, scope, holders[0].source), undefined);
  assert.equal((await request(reader, { ...publication, id: 'expired-slot-reused' })).type, 'file_opened');
});

test('满句柄时重开先关同锚旧句柄，其他会话不被逐出', async t => {
  const { makeReader } = await fixture(t);
  const reader = makeReader({ maxResources: 2 });
  const otherScope = { ...scope, slotId: 'other-slot' };
  const original = await request(reader, publication);
  const other = await request(reader, publication, otherScope);
  assert.equal(reader.resourceCount, 2);
  const resumed = await resume(reader, original, 'replace-at-limit');
  assert.equal(resumed.type, 'file_opened');
  assert.equal(reader.resourceCount, 2);
  assert.equal(reader.current(original.transfer_id, scope), false);
  assert.equal(reader.current(resumed.transfer_id, scope), true);
  assert.equal(reader.current(other.transfer_id, otherScope), true);
});
