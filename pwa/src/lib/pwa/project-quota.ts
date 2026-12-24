import { liveQuery } from 'dexie';
import { useEffect, useMemo, useState } from 'react';
import { z } from 'zod';
import { getPwaDatabase, makePwaDeviceId, type PwaDatabase } from './db';
import { displayOrder, type QuotaChange, type QuotaScope, type QuotaSnapshot } from './display-snapshot';
import { putHistoryRecord } from './history-cache-record';
import { projectQuotaPrefix } from './project-quota-key';
import { mergeQuota, quotaOrderSchema, readQuota } from './quota-snapshot';

const MAX_PROJECT_QUOTAS = 32;
// Control 的初始清单与各项会逐帧到达；短窗口将同一波结果合成一次整组写入。
const QUOTA_WRITE_WINDOW_MS = 32;

type Project = Omit<QuotaScope, 'groupId'>;
type ResetChange = QuotaChange & { update: Extract<QuotaChange['update'], { kind: 'reset' }> };
type QuotaRecord = { generation: string; updated?: string; snapshot?: QuotaSnapshot };
const recordSchema = z.strictObject({ generation: z.uuid(), updated: quotaOrderSchema.optional(), snapshot: z.unknown().optional() });

function projectPrefix({ deviceId, pairedAt, projectId }: Project): string {
  return projectQuotaPrefix(deviceId, pairedAt, projectId);
}

function quotaKey(scope: QuotaScope): string {
  return `${projectPrefix(scope)}${encodeURIComponent(scope.groupId)}`;
}

function readRecord(value?: string): QuotaRecord | undefined {
  if (value === undefined) return;
  try {
    const record = recordSchema.safeParse(JSON.parse(value)).data;
    if (record) return { ...record, snapshot: readQuota(record.snapshot) };
  } catch { /* 损坏的本地记录不参与回放。 */ }
}

async function stillPaired(db: PwaDatabase, { deviceId, pairedAt }: Project): Promise<boolean> {
  return (await db.devices.get(makePwaDeviceId(deviceId)))?.pairedAt === pairedAt;
}

async function reserve(db: PwaDatabase, scope: QuotaScope, key: string): Promise<string | undefined> {
  return db.transaction('rw', db.devices, db.settings, async () => {
    if (!await stillPaired(db, scope)) return;
    const existing = readRecord((await db.settings.get(key))?.value);
    if (existing) return existing.generation;
    const records = (await db.settings.where('key').startsWith(projectQuotaPrefix()).toArray()).filter(row => row.key !== key);
    const excess = records.length - MAX_PROJECT_QUOTAS + 1;
    if (excess > 0) {
      const evict = records.map(row => ({ key: row.key, updated: readRecord(row.value)?.updated ?? '' }));
      evict.sort((a, b) => a.updated < b.updated ? -1 : a.updated > b.updated ? 1 : 0);
      await db.settings.bulkDelete(evict.slice(0, excess).map(row => row.key));
    }
    const generation = crypto.randomUUID();
    await db.settings.put({ key, value: JSON.stringify({ generation }) });
    return generation;
  });
}

function applyBatch(db: PwaDatabase, scope: QuotaScope, key: string, generation: string, changes: readonly QuotaChange[]): Promise<boolean> {
  return db.transaction('rw', db.devices, db.settings, async () => {
    if (!await stillPaired(db, scope)) return false;
    const current = readRecord((await db.settings.get(key))?.value);
    if (current?.generation !== generation) return false;
    const snapshot = mergeQuota(current.snapshot, scope, changes, true);
    if (!snapshot || snapshot === current.snapshot) return true;
    let updated = current.updated !== undefined && current.updated > snapshot.batch ? current.updated : snapshot.batch;
    for (const row of snapshot.rows) if (row.order !== undefined && row.order > updated) updated = row.order;
    await db.settings.put({ key, value: JSON.stringify({ generation, updated, snapshot }) });
    return true;
  });
}

export function openProjectQuota(scope: QuotaScope): (changes: readonly QuotaChange[]) => void {
  const target = { ...scope };
  const key = quotaKey(target);
  const db = getPwaDatabase();
  // 在订阅开始时预留，回调只持有这里绑定的代次，绝不重新预留已清除的组。
  const reserved = reserve(db, target, key).catch(() => undefined);
  let reset: ResetChange | undefined;
  let queued: QuotaChange[][] = [];
  let scheduled = false;
  let expired = false;

  async function flush() {
    const generation = await reserved;
    const batches = queued;
    queued = [];
    if (generation === undefined) {
      expired = true;
      return;
    }
    for (const changes of batches) {
      try {
        if (!await applyBatch(db, target, key, generation, changes)) {
          expired = true;
          return;
        }
      } catch { /* 本地写入失败不影响实时订阅，后续确认仍可写入。 */ }
    }
  }

  function schedule() {
    if (scheduled || expired || !queued.length) return;
    scheduled = true;
    setTimeout(() => {
      void flush().finally(() => {
        scheduled = false;
        if (expired) queued = [];
        else schedule();
      });
    }, QUOTA_WRITE_WINDOW_MS);
  }

  return (changes) => {
    if (expired) return;
    for (const change of changes) {
      const { update } = change;
      if (update.kind === 'reset') {
        if (change.order !== change.batch || (reset && change.order <= reset.order)) continue;
        reset = { ...change, update: { kind: 'reset', ids: [...update.ids] } };
        queued.push([reset]);
        continue;
      }
      if (!reset || change.batch !== reset.batch || update.refreshing || update.entry.value.kind === 'pending') continue;
      const batch = queued.at(-1);
      if (batch?.[0]?.batch === reset.batch) batch.push(change);
      else queued.push([reset, change]);
    }
    schedule();
  };
}

