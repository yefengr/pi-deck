import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { decodeControlEvent, decodeControlResponse, encodeControlRequest } from '@pi-deck/protocol/control';
import { controlRoute } from '../../relay/test/client.mjs';
import { Client, eventually, fixture, pair, subscribe } from './fixture.mjs';

function decodeRoute(packet, decode) {
  if (packet.type !== 'route' || packet.purpose !== 'control') return;
  try { return decode(packet.ct); } catch { /* 两种 Control 帧各自解码。 */ }
}

function quotaClient(owner, device, generation, project, group, channel) {
  const subscriptionId = randomUUID();
  return {
    async command(action) {
      const request_id = randomUUID();
      const request = { type: 'provider_manage', control_version: 1, request_id, channel_id: channel, project_id: project,
        operation: { kind: 'quotas', action, groupId: group, subscriptionId } };
      assert.equal(await owner.route(controlRoute(device, generation, encodeControlRequest(request))), 'accepted');
      const reply = await owner.next((packet) => decodeRoute(packet, decodeControlResponse)?.in_reply_to === request_id);
      const parsed = decodeControlResponse(reply.ct);
      assert.equal(parsed.target_channel_id, channel);
      return parsed;
    },
    async event(kind, match = () => true) {
      const packet = await owner.next((packet) => {
        const value = decodeRoute(packet, decodeControlEvent);
        return value?.subscription_id === subscriptionId && value.update.kind === kind && match(value.update);
      });
      const event = decodeControlEvent(packet.ct);
      assert.equal(packet.target.control_runtime_id, generation);
      assert.equal(event.target_channel_id, channel);
      assert.equal(event.project_id, project);
      assert.equal(event.group_id, group);
      return event;
    },
    subscriptionId,
  };
}

test('Host 无页面即预热；真实 Relay 推送带Owner/代次/项目/组；刷新接受后上游才完成', async (t) => {
  const connects = [];
  const proxy = createServer();
  proxy.on('connect', (request, socket) => {
    socket.on('error', () => {});
    connects.push({ authority: request.url, socket });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(async () => {
    for (const { socket } of connects) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
  });
  const f = await fixture(t);
  const { project_id: project } = await f.cli('project', 'add', f.project);
  const group = randomUUID(), row = randomUUID();
  // 字面公网 IP 不产生 DNS 请求。CONNECT 只到回环代理，代理不转发。
  writeFileSync(join(f.agentDir, 'settings.json'), JSON.stringify({ httpProxy: `http://127.0.0.1:${proxy.address().port}` }));
  writeFileSync(join(f.agentDir, 'provider-manager.json'), JSON.stringify({ version: 4, codexAccounts: [],
    providers: [{ id: row, name: '额度线路', provider: 'fixture', baseUrl: 'https://93.184.216.34/v1', quotaTemplate: 'sub2api' }],
    groups: [{ id: group, name: '分组', routes: [{ providerId: row, provider: 'fixture', modelId: 'synthetic-1' }] }],
  }));
  const authPath = join(f.agentDir, 'auth.json');
  writeFileSync(authPath, JSON.stringify({ ...JSON.parse(readFileSync(authPath, 'utf8')), [`pm-${row}`]: { type: 'api_key', key: 'fake-quota-key' } }));
  await f.host();
  const initial = await eventually(() => connects[0]);
  assert.equal(initial.authority, '93.184.216.34:443');
  assert.deepEqual(f.state().slots, []);
  initial.socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
  const owner = await Client.connect(f.server.port, 'owner');
  const other = await Client.connect(f.server.port, 'owner');
  t.after(() => Promise.all([owner.close(), other.close()]));
  const { generation } = await pair(f, owner);
  await pair(f, other);
  await Promise.all([subscribe(owner, f.device), subscribe(other, f.device)]);
  const quota = quotaClient(owner, f.device, generation, project, group, 'panel');
  assert.deepEqual((await quota.command('subscribe')).result, { quotaSubscriptionId: quota.subscriptionId });
  const reset = await quota.event('reset');
  assert.deepEqual(reset.update.ids, [row]);
  const initialItem = await quota.event('item', (u) => !u.refreshing);
  assert.deepEqual(initialItem.update.entry.value, { kind: 'failed', reason: 'connection_failed' });
  assert.equal(connects.length, 1);
  assert.deepEqual((await quota.command('refresh')).result, { quotaSubscriptionId: quota.subscriptionId });
  const refreshing = await quota.event('item', (u) => u.refreshing);
  const pending = await eventually(() => connects[1]);
  pending.socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
  const done = await quota.event('item', (u) => !u.refreshing);
  assert.ok(reset.sequence < initialItem.sequence && initialItem.sequence < refreshing.sequence && refreshing.sequence < done.sequence);
  assert.deepEqual(done.update.entry.value, initialItem.update.entry.value);
  assert.ok(!other.frames.some((packet) => decodeRoute(packet, decodeControlEvent)));
  await f.cli('project', 'remove', project);
  assert.equal((await quota.command('renew')).error.code, 'project_unavailable');
});
