import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { decodePairOk, encodePairRequest } from '@pi-deck/protocol/control';
import { controlRoute } from '../../relay/test/client.mjs';
import { Client, eventually, fixture, pair, subscribe } from './fixture.mjs';

async function gateAcknowledgements(t, port) {
  const tunnel = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
  const sockets = new Set();
  const pending = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await new Promise((done) => tunnel.close(done));
  });
  tunnel.on('connection', (host) => {
    const relay = new WebSocket(`ws://127.0.0.1:${port}`);
    sockets.add(host); sockets.add(relay);
    const forward = [];
    relay.on('open', () => { for (const text of forward.splice(0)) relay.send(text); });
    host.on('message', (text) => {
      if (relay.readyState === WebSocket.OPEN) relay.send(text.toString());
      else forward.push(text.toString());
    });
    relay.on('message', (data) => {
      const text = data.toString();
      const value = JSON.parse(text);
      if (value.type === 'acl_ack') pending.push({ host, value });
      else host.send(text);
    });
    host.on('error', () => relay.terminate());
    relay.on('error', () => host.terminate());
    host.on('close', () => { sockets.delete(host); relay.terminate(); });
    relay.on('close', () => { sockets.delete(relay); host.terminate(); });
  });
  await once(tunnel, 'listening');
  return { port: tunnel.address().port, pending };
}

test('真实 Host 只在持久 ACL 确认且连接、代次、revision 均匹配后返回设备配对结果', async (t) => {
  const f = await fixture(t, { hostname: `  de/ck\\\u0000\u007f\u0085-${'界'.repeat(40)}  ` });
  const expectedHostname = `deck-${'界'.repeat(30)}`;
  const tunnel = await gateAcknowledgements(t, f.server.port);
  await f.host(tunnel.port);
  await eventually(async () => (await f.cli('status')).relay_online);
  const c = await Client.connect(f.server.port, 'owner');
  assert.equal((await subscribe(c, f.device)).online, false);
  const { code } = await f.cli('pair', '--ttl', '4');
  const resolveId = randomUUID();
  c.send({ type: 'resolve_pairing_code', request_id: resolveId, code });
  const target = await c.next('pairing_target');
  assert.equal(target.device_id, f.device);
  const header = controlRoute(f.device, target.control_runtime_id, 'empty');
  const packet = { ...header, purpose: 'pairing', pair_attempt_id: target.pair_attempt_id,
    ct: encodePairRequest({ type: 'pair_request', control_version: 1, request_id: resolveId, code }) };
  const result = (frame) => frame.type === 'route' && frame.purpose === 'pairing';
  assert.equal(await c.route(packet), 'accepted');
  const { host, value } = await eventually(() => tunnel.pending[0]);
  assert.equal(value.applied, true);
  assert.equal(f.state().aclRevision, 1);
  for (const invalid of [
    { ...value, control_runtime_id: randomUUID() },
    { ...value, acl_revision: 3 },
    { ...value, protocol_version: 2 },
    { ...value, applied: false, acl_revision: 0 },
  ]) host.send(JSON.stringify(invalid));
  await assert.rejects(c.next(result, 200), /frame timeout/);
  host.send(JSON.stringify(value));
  const reply = decodePairOk((await c.next(result)).ct);
  assert.deepEqual(reply, { type: 'pair_ok', control_version: 1, in_reply_to: resolveId, device_id: f.device, hostname: expectedHostname });
  assert.equal(await c.route(packet), 'accepted');
  assert.deepEqual(decodePairOk((await c.next(result)).ct), reply);
  assert.equal(f.state().aclRevision, 1);

  const { code: shortCode, expires_at } = await f.cli('pair', '--ttl', '1');
  const shortId = randomUUID();
  c.send({ type: 'resolve_pairing_code', request_id: shortId, code: shortCode });
  const short = await c.next('pairing_target');
  assert.ok(short.pair_attempt_id);
  const shortPacket = { ...packet, pair_attempt_id: short.pair_attempt_id,
    ct: encodePairRequest({ type: 'pair_request', control_version: 1, request_id: shortId, code: shortCode }) };
  assert.equal(await c.route(shortPacket), 'accepted');
  assert.equal(decodePairOk((await c.next(result)).ct).in_reply_to, shortId);
  await eventually(() => Date.now() >= expires_at);
  assert.equal(await c.route(shortPacket), 'denied');
  assert.equal(f.state().aclRevision, 1);
});

test('主机名清洗后为空时，配对正常完成且省略 hostname', async (t) => {
  const f = await fixture(t, { hostname: ' /\\\u0000\u009f ' });
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  assert.equal((await pair(f, owner)).hostname, undefined);
});
