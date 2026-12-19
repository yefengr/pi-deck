import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { controlEventFitsRelayFrame } from '@pi-deck/protocol/control';
import { id, api, apiKey, apiRoute, group, balance, page, setup, until } from './quota-business-fixture.mjs';

const first = id(1), second = id(2), g1 = id(101), g2 = id(102);
const config = {
  providers: [api(first), api(second)], groups: [group(g1, [apiRoute(first)]), group(g2, [apiRoute(second)])],
  auth: { [first]: apiKey('fake-1'), [second]: apiKey('fake-2') }, transport: async () => balance(1),
};

test('Owner/channel 只留一个组，其他 Owner 或项目不能续租/刷新；断代不能复用订阅', async (t) => {
  const f = setup(t, config);
  const a = page(f.subscriptions, g1);
  const owner2 = page(f.subscriptions, g2, { owner: 'owner2' });
  const channel2 = page(f.subscriptions, g1, { channel: 'channel2', project: id(55) });
  await Promise.all([a.send('subscribe'), owner2.send('subscribe'), channel2.send('subscribe')]);
  await until(() => [a, owner2, channel2].every((page) => page.updates().some((u) => u.entry?.value.kind === 'deepseek')));
  for (const [view, member] of [[a, first], [owner2, second], [channel2, first]]) {
    assert.deepEqual(view.updates()[0], { kind: 'reset', ids: [member] });
    assert.ok(view.updates().every((u) => !u.entry || u.entry.id === member));
    assert.deepEqual(view.events.map((e) => e.sequence), view.events.map((_, i) => i + 1));
  }
  for (const wrong of [{ owner: 'owner2' }, { channel: 'other' }, { project: id(54) }, { generation: new AbortController() }]) {
    const impersonation = page(f.subscriptions, g1, { generation: a.generation, subscriptionId: a.subscriptionId, ...wrong });
    await assert.rejects(impersonation.send('renew'), { code: 'stale' });
    await assert.rejects(impersonation.send('refresh'), { code: 'stale' });
  }
  const switched = page(f.subscriptions, g2);
  await switched.send('subscribe');
  await assert.rejects(a.send('refresh'), { code: 'stale' });
  await a.send('unsubscribe');
  await switched.send('renew');
  f.subscriptions.revoke('owner2');
  f.subscriptions.invalidateProject(id(55));
  await assert.rejects(owner2.send('renew'), { code: 'stale' });
  await assert.rejects(channel2.send('renew'), { code: 'stale' });
  switched.generation.abort();
  const reconnect = page(f.subscriptions, g2, { subscriptionId: switched.subscriptionId });
  await assert.rejects(reconnect.send('renew'), { code: 'stale' });
  await reconnect.send('subscribe');
  assert.equal((await until(() => reconnect.events[0])).sequence, 1);
});

test('逐帧发送前重验绑定；授权丢失或 push 失败丢弃后续事件', async (t) => {
  const f = setup(t, config);
  const ack = Promise.withResolvers();
  let allowed = true;
  const blocked = page(f.subscriptions, g1, { push: () => ack.promise, check: () => { if (!allowed) throw new Error('binding unavailable'); } });
  const refused = page(f.subscriptions, g1, { channel: 'refused', push: async () => false });
  await Promise.all([blocked.send('subscribe'), refused.send('subscribe')]);
  await until(() => blocked.events.length && refused.events.length);
  allowed = false;
  ack.resolve(true);
  await delay(10);
  assert.deepEqual(blocked.updates(), [{ kind: 'reset', ids: [first] }]);
  assert.deepEqual(refused.updates(), [{ kind: 'reset', ids: [first] }]);
  await assert.rejects(refused.send('renew'), { code: 'stale' });
  assert.equal(f.quotas.item(first).entry.value.kind, 'deepseek');
});

test('续租只延长租期，不发快照或拉取上游；到期后送 closed 并回收', async (t) => {
  let calls = 0;
  const f = setup(t, { ...config, leaseMs: 150, transport: async () => balance(++calls) });
  const view = page(f.subscriptions, g1);
  await view.send('subscribe');
  await until(() => view.updates().some((u) => u.entry?.value.kind === 'deepseek' && !u.refreshing));
  const count = view.events.length;
  await view.send('renew');
  await view.send('subscribe');
  await delay(30);
  assert.equal(view.events.length, count);
  assert.equal(calls, 2);
  await until(() => view.updates().some((u) => u.kind === 'closed'));
  await assert.rejects(view.send('renew'), { code: 'stale' });
  assert.equal(calls, 2);
  const reopened = page(f.subscriptions, g1);
  await reopened.send('subscribe');
  await until(() => reopened.updates().some((u) => u.entry?.value.kind === 'deepseek' && !u.refreshing));
  assert.equal(calls, 2);
});

test('256 条长名称独立预算可传；257 条拒绝；已删除分组关闭订阅', async (t) => {
  const providers = Array.from({ length: 257 }, (_, i) => ({ ...api(id(i + 200)), name: '长'.repeat(120) }));
  const groupFor = (id, count) => group(id, providers.slice(0, count).map(({ id }) => apiRoute(id)));
  const f = setup(t, { providers, groups: [groupFor(g1, 256), groupFor(g2, 257)] });
  const large = page(f.subscriptions, g1, { channel: 'x'.repeat(96) });
  const tooLarge = page(f.subscriptions, g2);
  await large.send('subscribe');
  await assert.rejects(tooLarge.send('subscribe'), { code: 'capacity' });
  await until(() => large.events.length === 257);
  assert.equal(large.updates()[0].ids.length, 256);
  assert.equal(large.updates().at(-1).entry.name.length, 120);
  assert.ok(large.events.every(controlEventFitsRelayFrame));
  f.writeConfig({ groups: [groupFor(g2, 1)] });
  f.quotas.configurationChanged();
  await until(() => large.updates().at(-1).kind === 'closed');
});
