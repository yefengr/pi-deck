import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import WebSocket from 'ws';
import { PROTOCOL_VERSION } from '@pi-air/protocol/outer';
import { startRelay } from '../dist/server.js';
import { Client, identity, withLimit } from './client.mjs';

test('认证入口拒绝 Outer 3、重复键、指数表示和可能舍入为 Outer 4 的数字', async (t) => {
  const relay = await startRelay({ port: 0 });
  t.after(() => relay.close());
  const { id } = identity();
  const v = PROTOCOL_VERSION;
  for (const encoded of ['3', `${v}.0`, `${v}e0`, `${v}.00000000000000001`, `${v},"protocol_version":${v}`]) {
    const ws = new WebSocket(`ws://127.0.0.1:${relay.port}`);
    ws.on('error', () => undefined);
    const closed = once(ws, 'close');
    ws.on('message', () => assert.fail('invalid hello reached auth'));
    await once(ws, 'open');
    ws.send(`{"type":"hello","role":"owner","pubkey":"${id}","protocol_version":${encoded}}`);
    assert.equal((await withLimit(closed))[0], 1008);
  }
  const host = await Client.connect(relay.port, 'host');
  const ack = await host.snapshot([], [], Number.MAX_SAFE_INTEGER);
  assert.equal(ack.acl_revision, Number.MAX_SAFE_INTEGER);
  const g = ack.control_runtime_id;
  for (const revision of ['9007199254740992', '-0', '9007199254740990.9']) {
    host.ws.send(`{"type":"acl_update","control_runtime_id":"${g}","acl_revision":${revision},"authorized_owner_ids":[]}`);
    host.send({ type: 'acl_update', control_runtime_id: g, acl_revision: Number.MAX_SAFE_INTEGER, authorized_owner_ids: [] });
    assert.deepEqual(await host.next('acl_ack'), { type: 'acl_ack', control_runtime_id: g, acl_revision: Number.MAX_SAFE_INTEGER, applied: true });
  }
});
