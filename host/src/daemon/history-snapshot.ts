import { randomBytes } from 'node:crypto';
import { HISTORY_SNAPSHOT_TTL_MS } from '@pi-deck/protocol/control';
import type { ControlContext } from './control.js';
import { authorizeHistory, type HistoryAuthorization, type HistoryTarget } from './history-authorization.js';
import { DeckError } from './store-types.js';
import { historyCursor, type HistoryPosition, type HistoryProjection } from './worktree-history-page.js';

export const MAX_HISTORY_SNAPSHOT_BYTES = 128 * 1024 * 1024;
const MAX_SNAPSHOTS = 16;
const MAX_BUILDS = 2;
export type HistorySnapshot = { id: string; expires: number; authorization: HistoryAuthorization; projection: HistoryProjection; timer?: NodeJS.Timeout };
type Build = { authorization: HistoryAuthorization; promise: Promise<HistorySnapshot> };
type Cache = { snapshots: Map<string, HistorySnapshot>; builds: Set<Build>; signals: WeakSet<AbortSignal>; bytes: number };
const caches = new WeakMap<ControlContext, Cache>();

function remove(cache: Cache, snapshot: HistorySnapshot): void {
  clearTimeout(snapshot.timer);
  if (cache.snapshots.delete(snapshot.id)) cache.bytes -= snapshot.projection.bytes;
}

function cacheFor(ctx: ControlContext, signal?: AbortSignal): Cache {
  let cache = caches.get(ctx);
  if (!cache) {
    cache = { snapshots: new Map(), builds: new Set(), signals: new WeakSet(), bytes: 0 };
    caches.set(ctx, cache);
  }
  for (const snapshot of cache.snapshots.values()) if (snapshot.expires <= Date.now()) remove(cache, snapshot);
  if (signal && !cache.signals.has(signal)) {
    const current = cache;
    cache.signals.add(signal);
    signal.addEventListener('abort', () => {
      for (const snapshot of current.snapshots.values()) if (snapshot.authorization.signal === signal) remove(current, snapshot);
    }, { once: true });
  }
  return cache;
}

function sameScope(auth: HistoryAuthorization, owner: string, request: HistoryTarget, signal?: AbortSignal): boolean {
  return auth.owner === owner && auth.signal === signal && auth.channel === request.channel_id &&
    auth.slot.slot_id === request.slot_id && auth.slot.session_id === request.session_id;
}

export function checkHistorySnapshot(snapshot: HistorySnapshot, full = false): void {
  if (full) snapshot.authorization.checkFull();
  else snapshot.authorization.check();
  if (snapshot.expires <= Date.now()) throw new DeckError('stale');
}

/** 控制代由 Relay 已有断线信号标识；不接受跨代、跨通道和失效游标重建快照。 */
export async function getHistorySnapshot(ctx: ControlContext, owner: string, request: HistoryTarget, signal: AbortSignal | undefined,
  build: (authorization: HistoryAuthorization, id: string) => Promise<HistoryProjection>): Promise<{ snapshot: HistorySnapshot; position?: HistoryPosition }> {
  const cache = cacheFor(ctx, signal);
  const position = request.type === 'read_session_history' && request.cursor ? historyCursor(request.cursor) : undefined;
  const pinned = position?.snapshotId ?? (request.type === 'verify_session_history' ? request.snapshot_id : undefined);
  if (pinned) {
    const snapshot = cache.snapshots.get(pinned);
    const invalid = () => new DeckError(position ? 'invalid_cursor' : 'stale');
    if (!snapshot || !sameScope(snapshot.authorization, owner, request, signal)) throw invalid();
    try { checkHistorySnapshot(snapshot); }
    catch (error) {
      remove(cache, snapshot);
      if (error instanceof DeckError && error.code !== 'stale') throw error;
      throw invalid();
    }
    cache.snapshots.delete(snapshot.id);
    cache.snapshots.set(snapshot.id, snapshot);
    return { snapshot, position };
  }
  // 命中也逐次检查授权、停机、租约、项目和原件版本；失效后不能继续沿用旧快照。
  for (const snapshot of cache.snapshots.values()) {
    if (!sameScope(snapshot.authorization, owner, request, signal)) continue;
    try { checkHistorySnapshot(snapshot); }
    catch { remove(cache, snapshot); break; }
    cache.snapshots.delete(snapshot.id);
    cache.snapshots.set(snapshot.id, snapshot);
    return { snapshot };
  }
  const authorization = authorizeHistory(ctx, owner, request, signal);
  for (const pending of cache.builds) {
    if (!sameScope(pending.authorization, owner, request, signal)) continue;
    pending.authorization.check();
    const snapshot = await pending.promise;
    checkHistorySnapshot(snapshot);
    return { snapshot };
  }
  if (cache.builds.size >= MAX_BUILDS) throw new DeckError('capacity');
  const id = randomBytes(18).toString('base64url');
  const expires = Date.now() + HISTORY_SNAPSHOT_TTL_MS;
  const pending: Build = { authorization, promise: Promise.resolve().then(async () => {
    authorization.check();
    const projection = await build(authorization, id);
    const snapshot: HistorySnapshot = { id, expires, authorization, projection };
    checkHistorySnapshot(snapshot);
    if (projection.bytes > MAX_HISTORY_SNAPSHOT_BYTES) throw new DeckError('capacity');
    // 数量与字节都有限；只淘汰最久未使用项，不延长硬 TTL。
    while (cache.snapshots.size >= MAX_SNAPSHOTS || cache.bytes + projection.bytes > MAX_HISTORY_SNAPSHOT_BYTES) {
      const oldest = cache.snapshots.values().next().value;
      if (!oldest) throw new DeckError('capacity');
      remove(cache, oldest);
    }
    cache.snapshots.set(id, snapshot);
    cache.bytes += projection.bytes;
    // 即使页面不再翻页，过期后也主动释放正文。
    snapshot.timer = setTimeout(() => remove(cache, snapshot), expires - Date.now()).unref();
    return snapshot;
  }) };
  cache.builds.add(pending);
  try { return { snapshot: await pending.promise }; }
  finally { cache.builds.delete(pending); }
}
