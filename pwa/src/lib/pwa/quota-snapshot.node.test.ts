import { expect, test } from 'vitest';
import type { ProviderQuota } from '@pi-deck/protocol/control';
import { displayOrder, type QuotaChange } from './display-snapshot';
import { mergeQuota, readQuota } from './quota-snapshot';

const scope = { projectId: 'test-project', groupId: 'test-group' };
const order = (at: number) => displayOrder(at);
function reset(at: number, ...ids: string[]): QuotaChange {
  const batch = order(at);
  return { order: batch, batch, update: { kind: 'reset', ids } };
}
function item(at: number, batch: QuotaChange, id: string, value: ProviderQuota['value'], name = id, refreshing = false): QuotaChange {
  return { order: order(at), batch: batch.batch, update: { kind: 'item', entry: { id, name, value }, refreshing } };
}
const balance = (amount: number): ProviderQuota['value'] => ({ kind: 'deepseek', balances: [{ currency: 'USD', balance: amount }] });
const failure = { kind: 'failed', reason: 'timeout' } as const;

test('各用途独立保留历史成功值与名称，重置后首次失败只留下失败', () => {
  const previous = reset(1, 'a', 'b');
  const forSession = mergeQuota(undefined, scope, [previous, item(2, previous, 'a', balance(100), 'Original')]);
  const forProject = mergeQuota(undefined, scope, [previous, item(3, previous, 'a', balance(60), 'Another account name')]);
  const next = reset(4, 'b', 'a');
  const pending = item(5, next, 'a', { kind: 'pending' }, 'Renamed');
  const refreshing = item(6, next, 'a', balance(1), 'Renamed', true);
  const waiting = mergeQuota(forSession, scope, [next, pending, refreshing])!;
  expect(waiting.rows).toEqual([{ id: 'b' }, forSession?.rows[0]]);
  const replayed = readQuota(JSON.parse(JSON.stringify(waiting)))!;
  expect(replayed.rows[1]?.successBatch).toBe(previous.batch);
  expect(mergeQuota(forProject, scope, [next, pending, refreshing])?.rows).toEqual([{ id: 'b' }, forProject?.rows[0]]);
  const failed = mergeQuota(replayed, scope, [item(7, next, 'a', failure, 'Renamed')])!;
  expect(failed.rows[1]).toMatchObject({ entry: { name: 'Renamed', value: failure }, failure: 'timeout' });
  expect(failed.rows[1]?.successBatch).toBeUndefined();
  expect(mergeQuota(failed, scope, [item(8, previous, 'a', balance(99))])).toBe(failed);
  expect(mergeQuota(failed, scope, [item(9, next, 'b', balance(25))])?.rows[1]).toBe(failed.rows[1]);
});

test('同批成功后失败保留成功，同批恢复时整行替换；空清单与换组隔离', () => {
  const batch = reset(1, 'c');
  const changes = [batch, item(2, batch, 'c', balance(42), 'Last success'), item(3, batch, 'c', failure)];
  const recorded = mergeQuota(undefined, scope, changes)!;
  expect(recorded.rows[0]).toMatchObject({ entry: { name: 'Last success', value: balance(42) }, failure: 'timeout' });
  expect(readQuota(JSON.parse(JSON.stringify(recorded)))).toEqual(recorded);
  expect(mergeQuota(recorded, scope, changes)).toBe(recorded);
  const recovered = mergeQuota(recorded, scope, [item(4, batch, 'c', balance(39), 'Recovered')]);
  expect(recovered?.rows[0]).toMatchObject({ entry: { name: 'Recovered', value: balance(39) } });
  expect(recovered?.rows[0]?.failure).toBeUndefined();
  const empty = mergeQuota(recovered, scope, [reset(5)]);
  expect(empty?.rows).toEqual([]);
  expect(mergeQuota(empty, scope, [item(6, batch, 'c', balance(10))])).toBe(empty);
  expect(mergeQuota(recovered, { ...scope, groupId: 'different' }, [])).toBeUndefined();
});

test('跨页写以最新清单和账号标记为准，独立旧批次必须提交匹配清单证明', () => {
  const left = reset(1, 'a');
  const right = reset(3, 'a');
  const early = item(2, left, 'a', balance(50));
  const recent = item(4, right, 'a', balance(42));
  const now = mergeQuota(undefined, scope, [right, recent], true)!;
  expect(mergeQuota(now, scope, [left, early], true)).toBe(now);
  const newer = item(5, left, 'a', balance(31));
  expect(mergeQuota(now, scope, [newer], true)).toBe(now);
  expect(mergeQuota(now, scope, [left, newer])).toBe(now);
  const leftSuccess = readQuota(mergeQuota(now, scope, [left, newer], true))!;
  expect(leftSuccess.rows[0]).toMatchObject({ entry: { value: balance(31) }, successBatch: left.batch });
  const leftFailure = mergeQuota(leftSuccess, scope, [left, item(6, left, 'a', failure)], true)!;
  expect(leftFailure.rows[0]).toMatchObject({ entry: { value: balance(31) }, failure: 'timeout' });
  const failed = mergeQuota(now, scope, [left, item(6, left, 'a', failure)], true)!;
  expect(failed.rows[0]?.entry?.value).toEqual(failure);
  expect(mergeQuota(failed, scope, [left, newer], true)).toBe(failed);
  const different = reset(2, 'a', 'b');
  expect(mergeQuota(failed, scope, [different, item(7, different, 'a', balance(60))], true)).toBe(failed);
});

