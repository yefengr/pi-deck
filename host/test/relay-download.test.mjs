import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { CONTROL_VERSION } from '@pi-air/protocol/control';
import { decodeFileFrame, FILE_FRAME_BYTES } from '@pi-air/protocol/outer';
import { fileAccess } from '../dist/daemon/file-access.js';
import { RelayDownloads } from '../dist/daemon/relay-download.js';

const deviceId = Buffer.alloc(32, 1).toString('base64');
const ownerA = Buffer.alloc(32, 2).toString('base64');
const ownerB = Buffer.alloc(32, 3).toString('base64');
const high = 4 * FILE_FRAME_BYTES;
const low = 2 * FILE_FRAME_BYTES;
const bytes = Uint8Array.of(1, 2, 3);
const data = { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };

function fixture(t, read = () => data) {
  t.mock.timers.enable({ apis: ['Date', 'setImmediate', 'setTimeout'], now: 1_000 });
  const tick = (ms = 0) => t.mock.timers.tick(ms);
  const connection = new AbortController();
  const projectId = randomUUID();
  const slot = { slot_id: randomUUID(), session_id: 'session', state: 'stopped', project_id: projectId, sessionPath: 'unused' };
  const ctx = {
    store: { state: { deviceId, aclRevision: 1, slots: [slot], projects: [{ project_id: projectId }],
      owners: [ownerA, ownerB].map(publicKey => ({ publicKey })) } },
    supervisor: { onResourceBranchChanged() {} },
    accepting: () => true,
    unavailableProjects: new Set(),
  };
  // 保留实际范围准入和响应编码，只替换文件 I/O 与 WS，不启动 Host 或 Relay。
  const readRange = t.mock.fn(read);
  fileAccess(ctx).generation(connection.signal).files = { readRange, current: () => true, dispose() {} };
  const sent = [];
  const ws = {
    bufferedAmount: 0,
    send(packet, onWrite) {
      sent.push({ ...decodeFileFrame('hostToRelay', packet), packetBytes: packet.byteLength, onWrite });
    },
    terminate: t.mock.fn(),
  };
  const downloads = new RelayDownloads(ctx, ws, connection.signal);
  t.after(() => connection.abort());
  const returnA = randomUUID();
  const returnB = randomUUID();
  const target = { kind: 'control', control_runtime_id: randomUUID() };
  const accept = (id, { owner = ownerA, returnId = returnA } = {}) => downloads.accept({
    type: 'route', op: 'read', purpose: 'control', traffic_class: 'bulk', device_id: deviceId, target,
    route_id: randomUUID(), delivery_id: randomUUID(), source_owner_id: owner, return_id: returnId,
  }, { type: 'read', protocol_version: CONTROL_VERSION, id, channel_id: 'file-channel', slot_id: slot.slot_id,
    session_id: slot.session_id, transfer_id: 'transfer', offset: 0, length: bytes.length }, () => true);
  const ack = (reply, outcome) => downloads.acknowledge({ type: 'route_ack', route_id: reply.route.route_id, outcome });
  const sentIds = () => sent.map(({ header }) => header.in_reply_to);
  const readIds = () => readRange.mock.calls.map(({ arguments: [request] }) => request.id);
  return { downloads, connection, accept, ack, tick, ws, sent, sentIds, readIds, returnA, returnB };
}

test('busy drops the original response and queued packets for only that return, with no resend after 100ms', async t => {
  const h = fixture(t);
  await h.accept('first');
  h.tick();
  assert.deepEqual(h.sentIds(), ['first']);
  assert.equal(h.sent[0].route.return_id, h.returnA);

  h.ws.bufferedAmount = high;
  await h.accept('queued-on-busy-return');
  await h.accept('other-tab', { returnId: h.returnB });
  h.tick();
  h.ack(h.sent[0], 'busy');
  await h.accept('busy-new-request');
  h.ws.bufferedAmount = 0;
  h.sent[0].onWrite();
  h.tick();
  assert.deepEqual(h.sentIds(), ['first', 'other-tab']);
  assert.equal(h.sent[1].route.target_owner_id, ownerA);
  assert.equal(h.sent[1].route.return_id, h.returnB);

  h.tick(99);
  h.ack(h.sent[0], 'busy'); // 已结算的 ACK 不能延长该回程的限发期。
  await h.accept('before-deadline');
  assert.deepEqual(h.readIds(), ['first', 'queued-on-busy-return', 'other-tab']);
  h.tick(1);
  assert.deepEqual(h.sentIds(), ['first', 'other-tab']);
  await h.accept('after-deadline');
  h.tick();
  assert.deepEqual(h.sentIds(), ['first', 'other-tab', 'after-deadline']);
  assert.equal(h.sent[2].route.return_id, h.returnA);
  assert.equal(h.ws.terminate.mock.callCount(), 0);
});

