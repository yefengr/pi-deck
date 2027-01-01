import assert from 'node:assert/strict';
import { randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import WebSocket from 'ws';
import { decodeFileRoute, decodeOuter, encodeFileRoute, encodeOuter, FILE_BLOCK_BYTES, PROTOCOL_VERSION } from '@pi-air/protocol/outer';
import { startRelay } from '../dist/server.js';
import { controlRoute, controlTarget, endpoint, hostMetadata, identity, sessionTarget, withLimit } from './client.mjs';

const binary = ({ route }) => route !== undefined;

class FileClient {
  frames = [];
  events = new EventTarget();

  constructor(port, role, who) {
    this.role = role;
    this.who = who;
    this.ws = new WebSocket(`ws://127.0.0.1:${port}`, { handshakeTimeout: 3000, perMessageDeflate: false });
    this.closed = once(this.ws, 'close');
    this.ws.on('message', (raw, isBinary) => {
      const direction = role === 'host' ? 'relayToHost' : 'relayToOwner';
      this.frames.push(isBinary ? decodeFileRoute(direction, raw) : decodeOuter(direction, raw.toString()));
      this.events.dispatchEvent(new Event('frame'));
    });
  }

  async next(match) {
    const predicate = typeof match === 'string' ? (frame) => frame.type === match : match;
    const deadline = AbortSignal.timeout(3000);
    for (;;) {
      const index = this.frames.findIndex(predicate);
      if (index >= 0) return this.frames.splice(index, 1)[0];
      await once(this.events, 'frame', { signal: deadline });
    }
  }

  send(frame) { this.ws.send(encodeOuter(this.role === 'host' ? 'hostToRelay' : 'ownerToRelay', frame)); }
  close() { this.ws.terminate(); return this.closed; }
  credit({ delivery_id }) { this.send({ type: 'route_credit', delivery_id }); }

  async authenticate() {
    this.send({ type: 'hello', protocol_version: PROTOCOL_VERSION, role: this.role, pubkey: this.who.id });
    const { nonce } = await this.next('challenge');
    this.send({ type: 'auth', sig: sign(null, Buffer.from(nonce, 'base64'), this.who.privateKey).toString('base64') });
    if (this.role === 'owner') await this.next('relay_info');
  }

  async snapshot(owners, endpoints = [], revision = 1) {
    this.generation = randomUUID();
    this.send({ type: 'device_snapshot', control_runtime_id: this.generation, acl_revision: revision,
      authorized_owner_ids: owners.map(({ who }) => who.id), endpoints, ...hostMetadata });
    assert.equal((await this.next('device_snapshot_ack')).accepted, true);
  }

  async acl(revision, ...owners) {
    this.send({ type: 'acl_update', control_runtime_id: this.generation, acl_revision: revision,
      authorized_owner_ids: owners.map(({ who }) => who.id) });
    assert.equal((await this.next('acl_ack')).applied, true);
  }

  async route(fields, bytes) {
    const route_id = randomUUID();
    const route = { type: 'route', route_id, ...fields };
    if (bytes === undefined) this.send(route);
    else this.ws.send(encodeFileRoute(this.role === 'host' ? 'hostToRelay' : 'ownerToRelay', { route, header: opaqueHeader, bytes }));
    return (await this.next((frame) => frame.type === 'route_ack' && frame.route_id === route_id)).outcome;
  }
}

async function fixture(t, options = {}) {
  const relay = await startRelay({ host: '127.0.0.1', port: 0, ...options });
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    await relay.close();
  });
  return async (role, who = identity(), auth = true) => {
    const client = new FileClient(relay.port, role, who);
    clients.push(client);
    await once(client.ws, 'open');
    if (auth) await client.authenticate();
    return client;
  };
}

// 故意不是业务 JSON，证明 Relay 只核路由及尺寸，业务头始终由端点核验。
const opaqueHeader = Buffer.from([0xff, 0xc0, 0xaf, 0]);
const noBlock = Buffer.alloc(0);
const read = (host) => ({ op: 'read', device_id: host.who.id, purpose: 'control', target: controlTarget(host.generation), traffic_class: 'bulk' });
const upload = (host, ep) => ({ op: 'upload', device_id: host.who.id, purpose: 'session', target: sessionTarget(ep), traffic_class: 'bulk' });
const reply = (host, owner, return_id, op = 'data') => ({ ...read(host), op, return_id, target_owner_id: owner.who.id });
const textControl = (host, ct) => controlRoute(host.who.id, host.generation, ct);

async function throughRead(owner, host) {
  assert.equal(await owner.route(read(host), noBlock), 'accepted');
  const frame = await host.next(binary);
  assert.equal(frame.route.source_owner_id, owner.who.id);
  assert.deepEqual(frame.header, opaqueHeader);
  assert.equal(frame.bytes.byteLength, 0);
  host.credit(frame.route);
  return frame.route.return_id;
}

