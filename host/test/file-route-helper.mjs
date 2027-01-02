import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { CONTROL_VERSION } from '@pi-air/protocol/control';
import { decodeFileFrame, decodeFileRoute, encodeFileFrame } from '@pi-air/protocol/outer';
import { Client as RelayClient } from '../../relay/test/client.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// 复用 Relay 夹具的握手、文本帧和等待队列；文件帧只能走 WS binary 分支。
export const Client = {
  async connect(port, role, who, credit = () => true) {
    const client = await RelayClient.connect(port, role, who, credit);
    if (role !== 'owner') return client;
    const [onText, ...others] = client.ws.listeners('message');
    assert.ok(onText && others.length === 0, 'expected a single Relay fixture receiver');
    client.ws.off('message', onText);
    client.ws.on('message', (raw, isBinary) => {
      if (!isBinary) return onText(raw);
      const { route } = decodeFileRoute('relayToOwner', raw);
      try {
        const packet = { type: 'file_route', ...decodeFileFrame('relayToOwner', raw) };
        for (const request of client.waiters) {
          if (request.match(packet)) return request.finish(null, packet);
        }
        client.frames.push(packet);
      } finally {
        if (credit(route)) client.credit(route);
      }
    });
    return client;
  },
};

export async function readFileRange(client, f, generation, slot, { transfer_id, offset = 0, length }, { channel = 'healthy', corruptLength = false } = {}) {
  const id = randomUUID();
  const route_id = randomUUID();
  const target = { kind: 'control', control_runtime_id: generation };
  const scope = { slot_id: slot.slot_id, session_id: slot.session_id, transfer_id, offset };
  const encoded = Buffer.from(encodeFileFrame('ownerToRelay', {
    route: { type: 'route', op: 'read', purpose: 'control', device_id: f.device, route_id, target, traffic_class: 'bulk' },
    header: { type: 'read', protocol_version: CONTROL_VERSION, id, channel_id: channel, ...scope, length },
    bytes: new Uint8Array(),
  }));
  if (corruptLength) {
    const key = encoded.indexOf('"length":');
    assert.ok(key > 0);
    encoded[key + 1] = 'x'.charCodeAt(0);
  }
  client.ws.send(encoded);
  const ack = await client.next(frame => frame.type === 'route_ack' && frame.route_id === route_id);
  assert.equal(ack.outcome, 'accepted');
  const { route, header, bytes } = await client.next(frame => frame.type === 'file_route' && frame.header.in_reply_to === id);
  assert.partialDeepStrictEqual(route, { target, device_id: f.device, target_owner_id: client.who.id });
  assert.equal(route.op, header.type);
  assert.partialDeepStrictEqual(header, { ...scope, in_reply_to: id, target_channel_id: channel });
  if (header.type === 'data') {
    assert.equal(header.length, length);
    assert.equal(header.sha256, sha(bytes));
  } else {
    assert.equal(header.type, 'read_error');
    assert.equal(bytes.byteLength, 0);
  }
  return { header, bytes };
}
