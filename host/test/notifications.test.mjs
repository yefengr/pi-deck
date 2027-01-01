import assert from 'node:assert/strict';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { CONTROL_VERSION, MAX_CONTROL_PAGE_ITEMS, notificationPayloadSchema } from '@pi-air/protocol/control';
import { ActivityLeases, Notifications } from '../dist/daemon/notifications.js';
import { Store } from '../dist/daemon/store.js';
import { notificationText } from '../dist/notification-text.js';

const SITE = 'https://push-fixture.example';
const OWNERS = [1, 2].map(byte => Buffer.alloc(32, byte).toString('base64'));
const request = (type, fields = {}, channel_id = 'main') => ({
  type, control_version: CONTROL_VERSION, request_id: randomUUID(), channel_id, ...fields,
});
const run = (fields = {}) => ({
  kind: 'run', groupId: randomUUID(), resultId: randomUUID(), status: 'complete', empty: false, ...fields,
});
const DRAWN_UP = { title: '请确认交付方式', message: '1. 保留旧数据  并检查 Array<string>。' };
const requestedRun = (fields = {}) => run({ notification: DRAWN_UP, ...fields });
const read = (slot, { result_id, revision }) => request('completion_read', {
  slot_id: slot.slot_id, session_id: slot.session_id, result_id, revision,
});

function harness(t, { count = 1, send } = {}) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'air-notifications-'));
  const root = join(base, 'host');
  let store = Store.init(root);
  const calls = [], revisions = [];
  const unavailable = new Set();
  const sender = (...args) => { calls.push(args); return send ? send(...args) : Promise.resolve({ status: 201 }); };
  const open = () => {
    const service = new Notifications(store, sender);
    service.connect(SITE, unavailable, revision => revisions.push(revision));
    return service;
  };
  let service;
  t.after(() => { service?.close(); store.close(); rmSync(base, { recursive: true, force: true }); });
  const project_id = randomUUID();
  const slots = Array.from({ length: count }, () => ({ project_id, slot_id: randomUUID(), session_id: randomUUID() }));
  store.update(draft => {
    draft.owners = OWNERS.map(publicKey => ({ publicKey, permissions: {} }));
    draft.aclRevision++;
    draft.projects.push({ project_id, name: '示例项目', cwd: base, dev: '1', ino: '1' });
    draft.slots.push(...slots.map(slot => ({ ...slot, state: 'stopped' })));
  });
  service = open();
  return {
    root, calls, revisions, slots, unavailable, get store() { return store; }, get service() { return service; },
    restart() { service.close(); store.close(); store = Store.open(root); service = open(); },
    page(controlRequest = request('completion_list')) { return service.ledger.page(controlRequest, unavailable); },
  };
}