function forbiddenInjection(packet) {
  const routeBytes = packet.readUInt16BE(5);
  const route = JSON.parse(packet.subarray(9, 9 + routeBytes).toString());
  const rewritten = Buffer.from(JSON.stringify({ ...route, return_id: randomUUID() }));
  const prefix = Buffer.from(packet.subarray(0, 9));
  prefix.writeUInt16BE(rewritten.length, 5);
  return Buffer.concat([prefix, rewritten, packet.subarray(9 + routeBytes)]);
}

test('binary 必须在认证且注册后；严格验路由方向和长度，文本仍可用', async (t) => {
  const logs = [];
  const connect = await fixture(t, { logger: (event) => logs.push(event) });
  const guest = await connect('owner', identity(), false);
  guest.ws.send(Buffer.from('not hello'));
  assert.equal((await withLimit(guest.closed))[0], 1008);
  const registering = await connect('host');
  registering.ws.send(Buffer.from('not snapshot'));
  assert.equal((await withLimit(registering.closed))[0], 1008);

  const owner = await connect('owner');
  const host = await connect('host');
  const ep = endpoint();
  await host.snapshot([owner], [ep]);
  const route = { type: 'route', route_id: randomUUID(), ...read(host) };
  const packet = Buffer.from(encodeFileRoute('ownerToRelay', { route, header: opaqueHeader, bytes: noBlock }));
  const wrongDirection = encodeFileRoute('hostToRelay', {
    route: { type: 'route', route_id: randomUUID(), ...reply(host, owner, randomUUID()) }, header: opaqueHeader, bytes: Buffer.of(1),
  });
  const sizeOverflow = Buffer.from(packet);
  sizeOverflow.writeUInt16BE(0xffff, 7);
  for (const invalid of [wrongDirection, forbiddenInjection(packet), sizeOverflow, packet.subarray(0, -1), Buffer.concat([packet, Buffer.of(0)])]) {
    owner.ws.send(invalid);
  }
  host.ws.send(packet);
  await host.acl(1, owner);
  assert.equal(await owner.route(textControl(host, 'text remains text')), 'accepted');
  const text = await host.next('route');
  assert.equal(text.ct, 'text remains text');
  host.credit(text);
  assert.equal(logs.filter(({ event }) => event === 'frame_dropped').length, 6);
  assert.ok(!owner.frames.some(({ type }) => type === 'route_ack'));
  assert.ok(!host.frames.some(binary));

  const block = Buffer.from([0, 0xff, 0xc0, 1, 2]);
  assert.equal(await owner.route(upload(host, { ...ep, runtime_instance_id: randomUUID() }), block), 'stale');
  assert.equal(await owner.route(upload(host, ep), block), 'accepted');
  const forwarded = await host.next(binary);
  assert.equal(forwarded.route.op, 'upload');
  assert.equal(forwarded.route.source_owner_id, owner.who.id);
  assert.ok(!Object.hasOwn(forwarded.route, 'return_id'));
  assert.deepEqual(forwarded.header, opaqueHeader);
  assert.deepEqual(forwarded.bytes, block);
  host.credit(forwarded.route);
});

