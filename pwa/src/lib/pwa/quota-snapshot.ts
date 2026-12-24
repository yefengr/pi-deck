import { providerQuotaSchema, quotaFailureReasonSchema, type ProviderQuota } from '@pi-deck/protocol/control';
import { z } from 'zod';
import type { QuotaChange, QuotaRow, QuotaScope, QuotaSnapshot } from './display-snapshot';
import { safeText } from './safe-display';

const MAX_MEMBERS = 256;
// 仍由线上 schema 校验 UUID；本地展示兼容隔离测试中的非 UUID 标识。
const idSchema = z.string().min(1).max(120).refine(id => Boolean(safeText(id)) && !Array.from(id).some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127));
export const quotaOrderSchema = z.string().regex(/^\d{16}:[\da-f-]{36}:\d{16}$/i);
const entrySchema = providerQuotaSchema.extend({ id: idSchema });
const snapshotSchema = z.strictObject({
  projectId: idSchema, groupId: idSchema, batch: quotaOrderSchema,
  rows: z.array(z.object({ id: idSchema, entry: z.unknown().optional(), failure: z.unknown().optional(),
    order: quotaOrderSchema.optional(), successBatch: quotaOrderSchema.optional() })).max(MAX_MEMBERS),
});

type Scope = Pick<QuotaScope, 'projectId' | 'groupId'>;
type Reset = Extract<QuotaChange['update'], { kind: 'reset' }>;

function safeEntry(raw: unknown): ProviderQuota | undefined {
  const entry = entrySchema.safeParse(raw).data;
  if (!entry || entry.value.kind === 'pending' || !safeText(entry.name)) return;
  const { value } = entry;
  if ((value.kind === 'codex' || value.kind === 'sub2api') && value.plan !== undefined && !safeText(value.plan)) {
    const safe = { ...value };
    delete safe.plan;
    return entrySchema.safeParse({ ...entry, value: safe }).data;
  }
  return entry;
}

export function readQuota(value: unknown): QuotaSnapshot | undefined {
  const snapshot = snapshotSchema.safeParse(value).data;
  if (!snapshot || new Set(snapshot.rows.map(row => row.id.toLowerCase())).size !== snapshot.rows.length) return;
  const rows: QuotaRow[] = snapshot.rows.map(({ id, entry: raw, failure: reason, order, successBatch }) => {
    const entry = safeEntry(raw);
    const row: QuotaRow = { id };
    if (order !== undefined) row.order = order;
    if (entry?.id === id) row.entry = entry;
    const failure = row.entry?.value.kind === 'failed' ? row.entry.value.reason : quotaFailureReasonSchema.safeParse(reason).data;
    if (failure !== undefined) row.failure = failure;
    if (row.entry && row.entry.value.kind !== 'failed' && order !== undefined && successBatch !== undefined
      && successBatch <= snapshot.batch && successBatch < order) {
      row.successBatch = successBatch;
    }
    return row;
  });
  return { ...snapshot, rows };
}

function updateRow(previous: QuotaRow, change: QuotaChange, raw: ProviderQuota): QuotaRow {
  const { id } = previous;
  const { order, batch } = change;
  const entry = safeEntry(raw);
  if (raw.value.kind !== 'failed') {
    return entry ? { id, entry, order, successBatch: batch } : { id, order };
  }
  const failure = quotaFailureReasonSchema.safeParse(raw.value.reason).data;
  if (failure === undefined) return previous;
  return previous.successBatch === batch && previous.entry
    ? { ...previous, order, failure }
    : entry ? { id, entry, order, failure } : { id, order, failure };
}

/** 跨页写需同时提供旧批次的真实 reset 作为成员证据；它不会替换较新的清单。 */
export function mergeQuota(previous: QuotaSnapshot | undefined, scope: Scope, changes: readonly QuotaChange[], shared = false): QuotaSnapshot | undefined {
  const current = previous?.projectId === scope.projectId && previous.groupId === scope.groupId ? previous : undefined;
  let batch = current?.batch;
  let rows: Map<string, QuotaRow> | undefined;
  const members = () => rows ??= new Map(current?.rows.map(row => [row.id, row]));
  const resets = new Map<string, Reset>();
  const matches = new Map<string, boolean>();
  let changed = false;
  for (const change of changes) {
    const { order, update } = change;
    if (update.kind === 'reset') {
      if (change.batch !== order || update.ids.length > MAX_MEMBERS || new Set(update.ids.map(id => id.toLowerCase())).size !== update.ids.length) continue;
      if (shared) {
        resets.set(order, update);
        matches.delete(order);
      }
      if (batch !== undefined && order <= batch) continue;
      const old = members();
      rows = new Map(update.ids.map(id => [id, old.get(id) ?? { id }]));
      batch = order;
      matches.clear();
      changed = true;
      continue;
    }
    if (batch === undefined || order <= batch || order <= change.batch || update.refreshing || update.entry.value.kind === 'pending') continue;
    const old = members().get(update.entry.id);
    if (!old || (old.order !== undefined && order <= old.order)) continue;
    if (change.batch !== batch) {
      if (!shared || change.batch > batch) continue;
      let verified = matches.get(change.batch);
      if (verified === undefined) {
        const proven = resets.get(change.batch)?.ids;
        verified = proven !== undefined && proven.length === members().size
          && Array.from(members().keys()).every((id, index) => id === proven[index]);
        matches.set(change.batch, verified);
      }
      if (!verified) continue;
    }
    const next = updateRow(old, change, update.entry);
    if (next === old) continue;
    members().set(old.id, next);
    changed = true;
  }
  return changed && batch !== undefined ? { projectId: scope.projectId, groupId: scope.groupId, batch, rows: [...members().values()] } : current;
}
