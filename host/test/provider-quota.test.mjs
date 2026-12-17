import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { test } from 'node:test';
import { providerResultSchema, providerSnapshotSchema } from '@pi-deck/protocol/control';
import { ProviderQuotas } from '../dist/daemon/provider-quota.js';

const id = (n) => `48368e3a-cee8-4526-a687-${n.toString().padStart(12, '0')}`;
const groupId = id(1), deepId = id(2), subId = id(3), codexId = id(4), imageId = id(5), offId = id(6);
const revision = 'a'.repeat(64);
const balance = (value) => ({ balance_infos: [{ currency: 'USD', total_balance: String(value) }] });
const provider = (id, quotaTemplate, baseUrl, extra = {}) => ({ id, name: '同名线路', provider: 'custom', configured: true, baseUrl, quotaTemplate, ...extra });
const account = (id) => ({ id, name: '同名账号', configured: true });
const route = (providerId, modelId = 'model') => ({ providerId, provider: 'custom', modelId });
const codexRoute = (accountId) => ({ accountId, provider: 'openai-codex', modelId: 'codex-model' });
const snapshot = (overrides = {}) => providerSnapshotSchema.parse({
  revision,
  providers: [provider(deepId, 'deepseek', 'https://api.deepseek.com/v1')],
  codexAccounts: [], groups: [{ id: groupId, name: '分组', routes: [route(deepId)] }], catalog: [], ...overrides,
});
const only = (options) => snapshot(options);
const failed = { kind: 'failed' };
const deepValue = (amount) => ({ kind: 'deepseek', balances: [{ currency: 'USD', balance: amount }] });
const deferred = () => Promise.withResolvers();

async function values(quotas, source = only(), refresh = false, signal) {
  const result = await quotas.read(source, groupId, refresh, signal);
  providerResultSchema.parse({ groupId, quotas: result });
  return result.map(({ value }) => value);
}

test('按实际 ID 合并聊天与生图；仅查询已启用模板和绑定的 Codex 账号', async () => {
  const source = snapshot({
    providers: [
      provider(deepId, 'deepseek', 'https://api.deepseek.com/v1'),
      provider(subId, 'sub2api', 'https://partner.example.org/prefix/v1/'),
      provider(offId, undefined, 'https://partner.example.org'),
    ],
    codexAccounts: [account(codexId), account(imageId)],
    groups: [{
      id: groupId, name: '工作', imageAccountId: codexId,
      routes: [route(deepId, 'a'), route(deepId, 'b'), route(subId), codexRoute(codexId), route(offId)],
    }, { id: id(9), name: '生图', routes: [], imageAccountId: imageId }],
  });
  const asked = [], called = [];
  const quotas = new ProviderQuotas(async (id, kind, rev) => {
    asked.push([id, kind, rev]);
    return { token: `secret-${kind}`, accountId: `remote-${id}` };
  }, {
    transport: async (url, headers) => {
      called.push([url.href, headers]);
      switch (url.hostname) {
        case 'api.deepseek.com': return balance(1);
        case 'chatgpt.com': return { rate_limit: { primary_window: { limit_window_seconds: 18_000, used_percent: 0 } } };
        default: return { mode: 'unrestricted', isValid: true, planName: '演示套餐' };
      }
    },
  });
  const results = await quotas.read(source, groupId, false);
  assert.deepEqual(results.map(({ id, name }) => [id, name]), [[deepId, '同名线路'], [subId, '同名线路'], [codexId, '同名账号']]);
  assert.equal(results[1].value.plan, '演示套餐');
  assert.deepEqual((await quotas.read(source, id(9), false)).map(({ id }) => id), [imageId]);
  assert.deepEqual(await quotas.read(source, id(10), false), []);
  assert.deepEqual(asked, [[deepId, 'deepseek', revision], [subId, 'sub2api', revision], [codexId, 'codex', revision], [imageId, 'codex', revision]]);
  assert.deepEqual(called, [
    ['https://api.deepseek.com/user/balance', { Authorization: 'Bearer secret-deepseek' }],
    ['https://partner.example.org/prefix/v1/usage', { Authorization: 'Bearer secret-sub2api' }],
    ['https://chatgpt.com/backend-api/wham/usage', { Authorization: 'Bearer secret-codex', 'ChatGPT-Account-Id': `remote-${codexId}` }],
    ['https://chatgpt.com/backend-api/wham/usage', { Authorization: 'Bearer secret-codex', 'ChatGPT-Account-Id': `remote-${imageId}` }],
  ]);
});

