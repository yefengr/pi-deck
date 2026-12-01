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
