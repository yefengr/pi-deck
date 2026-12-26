import Dexie, { liveQuery, type ObservabilitySet } from "dexie";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { getPwaDatabase, type PwaSlotRecord } from "./db";
import { DRAFT_STORAGE_KEY } from "./draft-storage";
import { createHistoryCacheGuard } from "./history-cache-guards";
import { historyProtectionKeys, cacheTargetKey, type HistoryProtection } from "./history-cache-protection";
import { HistoryCacheSweep } from "./history-cache-reclaim";
import { touchHistory } from "./history-cache-record";
import type { UnifiedSessions } from "./use-unified-sessions";

const COLLECT_DELAY_MS = 1_000;
const BUSY_RETRY_MS = 3_000;
const RELEASE_RECHECK_MS = 60_000;
const ROUND_DELAY_MS = 100;
const READING_IDLE_MS = 500;

/** 只订阅已回收项的槽位表。另一页完成删除时也要刷新本页的旧历史列表。 */
const NO_SLOTS: PwaSlotRecord[] = [];
export function useOfflineHistorySlots(ready: boolean, refresh: () => Promise<void>, scope: string) {
  const [loaded, setLoaded] = useState<{ scope: string; rows: PwaSlotRecord[] }>();
  const [failure, setFailure] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => { setFailure(undefined); setAttempt(n => n + 1); }, []);
  useEffect(() => {
    if (!ready) return;
    let first = true;
    const subscription = liveQuery(() => getPwaDatabase().slots.toArray()).subscribe({
      next(rows) {
        setLoaded({ scope, rows });
        setFailure(undefined);
        if (!first) void refresh();
        first = false;
      },
      // 错误会终止订阅，不能把它解释为入口已全部回收。
      error() { setFailure(scope); },
    });
    return () => subscription.unsubscribe();
  }, [attempt, ready, refresh, scope]);
  const available = ready && loaded?.scope === scope;
  return { slots: available ? loaded.rows : NO_SLOTS, ready: available, failed: failure === scope, retry };
}

type Inputs = Omit<HistoryProtection, "pending"> & Pick<UnifiedSessions, "getControlClient" | "deviceReads"> & {
  pending: () => HistoryProtection["pending"];
  enabled: boolean;
  list: RefObject<HTMLDivElement | null>;
  hasHistory: boolean;
};

function watchCache(getClient: Inputs["getControlClient"]) {
  const db = getPwaDatabase();
  const guard = createHistoryCacheGuard(db);
  const controller = new AbortController();
  const { signal } = controller;
  let ready = false;
  let version = 0;
  let signature: string | undefined;
  let collecting = false;
  let requested = false;
  let timer: number | undefined;
  let due = Infinity;
  let job: HistoryCacheSweep | undefined;

  function schedule(delay = COLLECT_DELAY_MS) {
    if (signal.aborted || !ready || document.hidden) return;
    if (collecting) { requested = true; return; }
    if (timer !== undefined && due <= performance.now() + delay) return;
    window.clearTimeout(timer);
    due = performance.now() + delay;
    timer = window.setTimeout(() => { void collect(); }, delay);
  }
  async function collect() {
    timer = undefined;
    if (!ready || signal.aborted || document.hidden) return;
    collecting = true;
    requested = false;
    const start = version;
    job ??= new HistoryCacheSweep({ getClient, current: () => ready && version === start && !document.hidden, signal });
    const result = await job.step().catch(() => "blocked" as const);
    collecting = false;
    if (result !== "more" || start !== version) job = undefined;
    if (job) schedule(ROUND_DELAY_MS);
    else if (requested || start !== version) schedule();
    else if (result === "busy") schedule(BUSY_RETRY_MS);
    // 其他标签页被系统终止时没有卸载事件，复查活锁而不按失联时长删除。
    else if (result === "blocked") schedule(RELEASE_RECHECK_MS);
  }
  const changed = (parts: ObservabilitySet) => {
    if (Object.keys(parts).some(key => key.startsWith(`idb://${db.name}/sessions/`) || key.startsWith(`idb://${db.name}/cacheGuards/`))) schedule();
  };
  Dexie.on("storagemutated", changed);
  window.addEventListener("storage", e => { if (!e.key || e.key === DRAFT_STORAGE_KEY) schedule(); }, { signal });
  document.addEventListener("visibilitychange", () => schedule(), { signal });
  return {
    schedule,
    update(keys: string[]) {
      const next = JSON.stringify(keys);
      if (signature === next) return;
      signature = next;
      const tick = ++version;
      ready = false;
      job = undefined;
      void guard.update(keys).then(() => {
        if (tick !== version || signal.aborted) return;
        ready = true;
        schedule();
      }, () => { if (tick === version) signature = undefined; });
    },
    dispose() {
      controller.abort();
      window.clearTimeout(timer);
      Dexie.on.storagemutated.unsubscribe(changed);
      void guard.dispose().catch(() => {});
    },
  };
}

export function useHistoryCache(input: Inputs) {
  const { enabled, getControlClient, deviceReads, viewing, list, hasHistory } = input;
  const watcher = useRef<ReturnType<typeof watchCache> | null>(null);
  useLayoutEffect(() => {
    if (!enabled || !navigator.locks) return;
    const page = watchCache(getControlClient);
    watcher.current = page;
    return () => { watcher.current = null; page.dispose(); };
  }, [enabled, getControlClient]);
  useLayoutEffect(() => { watcher.current?.update(historyProtectionKeys({ ...input, pending: input.pending() })); });
  useEffect(() => { watcher.current?.schedule(); }, [deviceReads]);

  const id = viewing?.endpointId && viewing.sessionId ? cacheTargetKey(viewing) : null;
  useEffect(() => {
    if (!enabled || !id) return;
    let timer: number | undefined;
    let lastInput = 0;
    const touch = (at: number) => { void touchHistory(id, at).catch(() => {}); };
    const flush = () => { if (lastInput) touch(lastInput); lastInput = 0; };
    const read = (event: Event) => {
      if (document.hidden || !(event.target instanceof Node) || !list.current?.contains(event.target)) return;
      lastInput = Date.now();
      window.clearTimeout(timer);
      timer = window.setTimeout(flush, READING_IDLE_MS);
    };
    const visible = () => { if (!document.hidden) touch(Date.now()); };
    visible();
    const controller = new AbortController();
    const { signal } = controller;
    document.addEventListener("visibilitychange", visible, { signal });
    for (const event of ["wheel", "touchmove", "pointerdown", "keydown"]) {
      document.addEventListener(event, read, { capture: true, passive: true, signal });
    }
    return () => { controller.abort(); window.clearTimeout(timer); flush(); };
  }, [enabled, id, list, hasHistory]);
}