test('Codex 按实际周期换算，拒绝账号不匹配且不回传套餐、账号和其他窗口', async () => {
  const source = only({
    providers: [], codexAccounts: [account(codexId)],
    groups: [{ id: groupId, name: '订阅', routes: [codexRoute(codexId)] }],
  });
  const five = { used_percent: 100, limit_window_seconds: 18_000, reset_at: 2_000_000_001 };
  const week = { used_percent: 12, limit_window_seconds: 604_800, reset_at: 2_000_000_002 };
  const payload = {
    account_id: 'canonical', plan_type: 'private-plan', user_id: 'private-user', credits: { balance: 10 },
    additional_rate_limits: [{ metered_feature: 'some-feature', rate_limit: { primary_window: five } }],
    rate_limit: { primary_window: week, secondary_window: five },
  };
  let creds = { token: 'fake-token', accountId: 'canonical' };
  let requests = 0;
  const quotas = new ProviderQuotas(async () => creds, { transport: async () => { requests++; return payload; } });
  assert.deepEqual(await values(quotas, source), [{ kind: 'codex', windows: [
    { period: 'week', remainingPercent: 88, resetAt: 2_000_000_002_000 },
    { period: '5h', remainingPercent: 0, resetAt: 2_000_000_001_000 },
  ] }]);
  payload.rate_limit = { primary_window: { ...week, limit_window_seconds: 86_400 }, secondary_window: null };
  assert.deepEqual(await values(quotas, source, true), [failed]);
  payload.rate_limit = { primary_window: week, secondary_window: null };
  payload.account_id = 'another-account';
  assert.deepEqual(await values(quotas, source), [failed]);
  creds = { token: 'fake-token' };
  assert.deepEqual(await values(quotas, source), [failed]);
  assert.equal(requests, 3);
});

test('DeepSeek 保留真实零值和多币种，过滤坏行；空余额不是成功', async () => {
  const payload = { is_available: false, balance_infos: [
    { currency: 'CNY', total_balance: '0.00', granted_balance: 'private' },
    { currency: 'USD', total_balance: '-0.25' },
    { currency: 'EUR', total_balance: '1e99' },
    { currency: 'bad name', total_balance: '3' },
    { currency: 'JPY', total_balance: 2 },
    { currency: 'CNY', total_balance: '10' },
  ] };
  const quotas = new ProviderQuotas(async () => ({ token: 'fake' }), { transport: async () => payload });
  assert.deepEqual(await values(quotas), [{ kind: 'deepseek', balances: [
    { currency: 'CNY', balance: 0 }, { currency: 'USD', balance: -0.25 },
  ] }]);
  payload.balance_infos = [];
  assert.deepEqual(await values(quotas, only(), true), [failed]);
});

test('Sub2API 支持钱包、套餐和 key 周期；只允许已核对的字段', async () => {
  const source = only({ providers: [provider(deepId, 'sub2api', 'https://partner.example.org/v1')] });
  const secret = 'local-fake-credential';
  let payload;
  const quotas = new ProviderQuotas(async () => ({ token: secret }), { transport: async () => payload });
  payload = { mode: 'unrestricted', isValid: true, planName: '钱包余额', unit: 'USD', balance: 0, remaining: 0, usage: { arbitrary: secret } };
  assert.deepEqual(await values(quotas, source), [{ kind: 'sub2api', plan: '钱包余额', currency: 'USD', balance: 0 }]);
  payload = { mode: 'unrestricted', isValid: true, planName: '不限量' };
  assert.deepEqual(await values(quotas, source, true), [{ kind: 'sub2api', plan: '不限量' }]);
  payload = { mode: 'unrestricted', isValid: true, planName: `credential: ${secret}`, unit: 'USD', remaining: 0,
    subscription: { daily_usage_usd: 1, daily_limit_usd: 2, weekly_usage_usd: 7, weekly_limit_usd: 8, monthly_usage_usd: 12, monthly_limit_usd: 50 } };
  assert.deepEqual(await values(quotas, source, true), [{ kind: 'sub2api', currency: 'USD', remaining: 0, limits: [
    { period: 'day', used: 1, total: 2 }, { period: 'week', used: 7, total: 8 }, { period: 'month', used: 12, total: 50 },
  ] }]);
  payload = { mode: 'quota_limited', isValid: true, quota: { limit: 5, used: 5, remaining: 0 }, rate_limits: [
    { window: '5h', used: 0, limit: 1 }, { window: '1d', used: 3, limit: 2 }, { window: '7d', used: 4, limit: 6 },
    { window: '2d', used: 1, limit: 2 },
  ] };
  assert.deepEqual(await values(quotas, source, true), [{ kind: 'sub2api', currency: 'USD', remaining: 0, limits: [
    { period: 'total', used: 5, total: 5 }, { period: '5h', used: 0, total: 1 },
    { period: 'day', used: 3, total: 2 }, { period: 'week', used: 4, total: 6 },
  ] }]);
  payload = { mode: 'unrestricted', isValid: true, planName: secret };
  assert.deepEqual(await values(quotas, source, true), [failed]);
  payload = { mode: 'unrestricted', isValid: false, balance: 0 };
  assert.deepEqual(await values(quotas, source, true), [failed]);
});

