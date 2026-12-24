import type { Transaction } from 'dexie';
import { useLayoutEffect } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import { getPwaDatabase, makePwaDeviceId } from './db';
import { displayOrder, type QuotaChange, type QuotaScope, type QuotaSnapshot } from './display-snapshot';
import { clearProjectQuota, openProjectQuota, pruneProjectQuotas, useProjectQuota } from './project-quota';
import { projectQuotaPrefix } from './project-quota-key';

const db = getPwaDatabase();
const scope = { deviceId: 'device/one+two=', pairedAt: 'pair:1', projectId: 'project:x', groupId: 'group:%a' };
const address = ({ deviceId, pairedAt, projectId, groupId }: QuotaScope) => `${projectQuotaPrefix(deviceId, pairedAt, projectId)}${encodeURIComponent(groupId)}`;
const value = async (target = scope) => {
  const row = await db.settings.get(address(target));
  return row && JSON.parse(row.value) as { generation: string; snapshot?: QuotaSnapshot };
};
const count = () => db.settings.where('key').startsWith(projectQuotaPrefix()).count();
const sync = async () => {
  // 超过合并窗口，确保下面的空值断言发生在所有已排队事务结束之后。
  await new Promise(resolve => setTimeout(resolve, 70));
  await db.transaction('rw', db.devices, db.settings, async () => { await count(); });
};

async function pair(target = scope) {
  const { deviceId, pairedAt } = target;
  await db.devices.put({ id: makePwaDeviceId(deviceId), deviceId, pairedAt, relayUrl: 'ws://127.0.0.1:9' });
}

function reset(ids = ['account']): QuotaChange {
  const batch = displayOrder();
  return { batch, order: batch, update: { kind: 'reset', ids } };
}

function success(reset: QuotaChange, balance: number, id = 'account'): QuotaChange {
  return { batch: reset.batch, order: displayOrder(), update: { kind: 'item', refreshing: false,
    entry: { id, name: `Account ${id}`, value: { kind: 'deepseek', balances: [{ currency: 'USD', balance }] } } } };
}

async function deposit(target: QuotaScope, balance: number) {
  const writer = openProjectQuota(target);
  const batch = reset();
  writer([batch, success(batch, balance)]);
  await vi.waitFor(async () => expect((await value(target))?.snapshot?.rows[0]?.entry?.value).toMatchObject({ balances: [{ balance }] }));
  return { writer, batch };
}

beforeEach(async () => {
  await Promise.all([db.settings.clear(), db.devices.clear(), db.sessions.clear()]);
  await pair();
});

test('同组独立订阅跨页合并晚到的新结果，明确清理后旧写不能越代复活', async () => {
  const left = await deposit(scope, 60);
  await deposit(scope, 55);
  left.writer([success(left.batch, 47)]);
  await vi.waitFor(async () => expect((await value())?.snapshot?.rows[0]?.entry?.value).toMatchObject({ balances: [{ balance: 47 }] }));
  const otherProject = { ...scope, projectId: `${scope.projectId}:near` };
  await deposit(otherProject, 80);
  const stale = reset();
  left.writer([stale, success(stale, 30)]);
  await clearProjectQuota(scope);
  const replacement = await deposit(scope, 20);
  left.writer([success(stale, 10)]);
  await sync();
  expect((await value())?.snapshot?.batch).toBe(replacement.batch.batch);
  expect((await value(otherProject))?.snapshot?.rows[0]?.entry?.value).toMatchObject({ balances: [{ balance: 80 }] });
  expect(await db.sessions.count()).toBe(0);
});

test('完整目录移除不存在的组及账号，配对变化拒绝旧订阅写入', async () => {
  const deleted = { ...scope, groupId: 'deleted' };
  await deposit(deleted, 45);
  const writer = openProjectQuota(scope);
  const batch = reset(['account', 'deleted-account']);
  writer([batch, success(batch, 60), success(batch, 15, 'deleted-account')]);
  await vi.waitFor(async () => expect((await value())?.snapshot?.rows).toHaveLength(2));
  await pruneProjectQuotas(scope, [scope.groupId], ['account']);
  expect(await value(deleted)).toBeUndefined();
  expect((await value())?.snapshot?.rows.map(row => row.id)).toEqual(['account']);
  const oldReset = reset(['account', 'deleted-account']);
  writer([oldReset, success(oldReset, 10, 'deleted-account')]);
  await sync();
  expect((await value())?.snapshot?.rows.map(row => row.id)).toEqual(['account']);
  const before = await value();
  const oldPair = openProjectQuota(scope);
  await vi.waitFor(async () => expect(await value()).toEqual(before));
  const newPair = { ...scope, pairedAt: 'pair:2' };
  await pair(newPair);
  const late = reset();
  oldPair([late, success(late, 5)]);
  await deposit(newPair, 42);
  await sync();
  expect(await value()).toEqual(before);
  expect((await value(newPair))?.snapshot?.rows[0]?.entry?.value).toMatchObject({ balances: [{ balance: 42 }] });
});