function put(binding, name) {
  const key = createECDH('prime256v1');
  key.generateKeys();
  return {
    kind: 'put', pairing_id: binding.pairing_id, expected_version: binding.version, key_id: binding.key_id,
    mutation_id: randomUUID(), binding_id: randomUUID(), subscription: {
      endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, p256dh: key.getPublicKey().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
  };
}

const get = { kind: 'get' };
const binding = (h, owner, op = get) => h.service.control(owner, request('notification_binding', { operation: op })).result;

function activity(sequence, active, idle_ms, pairing_id, channel) {
  return request('page_activity', { sequence, active, idle_ms, ...(pairing_id && { pairing_id }) }, channel);
}

test('完成记录按槽位和会话换代，过期或重复已读不能清除新结果', async t => {
  const h = harness(t);
  const [slot] = h.slots;
  const first = requestedRun();
  const stateBefore = readFileSync(join(h.root, 'state.json'));
  h.service.complete({ ...slot, session_id: randomUUID() }, first);
  assert.deepEqual(h.page(), { revision: 0, items: [] });
  h.service.complete(slot, first);
  const [old] = h.page().items;
  assert.deepEqual(old, { ...slot, revision: 1, result_id: first.resultId, kind: 'run', group_id: first.groupId,
    status: 'complete', empty: false, unread: true, completed_at: old.completed_at });
  assert.ok(Number.isSafeInteger(old.completed_at) && old.completed_at > 0);
  h.service.complete(slot, first);
  h.service.complete(slot, run({ status: 'interrupted', empty: true }), undefined, true);
  assert.deepEqual(h.page(), { revision: 1, items: [old] });
  const resultId = randomUUID();
  h.service.complete(slot, { kind: 'fault', reason: 'startup', resultId });
  const [current] = h.page().items;
  assert.deepEqual(current, { ...slot, revision: 2, kind: 'fault', reason: 'startup', result_id: resultId,
    unread: true, completed_at: current.completed_at });
  assert.deepEqual(h.page(read(slot, old)), { revision: 2, items: [current] });
  assert.deepEqual(h.page(read({ ...slot, session_id: randomUUID() }, current)), { revision: 2, items: [] });
  assert.deepEqual(h.page(read(slot, { ...current, revision: old.revision })), { revision: 2, items: [current] });
  const seen = h.page(read(slot, current));
  assert.deepEqual(seen, { revision: 3, items: [{ ...current, revision: 3, unread: false }] });
  assert.deepEqual(h.page(read(slot, current)), seen);
  assert.deepEqual(h.revisions, [1, 2, 3]);
  assert.deepEqual(readFileSync(join(h.root, 'state.json')), stateBefore);
  assert.equal(statSync(h.root).mode & 0o777, 0o700);
  assert.equal(statSync(join(h.root, 'completions.json')).mode & 0o777, 0o600);
  h.restart();
  assert.deepEqual(h.page(), seen);
  await flush();
  assert.deepEqual(h.calls, []);
  h.store.update(draft => { draft.slots[0].session_id = randomUUID(); });
  assert.deepEqual(h.page(), { revision: 4, items: [] });
});

test('完成记录定向查询及分页有界，故障项目不可见，换支仅保留仍存在的正式结果', t => {
  const h = harness(t, { count: MAX_CONTROL_PAGE_ITEMS + 1 });
  const sorted = h.slots.toSorted((a, b) => a.slot_id.localeCompare(b.slot_id));
  for (const slot of h.slots) h.service.complete(slot, run());
  const first = h.page();
  assert.deepEqual(first.items.map(r => r.slot_id), sorted.slice(0, -1).map(slot => slot.slot_id));
  assert.equal(first.next_cursor, sorted.at(-2).slot_id);
  const tail = h.page(request('completion_list', { cursor: first.next_cursor }));
  assert.deepEqual(tail, { revision: first.revision, items: [tail.items[0]] });
  assert.equal(tail.items[0].slot_id, sorted.at(-1).slot_id);
  assert.deepEqual(h.page(request('completion_list', { slot_ids: [sorted.at(-1).slot_id, sorted[0].slot_id] })).items,
    [first.items[0], tail.items[0]]);
  const slot = sorted[0];
  const record = first.items[0];
  h.unavailable.add(slot.project_id);
  assert.deepEqual(h.page(), { revision: first.revision, items: [] });
  assert.deepEqual(h.page(read(slot, record)), { revision: first.revision, items: [] });
  h.unavailable.clear();
  h.service.ledger.invalidate(slot, [record.result_id]);
  assert.deepEqual(h.page(request('completion_list', { slot_ids: [slot.slot_id] })).items, [record]);
  h.service.ledger.invalidate({ ...slot, session_id: randomUUID() });
  assert.equal(h.page().revision, first.revision);
  h.service.ledger.invalidate(slot);
  assert.deepEqual(h.page(read(slot, record)), { revision: first.revision + 1, items: [] });
  h.store.update(draft => { draft.projects = []; });
  assert.deepEqual(h.page(), { revision: first.revision + 2, items: [] });
});

test('多窗口活跃按通道记序号，切后台不刷新操作，4:59 有效、5:00 正好到期', () => {
  let now = 1_000, wall = 100_000;
  const leases = new ActivityLeases(() => now, () => wall);
  const [a, b] = OWNERS;
  const probe = owner => leases.update(owner, activity(1, false, 300_000), 7);
  const { pairing_id: aid, revision } = probe(a);
  const { pairing_id: bid } = probe(b);
  assert.equal(revision, 7);
  assert.notEqual(aid, bid);
  assert.equal(leases.active(), false);
  assert.throws(() => leases.update(a, activity(1, true, 0), 7), { code: 'stale' });
  assert.throws(() => leases.update(b, activity(1, true, 0, aid), 7), { code: 'stale' });
  const update = (owner, id, seq, active, idle, channel) => leases.update(owner, activity(seq, active, idle, id, channel), 7);
  update(a, aid, 2, true, 0, 'one');
  update(a, aid, 2, true, 0, 'other');
  update(a, aid, 3, false, 10, 'one');
  assert.equal(leases.active(), true);
  update(a, aid, 3, false, 10, 'other');
  update(a, aid, 2, true, 0, 'other');
  assert.equal(leases.active(), false);
  update(a, aid, 4, true, 299_000, 'one');
  assert.equal(leases.active(), true);
  now += 1_000; wall += 1_000;
  assert.equal(leases.active(), false);
  update(a, aid, 5, true, 300_000, 'one');
  assert.equal(leases.active(), false);
  update(b, bid, 2, true, 0, 'peer'); // 新操作恢复短租约。
  assert.equal(leases.active(), true);
  wall += 45_000; // 睡眠时单调计时器即使未前进，也不能继续静音。
  assert.equal(leases.active(), false);
  update(b, bid, 3, true, 0, 'peer');
  leases.clear(a);
  assert.equal(leases.active(), true);
  assert.throws(() => update(a, aid, 6, true, 0, 'one'), { code: 'stale' });
  leases.clear();
  assert.equal(leases.active(), false);
  assert.throws(() => update(b, bid, 4, true, 0, 'peer'), { code: 'stale' });
});

test('关闭推送的活跃端仍免打扰；切后台不补发，出站前重核活跃和已读', async t => {
  const h = harness(t);
  const [slot] = h.slots;
  const [subscriber, activePage] = OWNERS;
  const configured = binding(h, subscriber, put(binding(h, subscriber), 'only-subscriber'));
  assert.equal(binding(h, activePage).binding_id, undefined);
  const update = (seq, active, idle, pairing) => h.service.control(activePage, activity(seq, active, idle, pairing, 'other-session')).result;
  const { pairing_id } = update(1, false, 300_000);
  update(2, true, 0, pairing_id);
  h.service.complete(slot, requestedRun());
  update(3, false, 2, pairing_id);
  await flush();
  assert.equal(h.page().items[0].unread, true);
  assert.equal(h.calls.length, 0);

  h.service.complete(slot, requestedRun());
  h.page(read(slot, h.page().items[0]));
  await flush();
  assert.equal(h.calls.length, 0);
  h.service.complete(slot, requestedRun());
  update(4, true, 0, pairing_id); // 决策后、实际出站前恢复活跃。
  await flush();
  assert.equal(h.calls.length, 0);
  update(5, false, 0, pairing_id);
  h.service.complete(slot, run({ status: 'interrupted' }), undefined, true);
  await flush();
  assert.equal(h.page().items[0].status, 'interrupted');
  assert.equal(h.calls.length, 0);

  const next = requestedRun();
  h.service.complete(slot, next, '/private/path');
  await flush();
  assert.equal(h.calls.length, 1);
  const [sub, vapid, subject, payload, ttl, signal] = h.calls[0];
  assert.match(sub.endpoint, /only-subscriber$/);
  assert.equal(vapid.publicKey, configured.public_key);
  assert.equal(subject, `${SITE}/`);
  assert.ok(ttl > 0 && ttl <= 300);
  assert.equal(signal.aborted, false);
  const decoded = notificationPayloadSchema.parse(JSON.parse(payload));
  assert.partialDeepStrictEqual(decoded, { ...slot, device_id: h.store.state.deviceId, result_id: next.resultId,
    pairing_id: configured.pairing_id, binding_id: configured.binding_id, title: DRAWN_UP.title });
  assert.match(decoded.body, /^[^\n]+ \/ 示例项目\n1\. 保留旧数据  并检查 Array<string>。$/);
  assert.doesNotMatch(payload, /\/private\/path|p256dh|auth|only-subscriber/);
  h.restart();
  assert.equal(binding(h, subscriber).binding_id, configured.binding_id);
  assert.equal(h.page().items[0].result_id, next.resultId);
  await flush();
  assert.equal(h.calls.length, 1);
});

test('同样的正常结果有蓝点；仅显式申请向两个订阅各发一份，不保存文案', async t => {
  const h = harness(t);
  const [slot] = h.slots;
  const subscriptions = new Map(OWNERS.map((owner, i) => {
    const endpoint = `recipient-${i}`;
    return [endpoint, binding(h, owner, put(binding(h, owner), endpoint))];
  }));
  const silent = run();
  h.service.complete(slot, silent, '不应显示的会话名');
  const [old] = h.page().items;
  assert.partialDeepStrictEqual(old, { result_id: silent.resultId, unread: true });
  await flush();
  assert.equal(h.calls.length, 0);

  const next = requestedRun({ groupId: silent.groupId });
  h.service.complete(slot, next, '不应显示的会话名');
  h.service.complete(slot, next);
  const [current] = h.page().items;
  assert.deepEqual(current, { ...old, revision: old.revision + 1, result_id: next.resultId, completed_at: current.completed_at });
  assert.deepEqual(JSON.parse(readFileSync(join(h.root, 'completions.json'))).items, [current]);
  await flush();
  assert.equal(h.calls.length, 2);
  for (const [sub, , , payload] of h.calls) {
    const endpoint = sub.endpoint.split('/').at(-1);
    const expected = subscriptions.get(endpoint);
    assert.ok(expected);
    subscriptions.delete(endpoint);
    const decoded = notificationPayloadSchema.parse(JSON.parse(payload));
    assert.partialDeepStrictEqual(decoded, { ...slot, result_id: next.resultId, title: DRAWN_UP.title,
      pairing_id: expected.pairing_id, binding_id: expected.binding_id });
    assert.equal(decoded.body, `${notificationText(hostname(), 64) ?? 'Pi Air'} / 示例项目\n${DRAWN_UP.message}`);
  }
  assert.equal(subscriptions.size, 0);

  h.service.complete(slot, requestedRun());
  const latest = run();
  h.service.complete(slot, latest); // 静默结果也作废同槽位尚未出站的上一条推送。
  await flush();
  assert.equal(h.calls.length, 2);
  h.restart();
  assert.partialDeepStrictEqual(h.page().items[0], { result_id: latest.resultId, unread: true });
  await flush();
  assert.equal(h.calls.length, 2);
});

test('Host 拒绝不规范申请但记蓝点，完整的 110/500 码元文案才可出站', async t => {
  const h = harness(t);
  const [slot] = h.slots;
  const [owner] = OWNERS;
  binding(h, owner, put(binding(h, owner), 'validation'));
  const rejected = [
    { title: '缺少正文' },
    { ...DRAWN_UP, extra: '多余字段' },
    { ...DRAWN_UP, title: 12 },
    { ...DRAWN_UP, message: ' 尾首空白未规范化 ' },
    { ...DRAWN_UP, message: '私有路径 /tmp/private-fixture' },
    { ...DRAWN_UP, message: '内部凭据' },
    { ...DRAWN_UP, message: '带有\u202e方向控制' },
    { ...DRAWN_UP, message: '\n首部换行' },
    { ...DRAWN_UP, message: '长'.repeat(501) },
  ];
  for (const notification of rejected) {
    const next = requestedRun({ notification });
    h.service.complete(slot, next);
    const [record] = h.page().items;
    assert.partialDeepStrictEqual(record, { result_id: next.resultId, unread: true });
    assert.equal('notification' in record, false);
    assert.deepEqual(JSON.parse(readFileSync(join(h.root, 'completions.json'))).items, [record]);
    await flush();
    assert.equal(h.calls.length, 0);
  }
  const notification = { title: '验'.repeat(108) + '🎉', message: '收'.repeat(498) + '🎉' };
  const valid = requestedRun({ notification });
  h.service.complete(slot, valid);
  await flush();
  assert.equal(h.calls.length, 1);
  const decoded = notificationPayloadSchema.parse(JSON.parse(h.calls[0][3]));
  assert.equal(decoded.result_id, valid.resultId);
  assert.equal(decoded.title, notification.title);
  const [source, message] = decoded.body.split('\n');
  assert.equal(message, notification.message);

  // 用可编码但 JSON 转义成本大的结果 ID 构造超预算载荷，不假设合法文案本身必然超限。
  const oversized = requestedRun({ notification, resultId: '\0'.repeat(256) });
  const full = { ...decoded, result_id: oversized.resultId };
  assert.equal(notificationPayloadSchema.safeParse(full).success, false);
  assert.equal(notificationPayloadSchema.safeParse({ ...full, body: source }).success, true);
  h.service.complete(slot, oversized);
  assert.partialDeepStrictEqual(h.page().items[0], { result_id: oversized.resultId, unread: true });
  await flush();
  assert.equal(h.calls.length, 1); // 不发仅含来源的半条通知。
});

test('正常申请不用于取消和中断，程序继续发送既有安全故障提示', async t => {
  const h = harness(t);
  const [slot] = h.slots;
  const [owner] = OWNERS;
  binding(h, owner, put(binding(h, owner), 'faults'));
  h.service.complete(slot, requestedRun(), undefined, true);
  await flush();
  assert.equal(h.calls.length, 0);
  h.service.complete(slot, run({ status: 'interrupted' }));
  await flush();
  assert.equal(h.calls.length, 0);

  const faults = [
    [run({ status: 'error' }), '本轮执行未能完成'],
    [{ kind: 'fault', reason: 'startup', resultId: randomUUID() }, '未能启动本轮执行'],
    [{ kind: 'fault', reason: 'blocked', resultId: randomUUID() }, '会话执行意外中断'],
  ];
  for (const [outcome, message] of faults) {
    h.service.complete(slot, outcome, '/tmp/private-session');
    await flush();
    assert.partialDeepStrictEqual(h.page().items[0], { result_id: outcome.resultId, unread: true });
    const decoded = notificationPayloadSchema.parse(JSON.parse(h.calls.at(-1)[3]));
    assert.equal(decoded.result_id, outcome.resultId);
    assert.equal(decoded.title, 'Pi Air 会话 · 执行异常');
    assert.equal(decoded.body.split('\n')[1], message);
  }
  assert.equal(h.calls.length, faults.length);
});

test('出站前撤权及订阅换代丢弃旧任务，换代后的订阅只收到新结果', async t => {
  const h = harness(t);
  const [slot] = h.slots;
  const [removed, changed] = OWNERS;
  binding(h, removed, put(binding(h, removed), 'revoked'));
  const old = binding(h, changed, put(binding(h, changed), 'old-generation'));
  h.service.complete(slot, requestedRun());
  const priorRevision = h.store.state.aclRevision;
  h.store.update(draft => { draft.owners = draft.owners.filter(owner => owner.publicKey !== removed); draft.aclRevision++; });
  h.service.forget(removed);
  h.service.bindings.aclChanged(removed, priorRevision);
  const replacement = binding(h, changed, put(old, 'new-generation'));
  await flush();
  assert.equal(h.calls.length, 0);
  const next = requestedRun();
  h.service.complete(slot, next);
  await flush();
  assert.equal(h.calls.length, 1);
  assert.match(h.calls[0][0].endpoint, /new-generation$/);
  assert.partialDeepStrictEqual(notificationPayloadSchema.parse(JSON.parse(h.calls[0][3])),
    { result_id: next.resultId, binding_id: replacement.binding_id });
});

test('订阅条件更新按 Owner 隔离，迟到 410 不撤新版本，当前 404 才失效', async t => {
  const pending = [];
  const h = harness(t, { send: () => new Promise(resolve => pending.push(resolve)) });
  const [first, second] = OWNERS;
  const [slot] = h.slots;
  const a = binding(h, first), b = binding(h, second);
  assert.notEqual(a.pairing_id, b.pairing_id);
  assert.equal(a.public_key, b.public_key);
  const original = put(a, 'original-a');
  const prior = binding(h, first, original);
  assert.deepEqual(binding(h, first, original), prior);
  assert.throws(() => binding(h, first, { ...original, binding_id: randomUUID() }), { code: 'request_conflict' });
  assert.throws(() => binding(h, second, { ...put(b, 'unused'), subscription: original.subscription }), { code: 'request_conflict' });
  assert.throws(() => binding(h, second, { ...put(b, 'bad-key-id'), key_id: randomUUID() }), { code: 'stale' });
  const peer = binding(h, second, put(b, 'original-b'));
  assert.equal(statSync(join(h.root, 'notification-bindings.json')).mode & 0o777, 0o600);
  h.service.complete(slot, requestedRun());
  await flush();
  assert.equal(pending.length, 2);
  const reply = name => pending[h.calls.findIndex(([sub]) => sub.endpoint.endsWith(name))];
  const replacement = binding(h, first, put(prior, 'new-a'));
  assert.equal(replacement.version, prior.version + 1);
  assert.throws(() => binding(h, first, { kind: 'delete', pairing_id: prior.pairing_id,
    expected_version: prior.version, mutation_id: randomUUID() }), { code: 'stale' });
  assert.equal(h.calls.find(([sub]) => sub.endpoint.endsWith('original-a'))[5].aborted, true);
  reply('original-a')({ status: 410 });
  reply('original-b')({ status: 404 });
  await flush();
  assert.deepEqual(binding(h, first), replacement);
  assert.deepEqual(binding(h, second), { pairing_id: peer.pairing_id, public_key: peer.public_key,
    key_id: peer.key_id, version: peer.version + 1, configured: true });
  h.restart();
  assert.deepEqual(binding(h, first), replacement);
  assert.equal(binding(h, second).binding_id, undefined);
  assert.equal(h.page().items[0].unread, true);
  await flush();
  assert.equal(h.calls.length, 2);
});

test('退避按服务端等待时间和 TTL，重试前重核活跃，超时结果未知不盲重发', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-12-29T12:00:00Z') });
  const outcomes = [{ status: 429, retryAfterMs: 4_000 }, { status: 201 }, { status: 503, retryAfterMs: 4_000 },
    { error: 'timeout' }, { status: 503, retryAfterMs: 300_000 }];
  const h = harness(t, { send: async () => outcomes.shift() });
  const [slot] = h.slots;
  const [owner] = OWNERS;
  binding(h, owner, put(binding(h, owner), 'retry'));
  h.service.complete(slot, requestedRun());
  await flush();
  assert.equal(h.calls.length, 1);
  t.mock.timers.tick(3_999);
  await flush();
  assert.equal(h.calls.length, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1][4], h.calls[0][4] - 4);
  assert.equal(h.calls[1][3], h.calls[0][3]);

  h.service.complete(slot, requestedRun());
  await flush();
  assert.equal(h.calls.length, 3);
  const update = (...args) => h.service.control(owner, activity(...args)).result;
  const { pairing_id } = update(1, false, 300_000);
  update(2, true, 0, pairing_id);
  t.mock.timers.tick(4_000);
  await flush();
  assert.equal(h.calls.length, 3);
  assert.equal(h.page().items[0].unread, true);
  update(3, false, 4_000, pairing_id);

  h.service.complete(slot, requestedRun());
  await flush();
  assert.equal(h.calls.length, 4);
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(h.calls.length, 4);
  h.service.complete(slot, requestedRun());
  await flush();
  assert.equal(h.calls.length, 5);
  t.mock.timers.tick(300_000);
  await flush();
  assert.equal(h.calls.length, 5);
  assert.deepEqual(outcomes, []);
});