test('回程仅交给发起 socket，绑定设备、ACL 和控制代；撤权重配不复用', async (t) => {
  const events = new EventTarget();
  const connect = await fixture(t, { logger: ({ event }) => events.dispatchEvent(new Event(event)) });
  const first = await connect('owner');
  const clone = await connect('owner', first.who);
  const second = await connect('owner');
  const host = await connect('host');
  const otherHost = await connect('host');
  await host.snapshot([first, second]); // 下载不要求设备有 endpoint
  await otherHost.snapshot([first]);
  const firstId = await throughRead(first, host);
  const cloneId = await throughRead(clone, host);
  const secondId = await throughRead(second, host);
  assert.notEqual(firstId, cloneId);

  const block = Buffer.from('reply only to first');
  assert.equal(await host.route(reply(host, second, firstId), block), 'denied');
  assert.equal(await otherHost.route(reply(otherHost, first, firstId), block), 'closed');
  assert.equal(await host.route({ ...reply(host, first, firstId), target: controlTarget(randomUUID()) }, block), 'stale');
  assert.equal(await host.route(reply(host, first, firstId), block), 'accepted');
  const returned = await first.next(binary);
  assert.equal(returned.route.target_owner_id, first.who.id);
  assert.ok(!Object.hasOwn(returned.route, 'return_id'));
  assert.deepEqual(returned.header, opaqueHeader);
  assert.deepEqual(returned.bytes, block);
  first.credit(returned.route);
  assert.equal(await host.route(reply(host, clone, cloneId, 'read_error'), noBlock), 'accepted');
  const error = await clone.next(binary);
  assert.equal(error.route.op, 'read_error');
  assert.equal(error.bytes.byteLength, 0);
  clone.credit(error.route);

  await host.acl(2, first);
  assert.equal(await host.route(reply(host, second, secondId), block), 'denied');
  assert.equal(await throughRead(first, host), firstId);
  await host.acl(3, first, second);
  assert.equal(await host.route(reply(host, second, secondId), block), 'closed');
  assert.notEqual(await throughRead(second, host), secondId);
  assert.equal(await throughRead(first, host), firstId);

  const detached = once(events, 'connection_closed', { signal: AbortSignal.timeout(3000) });
  await clone.close();
  await detached;
  const fresh = await connect('owner', first.who);
  const freshId = await throughRead(fresh, host);
  assert.notEqual(freshId, cloneId);
  assert.equal(await host.route(reply(host, fresh, cloneId), block), 'closed');
  assert.equal(await host.route(reply(host, first, firstId, 'read_error'), noBlock), 'accepted');
  const barrier = await first.next(binary);
  assert.equal(barrier.route.op, 'read_error');
  first.credit(barrier.route);

  const replacement = await connect('host', host.who);
  await replacement.snapshot([first, second], [], 3);
  await withLimit(host.closed);
  assert.equal(await first.route(read(host), noBlock), 'stale');
  assert.equal(await replacement.route(reply(replacement, first, firstId), block), 'closed');
  assert.notEqual(await throughRead(first, replacement), firstId);
});

test('下载固定桶按完整帧限流：慢标签 busy 不断线，其余连接和控制帧照常', async (t) => {
  const connect = await fixture(t);
  const slow = await connect('owner');
  const good = await connect('owner', slow.who);
  const host = await connect('host');
  await host.snapshot([slow]);
  const slowId = await throughRead(slow, host);
  const goodId = await throughRead(good, host);
  const block = Buffer.alloc(FILE_BLOCK_BYTES, 0x76);
  const toSlow = reply(host, slow, slowId);
  slow.ws.pause();
  try {
    // 原桶 4 MiB；16 个仅正文恰好 4 MiB，加上真实路由及头则第 16 个超限。
    for (let i = 0; i < 15; i += 1) assert.equal(await host.route(toSlow, block), 'accepted');
    assert.equal(await host.route(toSlow, block), 'busy');
    assert.equal(await host.route(reply(host, good, goodId), block), 'accepted');
    const delivered = await good.next(binary);
    assert.deepEqual(delivered.bytes, block);
    good.credit(delivered.route);
    assert.equal(await good.route(textControl(host, 'stop'), undefined), 'accepted');
    const stop = await host.next('route');
    assert.equal(stop.ct, 'stop');
    host.credit(stop);
  } finally {
    slow.ws.resume();
  }
  const pending = [];
  for (let i = 0; i < 15; i += 1) pending.push((await slow.next(binary)).route.delivery_id);
  assert.equal(new Set(pending).size, pending.length);
  slow.credit({ delivery_id: pending[0] });
  slow.credit({ delivery_id: pending[0] });
  assert.equal(await slow.route(textControl(host, 'credit barrier')), 'accepted');
  const barrier = await host.next('route');
  host.credit(barrier);
  assert.equal(await host.route(toSlow, block), 'accepted');
  assert.equal(await host.route(toSlow, block), 'busy');
  const resumed = await slow.next(binary);
  assert.deepEqual(resumed.bytes, block);
});

test('binary credit 超时只清慢标签；同 Owner 新连接可重新申请回程', async (t) => {
  const connect = await fixture(t, { limits: { creditTimeoutMs: 300 } });
  const slow = await connect('owner');
  const good = await connect('owner', slow.who);
  const host = await connect('host');
  await host.snapshot([slow]);
  const stalledId = await throughRead(slow, host);
  const healthyId = await throughRead(good, host);
  const bytes = Buffer.from('slow');
  assert.equal(await host.route(reply(host, slow, stalledId), bytes), 'accepted');
  const stalled = await slow.next(binary);
  good.credit(stalled.route); // 另一标签归还不生效
  await withLimit(slow.closed, 3000);

  const resumed = await connect('owner', slow.who);
  const resumedId = await throughRead(resumed, host);
  assert.notEqual(resumedId, stalledId);
  assert.equal(await host.route(reply(host, resumed, stalledId), bytes), 'closed');
  for (const [client, returnId] of [[good, healthyId], [resumed, resumedId]]) {
    assert.equal(await host.route(reply(host, client, returnId), bytes), 'accepted');
    const frame = await client.next(binary);
    assert.deepEqual(frame.bytes, bytes);
    client.credit(frame.route);
  }
});
