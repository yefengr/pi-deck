import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { readProviders } from '@yefengr/pi-provider-manager/managed';
import { QuotaRequestError } from '../dist/daemon/provider-quota-errors.js';
import { id, api, apiKey, apiRoute, codexRoute, group, balance, deepValue, fakeCodex, page, setup, until } from './quota-business-fixture.mjs';

const first = id(1), second = id(2), unused = id(3), account = id(4), image = id(5), off = id(6);
const g1 = id(101), g2 = id(102);
const fixtureConfig = {
  providers: [api(first), api(second), api(unused), api(off, null)],
  groups: [group(g1, [apiRoute(first), apiRoute(second), apiRoute(off)]), group(g2, [apiRoute(first)])],
  auth: { [first]: apiKey('fake-first'), [second]: apiKey('fake-second'), [off]: apiKey('fake-off'), [unused]: apiKey('fake-unused') },
};
const terminal = (page, id, kind) => page.updates().find((event) => event.entry?.id === id && !event.refreshing && event.entry.value.kind === kind);

test('无 Worker 或页面时启动即按组去重预热，默认五分钟一轮，重启不沿用结果', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const tokens = [];
  const transport = async (_url, headers) => { tokens.push(headers.Authorization); return balance(tokens.length); };
  const firstHost = setup(t, { ...fixtureConfig, transport });
  firstHost.quotas.start();
  firstHost.quotas.start();
  await until(() => firstHost.quotas.item(second)?.entry.value.kind === 'deepseek');
  assert.deepEqual(tokens, ['Bearer fake-first', 'Bearer fake-second']);
  t.mock.timers.tick(299_999);
  await delay(10);
  assert.equal(tokens.length, 2);
  t.mock.timers.tick(1);
  await until(() => tokens.length === 4);
  firstHost.quotas.close();
  const request = Promise.withResolvers();
  const restart = setup(t, { ...fixtureConfig, transport: () => request.promise });
  restart.quotas.start();
  await until(() => restart.quotas.item(first));
  assert.deepEqual(restart.quotas.item(first).entry.value, { kind: 'pending' });
  request.resolve(balance(7));
  await until(() => restart.quotas.item(first)?.entry.value.kind === 'deepseek');
  assert.deepEqual(restart.quotas.item(first).entry.value, deepValue(7));
});

test('刷新回执不等待上游；跨组/Owner 在途合并，快项先推，同值结束，失败清旧', async (t) => {
  const requests = [];
  const f = setup(t, { ...fixtureConfig, transport: async (_url, headers, signal) => {
    const finish = Promise.withResolvers();
    requests.push({ token: headers.Authorization, finish, signal });
    return finish.promise;
  } });
  const slow = page(f.subscriptions, g1);
  const adjacent = page(f.subscriptions, g2, { owner: 'another-owner' });
  f.quotas.start();
  assert.deepEqual(await slow.send('subscribe'), { quotaSubscriptionId: slow.subscriptionId });
  assert.deepEqual(await adjacent.send('subscribe'), { quotaSubscriptionId: adjacent.subscriptionId });
  await until(() => requests.length === 2);
  assert.deepEqual(await slow.send('refresh'), { quotaSubscriptionId: slow.subscriptionId });
  await adjacent.send('refresh');
  assert.equal(requests.length, 2);
  requests.find(({ token }) => token === 'Bearer fake-second').finish.resolve(balance(4));
  const fast = await until(() => terminal(slow, second, 'deepseek'));
  assert.deepEqual(fast.entry.value, deepValue(4));
  assert.equal(terminal(slow, first, 'deepseek'), undefined);
  requests[0].finish.resolve(balance(3));
  await until(() => terminal(adjacent, first, 'deepseek'));
  const from = slow.events.length;
  await slow.send('refresh');
  await until(() => requests.length === 4);
  slow.generation.abort();
  assert.equal(requests[2].signal.aborted, false);
  requests[2].finish.reject(new QuotaRequestError('forbidden', { phase: 'response', status: 403 }));
  requests[3].finish.resolve(balance(4));
  const failure = await until(() => terminal(adjacent, first, 'failed'));
  assert.deepEqual(failure.entry.value, { kind: 'failed', reason: 'forbidden' });
  await until(() => !f.quotas.item(second).refreshing);
  assert.deepEqual(f.quotas.item(second).entry.value, deepValue(4));
  assert.ok(slow.events.length <= from + 2);
  const reconnected = page(f.subscriptions, g1);
  await reconnected.send('subscribe');
  assert.deepEqual((await until(() => terminal(reconnected, first, 'failed'))).entry.value, failure.entry.value);
  assert.equal(requests.length, 4);
  await reconnected.send('refresh');
  await until(() => requests.length === 6);
  requests[4].finish.resolve(balance(3));
  requests[5].finish.resolve(balance(4));
  await until(() => reconnected.updates().some((event, i, updates) => event.entry?.id === second && !event.refreshing &&
    updates.slice(0, i).some((prior) => prior.entry?.id === second && prior.refreshing)));
});