test('慢发送占满全局并发预算时账本仍可提交，已读取消排队与在途推送', async t => {
  const pending = [];
  const h = harness(t, { count: 2, send: () => new Promise(resolve => pending.push(resolve)) });
  const [slow, ready] = h.slots;
  // 多于全局出站预算的有效订阅，所有调用都可以独立受理或挂起。
  const owners = Array.from({ length: 10 }, (_, i) => Buffer.alloc(32, i + 1).toString('base64'));
  h.store.update(draft => {
    draft.owners = owners.map(publicKey => ({ publicKey, permissions: {} }));
    draft.aclRevision++;
  });
  owners.forEach((owner, i) => binding(h, owner, put(binding(h, owner), `limited-${i}`)));
  h.service.complete(slow, requestedRun());
  await flush();
  assert.equal(h.calls.length, 8);
  h.service.complete(ready, requestedRun());
  const records = h.page().items;
  const a = records.find(r => r.slot_id === slow.slot_id), b = records.find(r => r.slot_id === ready.slot_id);
  assert.equal(a.unread, true);
  assert.equal(b.unread, true);
  h.page(read(ready, b));
  await flush();
  assert.equal(h.calls.length, 8);
  h.page(read(slow, a));
  assert.ok(h.calls.every(args => args[5].aborted));
  for (const resolve of pending) resolve({ status: 201 });
  await flush();
  assert.equal(h.calls.length, 8);
  assert.ok(h.page().items.every(record => !record.unread));
});