test('错误模板、明文或非公网 URL 在读取认证前失败，不影响其他项', async () => {
  const providers = [
    provider(id(10), 'deepseek', 'https://api.deepseek.com.evil.example.org'),
    provider(id(11), 'deepseek', 'https://api.deepseek.com:444'),
    provider(id(12), 'sub2api', 'http://partner.example.org/v1'),
    provider(id(13), 'sub2api', 'https://2130706433/v1'),
    provider(id(14), 'sub2api', 'https://[::ffff:127.0.0.1]/v1'),
    provider(id(15), 'sub2api', 'https://api.example.internal/v1'),
    provider(deepId, 'deepseek', 'https://api.deepseek.com'),
    provider(subId, 'sub2api', 'https://partner.example.org', { configured: false }),
  ];
  const source = only({ providers, groups: [{ id: groupId, name: '含无效项', routes: providers.map(({ id }) => route(id)) }] });
  const asked = [];
  const quotas = new ProviderQuotas(async (id) => { asked.push(id); return { token: 'fake' }; }, { transport: async () => balance(0) });
  assert.deepEqual(await values(quotas, source), [...Array(6).fill(failed), deepValue(0), failed]);
  assert.deepEqual(asked, [deepId]);
});

test('成功只缓存 5 分钟；强刷或凭据读取失败清除旧数值，失败不缓存', async () => {
  let now = 0, calls = 0, broken = false, configured = true;
  const quotas = new ProviderQuotas(async () => configured ? { token: 'fake' } : undefined, {
    now: () => now,
    transport: async () => { calls++; if (broken) throw new Error('private raw response'); return balance(calls); },
  });
  assert.deepEqual(await values(quotas), [deepValue(1)]);
  now = 299_999;
  assert.deepEqual(await values(quotas), [deepValue(1)]);
  now = 300_000;
  assert.deepEqual(await values(quotas), [deepValue(2)]);
  broken = true;
  assert.deepEqual(await values(quotas, only(), true), [failed]);
  assert.deepEqual(await values(quotas), [failed]);
  broken = false;
  assert.deepEqual(await values(quotas), [deepValue(5)]);
  configured = false;
  assert.deepEqual(await values(quotas), [failed]);
  configured = true;
  assert.deepEqual(await values(quotas), [deepValue(6)]);
});

test('缓存按配置根、账号 ID、修订、模板、目标和凭据隔离', async () => {
  let token = 'fake-A';
  const calls = [];
  const options = { transport: async (url, headers) => {
    calls.push([url.href, headers.Authorization]);
    return { ...balance(calls.length), mode: 'unrestricted', isValid: true, balance: calls.length };
  } };
  const quotas = new ProviderQuotas(async () => ({ token }), options);
  assert.deepEqual(await values(quotas), [deepValue(1)]);
  token = 'fake-B';
  assert.deepEqual(await values(quotas), [deepValue(2)]);
  assert.deepEqual(await values(quotas, only({ revision: 'b'.repeat(64) })), [deepValue(3)]);
  assert.deepEqual(await values(quotas, only({ providers: [provider(deepId, 'sub2api', 'https://api.deepseek.com')] })), [{ kind: 'sub2api', balance: 4 }]);
  assert.deepEqual(await values(quotas, only({ providers: [provider(deepId, 'sub2api', 'https://partner.example.org')] })), [{ kind: 'sub2api', balance: 5 }]);
  assert.deepEqual(await values(quotas, only({
    providers: [provider(subId, 'deepseek', 'https://api.deepseek.com')], groups: [{ id: groupId, name: '另一账号', routes: [route(subId)] }],
  })), [deepValue(6)]);
  assert.deepEqual(await values(new ProviderQuotas(async () => ({ token }), options)), [deepValue(7)]);
  assert.deepEqual(calls.slice(3, 5).map(([url]) => url), ['https://api.deepseek.com/v1/usage', 'https://partner.example.org/v1/usage']);
});

