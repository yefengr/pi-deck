import assert from 'node:assert/strict';
import { createECDH, createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { CONTROL_VERSION, decodeControlEvent, decodeControlResponse, decodePairReply, encodeControlRequest, encodePairRequest } from '@pi-air/protocol/control';
import { RelayLink } from '../dist/daemon/relay.js';
import { notificationsFor } from '../dist/daemon/notifications.js';
import { Store } from '../dist/daemon/store.js';
import { controlRoute } from '../../relay/test/client.mjs';
import { Client, eventually, fixture, subscribe } from './fixture.mjs';

const TABLE = 'notification-bindings.json';
const SUBJECT = 'https://push-fixture.example';

async function wire(t, { configured = false } = {}) {
  const f = await fixture(t);
  const { project_id } = await f.cli('project', 'add', f.project);
  const target = { project_id, slot_id: randomUUID(), session_id: randomUUID() };
  const table = join(f.root, TABLE);
  if (configured) fs.writeFileSync(join(f.root, 'notifications.json'), JSON.stringify({ subject: SUBJECT }), { mode: 0o600 });
  let link, store;
  const clients = new Set();
  const stop = () => { link?.close(); store?.close(); };
  t.after(async () => { stop(); await Promise.all([...clients].map(client => client.close())); });
  const start = async () => {
    store = Store.open(f.root);
    if (!store.state.slots.length) store.update(draft => draft.slots.push({ ...target, state: 'stopped' }));
    link = new RelayLink(new URL(`ws://127.0.0.1:${f.server.port}`), {
      store, accepting: () => true, unavailableProjects: new Set(),
    });
    link.start();
    await eventually(() => link.ready);
  };
  await start();
  return {
    f, target, table, stop, start, get store() { return store; }, get link() { return link; },
    async owner(who) { const client = await Client.connect(f.server.port, 'owner', who); clients.add(client); return client; },
    complete(notification) {
      const result = { kind: 'run', status: 'complete', empty: false, resultId: randomUUID(), groupId: randomUUID(),
        ...(notification && { notification }) };
      const service = notificationsFor(store);
      // 已配置推送的配对夹具只走账本，避免调用任何外部推送。
      if (configured) service.ledger.complete(target, result);
      else service.complete(target, result);
      return result.resultId;
    },
  };
}

async function attempt(w, owner) {
  const { code } = w.link.createOffer();
  const requestId = randomUUID();
  const resolved = await eventually(async () => {
    owner.send({ type: 'resolve_pairing_code', request_id: requestId, code });
    const target = await owner.next('pairing_target');
    return target.found === false ? undefined : target;
  });
  assert.equal(resolved.control_version, CONTROL_VERSION);
  const generation = resolved.control_runtime_id;
  const packet = { ...controlRoute(w.f.device, generation, encodePairRequest({ type: 'pair_request',
    control_version: CONTROL_VERSION, request_id: requestId, code })), purpose: 'pairing', pair_attempt_id: resolved.pair_attempt_id };
  return { generation, requestId, async send() {
    assert.equal(await owner.route(packet), 'accepted');
    const frame = await owner.next(value => value.type === 'route' && value.purpose === 'pairing');
    const reply = decodePairReply(frame.ct);
    assert.partialDeepStrictEqual(reply, { control_version: CONTROL_VERSION, in_reply_to: requestId, device_id: w.f.device });
    return reply;
  } };
}

async function paired(w, owner) {
  const offer = await attempt(w, owner);
  assert.equal((await offer.send()).type, 'pair_ok');
  return offer.generation;
}

function envelope(w, generation, type, fields = {}, channel = 'main') {
  const id = randomUUID();
  const ct = encodeControlRequest({ type, control_version: CONTROL_VERSION, request_id: id, channel_id: channel, ...fields });
  return { id, packet: controlRoute(w.f.device, generation, ct) };
}

async function ask(w, owner, generation, type, fields, channel = 'main') {
  const { id, packet } = envelope(w, generation, type, fields, channel);
  assert.equal(await owner.route(packet), 'accepted');
  const frame = await owner.next(value => {
    if (value.type !== 'route' || value.purpose !== 'control' || value.target.control_runtime_id !== generation) return false;
    try { return decodeControlResponse(value.ct).in_reply_to === id; } catch { return false; }
  });
  const result = decodeControlResponse(frame.ct);
  assert.equal(result.type, `${type}_result`);
  assert.equal(result.target_channel_id, channel);
  return result.status === 'ok' ? result.result : { error: result.error.code };
}

function completionEvent(frame) {
  if (frame.type !== 'route' || frame.purpose !== 'control') return false;
  try { return decodeControlEvent(frame.ct).type === 'completions_changed'; } catch { return false; }
}

async function notice(client, generation, revision) {
  const frame = await client.next(completionEvent);
  assert.equal(frame.target.control_runtime_id, generation);
  assert.deepEqual(decodeControlEvent(frame.ct), { type: 'completions_changed', control_version: CONTROL_VERSION, revision });
}

const binding = (w, owner, gen, operation = { kind: 'get' }) => ask(w, owner, gen, 'notification_binding', { operation });
const probe = (w, owner, gen, channel) => ask(w, owner, gen, 'page_activity', { sequence: 1, active: false, idle_ms: 300_000 }, channel);
const renew = (w, owner, gen, pairing_id, channel) => ask(w, owner, gen, 'page_activity', { sequence: 2, active: true, idle_ms: 0, pairing_id }, channel);

function put(current, endpoint) {
  const key = createECDH('prime256v1');
  key.generateKeys();
  return { kind: 'put', expected_version: current.version, pairing_id: current.pairing_id, key_id: current.key_id,
    mutation_id: randomUUID(), binding_id: randomUUID(), subscription: {
      endpoint: `https://fcm.googleapis.com/fcm/send/${endpoint}`, p256dh: key.getPublicKey().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    } };
}

test('真实 Control 广播覆盖来源窗口、同 Owner 另一窗口及另一端，迟到已读不会误清', async t => {
  const w = await wire(t);
  const writer = await w.owner(), peer = await w.owner(), quiet = await w.owner();
  const gen = await paired(w, writer);
  assert.equal(await paired(w, peer), gen);
  assert.equal(await paired(w, quiet), gen);
  const sibling = await w.owner(writer.who);
  const list = (owner, fields) => ask(w, owner, gen, 'completion_list', fields);
  assert.deepEqual(await list(writer), { revision: 0, items: [] });
  const activity = await probe(w, peer, gen);
  assert.equal(activity.revision, 0);
  assert.deepEqual(await probe(w, peer, gen), activity);
  const unsubscribed = await binding(w, quiet, gen);
  assert.equal(unsubscribed.configured, false);
  assert.deepEqual(await binding(w, quiet, gen, put(unsubscribed, 'unconfigured')), { error: 'notification_unconfigured' });
  const broadcast = revision => Promise.all([writer, sibling, peer].map(client => notice(client, gen, revision)));
  const first = w.complete({ title: '不应从 Control 泄露的标题', message: '凭据不应从 Control 泄露' });
  await broadcast(1);
  const [old] = (await list(writer)).items;
  assert.deepEqual(old, { ...w.target, revision: 1, kind: 'run', group_id: old.group_id, status: 'complete',
    empty: false, result_id: first, unread: true, completed_at: old.completed_at });
  const second = w.complete();
  await broadcast(2);
  const [current] = (await list(peer, { slot_ids: [w.target.slot_id] })).items;
  assert.equal(current.result_id, second);
  assert.equal(current.unread, true);
  assert.equal('notification' in current, false);
  const seen = (owner, { slot_id, session_id, result_id, revision }) => ask(w, owner, gen, 'completion_read', {
    slot_id, session_id, result_id, revision,
  });
  assert.deepEqual(await seen(peer, old), { revision: 2, items: [current] });
  const [read] = (await seen(peer, current)).items;
  await broadcast(3);
  assert.deepEqual(read, { ...current, revision: 3, unread: false });
  assert.deepEqual(await list(sibling), { revision: 3, items: [read] });
  assert.deepEqual(await seen(peer, current), { revision: 3, items: [read] });
  await assert.rejects(quiet.next(completionEvent, 100), /frame timeout/);
});

test('同钥重配先换通知与活动代，配对重试不二次作废，重启保持新绑定', async t => {
  const w = await wire(t, { configured: true });
  const owner = await w.owner(), peer = await w.owner();
  const gen = await paired(w, owner);
  await paired(w, peer);
  const oldPut = put(await binding(w, owner, gen), 'old-owner');
  const old = await binding(w, owner, gen, oldPut);
  const other = await binding(w, peer, gen, put(await binding(w, peer, gen), 'peer'));
  const { pairing_id: oldActivity } = await probe(w, owner, gen);
  await renew(w, owner, gen, oldActivity);
  const originalAcl = w.f.state().aclRevision;
  const repair = await attempt(w, owner);
  const ok = await repair.send();
  assert.equal(ok.type, 'pair_ok');
  assert.equal(w.f.state().aclRevision, originalAcl);
  assert.equal(notificationsFor(w.store).activity.active(), false);
  assert.deepEqual(await renew(w, owner, gen, oldActivity), { error: 'stale' });
  const blank = await binding(w, owner, gen);
  assert.notEqual(blank.pairing_id, old.pairing_id);
  assert.equal(blank.binding_id, undefined);
  assert.equal(blank.public_key, old.public_key);
  assert.deepEqual(await binding(w, owner, gen, oldPut), { error: 'stale' });
  const replacement = await binding(w, owner, gen, put(blank, 'new-owner'));
  assert.deepEqual(await repair.send(), ok);
  assert.deepEqual(await binding(w, owner, gen), replacement);
  assert.deepEqual(await binding(w, peer, gen), other);
  const { pairing_id: newActivity } = await probe(w, owner, gen);
  await renew(w, owner, gen, newActivity);
  assert.equal(notificationsFor(w.store).activity.active(), true);
  w.stop();
  await w.start();
  const online = await subscribe(owner, w.f.device);
  assert.equal(online.online, true);
  const next = online.control_runtime_id;
  assert.notEqual(next, gen);
  const obsolete = envelope(w, gen, 'page_activity', { sequence: 3, active: true, idle_ms: 0, pairing_id: newActivity });
  assert.equal(await owner.route(obsolete.packet), 'stale');
  assert.deepEqual(await renew(w, owner, next, newActivity), { error: 'stale' });
  assert.deepEqual(await binding(w, owner, next), replacement);
  assert.deepEqual(await binding(w, peer, next), other);
});

function failTableRename(t, table, allowIsolation) {
  const rename = fs.renameSync;
  let writes = 0, isolates = 0;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === table) { writes++; throw Object.assign(new Error('fixture write denied'), { code: 'EACCES' }); }
    if (from === table) {
      isolates++;
      if (!allowIsolation) throw Object.assign(new Error('fixture isolation denied'), { code: 'EACCES' });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  return { counts: () => ({ writes, isolates }), restore() { mock.mock.restore(); syncBuiltinESMExports(); } };
}

for (const allowIsolation of [true, false]) {
  test(`重配写失败时${allowIsolation ? '可持久隔离则确认成功，重启不恢复旧绑定' : '隔离也失败则返回专用错误，保留原授权并允许重试'}`, async t => {
    const w = await wire(t, { configured: true });
    const owner = await w.owner();
    const gen = await paired(w, owner);
    const old = await binding(w, owner, gen, put(await binding(w, owner, gen), 'must-not-resurrect'));
    const aclBytes = fs.readFileSync(join(w.f.root, 'state.json'));
    const original = fs.readFileSync(w.table);
    const repair = await attempt(w, owner);
    const blocker = failTableRename(t, w.table, allowIsolation);
    try {
      const reply = await repair.send();
      assert.equal(reply.type, allowIsolation ? 'pair_ok' : 'pair_error');
      if (!allowIsolation) {
        assert.equal(reply.code, 'notification_storage');
        assert.deepEqual(await repair.send(), reply);
        assert.deepEqual(fs.readFileSync(w.table), original);
        assert.deepEqual(await ask(w, owner, gen, 'completion_list'), { revision: 0, items: [] });
      } else {
        assert.equal(fs.existsSync(w.table), false);
      }
      const attempts = allowIsolation ? 1 : 2;
      assert.deepEqual(blocker.counts(), { writes: attempts, isolates: attempts });
      assert.deepEqual(fs.readFileSync(join(w.f.root, 'state.json')), aclBytes);
    } finally { blocker.restore(); }
    if (!allowIsolation) assert.equal((await repair.send()).type, 'pair_ok');
    w.stop();
    await w.start();
    const online = await subscribe(owner, w.f.device);
    const saved = await binding(w, owner, online.control_runtime_id);
    assert.equal(saved.binding_id, undefined);
    assert.notEqual(saved.pairing_id, old.pairing_id);
  });
}

test('没有旧订阅时，通知表不可写不阻断 ACL 配对或同钥重配', async t => {
  const w = await wire(t, { configured: true });
  const owner = await w.owner();
  const initial = await attempt(w, owner);
  const blocker = failTableRename(t, w.table, false);
  try {
    assert.equal((await initial.send()).type, 'pair_ok');
    assert.deepEqual(await binding(w, owner, initial.generation), { error: 'notification_storage' });
  } finally { blocker.restore(); }
  w.stop();
  await w.start();
  const { control_runtime_id: gen } = await subscribe(owner, w.f.device);
  assert.equal((await binding(w, owner, gen)).binding_id, undefined);
  const repair = await attempt(w, owner);
  const rewrite = failTableRename(t, w.table, false);
  try {
    assert.equal((await repair.send()).type, 'pair_ok');
    assert.deepEqual(rewrite.counts(), { writes: 1, isolates: 0 });
    assert.equal(w.f.state().aclRevision, 1);
  } finally { rewrite.restore(); }
});

for (const broken of [false, true]) {
  test(`停服 CLI 撤权持久生效${broken ? '，即使通知原件损坏也不影响主 ACL 与共享蓝点' : '，其余 Owner 绑定代与共享蓝点保持不变'}`, async t => {
    const w = await wire(t, { configured: true });
    const removed = await w.owner(), peer = await w.owner();
    const gen = await paired(w, removed);
    await paired(w, peer);
    await binding(w, removed, gen, put(await binding(w, removed, gen), 'revoked'));
    const survivor = await binding(w, peer, gen, put(await binding(w, peer, gen), 'survivor'));
    const id = w.complete();
    w.stop();
    assert.equal((await w.f.cli('status')).host_running, false);
    const damaged = Buffer.from('fixture broken notification table');
    if (broken) fs.writeFileSync(w.table, damaged);
    const shortId = createHash('sha256').update(removed.who.id).digest('hex').slice(0, 12);
    const revision = w.f.state().aclRevision;
    assert.deepEqual(await w.f.cli('revoke', shortId), { acl_revision: revision + 1 });
    assert.deepEqual(w.f.state().owners.map(owner => owner.publicKey), [peer.who.id]);
    if (broken) assert.deepEqual(fs.readFileSync(w.table), damaged);
    await w.start();
    const { control_runtime_id: next } = await subscribe(peer, w.f.device);
    assert.equal(await removed.route(envelope(w, next, 'completion_list').packet), 'denied');
    assert.deepEqual(await binding(w, peer, next), broken ? { error: 'notification_storage' } : survivor);
    const page = await ask(w, peer, next, 'completion_list');
    assert.equal(page.items.length, 1);
    assert.partialDeepStrictEqual(page.items[0], { result_id: id, unread: true });
    assert.equal((await probe(w, peer, next)).revision, page.revision);
    if (!broken) assert.deepEqual(notificationsFor(w.store).bindings.destinations().map(dest => dest.owner), [peer.who.id]);
  });
}
