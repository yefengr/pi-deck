import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdtemp, realpath, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { ATTACHMENT_CHUNK_BYTES, MAX_QUEUED_MESSAGES } from '@pi-air/protocol/session';
import { createPrivateFile } from '../dist/worker/attachments/safe-files.js';
import { AttachmentStore } from '../dist/worker/attachments/store.js';

const SESSION = 'session';
const MiB = 1024 * 1024;
const FILE_LIMIT = 200 * MiB;
const MESSAGE_LIMIT = 400 * MiB;
const STORED_LIMIT = 5000 * MiB;
const ACTIVE_LIMIT = 20;
const busy = { code: 'busy', retryable: true };
const zeroBlock = Buffer.alloc(ATTACHMENT_CHUNK_BYTES);
const digests = new Map();

function zeroDigest(size) {
  if (!digests.has(size)) {
    const hash = createHash('sha256');
    for (let offset = 0; offset < size; offset += zeroBlock.length) hash.update(zeroBlock.subarray(0, size - offset));
    digests.set(size, hash.digest('hex'));
  }
  return digests.get(size);
}

async function storage(t, testHooks = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'air-attachment-budget-')));
  const paths = new Map();
  const links = new Set();
  const store = new AttachmentStore({ rootDir: root, runtimeId: randomUUID(), minFreeBytes: 0, testHooks: {
    availableBytes: () => BigInt(2 * STORED_LIMIT),
    async createFile(path) {
      const file = await createPrivateFile(path);
      paths.set(basename(path), path);
      return file;
    },
    ...testHooks,
  } });
  t.after(async () => {
    try {
      for (const path of links) await rm(path, { force: true });
      await store.dispose();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  const scope = (owner) => store.scopeFor(SESSION, owner);
  const input = (byteLength, sha256 = zeroDigest(byteLength)) => {
    const uploadId = randomUUID();
    return { uploadId, byteLength, sha256, fileName: `${uploadId}.bin`, mimeType: 'application/octet-stream' };
  };
  const begin = async (owner, info) => {
    const state = await store.begin(owner, info);
    assert.deepEqual(state, { uploadId: info.uploadId, receivedBytes: 0, status: 'receiving' });
    return info.uploadId;
  };
  const complete = async (owner, info) => {
    const id = await begin(owner, info);
    for (let offset = 0; offset < info.byteLength; offset += zeroBlock.length) {
      const bytes = zeroBlock.subarray(0, info.byteLength - offset);
      assert.equal((await store.write(owner, id, offset, bytes)).receivedBytes, offset + bytes.length);
    }
    const state = await store.finish(owner, id);
    assert.equal(state.status, 'complete');
    return state.attachment.attachment_id;
  };
  const blockCleanup = async (info) => {
    const original = paths.get(info.fileName);
    const extra = `${original}.link`;
    await link(original, extra);
    links.add(extra);
    return async () => { await unlink(extra); links.delete(extra); };
  };
  return { store, scope, input, begin, complete, blockCleanup };
}

test('24 条独立回填在原消息释放和上传者撤权后仍能按原件重发', async (t) => {
  const { store, scope, input, complete } = await storage(t);
  const a = scope('A');
  const b = scope('B');
  const drafts = [];
  assert.equal(MAX_QUEUED_MESSAGES, 24);
  for (let i = 0; i < MAX_QUEUED_MESSAGES; i++) {
    const id = await complete(a, input(0));
    const queued = `queued-${i}`;
    assert.equal(store.hold(a, 'a', [id], queued), true);
    const draft = store.restoreHeld(b, 'b', queued);
    assert.deepEqual(draft.files.map(({ descriptor }) => descriptor.attachment_id), [id]);
    store.release(queued);
    drafts.push(id);
  }
  await store.cancelOwner('A');
  assert.equal(store.debugCounts().resources, 24);
  assert.throws(() => store.hold(b, 'other', [drafts[0]], 'wrong-window'), { code: 'not_found' });
  for (const [i, id] of drafts.entries()) {
    const resent = `resent-${i}`;
    assert.equal(store.hold(b, 'b', [id], resent), true);
    assert.equal(store.resolveHeld(b, [id], resent)[0].descriptor.attachment_id, id);
    assert.throws(() => store.hold(b, 'b', [id], `duplicate-${i}`), { code: 'not_found' });
  }
  assert.equal(store.debugCounts().resources, 24);
});

test('20 件 Worker 活跃额度由 Owner 共享，取消一件后只返还一件', async (t) => {
  const { store, scope, input, begin } = await storage(t);
  const a = scope('A');
  const b = scope('B');
  const activeA = [];
  const activeB = [];
  for (let i = 0; i < ACTIVE_LIMIT / 2; i++) {
    activeA.push(await begin(a, input(1)));
    activeB.push(await begin(b, input(1)));
  }
  assert.equal(store.debugCounts().resources, ACTIVE_LIMIT);
  const waiting = input(1);
  await assert.rejects(store.begin(b, waiting), busy);
  assert.equal((await store.cancel(a, activeA[0])).status, 'cancelled');
  assert.equal(await begin(b, waiting), waiting.uploadId);
  await assert.rejects(store.begin(a, input(1)), busy);
  assert.equal((await store.write(b, activeB.at(-1), 0, zeroBlock.subarray(0, 1))).receivedBytes, 1);
  assert.equal((await store.status(a, activeA.at(-1))).status, 'receiving');
});

test('默认 5000 MiB 可用满；旧代清理失败仍占全部暂存字节，成功清理后才返还', async (t) => {
  const { store, scope, input, begin, blockCleanup } = await storage(t);
  const receivingCount = ACTIVE_LIMIT - 2;
  const staleCount = STORED_LIMIT / FILE_LIMIT - receivingCount;
  const removeBlockers = [];
  for (let i = 0; i < staleCount; i++) {
    const owner = scope(`revoked-${i}`);
    const item = input(FILE_LIMIT);
    await begin(owner, item);
    // 尚未传输的文件只有合法的声明长度；硬链接使真实清理失败，不造大文件。
    removeBlockers.push(await blockCleanup(item));
    await assert.rejects(store.cancelOwner(owner.ownerId), { code: 'invalid_upload' });
    await assert.rejects(store.status(owner, item.uploadId), { code: 'invalid_scope' });
  }
  for (let i = 0; i < receivingCount; i++) await begin(scope(`active-${Math.floor(i / 2)}`), input(FILE_LIMIT));
  assert.equal(store.debugCounts().resources, 25);
  const repaired = scope('revoked-0');
  const oneByte = input(1);
  await assert.rejects(store.begin(repaired, oneByte), busy);
  const empty = await begin(repaired, input(0));
  await store.cancel(repaired, empty);
  // 还有活跃槽位、件数配额和磁盘空间；再次失败只可能是暂存字节仍未释放。
  await assert.rejects(store.cancelOwner('revoked-0'), { code: 'invalid_upload' });
  const next = scope('new-owner');
  await assert.rejects(store.begin(next, oneByte), busy);
  await removeBlockers[0]();
  await store.cancelOwner('revoked-0');
  assert.equal(store.debugCounts().resources, 24);
  await begin(next, input(FILE_LIMIT - 1));
  const exact = scope('exact');
  await assert.rejects(store.begin(exact, input(2)), busy);
  await begin(exact, oneByte);
});

test('Host 接受单件 200 MiB 和整组 400 MiB，分别拒绝超出 1 字节且保留原件', async (t) => {
  const { store, scope, input, complete, begin } = await storage(t, {
    async write(handle, bytes, offset) {
      // 文件的逻辑内容确实是这些零字节，摘要仍由真实 Store 经 write/finish 检查。
      await handle.truncate(offset + bytes.length);
      return bytes.length;
    },
  });
  const a = scope('A');
  await assert.rejects(store.begin(a, input(FILE_LIMIT + 1, zeroDigest(FILE_LIMIT))), { code: 'too_large' });
  const first = await complete(a, input(FILE_LIMIT));
  const second = await complete(a, input(FILE_LIMIT));
  const full = [first, second];
  const extra = input(1);
  await assert.rejects(store.begin(a, extra), busy);
  const other = scope('B');
  await begin(other, input(1));
  assert.equal(store.hold(a, 'a', full, 'full'), true);
  const id = await complete(a, extra);
  assert.throws(() => store.hold(a, 'a', [...full, id], 'over'), { code: 'too_large' });
  const files = store.resolveHeld(a, full, 'full');
  assert.equal(files.reduce((sum, { descriptor }) => sum + descriptor.byte_length, 0), MESSAGE_LIMIT);
  for (const { path } of files) {
    const original = await stat(path);
    assert.equal(original.size, FILE_LIMIT);
    assert.ok(original.blocks * 512 < ATTACHMENT_CHUNK_BYTES, '原件应保持稀疏');
  }
  assert.equal(store.hold(a, 'a', [id], 'small'), true);
});
