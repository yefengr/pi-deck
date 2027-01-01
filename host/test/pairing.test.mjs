import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { CONTROL_VERSION, decodePairOk, encodePairRequest } from '@pi-air/protocol/control';
import { controlRoute } from '../../relay/test/client.mjs';
import { Client, eventually, fixture, pair, subscribe } from './fixture.mjs';
import { hostRelayTunnel } from './relay-ack-gate.mjs';

test('真实 Host 只在持久 ACL 确认且连接、代次、revision 均匹配后返回设备配对结果', async (t) => {
  const f = await fixture(t, { hostname: `  a/ir\\\u0000\u007f\u0085-${'界'.repeat(40)}  ` });
  const expectedHostname = `air-${'界'.repeat(30)}`;
  const pending = [];
  const tunnelPort = await hostRelayTunnel(t, f.server.port, (host, value) => {
    if (value.type !== 'acl_ack') return false;
    pending.push({ host, value });
    return true;
  });
  await f.host(tunnelPort);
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
    ct: encodePairRequest({ type: 'pair_request', control_version: CONTROL_VERSION, request_id: resolveId, code }) };
  const result = (frame) => frame.type === 'route' && frame.purpose === 'pairing';
  assert.equal(await c.route(packet), 'accepted');
  const { host, value } = await eventually(() => pending[0]);
  assert.equal(value.applied, true);
  assert.equal(f.state().aclRevision, 1);
  for (const invalid of [
    { ...value, control_runtime_id: randomUUID() },
    { ...value, acl_revision: 3 },
    { ...value, protocol_version: 3 },
    { ...value, applied: false, acl_revision: 0 },
  ]) host.send(JSON.stringify(invalid));
  await assert.rejects(c.next(result, 200), /frame timeout/);
  host.send(JSON.stringify(value));
  const reply = decodePairOk((await c.next(result)).ct);
  assert.deepEqual(reply, { type: 'pair_ok', control_version: CONTROL_VERSION, in_reply_to: resolveId, device_id: f.device, hostname: expectedHostname });
  assert.equal(await c.route(packet), 'accepted');
  assert.deepEqual(decodePairOk((await c.next(result)).ct), reply);
  assert.equal(f.state().aclRevision, 1);

  const { code: shortCode, expires_at } = await f.cli('pair', '--ttl', '1');
  const shortId = randomUUID();
  c.send({ type: 'resolve_pairing_code', request_id: shortId, code: shortCode });
  const short = await c.next('pairing_target');
  assert.ok(short.pair_attempt_id);
  const shortPacket = { ...packet, pair_attempt_id: short.pair_attempt_id,
    ct: encodePairRequest({ type: 'pair_request', control_version: CONTROL_VERSION, request_id: shortId, code: shortCode }) };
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
