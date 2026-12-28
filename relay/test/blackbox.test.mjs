import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { encodeOuter, LIMITS } from '@pi-air/protocol/outer';
import { startRelay } from '../dist/server.js';
import { bulkRoute, Client, controlRoute, endpoint, hostMetadata, identity, withLimit } from './client.mjs';

const testRelay = async (t, limits) => {
  const relay = await startRelay({ host: '127.0.0.1', port: 0, limits });
  t.after(() => relay.close());
  return relay.port;
};

const subscribe = (owner, id) => owner.send({ type: 'subscribe_devices', device_ids: [id] });
const acl = async (host, generation, revision, ids) => {
  host.send({ type: 'acl_update', control_runtime_id: generation, acl_revision: revision, authorized_owner_ids: ids });
  return host.next('acl_ack');
};

test('设备发现、完整快照接管、ACL 单调确认、撤销和真离线同形', async (t) => {
  const port = await testRelay(t);
  const device = identity();
  const owner = await Client.connect(port, 'owner');
  const other = await Client.connect(port, 'owner');
  subscribe(owner, device.id);
  subscribe(other, device.id);
  const unavailable = { type: 'device_state', device_id: device.id, online: false };
  assert.deepEqual(await owner.next('device_state'), unavailable);
  assert.deepEqual(await other.next('device_state'), unavailable);
  const a = await Client.connect(port, 'host', device);
  const { control_runtime_id: ga } = await a.snapshot([owner.who.id], [], 1);
  const online = { ...unavailable, online: true, control_runtime_id: ga, ...hostMetadata, endpoints: [] };
  assert.deepEqual(await owner.next('device_state'), online);
  subscribe(owner, device.id);
  subscribe(other, device.id);
  assert.deepEqual(await owner.next('device_state'), online);
  assert.deepEqual(await other.next('device_state'), unavailable);
  assert.equal(owner.relayInfo.relay_build, 0);
  assert.equal(await owner.route(controlRoute(device.id, ga, 'opaque-control')), 'accepted');
  const delivered = await a.next('route');
  assert.equal(delivered.source_owner_id, owner.who.id);
  assert.equal(delivered.ct, 'opaque-control');
  assert.equal(await other.route(controlRoute(device.id, ga, 'opaque-control')), 'denied');
  const b = await Client.connect(port, 'host', device);
  const gb = randomUUID();
  const ep = endpoint();
  const nextMetadata = { control_version: 5, session_version: 8, host_build: 123 };
  b.ws.send(JSON.stringify({ type: 'device_snapshot', control_runtime_id: gb, acl_revision: 2,
    authorized_owner_ids: [owner.who.id], ...nextMetadata, endpoints: [ep, ep] }));
  assert.equal(await owner.route(controlRoute(device.id, ga, 'old-remains')), 'accepted');
  assert.equal((await a.next('route')).ct, 'old-remains');
  assert.equal((await b.snapshot([], [], 0, gb)).accepted, false);
  assert.equal((await b.snapshot([], [], 1, gb)).accepted, false);
  assert.equal((await b.snapshot([owner.who.id], [ep], 1, gb, nextMetadata)).accepted, true);
  await withLimit(a.closed);
  assert.deepEqual(await owner.next('device_state'), { ...online, control_runtime_id: gb, ...nextMetadata, endpoints: [ep] });
  assert.equal(await owner.route(controlRoute(device.id, ga, 'stale')), 'stale');
  const replacement = { ...ep, runtime_instance_id: randomUUID() };
  b.send({ type: 'endpoint_upsert', control_runtime_id: gb, endpoint: replacement });
  assert.deepEqual(await owner.next('endpoint_upserted'), {
    type: 'endpoint_upserted', device_id: device.id, control_runtime_id: gb, endpoint: replacement,
  });
  // 未授权端没有进入可见集合；再次订阅只收到离线形态。
  subscribe(other, device.id);
  assert.deepEqual(await other.next(() => true), unavailable);
  b.send({ type: 'endpoint_remove', control_runtime_id: ga, endpoint_id: ep.endpoint_id, runtime_instance_id: replacement.runtime_instance_id });
  b.send({ type: 'endpoint_remove', control_runtime_id: gb, endpoint_id: ep.endpoint_id, runtime_instance_id: ep.runtime_instance_id });
  assert.equal(await owner.route(bulkRoute(device.id, ep, 'old-worker')), 'stale');
  assert.equal(await owner.route(bulkRoute(device.id, replacement, 'new-worker')), 'accepted');
  b.send({ type: 'endpoint_remove', control_runtime_id: gb, endpoint_id: replacement.endpoint_id, runtime_instance_id: replacement.runtime_instance_id });
  assert.deepEqual(await owner.next('endpoint_removed'), { type: 'endpoint_removed', device_id: device.id,
    control_runtime_id: gb, endpoint_id: replacement.endpoint_id, runtime_instance_id: replacement.runtime_instance_id });
  assert.equal((await acl(b, ga, 9, [])).applied, false);
  assert.equal((await acl(b, gb, 1, [])).applied, false);
  assert.equal((await acl(b, gb, 1, [owner.who.id])).applied, true);
  assert.equal((await acl(b, gb, 2, [])).applied, true);
  const revoked = await owner.next('device_offline');
  assert.deepEqual(revoked, { type: 'device_offline', device_id: device.id, control_runtime_id: gb });
  subscribe(owner, device.id);
  assert.deepEqual(await owner.next('device_state'), unavailable);
  assert.equal(await owner.route(controlRoute(device.id, gb, 'revoked')), 'denied');
  assert.equal((await acl(b, gb, 3, [owner.who.id])).applied, true);
  await owner.next('device_state');
  await b.close();
  assert.deepEqual(await owner.next('device_offline'), revoked);
});