test('并发预留 33 组仅留 32，优先淘汰空组而且晚到回调不重建', async () => {
  await deposit(scope, 80);
  const groups = Array.from({ length: 32 }, (_, i) => ({ ...scope, groupId: `new:${i}` }));
  const writers = groups.map(openProjectQuota);
  await vi.waitFor(async () => expect(await value(groups[31]!)).toBeDefined());
  expect(await count()).toBe(32);
  expect(await value(scope)).toBeDefined();
  const evicted = groups[0]!;
  expect(await value(evicted)).toBeUndefined();
  const batch = reset();
  writers[0]!([batch, success(batch, 2)]);
  await sync();
  expect(await value(evicted)).toBeUndefined();
  expect(await count()).toBe(32);
});

test('256 个账号的一波结果只保存一次组快照，暂时写失败后可用后续确认恢复', async () => {
  const writer = openProjectQuota(scope);
  await vi.waitFor(async () => expect(await value()).toMatchObject({ generation: expect.any(String) }));
  let writes = 0;
  function countWrite(_changes: unknown, _key: string, _old: unknown, transaction: Transaction) {
    // 对实际提交计数，而不是对已排队事务计数。
    transaction.on('complete', () => { writes++; });
  }
  db.settings.hook('updating', countWrite);
  const ids = Array.from({ length: 256 }, (_, i) => `acct-${i}`);
  const batch = reset(ids);
  try {
    writer([batch]);
    ids.forEach((id, i) => writer([success(batch, i, id)]));
    await vi.waitFor(async () => expect((await value())?.snapshot?.rows.filter(row => row.entry)).toHaveLength(256));
    expect(writes).toBe(1);
  } finally { db.settings.hook('updating').unsubscribe(countWrite); }
  const next = reset();
  const rejectWrite = () => { throw new Error('temporary storage failure'); };
  db.settings.hook('updating', rejectWrite);
  try {
    writer([next, success(next, 4)]);
    await sync();
    expect((await value())?.snapshot?.batch).toBe(batch.batch);
  } finally { db.settings.hook('updating').unsubscribe(rejectWrite); }
  writer([success(next, 4)]);
  await vi.waitFor(async () => expect((await value())?.snapshot?.batch).toBe(next.batch));
});

test('只按当前身份回看，不为 A→B→A 同键重用上一次读取；配对变化撤下历史', async () => {
  const another = { ...scope, groupId: 'other-group' };
  await deposit(scope, 100);
  await deposit(another, 80);
  const commits: { key: string; result: QuotaSnapshot | undefined }[] = [];
  function Harness({ target, identity }: { target: QuotaScope | undefined; identity: string }) {
    const result = useProjectQuota(target, identity);
    useLayoutEffect(() => { commits.push({ key: identity, result }); }, [identity, result]);
    return null;
  }
  const app = await render(<Harness target={scope} identity="A/1" />);
  await vi.waitFor(() => expect(commits.at(-1)?.result?.groupId).toBe(scope.groupId));
  await app.rerender(<Harness target={another} identity="B/2" />);
  expect(commits.find(commit => commit.key === 'B/2')?.result).toBeUndefined();
  const beforeReturn = commits.length;
  await app.rerender(<Harness target={scope} identity="A/1" />);
  expect(commits[beforeReturn]).toEqual({ key: 'A/1', result: undefined });
  await vi.waitFor(() => expect(commits.at(-1)?.result?.groupId).toBe(scope.groupId));
  await pair({ ...scope, pairedAt: 'pair:next' });
  await vi.waitFor(() => expect(commits.at(-1)?.result).toBeUndefined());
  expect((await value())?.snapshot?.rows[0]?.entry?.value).toMatchObject({ balances: [{ balance: 100 }] });
});
