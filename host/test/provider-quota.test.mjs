import assert from 'node:assert/strict';
import { test } from 'node:test';
import { providerSnapshotSchema } from '@pi-deck/protocol/control';
import { quotaTargets } from '../dist/daemon/provider-quota-targets.js';
import { quotaValue } from '../dist/daemon/provider-quota-values.js';
import { id, api, apiRoute, codexRoute, group, balance } from './quota-business-fixture.mjs';

const credentials = { token: 'fake-secret', accountId: 'local-account' };
const failed = (reason) => ({ kind: 'failed', reason });
const parse = (kind, value) => quotaValue(kind, value, credentials);

function targets(overrides) {
  return quotaTargets(providerSnapshotSchema.parse({
    revision: 'a'.repeat(64), catalog: [], providers: [], groups: [], codexAccounts: [], ...overrides,
  }));
}

test('按组实际引用去重；只保留启用模板和聊天/生图绑定的账号', () => {
  const a = id(1), b = id(2), c = id(3), disabled = id(4), unused = id(5), image = id(6);
  const { groups, targets: refs } = targets({
    providers: [api(a), api(b, 'sub2api', 'https://partner.example.org/prefix/v1/'), api(disabled, null), api(unused)],
    codexAccounts: [c, image].map((id) => ({ id, name: '同名账号', configured: true })),
    groups: [group(id(11), [apiRoute(a, 'first'), apiRoute(a, 'second'), apiRoute(b), apiRoute(disabled), codexRoute(c)], c),
      group(id(12), [apiRoute(a)], image), group(id(13), [])],
  });
  assert.deepEqual(groups.get(id(11)), [a, b, c]);
  assert.deepEqual(groups.get(id(12)), [a, image]);
  assert.deepEqual(groups.get(id(13)), []);
  assert.deepEqual([...refs], [a, b, c, image].map((id, i) => [id, {
    id, name: i < 2 ? '同名线路' : '同名账号', kind: ['deepseek', 'sub2api', 'codex', 'codex'][i],
    url: new URL(['https://api.deepseek.com/user/balance', 'https://partner.example.org/prefix/v1/usage',
      'https://chatgpt.com/backend-api/wham/usage', 'https://chatgpt.com/backend-api/wham/usage'][i]),
  }]));
});

test('Sub2API 支持配置的 HTTP(S) 本机和内网服务，DeepSeek 仍只允许官方 HTTPS 来源', () => {
  const cases = [
    ['deepseek', 'https://api.deepseek.com.evil.example.org', undefined],
    ['deepseek', 'https://api.deepseek.com:444', undefined],
    ['deepseek', 'http://api.deepseek.com/v1', undefined],
    ['sub2api', 'http://127.0.0.1:8000/v1', 'http://127.0.0.1:8000/v1/usage'],
    ['sub2api', 'https://[::1]:8443/prefix/v1/', 'https://[::1]:8443/prefix/v1/usage'],
    ['sub2api', 'https://api.example.internal/prefix', 'https://api.example.internal/prefix/v1/usage'],
  ];
  const providers = cases.map(([template, url], i) => api(id(i + 1), template, url));
  const { targets: refs, groups } = targets({ providers, groups: [group(id(9), providers.map(({ id }) => apiRoute(id)))] });
  assert.equal(groups.get(id(9)).length, cases.length);
  assert.deepEqual([...refs.values()].map(({ url }) => url?.href), cases.map(([, , url]) => url));
});