test('六并发，排队不计单项网络超时；凭据超时也会结束 refreshing', async (t) => {
  const providers = Array.from({ length: 8 }, (_, i) => api(id(i + 10)));
  const ids = providers.map(({ id }) => id);
  const requests = [];
  const f = setup(t, {
    providers, groups: [group(g1, ids.map((id) => apiRoute(id)))], auth: Object.fromEntries(ids.map((id) => [id, apiKey(`fake-${id}`)])),
    timeoutMs: 160,
    load: (id, _kind, _revision, signal) => id !== ids.at(-1) ? Promise.resolve({ token: `fake-${id}` }) :
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
    transport: (_url, headers, signal) => new Promise((resolve, reject) => {
      requests.push(headers.Authorization);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      if (headers.Authorization === `Bearer fake-${ids[6]}`) setTimeout(() => resolve(balance(7)), 40);
    }),
  });
  f.quotas.start();
  await until(() => requests.length === 6);
  assert.equal(f.quotas.item(ids[6]).entry.value.kind, 'pending');
  await until(() => f.quotas.item(ids[6]).entry.value.kind === 'deepseek');
  assert.deepEqual(f.quotas.item(ids[6]).entry.value, deepValue(7));
  assert.deepEqual(f.quotas.item(ids[0]).entry.value, { kind: 'failed', reason: 'timeout' });
  await until(() => !f.quotas.item(ids[7]).refreshing);
  assert.deepEqual(f.quotas.item(ids[7]).entry.value, { kind: 'failed', reason: 'timeout' });
});

test('独立 Pi 换 key 不改配置 revision；旧值立即清除且迟到结果无法覆盖新值', async (t) => {
  const requests = [];
  const f = setup(t, { ...fixtureConfig, transport: async (_url, headers, signal) => {
    if (headers.Authorization === 'Bearer fake-second') return balance(2);
    const finish = Promise.withResolvers();
    requests.push({ token: headers.Authorization, signal, ...finish });
    return finish.promise;
  } });
  const main = page(f.subscriptions, g2);
  await main.send('subscribe');
  (await until(() => requests[0])).resolve(balance(100));
  await until(() => terminal(main, first, 'deepseek'));
  const oldRevision = (await readProviders(f.dir)).revision;
  await main.send('refresh');
  await until(() => requests[1]);
  f.writeAuth({ ...fixtureConfig.auth, [first]: apiKey('fake-replaced') });
  assert.equal((await readProviders(f.dir)).revision, oldRevision);
  const observer = page(f.subscriptions, g2, { channel: 'new' });
  await observer.send('subscribe');
  requests[1].resolve(balance(200));
  const replacement = await until(() => requests[2]);
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(replacement.token, 'Bearer fake-replaced');
  replacement.resolve(balance(300));
  const update = await until(() => terminal(observer, first, 'deepseek'));
  assert.deepEqual(update.entry.value, deepValue(300));
  assert.ok(observer.updates().every((entry) => ![100, 200].includes(entry.entry?.value.balances?.[0].balance)));
  f.writeAuth({ [second]: apiKey('fake-second') });
  await main.send('refresh');
  const missing = await until(() => terminal(observer, first, 'failed'));
  assert.deepEqual(missing.entry.value, { kind: 'failed', reason: 'invalid_key' });
});