test('通知表不能移用到另一台 Host，ACL 中断对账时废弃无法证明连续的订阅', t => {
  const h = harness(t);
  const foreign = harness(t);
  const [owner] = OWNERS;
  const old = binding(h, owner, put(binding(h, owner), 'host-a'));
  const file = 'notification-bindings.json';
  const original = readFileSync(join(h.root, file));
  writeFileSync(join(foreign.root, file), original, { mode: 0o600 });
  assert.notEqual(foreign.store.state.deviceId, h.store.state.deviceId);
  assert.throws(() => binding(foreign, owner), { code: 'notification_storage' });
  assert.deepEqual(foreign.service.bindings.destinations(), []);
  assert.deepEqual(readFileSync(join(foreign.root, file)), original);

  // 模拟主 ACL 落盘后进程中断，通知表还停留在原修订。
  h.store.update(draft => { draft.owners.pop(); draft.aclRevision++; });
  assert.deepEqual(readFileSync(join(h.root, file)), original);
  h.restart();
  assert.deepEqual(h.service.bindings.destinations(), []);
  const current = binding(h, owner);
  assert.notEqual(current.pairing_id, old.pairing_id);
  assert.equal(current.binding_id, undefined);
  assert.equal(current.key_id, old.key_id);
});

test('通知表不可写时隔离故障，活跃、蓝点和主 ACL 独立；账本不可写不广播或发送', async t => {
  const h = harness(t);
  const [slot] = h.slots;
  const [owner] = OWNERS;
  const stateBefore = readFileSync(join(h.root, 'state.json'));
  mkdirSync(join(h.root, 'notification-bindings.json'), { mode: 0o700 });
  assert.throws(() => binding(h, owner), { code: 'notification_storage' });
  const { pairing_id } = h.service.control(owner, activity(1, false, 300_000)).result;
  h.service.control(owner, activity(2, true, 0, pairing_id));
  assert.equal(h.service.activity.active(), true);
  h.service.complete(slot, requestedRun());
  assert.equal(h.page().items[0].unread, true);
  await flush();
  assert.equal(h.calls.length, 0);
  assert.deepEqual(readFileSync(join(h.root, 'state.json')), stateBefore);

  rmSync(join(h.root, 'notification-bindings.json'), { recursive: true });
  h.restart();
  binding(h, owner, put(binding(h, owner), 'working-binding'));
  const ledgerPath = join(h.root, 'completions.json');
  rmSync(ledgerPath);
  mkdirSync(ledgerPath, { mode: 0o700 }); // 账本已载入，仅替换写失败，不依赖执行用户的 chmod 权限。
  assert.throws(() => h.service.complete(slot, requestedRun()), { code: 'notification_storage' });
  assert.throws(() => h.page(), { code: 'notification_storage' });
  await flush();
  assert.deepEqual(h.revisions, [1]);
  assert.equal(h.calls.length, 0);
  assert.equal(binding(h, owner).configured, true);
  assert.deepEqual(readFileSync(join(h.root, 'state.json')), stateBefore);
});