test('Codex 采用实际窗口长度；拒绝不同账号、过滤敏感套餐名，不带其他用量', () => {
  const five = { used_percent: 100, limit_window_seconds: 18_000, reset_at: 2_000_000_001 };
  const day = { used_percent: 12, limit_window_seconds: 86_400, reset_at: 2_000_000_002 };
  const payload = {
    account_id: credentials.accountId, plan_type: 'plus', user_id: 'private-user', credits: { balance: 10 },
    additional_rate_limits: [{ rate_limit: { primary_window: five } }],
    rate_limit: { primary_window: day, secondary_window: five },
  };
  assert.deepEqual(parse('codex', payload), { kind: 'codex', plan: 'plus', windows: [
    { windowSeconds: 86_400, remainingPercent: 88, resetAt: 2_000_000_002_000 },
    { windowSeconds: 18_000, remainingPercent: 0, resetAt: 2_000_000_001_000 },
  ] });
  assert.deepEqual(parse('codex', { ...payload, plan_type: credentials.token,
    rate_limit: { primary_window: { ...day, reset_at: 1.5 }, secondary_window: null } }),
  { kind: 'codex', windows: [{ windowSeconds: 86_400, remainingPercent: 88 }] });
  assert.deepEqual(parse('codex', { ...payload, account_id: 'another-account' }), failed('reauthorize'));
  assert.deepEqual(parse('codex', { ...payload, rate_limit: { primary_window: { ...day, limit_window_seconds: 0 } } }), failed('invalid_data'));
});

test('DeepSeek 保留真实零值和多币种，过滤坏行；空余额不是成功', () => {
  const rows = [...balance(0).balance_infos, { currency: 'CNY', total_balance: '-0.25' },
    { currency: 'EUR', total_balance: '1e99' }, { currency: 'bad name', total_balance: '3' },
    { currency: 'JPY', total_balance: 2 }, { currency: 'USD', total_balance: '10' }];
  assert.deepEqual(parse('deepseek', { is_available: false, balance_infos: rows }), { kind: 'deepseek', balances: [
    { currency: 'USD', balance: 0 }, { currency: 'CNY', balance: -0.25 },
  ] });
  assert.deepEqual(parse('deepseek', { balance_infos: [] }), failed('invalid_data'));
});

test('Sub2API 区分钱包、套餐、无上限与耗尽；过期或禁用不展示可用额度', () => {
  const wallet = { mode: 'unrestricted', isValid: true, planName: '钱包余额', unit: 'USD', balance: 0, remaining: 0 };
  assert.deepEqual(parse('sub2api', wallet), { kind: 'sub2api', plan: '钱包余额', currency: 'USD', balance: 0 });
  const subscription = { mode: 'unrestricted', isValid: true, planName: '不限量', unit: 'USD' };
  assert.deepEqual(parse('sub2api', { ...subscription, remaining: -1 }), { kind: 'sub2api', plan: '不限量', currency: 'USD' });
  assert.deepEqual(parse('sub2api', { ...subscription, planName: `credential: ${credentials.token}`, remaining: 0,
    subscription: { daily_usage_usd: 1, daily_limit_usd: 2, weekly_usage_usd: 7, weekly_limit_usd: 8, monthly_usage_usd: 12, monthly_limit_usd: 50 } }),
  { kind: 'sub2api', currency: 'USD', remaining: 0, limits: [
    { period: 'day', used: 1, total: 2 }, { period: 'week', used: 7, total: 8 }, { period: 'month', used: 12, total: 50 },
  ] });
  const quota = { mode: 'quota_limited', isValid: true, status: 'quota_exhausted', quota: { limit: 5, used: 5, remaining: 0, unit: 'USD' }, rate_limits: [
    { window: '5h', used: 0, limit: 1 }, { window: '1d', used: 3, limit: 2 }, { window: '7d', used: 4, limit: 6 },
    { window: '2d', used: 1, limit: 2 },
  ] };
  assert.deepEqual(parse('sub2api', quota), { kind: 'sub2api', currency: 'USD', remaining: 0, limits: [
    { period: 'total', used: 5, total: 5 }, { period: '5h', used: 0, total: 1 },
    { period: 'day', used: 3, total: 2 }, { period: 'week', used: 4, total: 6 },
  ] });
  assert.deepEqual(parse('sub2api', { ...quota, status: 'expired' }), failed('invalid_key'));
  assert.deepEqual(parse('sub2api', { ...quota, status: 'disabled', isValid: false }), failed('forbidden'));
  assert.deepEqual(parse('sub2api', { ...subscription, planName: credentials.token }), failed('invalid_data'));
});