test('预约限于当前 Owner/Host 连接和代次；同 code/请求重放，过期和撤销立即失效', async (t) => {
  const port = await testRelay(t);
  const host = await Client.connect(port, 'host');
  const owner = await Client.connect(port, 'owner');
  const clone = await Client.connect(port, 'owner', owner.who);
  const ack = await host.snapshot();
  const g = ack.control_runtime_id;
  const code = '0ABC6789';
  const offer = async (ttl) => {
    host.send({ type: 'pairing_offer', control_runtime_id: g, code, expires_at: Date.now() + ttl });
    // 同连接后继 ACK 作为 offer 已处理的屏障。
    assert.equal((await acl(host, g, 0, [])).applied, true);
  };
  const resolve = async (client, request_id = 'pair-1', input = code) => {
    client.send({ type: 'resolve_pairing_code', request_id, code: input });
    return client.next('pairing_target');
  };
  const missing = { type: 'pairing_target', in_reply_to: 'pair-1', found: false };
  assert.deepEqual(await resolve(owner, 'pair-1', 'ZZZZZZZZ'), missing);
  await offer(1200);
  const target = await resolve(owner);
  assert.deepEqual(target, { type: 'pairing_target', in_reply_to: 'pair-1', device_id: host.who.id,
    control_runtime_id: g, pair_attempt_id: target.pair_attempt_id, control_version: 1, session_version: 2 });
  assert.deepEqual(await resolve(owner), target);
  assert.notEqual((await resolve(clone)).pair_attempt_id, target.pair_attempt_id);
  const pair = { ...controlRoute(host.who.id, g, 'relay-never-decodes'), purpose: 'pairing', pair_attempt_id: target.pair_attempt_id };
  assert.equal(await owner.route({ ...controlRoute(host.who.id, g, 'non-pair') }), 'denied');
  assert.equal(await clone.route(pair), 'denied');
  assert.equal(await owner.route(pair), 'accepted');
  assert.equal((await host.next('route')).source_owner_id, owner.who.id);
  assert.equal(await host.route({ ...pair, target_owner_id: owner.who.id }), 'accepted');
  assert.equal((await owner.next('route')).pair_attempt_id, target.pair_attempt_id);
  assert.ok(!clone.frames.some(({ type }) => type === 'route'));
  await new Promise((done) => setTimeout(done, 1250));
  assert.equal(await owner.route(pair), 'denied');
  assert.deepEqual(await resolve(owner), missing);
  await offer(60_000);
  const target2 = await resolve(owner);
  assert.equal((await acl(host, g, 1, [owner.who.id])).applied, true);
  assert.equal((await acl(host, g, 2, [])).applied, true);
  assert.equal(await owner.route({ ...pair, pair_attempt_id: target2.pair_attempt_id }), 'denied');
  assert.deepEqual(await resolve(owner), missing);

  host.send({ type: 'pairing_offer', control_runtime_id: g, code, expires_at: Date.now() + 60_000 });
  assert.equal((await acl(host, g, 2, [])).applied, true);
  assert.equal((await resolve(owner)).control_runtime_id, g);
  const replacement = await Client.connect(port, 'host', host.who);
  const nextControl = randomUUID();
  const { control_version, session_version } = { control_version: 7, session_version: 9 };
  assert.equal((await replacement.snapshot([], [], 2, nextControl, { control_version, session_version, host_build: 123 })).accepted, true);
  await withLimit(host.closed);
  assert.deepEqual(await resolve(owner), missing);
  replacement.send({ type: 'pairing_offer', control_runtime_id: nextControl, code, expires_at: Date.now() + 60_000 });
  assert.equal((await acl(replacement, nextControl, 2, [])).applied, true);
  const current = await resolve(owner);
  assert.deepEqual(current, { type: 'pairing_target', in_reply_to: 'pair-1', device_id: host.who.id,
    control_runtime_id: nextControl, pair_attempt_id: current.pair_attempt_id, control_version, session_version });
});