export function useProjectQuota(scope: QuotaScope | undefined, key: string): QuotaSnapshot | undefined {
  const { deviceId, pairedAt, projectId, groupId } = scope ?? {};
  const selection = useMemo(() => ({ key, scope: deviceId === undefined || pairedAt === undefined || projectId === undefined || groupId === undefined
    ? undefined : { deviceId, pairedAt, projectId, groupId } }), [key, deviceId, pairedAt, projectId, groupId]);
  const [result, setResult] = useState<{ selection: typeof selection; snapshot: QuotaSnapshot | undefined }>();
  useEffect(() => {
    if (!selection.scope) return;
    const target = selection.scope;
    const recordKey = quotaKey(target);
    const db = getPwaDatabase();
    let current = true;
    const subscription = liveQuery(() => db.transaction('r', db.devices, db.settings, async () => {
      if (!await stillPaired(db, target)) return;
      const snapshot = readRecord((await db.settings.get(recordKey))?.value)?.snapshot;
      if (snapshot?.projectId === target.projectId && snapshot.groupId === target.groupId) return snapshot;
    })).subscribe({
      next: snapshot => { if (current) setResult({ selection, snapshot }); },
      error: () => { if (current) setResult({ selection, snapshot: undefined }); },
    });
    return () => { current = false; subscription.unsubscribe(); };
  }, [selection]);
  return result?.selection === selection ? result.snapshot : undefined;
}

/** 只有权威拒绝或删除才联动历史；普通淘汰、切组和断线不清历史。与 settings 同一事务封住旧清单。 */
async function invalidateSessionQuotas(db: PwaDatabase, scope: Project, order: string,
  removed: (group: string) => boolean, accounts?: ReadonlySet<string>) {
  if (!await stillPaired(db, scope)) return;
  const sessions = await db.sessions.where('deviceId').equals(scope.deviceId).filter(row =>
    row.displayMeta?.pairedAt === scope.pairedAt && (row.quotaSnapshot?.projectId ?? row.modelDisplay?.projectId) === scope.projectId).toArray();
  for (const row of sessions) {
    const snapshot = row.quotaSnapshot;
    const group = snapshot?.groupId ?? row.modelDisplay?.binding?.groupId;
    if (!group || !row.displayMeta || order <= (row.displayMeta.quotaInvalidated ?? '') || snapshot && snapshot.batch > order) continue;
    const next = { ...row, displayMeta: { ...row.displayMeta, quotaInvalidated: order } };
    if (removed(group)) delete next.quotaSnapshot;
    else if (accounts && snapshot) {
      const rows = snapshot.rows.filter(item => accounts.has(item.id));
      if (rows.length === snapshot.rows.length) continue;
      next.quotaSnapshot = { ...snapshot, rows };
    } else continue;
    await putHistoryRecord(next, row, row.cacheEventBytes, 'display');
  }
}

export async function clearProjectQuota(scope: Project, groupId?: string): Promise<void> {
  const db = getPwaDatabase();
  const order = displayOrder();
  await db.transaction('rw', db.devices, db.settings, db.sessions, async () => {
    if (groupId !== undefined) await db.settings.delete(quotaKey({ ...scope, groupId }));
    else await db.settings.where('key').startsWith(projectPrefix(scope)).delete();
    await invalidateSessionQuotas(db, scope, order, group => groupId === undefined || groupId === group);
  });
}

export async function pruneProjectQuotas(scope: Project, groups: readonly string[], accounts: readonly string[]): Promise<void> {
  const db = getPwaDatabase();
  const activeGroups = new Set(groups.map(groupId => quotaKey({ ...scope, groupId })));
  const activeAccounts = new Set(accounts);
  const order = displayOrder();
  await db.transaction('rw', db.devices, db.settings, db.sessions, async () => {
    const records = await db.settings.where('key').startsWith(projectPrefix(scope)).toArray();
    const removed: string[] = [];
    const kept: typeof records = [];
    for (const { key, value } of records) {
      if (!activeGroups.has(key)) {
        removed.push(key);
        continue;
      }
      const prior = readRecord(value);
      if (!prior?.snapshot) continue;
      const rows = prior.snapshot.rows.filter(row => activeAccounts.has(row.id));
      if (rows.length === prior.snapshot.rows.length) continue;
      // 成员由权威目录删除后，原代次的晚到 reset 也不能补回它。
      const record: QuotaRecord = { ...prior, generation: crypto.randomUUID(), snapshot: { ...prior.snapshot, rows } };
      kept.push({ key, value: JSON.stringify(record) });
    }
    if (removed.length) await db.settings.bulkDelete(removed);
    if (kept.length) await db.settings.bulkPut(kept);
    await invalidateSessionQuotas(db, scope, order, group => !activeGroups.has(quotaKey({ ...scope, groupId: group })), activeAccounts);
  });
}