test('跨页接收标记由时刻、页面和页面内顺序确定，适用配对身份不会进入快照', () => {
  const pageId = (page: number) => `00000000-0000-4000-8000-00000000000${page}`;
  const pageOrder = (value: string, page: number) => {
    const [time, , seq] = value.split(':');
    return `${time}:${pageId(page)}:${seq}`;
  };
  const batchFor = (at: number, page: number) => {
    const first = reset(at, 'a');
    const mark = pageOrder(first.batch, page);
    return { ...first, order: mark, batch: mark };
  };
  const a = batchFor(1, 1);
  const b = batchFor(1, 2);
  const resultA = item(5, a, 'a', balance(20));
  const resultB = item(5, b, 'a', balance(30));
  const fullScope = { ...scope, deviceId: 'device', pairedAt: 'original-pair' };
  const stored = mergeQuota(undefined, fullScope, [b, { ...resultB, order: pageOrder(resultB.order, 2) }], true)!;
  expect(Object.keys(stored).sort()).toEqual(['batch', 'groupId', 'projectId', 'rows']);
  const decoded = readQuota(JSON.parse(JSON.stringify(stored)))!;
  expect(decoded.rows[0]?.successBatch).toBe(b.batch);
  expect(mergeQuota(decoded, fullScope, [a, { ...resultA, order: pageOrder(resultA.order, 1) }], true)).toBe(decoded);
  const newerA = item(6, a, 'a', balance(10));
  expect(mergeQuota(decoded, fullScope, [a, { ...newerA, order: pageOrder(newerA.order, 1) }], true)?.rows[0]?.entry?.value).toEqual(balance(10));
});

test('回读使用同一安全投影，保留合规的假 ID、套餐、窗口和多币种额度', () => {
  const batch = reset(1, 'codex', 'deepseek', 'sub2api', 'unsafe');
  const codex = { kind: 'codex', plan: 'Plus', windows: [{ windowSeconds: 18_000, remainingPercent: 51, resetAt: 100_000 }] } as const;
  const deepseek = { kind: 'deepseek', balances: [{ currency: 'CNY', balance: 2 }, { currency: 'USD', balance: 10 }] } as const;
  const sub2api = { kind: 'sub2api', plan: 'Team', balance: 5, remaining: 2, currency: 'CNY', limits: [{ period: 'day', used: 3, total: 4 }] } as const;
  const values = [{ ...codex, windows: [...codex.windows] }, { ...deepseek, balances: [...deepseek.balances] }, { ...sub2api, limits: [...sub2api.limits] }] satisfies ProviderQuota['value'][];
  const safe = mergeQuota(undefined, scope, [batch, ...values.map((value, i) => item(i + 2, batch, value.kind, value)),
    item(5, batch, 'unsafe', balance(7), '/Users/private/account')])!;
  expect(safe.rows.map(row => row.entry?.value)).toEqual([...values, undefined]);
  expect(JSON.stringify(safe)).not.toContain('/Users/private');
  expect(readQuota(safe)).toEqual(safe);
  expect(readQuota({ ...safe, rows: [...safe.rows, safe.rows[0]] })).toBeUndefined();
  const oversized = Array.from({ length: 257 }, (_, i) => `id-${i}`);
  expect(readQuota({ ...safe, rows: oversized.map(id => ({ id })) })).toBeUndefined();
  expect(mergeQuota(safe, scope, [reset(6, ...oversized)])).toBe(safe);
  const corrupt = { ...safe, rows: [{ ...safe.rows[0], entry: { ...safe.rows[0]?.entry, token: 'unexpected-private-value' } }, ...safe.rows.slice(1)] };
  expect(readQuota(corrupt)?.rows[0]?.entry).toBeUndefined();
  expect(readQuota(corrupt)?.rows[1]).toEqual(safe.rows[1]);
  const secret = 'api_key: fake-sensitive-value';
  const redacted = mergeQuota(safe, scope, [item(7, batch, 'codex', { ...values[0]!, kind: 'codex', plan: secret, windows: [...codex.windows] })]);
  expect(JSON.stringify(redacted)).not.toContain(secret);
  expect(redacted?.rows[0]?.entry?.value).toEqual({ kind: 'codex', windows: codex.windows });
});
