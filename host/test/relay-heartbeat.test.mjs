import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { decodeOuter, encodeOuter, LIMITS } from '@pi-air/protocol/outer';
import { identity } from '../../relay/test/client.mjs';
import { RelayLink } from '../dist/daemon/relay.js';
import { eventually } from './fixture.mjs';

const heartbeat = LIMITS.heartbeatMs;

// 用真实 WebSocket 单独控制 ping：停止心跳后仍保留旧 TCP 连接，不向 Host 发 close。
async function connect(t) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const { id, privateKey } = identity();
  const state = { deviceId: id, aclRevision: 0, owners: [], projects: [], slots: [] };
  const url = new URL(`ws://127.0.0.1:${server.address().port}`);
  const link = new RelayLink(url, { store: { state, privateKey, onProjectsChanged() {} } });
  t.after(async () => {
    link.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise((done) => server.close(done));
  });
  const registrations = [];
  server.on('connection', (socket) => {
    socket.on('message', (data) => {
      const frame = decodeOuter('hostToRelay', data.toString());
      if (frame.type === 'hello') {
        socket.send(encodeOuter('relayToHost', { type: 'challenge', nonce: randomBytes(32).toString('base64') }));
      } else if (frame.type === 'device_snapshot') {
        const { control_runtime_id, acl_revision } = frame;
        registrations.push({ socket, control_runtime_id });
        socket.send(encodeOuter('relayToHost', { type: 'device_snapshot_ack', control_runtime_id, acl_revision, accepted: true }));
      }
    });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  link.start();
  await eventually(() => link.ready);
  return { link, state, registrations, socket: registrations[0].socket };
}

async function ping(socket) {
  const pong = once(socket, 'pong');
  socket.ping();
  await pong;
}

test('首次心跳前静默断网：Host 主动断开旧连接，退避后以新控制代重新注册', async (t) => {
  const { link, registrations, socket } = await connect(t);
  t.mock.timers.tick(2 * heartbeat - 1);
  assert.equal(link.ready, true);
  t.mock.timers.tick(1);
  await eventually(() => !link.ready && socket.readyState === socket.CLOSED);
  t.mock.timers.tick(250); // 首次重连的最大退避时间。
  await eventually(() => link.ready);
  assert.equal(registrations.length, 2);
  assert.notEqual(registrations[0].control_runtime_id, registrations[1].control_runtime_id);
});

test('空闲连接由 Relay ping 续期，最后一次 ping 后再静默两个周期才断开', { timeout: 10_000 }, async (t) => {
  const { link, registrations, socket } = await connect(t);
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(heartbeat);
    await ping(socket);
  }
  t.mock.timers.tick(2 * heartbeat - 1);
  assert.equal(link.ready, true);
  assert.equal(registrations.length, 1);
  t.mock.timers.tick(1);
  await eventually(() => !link.ready);
});

test('Relay 心跳正常也不能延长 ACL 确认的 5 秒期限', { timeout: 10_000 }, async (t) => {
  const { link, socket, state } = await connect(t);
  state.aclRevision++;
  const update = once(socket, 'message');
  link.syncAcl();
  const [data] = await update;
  assert.equal(decodeOuter('hostToRelay', data.toString()).type, 'acl_update');
  t.mock.timers.tick(4_000);
  await ping(socket);
  t.mock.timers.tick(1_000);
  await eventually(() => !link.ready);
});