test('counts reading, queued and waiting for ACK together; rejects and ACK expiry each free one slot', async t => {
  const held = Promise.withResolvers();
  const h = fixture(t, request => request.id.startsWith('held-') ? held.promise
    : request.id === 'error' ? { code: 'invalid_transfer' } : data);
  const written = ['data-1', 'error', 'data-2', 'expires'];
  await Promise.all(written.map(id => h.accept(id)));
  h.tick();
  assert.deepEqual(h.sentIds(), written);
  assert.equal(h.sent[1].header.type, 'read_error');

  h.ws.bufferedAmount = high;
  const reading = ['held-0', 'held-1'];
  const pendingReads = reading.map(id => h.accept(id));
  const queued = Array.from({ length: 26 }, (_, i) => `queued-${i}`);
  await Promise.all(queued.map(id => h.accept(id)));
  await h.accept('over-capacity');
  assert.deepEqual(h.readIds(), [...written, ...reading, ...queued]);

  const replacements = [];
  for (const [index, outcome] of ['denied', 'stale', 'closed'].entries()) {
    h.ack(h.sent[index], outcome);
    h.ack(h.sent[index], 'busy');
    const id = `replacement-${outcome}`;
    replacements.push(id);
    await h.accept(id);
    await h.accept(`over-${outcome}`);
    assert.deepEqual(h.readIds(), [...written, ...reading, ...queued, ...replacements]);
  }
  h.tick(4_999);
  await h.accept('too-early');
  assert.deepEqual(h.readIds(), [...written, ...reading, ...queued, ...replacements]);
  h.tick(1);
  h.ack(h.sent[3], 'busy');
  await h.accept('replacement-timeout');
  await h.accept('over-timeout');
  assert.deepEqual(h.readIds(), [...written, ...reading, ...queued, ...replacements, 'replacement-timeout']);
  assert.deepEqual(h.sentIds(), written);

  held.resolve(data);
  await Promise.all(pendingReads);
  h.ws.bufferedAmount = 0;
  h.sent[0].onWrite();
  h.tick();
  assert.deepEqual(h.sentIds(), [...written, ...queued, ...replacements, 'replacement-timeout', ...reading]);
  assert.equal(h.ws.terminate.mock.callCount(), 0);
});

test('includes the frame in high water, waits for low water, and resumes only on a write wake', async t => {
  const h = fixture(t);
  await h.accept('probe-0');
  h.tick();
  const packetBytes = h.sent[0].packetBytes;
  h.ws.bufferedAmount = high - packetBytes;
  await h.accept('equal-1');
  h.tick();
  assert.deepEqual(h.sentIds(), ['probe-0', 'equal-1']);
  assert.equal(h.sent[1].packetBytes, packetBytes);

  h.ws.bufferedAmount = high - packetBytes + 1;
  await h.accept('above-2');
  h.tick();
  h.ws.bufferedAmount = low + 1;
  h.sent[0].onWrite();
  h.tick();
  assert.deepEqual(h.sentIds(), ['probe-0', 'equal-1']);

  h.ws.bufferedAmount = low;
  h.tick(48);
  assert.deepEqual(h.sentIds(), ['probe-0', 'equal-1']);
  h.sent[1].onWrite();
  h.tick();
  assert.deepEqual(h.sentIds(), ['probe-0', 'equal-1', 'above-2']);
  assert.equal(h.sent[2].packetBytes, packetBytes);
});

test('owner revocation clears just that owner’s queued response and ACK wait', async t => {
  const h = fixture(t);
  const otherReturn = randomUUID();
  await h.accept('written-a');
  await h.accept('written-b', { owner: ownerB, returnId: h.returnB });
  h.tick();
  h.ws.bufferedAmount = high;
  await h.accept('queued-revoked');
  await h.accept('queued-other', { owner: ownerB, returnId: otherReturn });
  h.tick();
  h.downloads.revoke(ownerA);
  h.ack(h.sent[0], 'busy'); // 撤权清掉逐跳等待后，旧 ACK 不再影响该 socket 后续获准的请求。
  h.ack(h.sent[1], 'busy'); // 另一 Owner 已发响应的 ACK 等待仍有效。
  await h.accept('newly-authorized');
  await h.accept('busy-b', { owner: ownerB, returnId: h.returnB });
  assert.deepEqual(h.readIds(), ['written-a', 'written-b', 'queued-revoked', 'queued-other', 'newly-authorized']);
  h.ws.bufferedAmount = 0;
  h.sent[0].onWrite();
  h.tick();
  assert.deepEqual(h.sentIds(), ['written-a', 'written-b', 'queued-other', 'newly-authorized']);
  assert.equal(h.sent[2].route.target_owner_id, ownerB);
});

test('generation abort clears blocked output and ignores late read, ACK and write callbacks', async t => {
  const held = Promise.withResolvers();
  const h = fixture(t, request => request.id === 'reading' ? held.promise : data);
  await h.accept('written');
  h.tick();
  h.ws.bufferedAmount = high;
  await h.accept('queued');
  const reading = h.accept('reading');
  assert.deepEqual(h.readIds(), ['written', 'queued', 'reading']);
  h.connection.abort();
  h.ws.bufferedAmount = 0;
  held.resolve(data);
  await reading;
  h.ack(h.sent[0], 'busy');
  h.sent[0].onWrite();
  h.tick(5_000);
  assert.deepEqual(h.sentIds(), ['written']);
  assert.equal(h.ws.terminate.mock.callCount(), 0);
});
