import { providerBindingSchema } from '@pi-deck/protocol/control';
import { sessionStatusSchema } from '@pi-deck/protocol/session';
import { liveQuery } from 'dexie';
import { useEffect, useMemo, useState } from 'react';
import { getPwaDatabase, makePwaDeviceId, type PwaTimelineSessionRecord } from './db';
import { quotaOrderSchema, readQuota } from './quota-snapshot';
import { safeBinding, safeExtensions, safeText } from './safe-display';
import { makeTimelineScopeId, type TimelineScope, type TimelineSessionDetails } from './timeline-store';

type SessionIdentity = Pick<TimelineScope, 'deviceId' | 'endpointId' | 'sessionId'>;
type SavedDisplay = { kind: 'idle' | 'loading' | 'missing' | 'error'; details?: never } |
  { kind: 'found'; details: TimelineSessionDetails; generation?: string };

const statusFields = sessionStatusSchema.pick({ context: true, usage: true, branch: true });

// 缓存只提供展示值。独立校验各块，损坏的额度不能让用量和模型也消失。
function readDisplay(row: PwaTimelineSessionRecord): TimelineSessionDetails {
  const details: TimelineSessionDetails = { model: safeText(row.model), thinking: safeText(row.thinking) };
  const status = row.lastStatus;
  if (status && Number.isSafeInteger(status.updatedAt) && status.updatedAt > 0) {
    const fields = statusFields.safeParse({ context: status.context, usage: status.usage, branch: status.branch });
    if (fields.success) details.lastStatus = {
      ...fields.data, branch: safeText(fields.data.branch) ?? null, updatedAt: status.updatedAt,
      extensions: safeExtensions(status.extensions ?? []),
    };
  }
  const quotaInvalidated = quotaOrderSchema.safeParse(row.displayMeta?.quotaInvalidated).data;
  if (row.displayMeta && quotaInvalidated) details.displayMeta = { pairedAt: row.displayMeta.pairedAt, quotaInvalidated };
  const saved = row.modelDisplay;
  if (!saved) return details;
  const binding = safeBinding(providerBindingSchema.safeParse(saved.binding).data);
  const projectId = safeText(saved.projectId);
  const kind = saved.channelKind;
  details.modelDisplay = {
    modelId: safeText(saved.modelId), provider: safeText(saved.provider), projectId, binding,
    channelKind: binding?.channel && (kind === 'api_key' || kind === 'codex') ? kind : undefined,
  };
  if (binding?.groupId && !binding.stale) {
    const quota = readQuota(row.quotaSnapshot);
    if (quota?.groupId === binding.groupId && (!projectId || quota.projectId === projectId)) details.quotaSnapshot = quota;
  }
  return details;
}

/** 直接按身份读摘要，eventCount 为零也可用。切换身份时同步隔离前一次查询结果。 */
export function useSessionDisplayRecord(scope: SessionIdentity | null, retry?: unknown, onError?: (message: string) => void): SavedDisplay {
  const id = scope ? makeTimelineScopeId(scope) : null;
  const deviceId = scope?.deviceId;
  const key = useMemo(() => ({ id, deviceId }), [id, deviceId]);
  const [result, setResult] = useState<{ key: typeof key; value: SavedDisplay }>();
  const current = result?.key === key ? result.value : undefined;
  useEffect(() => {
    const { id, deviceId } = key;
    if (!id || !deviceId) return;
    const db = getPwaDatabase();
    let active = true;
    const subscription = liveQuery(() => db.transaction('r', db.sessions, db.devices, async (): Promise<SavedDisplay> => {
      const row = await db.sessions.get(id);
      if (!row || makeTimelineScopeId(row) !== id) return { kind: 'missing' };
      const paired = await db.devices.get(makePwaDeviceId(deviceId));
      if (!paired || (row.displayMeta && paired.pairedAt !== row.displayMeta.pairedAt)) return { kind: 'missing' };
      return { kind: 'found', details: readDisplay(row), generation: row.cacheGeneration };
    })).subscribe({
      next: value => { if (active) setResult({ key, value }); },
      error: () => {
        if (!active) return;
        setResult({ key, value: { kind: 'error' } });
        onError?.('Could not read saved conversations.');
      },
    });
    return () => { active = false; subscription.unsubscribe(); };
  }, [key, retry, onError]);
  return current ?? { kind: id ? 'loading' : 'idle' };
}

export function useSavedSessionStatus(scope: SessionIdentity | null): TimelineSessionDetails | undefined {
  return useSessionDisplayRecord(scope).details;
}