test('同一凭据的并发请求合并；强刷不回旧数据，一个读者退出不会取消其他读者', async () => {
  const response = deferred();
  const requests = [];
  let loads = 0;
  const quotas = new ProviderQuotas(async () => { loads++; return { token: 'fake' }; }, {
    transport: async (_url, _headers, signal) => { requests.push(signal); return requests.length === 1 ? balance(1) : response.promise; },
  });
  assert.deepEqual(await values(quotas), [deepValue(1)]);
  const controller = new AbortController();
  const first = assert.rejects(values(quotas, only(), true, controller.signal), { name: 'AbortError' });
  await turn();
  const second = values(quotas);
  await turn();
  assert.equal(loads, 3);
  assert.equal(requests.length, 2);
  controller.abort();
  await first;
  assert.equal(requests[1].aborted, false);
  response.resolve(balance(2));
  assert.deepEqual(await second, [deepValue(2)]);
  assert.deepEqual(await values(quotas), [deepValue(2)]);
});

test('最后一个读者取消或配置失效会终止旧查询；迟到的结果不能回填缓存', async () => {
  const requests = [];
  const quotas = new ProviderQuotas(async () => ({ token: 'fake' }), {
    transport: async (_url, _headers, signal) => {
      const response = deferred(); requests.push({ response, signal }); return response.promise;
    },
  });
  const controller = new AbortController();
  const abandoned = assert.rejects(values(quotas, only(), false, controller.signal), { name: 'AbortError' });
  await turn();
  controller.abort();
  await abandoned;
  assert.equal(requests[0].signal.aborted, true);
  const stale = assert.rejects(values(quotas), { name: 'AbortError' });
  await turn();
  quotas.invalidate();
  await stale;
  assert.equal(requests[1].signal.aborted, true);
  const current = values(quotas);
  await turn();
  requests[2].response.resolve(balance(3));
  assert.deepEqual(await current, [deepValue(3)]);
  requests[0].response.resolve(balance(0));
  requests[1].response.resolve(balance(1));
  await turn();
  assert.deepEqual(await values(quotas), [deepValue(3)]);
  assert.equal(requests.length, 3);
});

test('同实例最大并发受限，超时请求只返回固定失败', async () => {
  const providers = Array.from({ length: 12 }, (_, i) => provider(id(20 + i), 'deepseek', 'https://api.deepseek.com'));
  const source = only({ providers, groups: [{ id: groupId, name: '多供应商', routes: providers.map(({ id }) => route(id)) }] });
  const requests = [];
  const quotas = new ProviderQuotas(async () => ({ token: 'fake' }), { transport: async () => {
    const response = deferred(); requests.push(response); return response.promise;
  } });
  const results = values(quotas, source);
  await turn();
  assert.equal(requests.length, 6);
  requests.slice().forEach((response) => response.resolve(balance(1)));
  await turn();
  assert.equal(requests.length, 12);
  requests.slice(6).forEach((response) => response.resolve(balance(2)));
  assert.equal((await results).filter((value) => value.kind === 'deepseek').length, 12);

  let transportSignal;
  const timeout = new ProviderQuotas(async () => ({ token: 'fake' }), { timeoutMs: 25, transport: async (_url, _headers, signal) => {
    transportSignal = signal;
    return waitOnAbort(signal);
  } });
  const keepAlive = setTimeout(() => {}, 500);
  try {
    assert.deepEqual(await values(timeout), [failed]);
    assert.equal(transportSignal.aborted, true);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('单组行数和配置根请求速率超限时显式失败，不伪造成功', async () => {
  let now = 0, requests = 0;
  const quotas = new ProviderQuotas(async () => ({ token: 'fake' }), { now: () => now, transport: async () => {
    requests++;
    return balance(requests);
  } });
  const providers = Array.from({ length: 257 }, (_, i) => provider(id(20 + i), 'deepseek', 'https://api.deepseek.com'));
  const group = (count) => snapshot({ providers, groups: [{ id: groupId, name: '多供应商', routes: providers.slice(0, count).map(({ id }) => route(id)) }] });
  await assert.rejects(values(quotas, group(257)), { message: '分组额度项目过多' });
  assert.equal(requests, 0);
  assert.equal((await values(quotas, group(256))).filter(({ kind }) => kind === 'deepseek').length, 256);
  assert.deepEqual(await values(quotas, group(1), true), [failed]);
  assert.equal(requests, 256);
  now = 10_000;
  assert.deepEqual(await values(quotas, group(1)), [deepValue(257)]);
});

function waitOnAbort(signal) {
  return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('fake raw timeout')), { once: true }));
}
