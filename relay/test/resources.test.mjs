import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import WebSocket from 'ws';
import { loadCliConfig } from '../dist/config.js';
import { startRelay } from '../dist/server.js';
import { bulkRoute, Client, controlRoute, endpoint, identity, withLimit } from './client.mjs';

test('真实 TCP 暂停读；同 Owner 健康标签与设备控制持续可用', async (t) => {
  const relay = await startRelay({ port: 0, limits: { creditTimeoutMs: 1000 } });
  t.after(() => relay.close());
  const ownerIdentity = identity();
  const host = await Client.connect(relay.port, 'host');
  const good = await Client.connect(relay.port, 'owner', ownerIdentity);
  const slow = await Client.connect(relay.port, 'owner', ownerIdentity, () => false);
  const a = endpoint();
  const b = endpoint();
  const { control_runtime_id: g } = await host.snapshot([ownerIdentity.id], [a, b], 1);
  slow.ws.pause();
  try {
    const large = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 6; i++) {
      assert.equal(await host.route({ ...bulkRoute(host.who.id, a, large), target_owner_id: ownerIdentity.id }), 'accepted');
      assert.equal((await good.next('route')).ct.length, large.length);
    }
    assert.equal(await host.route({ ...bulkRoute(host.who.id, b, 'bulk-b'), target_owner_id: ownerIdentity.id }), 'accepted');
    assert.equal((await good.next('route')).ct, 'bulk-b');
    assert.equal(await good.route(controlRoute(host.who.id, g, 'stop-state-request')), 'accepted');
    assert.equal((await host.next('route')).ct, 'stop-state-request');
  } finally {
    slow.ws.resume();
  }
  await withLimit(slow.closed, 3000);
  // 相同身份重连没有任何旧票据，仍可接收新副本。
  const fresh = await Client.connect(relay.port, 'owner', ownerIdentity);
  assert.equal(await host.route({ ...bulkRoute(host.who.id, b, 'fresh'), target_owner_id: ownerIdentity.id }), 'accepted');
  assert.equal((await fresh.next('route')).ct, 'fresh');
  assert.equal((await good.next('route')).ct, 'fresh');
});

test('credit 超时只注销慢连接；Host 控制和健康标签仍在线', async (t) => {
  const relay = await startRelay({ port: 0, limits: { creditTimeoutMs: 350 } });
  t.after(() => relay.close());
  const host = await Client.connect(relay.port, 'host');
  const identityOfTabs = identity();
  const slow = await Client.connect(relay.port, 'owner', identityOfTabs, () => false);
  const good = await Client.connect(relay.port, 'owner', identityOfTabs);
  const { control_runtime_id: g } = await host.snapshot([identityOfTabs.id]);
  const packet = { ...controlRoute(host.who.id, g, 'bounded'), target_owner_id: identityOfTabs.id };
  assert.equal(await host.route(packet), 'accepted');
  const retired = await slow.next('route');
  await good.next('route');
  await withLimit(slow.closed, 4000);
  good.credit(retired);
  assert.equal(await host.route(packet), 'accepted');
  assert.notEqual((await good.next('route')).delivery_id, retired.delivery_id);
});

test('Relay 构建号只接受非负安全整数字符串，无构建元数据时报告 0', async () => {
  assert.equal(loadCliConfig({}).relayBuild, 0);
  assert.equal(loadCliConfig({ PI_AIR_RELAY_BUILD: String(Number.MAX_SAFE_INTEGER) }).relayBuild, Number.MAX_SAFE_INTEGER);
  for (const value of ['', '01', '-1', '1e0', '1.5', '9007199254740992']) {
    assert.throws(() => loadCliConfig({ PI_AIR_RELAY_BUILD: value }), /invalid relay build/);
  }
  await assert.rejects(startRelay({ relayBuild: -1 }), /invalid relay build/);
});

test('认证占位、原始 TCP deadline、CLI 构建号及 SIGTERM 关闭', async (t) => {
  const relay = await startRelay({ port: 0, limits: { maxConnections: 2, maxPendingAuth: 1, helloTimeoutMs: 600, authTimeoutMs: 600 } });
  t.after(() => relay.close());
  const raw = connect({ host: '127.0.0.1', port: relay.port });
  raw.resume();
  await once(raw, 'connect');
  await withLimit(once(raw, 'close'), 4000);
  const hold = new WebSocket(`ws://127.0.0.1:${relay.port}`);
  hold.on('error', () => undefined);
  const holdClosed = once(hold, 'close');
  await once(hold, 'open');
  const denied = new WebSocket(`ws://127.0.0.1:${relay.port}`);
  denied.on('error', () => undefined);
  assert.match((await once(denied, 'error'))[0].message, /503/);
  await withLimit(holdClosed, 4000);
  const authorized = await Client.connect(relay.port, 'owner');
  await authorized.close();
  const build = 145;
  const child = spawn(process.execPath, [new URL('../dist/main.js', import.meta.url).pathname], {
    env: { PATH: '/usr/bin:/bin', PI_AIR_RELAY_PORT: '0', PI_AIR_RELAY_BUILD: String(build) }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const done = once(child, 'exit');
  const output = createInterface({ input: child.stderr });
  t.after(() => { child.kill('SIGKILL'); output.close(); });
  const { event, port } = JSON.parse((await withLimit(once(output, 'line')))[0]);
  assert.equal(event, 'relay_listening');
  const cliOwner = await Client.connect(port, 'owner');
  assert.equal(cliOwner.relayInfo.relay_build, build);
  await cliOwner.close();
  child.kill('SIGTERM');
  assert.deepEqual(await withLimit(done), [0, null]);
});