test('Host 增量令发现投影溢出时显式断链，Owner 离线且无增量', async (t) => {
  const events = [];
  const relay = await startRelay({ host: '127.0.0.1', port: 0, logger: (event) => events.push(event) });
  t.after(() => relay.close());
  const { port } = relay;
  const device = identity();
  const owner = await Client.connect(port, 'owner');
  subscribe(owner, device.id);
  await owner.next('device_state');
  const generation = randomUUID();
  // 展示名的引号均需转义；所有新增字段按最大安全整数计入实际字节。
  const max = Number.MAX_SAFE_INTEGER;
  const metadata = { control_version: max, session_version: max, host_build: max };
  const candidates = Array.from({ length: 4096 }, () => ({ ...endpoint(), metadata: { name: '"'.repeat(96), started_at: max, working: false } }));
  const snapshot = (endpoints) => ({
    type: 'device_snapshot', control_runtime_id: generation, acl_revision: 1, authorized_owner_ids: [owner.who.id], ...metadata, endpoints,
  });
  const projection = (endpoints) => ({
    type: 'device_state', device_id: device.id, online: true, control_runtime_id: generation, ...metadata, endpoints,
  });
  const wireBytes = (direction, frame) => {
    try {
      return Buffer.byteLength(encodeOuter(direction, frame), 'utf8');
    } catch (error) {
      if (error?.code === 'size') return Number.POSITIVE_INFINITY;
      throw error;
    }
  };
  const fits = (count) => {
    const endpoints = candidates.slice(0, count);
    return wireBytes('hostToRelay', snapshot(endpoints)) <= LIMITS.envelopeBytes
      && wireBytes('relayToOwner', projection(endpoints)) <= LIMITS.envelopeBytes;
  };
  let low = 0;
  let high = candidates.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid; else high = mid - 1;
  }
  const accepted = candidates.slice(0, low);
  const added = candidates[low];
  assert.ok(accepted.length > 100);
  assert.ok(wireBytes('relayToOwner', projection(accepted)) > LIMITS.envelopeBytes - 1024);
  assert.throws(() => encodeOuter('relayToOwner', projection([...accepted, added])), /exceeds/);
  const upsert = { type: 'endpoint_upsert', control_runtime_id: generation, endpoint: added };
  assert.ok(wireBytes('hostToRelay', upsert) <= LIMITS.envelopeBytes);

  const host = await Client.connect(port, 'host', device);
  host.send(snapshot(accepted));
  assert.equal((await host.next('device_snapshot_ack')).accepted, true);
  assert.deepEqual(await owner.next('device_state'), projection(accepted));

  host.send(upsert);
  await withLimit(host.closed);
  assert.deepEqual(events.filter((event) => event.outcome === 'discovery_limit'), [
    { event: 'frame_dropped', role: 'host', outcome: 'discovery_limit' },
  ]);
  assert.deepEqual(await owner.next('device_offline'), {
    type: 'device_offline', device_id: device.id, control_runtime_id: generation,
  });
  assert.ok(!owner.frames.some(({ type }) => type === 'endpoint_upserted'));
  assert.ok(!owner.frames.some((frame) => frame.type === 'device_state' && frame.device_id === device.id));

  const reconnect = await Client.connect(port, 'host', device);
  assert.equal((await reconnect.snapshot([owner.who.id], accepted.slice(0, 2), 2)).accepted, true);
  const back = await owner.next('device_state');
  assert.equal(back.online, true);
  assert.equal(back.endpoints.length, 2);
});

test('一个 bulk endpoint 耗尽上行窗口时控制、normal 和另一个 bulk 不受阻', async (t) => {
  const port = await testRelay(t);
  const host = await Client.connect(port, 'host', identity(), (frame) => frame.traffic_class !== 'bulk');
  const owner = await Client.connect(port, 'owner');
  const tabs = await Client.connect(port, 'owner', owner.who);
  const a = endpoint();
  const b = endpoint();
  const { control_runtime_id: g } = await host.snapshot([owner.who.id], [a, b], 1);
  const chunk = 'B'.repeat(1024 * 1024);
  for (let i = 0; i < 3; i++) assert.equal(await owner.route(bulkRoute(host.who.id, a, chunk)), 'accepted');
  const frames = await Promise.all([host.next('route'), host.next('route'), host.next('route')]);
  assert.equal(await owner.route(bulkRoute(host.who.id, a, chunk)), 'busy');
  tabs.credit(frames[0]); // 错连接归还不得增加 Host 额度。
  assert.equal(await owner.route(bulkRoute(host.who.id, a, chunk)), 'busy');
  assert.equal(await owner.route(bulkRoute(host.who.id, b, 'session-b')), 'accepted');
  assert.equal(await owner.route(controlRoute(host.who.id, g, 'control')), 'accepted');
  assert.equal(await owner.route({ ...bulkRoute(host.who.id, a, 'normal'), traffic_class: 'normal' }), 'accepted');
  for (const value of ['control', 'session-b', 'normal']) assert.equal((await host.next((f) => f.type === 'route' && f.ct === value)).ct, value);
  host.credit(frames[0]);
  host.credit(frames[0]);
  assert.equal(await owner.route(bulkRoute(host.who.id, a, chunk)), 'accepted');
  assert.equal(await owner.route(bulkRoute(host.who.id, a, chunk)), 'busy');
});
