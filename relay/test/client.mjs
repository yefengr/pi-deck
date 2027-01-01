import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import manifest from '../package.json' with { type: 'json' };
import WebSocket from 'ws';
import { decodeOuter, encodeOuter, PROTOCOL_VERSION } from '@pi-air/protocol/outer';

export const hostMetadata = { control_version: 1, session_version: 2, host_build: 0 };

export function identity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { privateKey, id: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64') };
}

export class Client {
  constructor(ws, role, who, credit) {
    this.ws = ws;
    this.role = role;
    this.who = who;
    this.frames = [];
    this.waiters = new Set();
    this.closed = new Promise((resolve) => ws.once('close', resolve));
    ws.on('error', () => undefined);
    ws.on('close', () => {
      for (const request of this.waiters) request.finish(new Error('connection closed'));
    });
    ws.on('message', (raw) => {
      const frame = decodeOuter(role === 'owner' ? 'relayToOwner' : 'relayToHost', raw.toString());
      if (frame.type === 'route' && credit(frame)) this.credit(frame);
      for (const request of this.waiters) {
        if (!request.match(frame)) continue;
        return request.finish(null, frame);
      }
      this.frames.push(frame);
    });
  }
  static async connect(port, role, who = identity(), credit = () => true) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { handshakeTimeout: 3000, perMessageDeflate: false });
    const self = new Client(ws, role, who, credit);
    await once(ws, 'open');
    self.send({ type: 'hello', protocol_version: PROTOCOL_VERSION, role, pubkey: who.id });
    const { nonce } = await self.next('challenge');
    self.send({ type: 'auth', sig: sign(null, Buffer.from(nonce, 'base64'), who.privateKey).toString('base64') });
    if (role === 'owner') {
      self.relayInfo = await self.next('relay_info');
      assert.equal(self.relayInfo.version, manifest.version);
    }
    return self;
  }
  next(expected, timeout = 5000) {
    const match = typeof expected === 'string' ? (frame) => frame.type === expected : expected;
    const index = this.frames.findIndex(match);
    if (index >= 0) return Promise.resolve(this.frames.splice(index, 1)[0]);
    if (this.ws.readyState === WebSocket.CLOSED) return Promise.reject(new Error('connection closed'));
    return new Promise((resolve, reject) => {
      const finish = (error, frame) => {
        clearTimeout(timer);
        this.waiters.delete(request);
        if (error) reject(error); else resolve(frame);
      };
      // 在登记等待时保留调用栈，否则超时只会指向定时器，无法定位具体的等待步骤。
      const timedOut = new Error('frame timeout');
      const timer = setTimeout(() => finish(timedOut), timeout);
      const request = { match, finish };
      this.waiters.add(request);
    });
  }
  send(frame) { this.ws.send(encodeOuter(this.role === 'owner' ? 'ownerToRelay' : 'hostToRelay', frame)); }
  credit(frame) { this.send({ type: 'route_credit', delivery_id: frame.delivery_id }); }
  async route(fields) {
    const route_id = randomUUID();
    this.send({ type: 'route', route_id, ...fields });
    return (await this.next((frame) => frame.type === 'route_ack' && frame.route_id === route_id)).outcome;
  }
  async snapshot(owners = [], endpoints = [], revision = 0, generation = randomUUID(), metadata = hostMetadata) {
    this.send({ type: 'device_snapshot', control_runtime_id: generation, acl_revision: revision, authorized_owner_ids: owners, ...metadata, endpoints });
    return this.next((frame) => frame.type === 'device_snapshot_ack' && frame.control_runtime_id === generation);
  }
  close() { this.ws.terminate(); return this.closed; }
}

export const controlTarget = (control_runtime_id) => ({ kind: 'control', control_runtime_id });
export const sessionTarget = ({ endpoint_id, runtime_instance_id }) => ({ kind: 'session', endpoint_id, runtime_instance_id });
export const endpoint = () => ({ endpoint_id: randomUUID(), runtime_instance_id: randomUUID(), metadata: { name: 'fixture' } });
export const controlRoute = (device_id, generation, ct) => ({ device_id, purpose: 'control', target: controlTarget(generation), traffic_class: 'control', ct });
export const bulkRoute = (device_id, ep, ct) => ({ device_id, purpose: 'session', target: sessionTarget(ep), traffic_class: 'bulk', ct });
export const withLimit = (promise, timeout = 5000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timed out')), timeout);
  promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
});
