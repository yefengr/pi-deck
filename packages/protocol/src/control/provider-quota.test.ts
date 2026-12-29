import { expect, test } from 'vitest';
import { encodeBase64, encodeUtf8 } from '../encoding.js';
import { decodeOuter, encodeOuter } from '../outer/codec.js';
import { MAX_ROUTE_TOKEN_CHARS } from '../outer/fields.js';
import { LIMITS } from '../outer/limits.js';
import {
  CONTROL_VERSION, controlEventFitsRelayFrame, controlEventSchema, decodeControlEvent, decodeControlResponse,
  encodeControlEvent, encodeControlResponse, providerQuotaSchema, quotaFailureReasonSchema,
  QUOTA_SUBSCRIPTION_LEASE_MS, QUOTA_SUBSCRIPTION_RENEW_MS,
  type ProviderQuota, type ProviderQuotaEvent,
} from './index.js';

const uuid = (n: number) => `10000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const token = 'x'.repeat(MAX_ROUTE_TOKEN_CHARS);
const head = {
  type: 'provider_quota', control_version: CONTROL_VERSION, target_channel_id: token,
  subscription_id: uuid(1), project_id: uuid(2), group_id: uuid(3), sequence: 1,
} as const;
const quotaHead = { id: uuid(4), name: '测试' };
const closed = { ...head, update: { kind: 'closed' } } as const;
const pending = { ...head, update: { kind: 'item', entry: { ...quotaHead, value: { kind: 'pending' } }, refreshing: true } } as const;

function rawPayload(value: unknown): string {
  return encodeBase64(encodeUtf8(JSON.stringify(value)), 'standard');
}

function item(value: ProviderQuota['value'], name = quotaHead.name): ProviderQuotaEvent {
  return { ...head, update: { kind: 'item', entry: { id: quotaHead.id, name, value }, refreshing: false } };
}

test('额度事件独立往返，不能作为 ControlResponse 解码，回执也不能作为事件解码', () => {
  const reset: ProviderQuotaEvent = { ...head, update: { kind: 'reset', ids: [] } };
  for (const event of [reset, pending, closed, item({ kind: 'failed', reason: 'timeout' })]) {
    const ct = encodeControlEvent(event);
    expect(decodeControlEvent(ct)).toEqual(event);
    expect(() => decodeControlResponse(ct)).toThrow();
  }
  const receipt = encodeControlResponse({
    type: 'provider_manage_result', control_version: CONTROL_VERSION, target_channel_id: head.target_channel_id,
    in_reply_to: 'request', status: 'ok', result: { quotaSubscriptionId: head.subscription_id },
  });
  expect(() => decodeControlEvent(receipt)).toThrow();
  expect(QUOTA_SUBSCRIPTION_LEASE_MS).toBe(30 * 60_000);
  expect(QUOTA_SUBSCRIPTION_RENEW_MS).toBe(10 * 60_000);
});

test('事件头、更新、额度条目和额度值均拒绝额外字段', () => {
  for (const event of [
    { ...closed, request_id: 'request' },
    { ...closed, control_version: 1 },
    { ...closed, target_channel_id: 'bad token' },
    { ...closed, target_channel_id: token + 'x' },
    { ...closed, subscription_id: 'bad uuid' },
    { ...closed, project_id: 'bad uuid' },
    { ...closed, group_id: 'bad uuid' },
    { ...closed, update: { ...closed.update, reason: 'closed' } },
    { ...head, update: { kind: 'reset', ids: [], cursor: 'more' } },
    { ...pending, update: { ...pending.update, refreshing: undefined } },
    { ...pending, update: { ...pending.update, cursor: 'more' } },
    { ...pending, update: { ...pending.update, entry: { ...pending.update.entry, raw: 'secret' } } },
    { ...pending, update: { ...pending.update, entry: { ...quotaHead, value: { kind: 'pending', balance: 0 } } } },
  ]) {
    expect(() => decodeControlEvent(rawPayload(event))).toThrow();
  }
  const invalid = { ...closed, update: { ...closed.update, reason: 'closed' } };
  expect(() => encodeControlEvent(invalid)).toThrow();
  expect(controlEventFitsRelayFrame(invalid)).toBe(false);
});

test('额度事件序号为正安全整数，重置成员必须是唯一且有序的 UUID', () => {
  for (const sequence of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1']) {
    expect(controlEventSchema.safeParse({ ...closed, sequence }).success).toBe(false);
  }
  const largest = { ...closed, sequence: Number.MAX_SAFE_INTEGER };
  expect(decodeControlEvent(encodeControlEvent(largest))).toEqual(largest);

  const ids = [uuid(11), uuid(10)];
  const reset = { ...head, update: { kind: 'reset', ids } } as const;
  expect(decodeControlEvent(encodeControlEvent(reset))).toEqual(reset);
  for (const invalidIds of [[ids[0], ids[0]], [ids[0], ids[0]!.toUpperCase()], ['not-a-uuid'], Array.from({ length: 257 }, (_, n) => uuid(n))]) {
    expect(controlEventSchema.safeParse({ ...reset, update: { ...reset.update, ids: invalidIds } }).success).toBe(false);
  }
});

test('额度失败只允许枚举原因，不能夹带旧值或原始返回', () => {
  const accepts = (value: unknown) => providerQuotaSchema.safeParse({ ...quotaHead, value }).success;
  const expectedReasons = [
    'connection_failed', 'timeout', 'reauthorize', 'invalid_key', 'forbidden',
    'rate_limited', 'unavailable', 'invalid_data', 'query_failed',
  ];
  expect(quotaFailureReasonSchema.options).toEqual(expectedReasons);
  for (const reason of expectedReasons) expect(accepts({ kind: 'failed', reason })).toBe(true);
  expect(accepts({ kind: 'pending' })).toBe(true);
  expect(accepts({ kind: 'failed' })).toBe(false);
  expect(accepts({ kind: 'failed', reason: 'timeout', balance: 5 })).toBe(false);
  expect(accepts({ kind: 'failed', reason: 'unexpected' })).toBe(false);
  expect(accepts({ kind: 'sub2api', plan: '不限量' })).toBe(true);
  expect(accepts({ kind: 'sub2api', raw: 'payload' })).toBe(false);
  expect(accepts({ kind: 'deepseek', balances: [{ balance: 0, currency: 'CNY' }] })).toBe(true);
});

test('Codex 额度接受 1 至 2 个正安全整数时间窗口、有界百分比和安全计划名', () => {
  const window = { windowSeconds: 18_000, remainingPercent: 0 };
  const second = { windowSeconds: Number.MAX_SAFE_INTEGER, remainingPercent: 100, resetAt: Number.MAX_SAFE_INTEGER };
  const accepts = (extra: object) => providerQuotaSchema.safeParse({
    ...quotaHead, value: { kind: 'codex', windows: [window], ...extra },
  }).success;
  expect(accepts({})).toBe(true);
  expect(accepts({ windows: [window, second], plan: '订'.repeat(100) })).toBe(true);
  expect(accepts({ windows: [{ ...window, remainingPercent: 12.5 }] })).toBe(true);
  for (const windows of [[], [window, second, window], [{ period: '5h', remainingPercent: 50 }], [{ ...window, period: '5h' }]]) {
    expect(accepts({ windows })).toBe(false);
  }
  for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(accepts({ windows: [{ ...window, windowSeconds: invalid }] })).toBe(false);
    expect(accepts({ windows: [{ ...window, resetAt: invalid }] })).toBe(false);
  }
  for (const remainingPercent of [-0.01, 100.01, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(accepts({ windows: [{ ...window, remainingPercent }] })).toBe(false);
  }
  for (const plan of ['', '   ', '订'.repeat(101), 'plus\n', '\tpl us', 'a\u009fb', '/tmp/plan', 'C:\\plan']) {
    expect(accepts({ plan })).toBe(false);
  }
});

test('满 256 成员重置与极值单项均能通过两跳完整 Relay 帧预算', () => {
  const maxInteger = Number.MAX_SAFE_INTEGER;
  const window = { windowSeconds: maxInteger, remainingPercent: 100, resetAt: maxInteger };
  const maxName = '额'.repeat(120);
  const events: ProviderQuotaEvent[] = [
    { ...head, update: { kind: 'reset', ids: Array.from({ length: 256 }, (_, n) => uuid(256 - n)) } },
    item({ kind: 'codex', plan: '测'.repeat(100), windows: [window, window] }, maxName),
    item({ kind: 'deepseek', balances: Array.from({ length: 16 }, () => ({ currency: 'CURRENCY', balance: -Number.MAX_VALUE })) }, maxName),
    item({
      kind: 'sub2api', plan: '测'.repeat(100), currency: 'CURRENCY', balance: -Number.MAX_VALUE,
      remaining: -Number.MAX_VALUE, limits: Array.from({ length: 8 }, () => ({ period: 'month', used: Number.MAX_VALUE, total: Number.MAX_VALUE })),
    }, maxName),
  ];
  const identity = encodeBase64(new Uint8Array(32), 'standard');
  for (const input of events) {
    const event = { ...input, sequence: maxInteger };
    expect(controlEventFitsRelayFrame(event)).toBe(true);
    const route = {
      type: 'route', device_id: identity, purpose: 'control', route_id: token,
      target: { kind: 'control', control_runtime_id: uuid(5) }, traffic_class: 'control',
      ct: encodeControlEvent(event), target_owner_id: identity,
    } as const;
    const uplink = encodeOuter('hostToRelay', route);
    const downlink = encodeOuter('relayToOwner', { ...route, delivery_id: token });
    expect(encodeUtf8(uplink).byteLength).toBeLessThan(LIMITS.controlDownBytes);
    expect(encodeUtf8(downlink).byteLength).toBeLessThan(LIMITS.controlDownBytes);
    expect(decodeOuter('hostToRelay', uplink)).toEqual(route);
    expect(decodeOuter('relayToOwner', downlink)).toEqual({ ...route, delivery_id: token });
    expect(decodeControlEvent(route.ct)).toEqual(event);
  }
});
