import { strict as assert } from 'node:assert';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DeliveryJournal } from '../dist/worker/delivery-journal.js';

const owner = Buffer.alloc(32, 1).toString('base64');
const other = Buffer.alloc(32, 2).toString('base64');
const hash = '0'.repeat(64);
function workspace(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'deck-journal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('投递日志只保存幂等证据，跨重开与 Owner 隔离', (t) => {
  const root = workspace(t); const session = randomUUID();
  const journal = new DeliveryJournal(root, session);
  assert.ok(journal.reserve(owner, 'same', hash));
  assert.equal(journal.reserve(owner, 'same', hash), false);
  assert.ok(journal.reserve(other, 'same', hash));
  assert.ok(journal.settle(owner, 'same', { id: 'native', group: 'turn' }));
  assert.ok(journal.cancel(other, 'same'));
  const reopened = new DeliveryJournal(root, session);
  assert.equal(reopened.get(owner, 'same').committed.id, 'native');
  assert.equal(reopened.get(other, 'same').cancelled, true);
  assert.equal(reopened.reserve(owner, 'same', hash), false);
});

test('投递日志达上限后保留原有请求，不接受或驱逐旧意图', () => {
  const journal = new DeliveryJournal(undefined, randomUUID());
  for (let i = 0; i < 2048; i++) assert.ok(journal.reserve(owner, `request-${i}`, hash));
  assert.equal(journal.atCapacity, true);
  assert.equal(journal.reserve(owner, 'overflow', hash), false);
  assert.equal(journal.get(owner, 'request-0').fingerprint, hash);
});

test('不完整或符号链接日志拒绝新投递，不截断或重用旧业务路径', (t) => {
  const root = workspace(t); const session = randomUUID();
  mkdirSync(join(root, 'delivery'), { mode: 0o700 });
  const path = join(root, 'delivery', `${session}.jsonl`);
  const journal = new DeliveryJournal(root, session);
  assert.ok(journal.reserve(owner, 'initial', hash));
  appendFileSync(path, '{incomplete');
  const before = readFileSync(path, 'utf8');
  assert.equal(new DeliveryJournal(root, session).reserve(owner, 'new', hash), false);
  assert.equal(readFileSync(path, 'utf8'), before);
  const symlinkSession = randomUUID();
  const source = join(root, 'not-journal'); writeFileSync(source, '', { mode: 0o600 });
  symlinkSync(source, join(root, 'delivery', `${symlinkSession}.jsonl`));
  assert.equal(new DeliveryJournal(root, symlinkSession).reserve(owner, 'link', hash), false);
  assert.equal(readFileSync(source, 'utf8'), '');
  assert.ok(new DeliveryJournal(root, randomUUID()).reserve(owner, 'fresh', hash));
});

test('重复或逆向终态只被拒绝：不写盘、不污染日志且重开保留原状态', (t) => {
  const root = workspace(t); const session = randomUUID();
  const path = join(root, 'delivery', `${session}.jsonl`);
  const journal = new DeliveryJournal(root, session);
  const committed = { id: 'native', group: 'turn' };
  const finish = {
    committed: (request) => journal.settle(owner, request, committed),
    cancelled: (request) => journal.cancel(owner, request),
    handled: (request) => journal.markHandled(owner, request),
  };
  for (const [request, transition] of Object.entries(finish)) {
    assert.ok(journal.reserve(owner, request, hash));
    assert.ok(transition(request));
  }
  const before = readFileSync(path, 'utf8');
  assert.deepEqual(JSON.parse(before.trimEnd().split('\n').at(-1)), { owner, request: 'handled', kind: 'handled' });
  for (const request of Object.keys(finish)) {
    for (const [kind, transition] of Object.entries(finish)) {
      assert.equal(transition(request), false, `${request} -> ${kind}`);
    }
    assert.equal(journal.reserve(owner, request, hash), false);
  }
  assert.equal(journal.reserve(owner, 'invalid-fingerprint', 'not-a-sha256'), false);
  assert.equal(journal.markHandled(other, 'handled'), false);
  assert.equal(journal.markHandled(owner, 'absent'), false);
  assert.equal(journal.markHandled(owner, ''), false);
  assert.equal(journal.markHandled('invalid-owner', 'handled'), false);
  assert.equal(readFileSync(path, 'utf8'), before);
  const reopened = new DeliveryJournal(root, session);
  for (const opened of [journal, reopened]) {
    assert.deepEqual(opened.get(owner, 'committed'), { fingerprint: hash, committed });
    assert.deepEqual(opened.get(owner, 'cancelled'), { fingerprint: hash, cancelled: true });
    assert.deepEqual(opened.get(owner, 'handled'), { fingerprint: hash, handled: true });
  }
  assert.equal(reopened.atCapacity, false);
  assert.ok(reopened.reserve(owner, 'next', hash));
});