test('Codex 同账号续期不重查；独立生图查询、换号及组绑定变更各有正确投影', async (t) => {
  const calls = [];
  let auth = { [account]: fakeCodex('old-account', 1), [image]: fakeCodex('image-account', 1) };
  const accounts = [account, image].map((id) => ({ id, name: '账号' }));
  const f = setup(t, {
    auth, codexAccounts: accounts, groups: [group(g1, [codexRoute(account)], account), group(g2, [], image)],
    load: async (id) => {
      if (id === account && auth[id].accountId === 'old-account') {
        auth = { ...auth, [id]: fakeCodex('old-account', 2) };
        f.writeAuth(auth);
      }
      return { token: auth[id].access, accountId: auth[id].accountId };
    },
    transport: async (_url, headers) => {
      const id = headers['ChatGPT-Account-Id'];
      calls.push(id);
      return { account_id: id, rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 604_800 } } };
    },
  });
  f.quotas.start();
  await until(() => f.quotas.item(image)?.entry.value.kind === 'codex');
  const view = page(f.subscriptions, g1);
  await view.send('subscribe');
  await until(() => terminal(view, account, 'codex'));
  assert.deepEqual(calls, ['old-account', 'image-account']);
  auth = { ...auth, [account]: fakeCodex('changed-account', 3) };
  f.writeAuth(auth);
  const fresh = page(f.subscriptions, g1, { channel: 'fresh' });
  await fresh.send('subscribe');
  await until(() => terminal(fresh, account, 'codex'));
  assert.deepEqual(calls, ['old-account', 'image-account', 'changed-account']);
  f.writeConfig({ groups: [group(g1, [], image)] });
  f.quotas.configurationChanged();
  await until(() => terminal(fresh, image, 'codex'));
  assert.deepEqual(fresh.updates().filter((u) => u.kind === 'reset').at(-1).ids, [image]);
  assert.equal(f.quotas.item(account), undefined);
  assert.equal(calls.length, 3);
});

test('代理变化清除旧值并重查；Pi 无关设置写盘不会触发新请求', async (t) => {
  let calls = 0;
  const f = setup(t, { ...fixtureConfig, transport: async () => balance(++calls) });
  f.quotas.start();
  await until(() => f.quotas.item(second)?.entry.value.kind === 'deepseek');
  f.write('settings.json', { defaultModel: 'other-model' });
  const panel = page(f.subscriptions, g2);
  await panel.send('subscribe');
  await until(() => terminal(panel, first, 'deepseek'));
  assert.equal(calls, 2);
  f.write('settings.json', { httpProxy: 'http://127.0.0.1:40001' });
  await f.quotas.sync();
  await until(() => calls === 4);
  assert.deepEqual(f.quotas.item(first).entry.value, deepValue(3));
});

test('多组共 530 个目标时，每轮所有目标都实际查询；不受单组帧上限或旧固定队列长度影响', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const providers = Array.from({ length: 530 }, (_, i) => api(id(i + 500)));
  const groups = [0, 200, 400].map((start, i) => group(id(200 + i), providers.slice(start, start + 200).map(({ id }) => apiRoute(id))));
  const requests = new Map();
  const f = setup(t, { providers, groups,
    auth: Object.fromEntries(providers.map(({ id }) => [id, apiKey(`fake-${id}`)])),
    transport: async (_url, headers) => {
      const { Authorization: token } = headers;
      const count = (requests.get(token) ?? 0) + 1;
      requests.set(token, count);
      return balance(count);
    },
  });
  f.quotas.start();
  const allDone = (n) => providers.every(({ id }) => !f.quotas.item(id)?.refreshing && f.quotas.item(id)?.entry.value.balances?.[0].balance === n);
  await until(() => allDone(1));
  t.mock.timers.tick(300_000);
  await until(() => allDone(2));
  assert.equal(requests.size, providers.length);
  assert.ok([...requests.values()].every((count) => count === 2));
});