test('载入时拒绝带额外字段、缺少意图或冲突的 handled 行', (t) => {
  const root = workspace(t);
  const folder = join(root, 'delivery');
  mkdirSync(folder, { mode: 0o700 });
  const key = { owner, request: 'command' };
  const intent = { ...key, kind: 'intent', fingerprint: hash };
  const handled = { ...key, kind: 'handled' };
  for (const rows of [
    [handled],
    [intent, { ...handled, id: 'native' }],
    [intent, { ...handled, group: 'turn' }],
    [intent, { ...key, kind: 'committed', id: 'native', group: 'turn' }, handled],
    [intent, handled, { ...key, kind: 'cancelled' }],
    [intent, handled, handled],
  ]) {
    const session = randomUUID();
    const path = join(folder, `${session}.jsonl`);
    const content = rows.map((row) => `${JSON.stringify(row)}\n`).join('');
    writeFileSync(path, content, { mode: 0o600 });
    const reopened = new DeliveryJournal(root, session);
    assert.equal(reopened.get(owner, key.request), undefined);
    assert.equal(reopened.reserve(owner, 'new', hash), false);
    assert.equal(readFileSync(path, 'utf8'), content);
  }
});

test('记录数达上限后已准入的待决请求仍可终结', () => {
  const journal = new DeliveryJournal(undefined, randomUUID());
  for (let i = 0; i < 2048; i++) assert.ok(journal.reserve(owner, `request-${i}`, hash));
  assert.equal(journal.atCapacity, true);
  assert.ok(journal.settle(owner, 'request-0', { id: 'native', group: 'turn' }));
  assert.ok(journal.cancel(owner, 'request-1'));
  assert.ok(journal.markHandled(owner, 'request-2'));
  assert.equal(journal.get(owner, 'request-0').committed.id, 'native');
  assert.equal(journal.get(owner, 'request-1').cancelled, true);
  assert.equal(journal.get(owner, 'request-2').handled, true);
  assert.equal(journal.settle(owner, 'request-0', { id: 'other', group: 'other' }), false);
  assert.equal(journal.atCapacity, true);
});

const BYTE_LIMIT = 4 * 1024 * 1024;
const MAX_ID = 256;
// 256 个 UTF-16 码元，其中 236 个孤立代理项各被 JSON 转义成 6 字节，构造真实近上限 JSONL。
function escapedId(suffix) {
  const tail = String(suffix).padStart(20, '0');
  return `${'\uD800'.repeat(MAX_ID - tail.length)}${tail}`;
}
function nearCapacityLines(account) {
  const rows = [];
  let bytes = 0;
  const budget = BYTE_LIMIT - 8 * 1024;
  for (let index = 0; ; index++) {
    const request = escapedId(index);
    const committed = escapedId(`9${index}`);
    const intent = `${JSON.stringify({ owner: account, request, kind: 'intent', fingerprint: hash })}\n`;
    const terminal = `${JSON.stringify({ owner: account, request, kind: 'committed', id: committed, group: committed })}\n`;
    const pair = Buffer.byteLength(intent) + Buffer.byteLength(terminal);
    if (bytes + pair > budget) break;
    rows.push(intent, terminal);
    bytes += pair;
  }
  for (const request of ['pending-settle', 'pending-cancel', 'pending-handle']) {
    const row = `${JSON.stringify({ owner: account, request, kind: 'intent', fingerprint: hash })}\n`;
    rows.push(row);
    bytes += Buffer.byteLength(row);
  }
  return { rows, bytes };
}

test('磁盘达到 4 MiB 时只拒绝新增，已提交和已取消的结果在重开后仍可读', (t) => {
  const root = workspace(t); const session = randomUUID();
  const journal = new DeliveryJournal(root, session);
  assert.ok(journal.reserve(owner, 'committed', hash));
  assert.ok(journal.settle(owner, 'committed', { id: 'kept', group: 'turn' }));
  assert.ok(journal.reserve(owner, 'cancelled', hash));
  assert.ok(journal.cancel(owner, 'cancelled'));
  const path = join(root, 'delivery', `${session}.jsonl`);
  const { rows } = nearCapacityLines(other);
  const existing = readFileSync(path, 'utf8') + rows.slice(0, -3).join('');
  const full = `${existing.slice(0, -1)}${' '.repeat(BYTE_LIMIT - Buffer.byteLength(existing))}\n`;
  writeFileSync(path, full);
  for (let attempt = 0; attempt < 2; attempt++) {
    const opened = new DeliveryJournal(root, session);
    assert.equal(opened.atCapacity, true);
    assert.equal(opened.reserve(owner, 'new-at-limit', hash), false);
    assert.equal(opened.get(owner, 'committed').committed.id, 'kept');
    assert.equal(opened.get(owner, 'cancelled').cancelled, true);
  }
  assert.equal(readFileSync(path, 'utf8'), full);
});

test('字节容量按真实近上限 JSONL 判定：拒绝新增仍保留原请求并允许待决终结', (t) => {
  const root = workspace(t); const session = randomUUID();
  const folder = join(root, 'delivery');
  mkdirSync(folder, { mode: 0o700 });
  const path = join(folder, `${session}.jsonl`);
  const { rows, bytes } = nearCapacityLines(owner);
  assert.ok(rows.length < 2048);
  assert.ok(bytes > BYTE_LIMIT - 16 * 1024 && bytes < BYTE_LIMIT);
  writeFileSync(path, rows.join(''), { mode: 0o600 });
  const journal = new DeliveryJournal(root, session);
  assert.equal(journal.get(owner, escapedId(0)).committed.id, escapedId('90'));
  assert.equal(journal.get(owner, 'pending-settle').fingerprint, hash);
  assert.equal(journal.atCapacity, true);
  const before = readFileSync(path);
  assert.equal(journal.reserve(owner, 'new-request', hash), false);
  assert.equal(journal.reserve(owner, escapedId(0), hash), false);
  assert.equal(journal.settle(owner, escapedId(0), { id: 'native', group: 'turn' }), false);
  assert.equal(journal.cancel(owner, escapedId(0)), false);
  assert.deepEqual(readFileSync(path), before);
  const reopened = new DeliveryJournal(root, session);
  assert.equal(reopened.atCapacity, true);
  assert.equal(reopened.get(owner, escapedId(0)).committed.id, escapedId('90'));
  assert.equal(reopened.get(owner, 'pending-settle').fingerprint, hash);
  assert.equal(reopened.get(owner, 'pending-cancel').fingerprint, hash);
  assert.equal(reopened.reserve(owner, escapedId(0), hash), false);
  assert.equal(reopened.reserve(owner, 'still-new', hash), false);
  assert.deepEqual(readFileSync(path), before);
  assert.ok(reopened.settle(owner, 'pending-settle', { id: 'native', group: 'turn' }));
  assert.ok(reopened.cancel(owner, 'pending-cancel'));
  assert.ok(reopened.markHandled(owner, 'pending-handle'));
  const after = readFileSync(path);
  assert.ok(after.length < BYTE_LIMIT);
  const final = new DeliveryJournal(root, session);
  assert.equal(final.get(owner, 'pending-settle').committed.id, 'native');
  assert.equal(final.get(owner, 'pending-cancel').cancelled, true);
  assert.equal(final.get(owner, 'pending-handle').handled, true);
  assert.equal(final.get(owner, escapedId(0)).committed.id, escapedId('90'));
  assert.equal(final.reserve(owner, escapedId(0), hash), false);
  assert.equal(final.settle(owner, 'pending-settle', { id: 'other', group: 'other' }), false);
  assert.deepEqual(readFileSync(path), after);
  // 终态成功落盘后释放预留，新意图可以重新准入。
  assert.equal(final.atCapacity, false);
  assert.ok(final.reserve(owner, 'after-release', hash));
});
