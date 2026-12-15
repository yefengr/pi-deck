import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PeerChannel } from "@/lib/pi-deck/peer-channel";
import { TimelineEventFragmentAssembler } from "@/lib/pwa/timeline-transfer";
import { TimelineHistoryLoader, TIMELINE_PAGE_SIZE } from "@/lib/pwa/timeline-history-loader";
import { TimelineLocalPager } from "@/lib/pwa/timeline-local-pager";
import { TimelineReadingWindow, type ReadingSlice } from "./timeline-reading-window";
import { TimelineRuntime, type TimelinePreviewTarget, type TimelineScope, type TimelineRuntimeChange, type TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { TIMELINE_RECENT_LIMIT } from "@/lib/pwa/timeline-reconnect";
import { StreamDisplayBuffer } from "@/lib/pwa/stream-display-buffer";
import { StreamDisplayScheduler } from "@/lib/pwa/stream-display-scheduler";
import { clearTimelineBranchCheckpoint, discardTimelineEventsAfter, ensureTimelineBranchCheckpoint, latestTimelineEvent, loadTimeline, mergeTimelineEvents, replaceTimelineEvents, type TimelineBranchCheckpoint, type TimelineScope as StoreScope } from "@/lib/pwa/timeline-store";
import { beginTimelinePersistenceEpoch, enqueueTimelinePersistence } from "@/lib/pwa/timeline-persistence";
import { useTimelineViewport } from "@/lib/pwa/use-timeline-viewport";
import { leftQueueIntoTimeline, queuedMessageSnapshot } from "@/lib/pwa/queued-message-display";
import { useTimelineEarlier } from "@/lib/pwa/use-timeline-earlier";
import type { ClientFrame } from "@/lib/pi-deck/protocol-v2/frames";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";

type MutableRef<T> = { current: T };
type StartLiveOptions = {
  scope: TimelineScope;
  headSeq: number;
  send: (request: ClientFrame) => boolean;
  onHistoryChanged: () => void;
  onBranchMismatch: () => void;
};
type UseTimelineOptions = {
  channelRef: MutableRef<PeerChannel | null>;
  reportHistoryFailure: (message: string) => void;
  reportRecoveryFailure?: (message: string) => void;
  clearRecoveryFailure?: () => void;
  observeDelivery?: (change: TimelineRuntimeChange, scope: TimelineScope | null) => void;
};

/** 只读历史中已读的本地页，供附件推算与缺口标记。 */
export type TimelineHistoryState = { status: "loading" | "ready" | "error"; events: readonly TimelineEvent[]; related?: readonly TimelineEvent[] };

function sameFormalEvents(left: readonly TimelineEvent[], right: readonly TimelineEvent[]): boolean {
  if (left.length !== right.length) return false;
  const rightById = new Map(right.map((event) => [event.event_id, event]));
  return left.every((event) => JSON.stringify(event) === JSON.stringify(rightById.get(event.event_id)));
}

/** 检查点必须在新帧写入前登记。正常追加也会推进叶节点，只按同一序号核对事件身份。 */
function branchCheck(runtime: TimelineRuntime, epoch: number, { scope, headSeq, onBranchMismatch }: StartLiveOptions,
  knownStale: boolean, current: () => boolean, report: (message: string) => void) {
  let verified = false;
  let checkpoint: TimelineBranchCheckpoint | null = null;
  const latest = knownStale ? Promise.resolve(null) : latestTimelineEvent(scope).catch(() => null);
  const stale = latest.then(event => knownStale || (event?.event_seq ?? 0) > headSeq);
  if (!knownStale) {
    void enqueueTimelinePersistence(runtime, epoch, () => discardTimelineEventsAfter(scope, headSeq)).catch(() => {
      if (current()) report("Could not update local history.");
    });
  }
  const ready = knownStale ? Promise.resolve(false) : enqueueTimelinePersistence(runtime, epoch, async () => {
    checkpoint = await ensureTimelineBranchCheckpoint(scope).catch(async () => {
      const event = await latest;
      return event?.event_seq === undefined ? null : { eventSeq: event.event_seq, eventId: event.event_id };
    });
  }).catch(() => false);
  return {
    stale,
    latest,
    async cached(target: StoreScope, { start, end }: { start: number; end: number }, changed: () => void) {
      if ((await stale && runtime.replacing) || (!verified && (await latest || checkpoint))) return [];
      return loadTimeline(target, changed, { start, end, limit: end - start + 1 });
    },
    async verify(loader: TimelineHistoryLoader, onChecking: () => void) {
      if (verified) return true;
      await ready;
      const obsolete = await stale;
      if (!current()) return false;
      const mark = checkpoint;
      if (!obsolete && mark) {
        if (mark.eventSeq > headSeq) { onBranchMismatch(); return false; }
        onChecking();
        const remoteId = await loader.fetchEventId(mark.eventSeq);
        if (!remoteId || !current()) return false;
        if (remoteId !== mark.eventId) { onBranchMismatch(); return false; }
        await clearTimelineBranchCheckpoint(scope, mark).catch(() => {});
      }
      verified = true;
      return current();
    },
  };
}

/** 在线与只读历史共享视口。阅读片段仅替换显示列表，不接管实时事件、投递或队列。 */
export function useTimeline({ channelRef, reportHistoryFailure, reportRecoveryFailure = reportHistoryFailure, clearRecoveryFailure, observeDelivery }: UseTimelineOptions) {
  const [items, setItems] = useState<TimelineViewItem[]>([]);
  const [lastSyncedAt, setLastSyncedAt] = useState<number>();
  const [history, setHistory] = useState<TimelineHistoryState | null>(null);
  const [catchupFailed, setCatchupFailed] = useState(false);
  const [catchingUp, setCatchingUp] = useState(false);
  const [quietCatchup, setQuietCatchup] = useState(false);
  const [runtime] = useState(() => new TimelineRuntime());
  const runtimeRef = useRef(runtime);
  const queueSnapshotReady = useSyncExternalStore(runtime.subscribeQueueSnapshot, runtime.getQueueSnapshotReady);
  const historyLoaderRef = useRef<TimelineHistoryLoader | null>(null);
  const fragmentAssemblerRef = useRef<TimelineEventFragmentAssembler | null>(null);
  const publishedQueueRef = useRef<ReadonlySet<string>>(new Set());
  const committedQueueRef = useRef<ReadonlySet<string>>(new Set());
  const reportQueueCommit = useCallback((ids: ReadonlySet<string>) => { committedQueueRef.current = ids; }, []);
  const contextGenerationRef = useRef(0);
  const replacementGateRef = useRef(false);
  const stagedOutput = useRef(new Set<string>());
  const failedCatchupRef = useRef<(() => Promise<boolean>) | null>(null);
  const branchGate = useRef<"preparing" | "checking" | "ready">("ready");
  const [queuedEarlier, setQueuedEarlier] = useState(false);
  const pendingEarlier = useRef<(() => void) | null>(null);
  const forceAuthoritativeReplacementRef = useRef(false);
  const catchingUpRef = useRef(false);
  const previewTokenRef = useRef(0);
  const [slice, setSlice] = useState<ReadingSlice | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const viewport = useTimelineViewport(slice?.items ?? items);
  const [reading] = useState(() => new TimelineReadingWindow(runtime, viewport, setSlice, setUncertain));
  const { receiveRealtimeOutput, prepareHistoryPrepend, reset: resetOutputFollowing, whenScrollIdle, captureOwnSend, followOwnSend, followingNow } = viewport;
  const earlier = useTimelineEarlier({ prepareHistoryPrepend, whenScrollIdle });
  const { sourceRef: earlierSourceRef, release: releaseEarlier, attach: attachEarlier, handlers: earlierHandlers, setFailed: setEarlierFailed, setHasEarlier: setHasEarlierState } = earlier;
  const noteOutput = useCallback((key: string) => {
    if (replacementGateRef.current) stagedOutput.current.add(key);
    else receiveRealtimeOutput(key);
  }, [receiveRealtimeOutput]);
  // 内容折叠成短列表也能恢复跟随，未必伴随 scroll 事件。
  useLayoutEffect(() => {
    if (viewport.followingOutput) reading.followed();
  }, [viewport.followingOutput, reading]);
  const [streamDisplay] = useState(() => new StreamDisplayScheduler(new StreamDisplayBuffer(), () => undefined));
  const [displayPending, setDisplayPending] = useState(false);
  useLayoutEffect(() => {
    streamDisplay.setPublisher((next, realtime, pending) => {
      setDisplayPending(pending);
      const displayedQueue = new Set([...publishedQueueRef.current].filter((id) => committedQueueRef.current.has(id)));
      const dequeued = followingNow() && leftQueueIntoTimeline(displayedQueue, next) ? captureOwnSend() : null;
      publishedQueueRef.current = queuedMessageSnapshot(next);
      setItems(next);
      if (dequeued) followOwnSend(dequeued);
      if (!realtime) return;
      const groups = new Set(next.flatMap((item) => item.kind === "partial" ? [item.partial.group_id] : []));
      for (const groupId of groups) receiveRealtimeOutput(groupId);
    });
  }, [captureOwnSend, followOwnSend, followingNow, receiveRealtimeOutput, streamDisplay]);

  const renderChange = useCallback((change: TimelineRuntimeChange, resetDisplay: boolean) => {
    if (resetDisplay) {
      publishedQueueRef.current = new Set();
      committedQueueRef.current = new Set();
    }
    streamDisplay.update(change.items, resetDisplay);
  }, [streamDisplay]);

  useEffect(() => {
    const onVisibilityChange = () => {
      publishedQueueRef.current = new Set();
      committedQueueRef.current = new Set();
      streamDisplay.setHidden(document.hidden);
    };
    onVisibilityChange();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      streamDisplay.cancel();
    };
  }, [streamDisplay]);

  const applyTimelineChange = useCallback((change: TimelineRuntimeChange, resetDisplay = false) => {
    if (change.pendingCapacityExceeded) reportHistoryFailure("Too many queued messages or attachments. Existing messages were kept. Reconnect after the queue gets smaller.");
    observeDelivery?.(change, runtime.currentScope);
    for (const frame of change.observed) channelRef.current?.send(frame);
    const displayChange = change.observed.length === 0 ? change : { ...change, observed: [] };
    if (replacementGateRef.current) return;
    renderChange(displayChange, resetDisplay);
  }, [channelRef, observeDelivery, renderChange, reportHistoryFailure, runtime]);

  const disposeLoader = useCallback(() => {
    releaseEarlier();
    reading.disconnect();
    historyLoaderRef.current = null;
    branchGate.current = "ready";
    pendingEarlier.current = null;
    setQueuedEarlier(false);
    failedCatchupRef.current = null;
    catchingUpRef.current = replacementGateRef.current = false;
    stagedOutput.current.clear();
    setCatchupFailed(false);
    setEarlierFailed(false);
    setCatchingUp(false);
    clearRecoveryFailure?.();
  }, [clearRecoveryFailure, reading, releaseEarlier, setEarlierFailed]);

  const finishReplacement = useCallback(async (generation: number, epoch: number, replace: boolean, append: boolean): Promise<boolean> => {
    while (generation === contextGenerationRef.current && runtime.replacing) {
      const scope = runtime.currentScope;
      if (!scope) return false;
      const stagedEvents = append ? runtime.stagedEvents() : runtime.formalEvents();
      try {
        if (!append || stagedEvents.length) {
          const persisted = await enqueueTimelinePersistence(runtime, epoch, () => replace
            ? replaceTimelineEvents(scope, stagedEvents) : mergeTimelineEvents(scope, stagedEvents));
          if (!persisted) return false;
        }
      } catch {
        if (generation === contextGenerationRef.current) reportRecoveryFailure("Could not update local history.");
        return false;
      }
      if (generation !== contextGenerationRef.current || !runtime.replacing) return false;
      if (!sameFormalEvents(stagedEvents, append ? runtime.stagedEvents() : runtime.formalEvents())) continue;
      replacementGateRef.current = false;
      const change = runtime.commitReplacement();
      for (const frame of change.observed) channelRef.current?.send(frame);
      renderChange(change, true);
      for (const group of stagedOutput.current) receiveRealtimeOutput(group);
      stagedOutput.current.clear();
      setLastSyncedAt(Date.now());
      return true;
    }
    return false;
  }, [channelRef, receiveRealtimeOutput, renderChange, reportRecoveryFailure, runtime]);

  const startLive = useCallback((options: StartLiveOptions) => {
    const { scope, headSeq, send, onHistoryChanged, onBranchMismatch } = options;
    const generation = ++contextGenerationRef.current;
    const current = () => generation === contextGenerationRef.current;
    previewTokenRef.current++;
    streamDisplay.cancel();
    disposeLoader();
    setHistory(null);
    branchGate.current = "preparing";
    const force = forceAuthoritativeReplacementRef.current;
    forceAuthoritativeReplacementRef.current = false;
    const epoch = beginTimelinePersistenceEpoch(runtime);
    const pending = reading.begin(scope, force);
    const prepared = runtime.prepareLive(scope, headSeq);
    const { plan } = prepared;
    const branch = branchCheck(runtime, epoch, options, force || prepared.sequenceRegressed, current, reportHistoryFailure);
    const protect = prepared.previewMatched || (pending.visible && plan.earliestSeq !== null) || (!!pending.saved && !pending.saved.following);
    const append = plan.mode === "append" && protect && plan.earliestSeq !== null;
    if (append) runtime.stageAppend();
    setQuietCatchup(prepared.previewMatched || pending.visible);
    fragmentAssemblerRef.current = new TimelineEventFragmentAssembler({ session_id: scope.sessionId, leaf_id: scope.leafId });
    const save = async (events: readonly TimelineEvent[]) => {
      if (current() && !runtime.replacing) await enqueueTimelinePersistence(runtime, epoch, () => mergeTimelineEvents(scope, events));
    };
    const loader = new TimelineHistoryLoader({
      scope, headSeq, send,
      ...(plan.earliestSeq === null ? {} : { boundary: plan.earliestSeq }),
      currentLeafId: () => runtime.currentScope?.sessionId === scope.sessionId ? runtime.currentScope.leafId : scope.leafId,
      load: (target, range) => branch.cached(target, range, onHistoryChanged),
      persist: (_, events) => save(events),
      ...earlierHandlers({ current, apply: (events) => {
        applyTimelineChange(runtime.prependHistory(events));
        if (runtime.replacing) return;
        if (!catchingUpRef.current) clearRecoveryFailure?.();
        setLastSyncedAt(Date.now());
        onHistoryChanged();
      }, immediate: () => runtime.replacing, onError: reportRecoveryFailure }),
    });
    historyLoaderRef.current = loader;
    attachEarlier(loader);
    catchingUpRef.current = plan.startSeq !== null || runtime.replacing;
    setCatchingUp(catchingUpRef.current);
    replacementGateRef.current = runtime.replacing;
    if (plan.mode === "append") applyTimelineChange(prepared.change);
    else {
      renderChange(prepared.change, true);
      streamDisplay.cancel();
    }
    // 已有正文先隔离新帧；空白首开可先展示权威最近页。重试只重做失败的阶段。
    let loaded = plan.startSeq === null, located = false, committed = false;
    const verify = () => branch.verify(loader, () => { if (current()) branchGate.current = "checking"; });
    const synchronize = async () => {
      const stale = await branch.stale;
      if (!current()) return false;
      if (stale && plan.mode === "append" && plan.earliestSeq !== null) { onBranchMismatch(); return false; }
      // 若本地末条落入首屏，先核对再合并，避免同序号换支时写入冲突挡住核验。
      const cachedHead = (await branch.latest)?.event_seq ?? 0;
      if (!current() || ((protect || cachedHead >= (plan.startSeq ?? Infinity)) && !await verify())) return false;
      if (!loaded && plan.startSeq !== null) loaded = await loader.loadRange(plan.startSeq, plan.endSeq);
      if (!loaded || !current()) return false;
      if (!located) located = await reading.prepare({ loader, head: headSeq, mismatch: onBranchMismatch, apply: applyTimelineChange, save }, pending, stale);
      if (!located || !current()) return false;
      if (!committed) {
        if (runtime.replacing) {
          if (!await finishReplacement(generation, epoch, stale, append) || !current()) return false;
          onHistoryChanged();
        }
        reading.finish();
        committed = true;
        // 首屏提交触发的自动补页也必须排到最后一次核验之后，不能在 await 间隙丢掉。
        branchGate.current = "checking";
        catchingUpRef.current = false;
        setCatchingUp(false);
      }
      return verify();
    };
    const attempt = async (): Promise<boolean> => {
      const succeeded = await synchronize();
      if (!current()) return false;
      catchingUpRef.current = false;
      setCatchingUp(false);
      failedCatchupRef.current = succeeded ? null : attempt;
      setCatchupFailed(!succeeded);
      const queued = pendingEarlier.current;
      pendingEarlier.current = null;
      setQueuedEarlier(false);
      if (succeeded) {
        branchGate.current = "ready";
        clearRecoveryFailure?.();
        queued?.();
      }
      return succeeded;
    };
    void attempt();
    return plan;
  }, [applyTimelineChange, attachEarlier, clearRecoveryFailure, disposeLoader, earlierHandlers, finishReplacement, reading, renderChange, reportHistoryFailure, reportRecoveryFailure, runtime, streamDisplay]);

  const retryCatchup = useCallback(async (): Promise<boolean> => {
    const retry = failedCatchupRef.current;
    if (catchingUpRef.current || !retry) return false;
    catchingUpRef.current = true;
    setCatchingUp(true);
    setEarlierFailed(false);
    return retry();
  }, [setEarlierFailed]);

  const { busy: earlierBusy, request: requestEarlier } = earlier;
  const loadEarlier = useCallback(() => {
    if (!earlierSourceRef.current || earlierBusy || pendingEarlier.current) return;
    if (failedCatchupRef.current) { void retryCatchup(); return; }
    if (branchGate.current === "checking" && !slice) {
      pendingEarlier.current = requestEarlier;
      setQueuedEarlier(true);
      return;
    }
    if (branchGate.current !== "ready" || catchingUpRef.current) return;
    if (slice) reading.request("earlier");
    else requestEarlier();
  }, [earlierBusy, earlierSourceRef, reading, requestEarlier, retryCatchup, slice]);

  const disconnect = useCallback(() => {
    if (runtime.readOnlyView) return;
    contextGenerationRef.current += 1;
    beginTimelinePersistenceEpoch(runtime);
    disposeLoader();
    fragmentAssemblerRef.current?.reset();
    fragmentAssemblerRef.current = null;
    applyTimelineChange(runtime.markDisconnected(), true);
  }, [applyTimelineChange, disposeLoader, runtime]);

  const invalidateScope = useCallback((replacedSession = false) => {
    forceAuthoritativeReplacementRef.current = !replacedSession;
    previewTokenRef.current++;
    if (replacedSession) reading.remember();
    reading.leave(!replacedSession);
    disconnect();
    setHasEarlierState(false);
    resetOutputFollowing();
    applyTimelineChange(runtime.invalidateScope(true), true);
  }, [applyTimelineChange, disconnect, reading, resetOutputFollowing, runtime, setHasEarlierState]);

  const leaveTarget = useCallback(() => {
    previewTokenRef.current++;
    forceAuthoritativeReplacementRef.current = false;
    reading.leave();
    if (runtime.readOnlyView) { contextGenerationRef.current++; disposeLoader(); }
    else disconnect();
    setHistory(null);
    setHasEarlierState(false);
    setLastSyncedAt(undefined);
    resetOutputFollowing();
    return previewTokenRef.current;
  }, [disconnect, disposeLoader, reading, resetOutputFollowing, runtime, setHasEarlierState]);

  const clearTimeline = useCallback(() => {
    leaveTarget();
    applyTimelineChange(runtime.clear(), true);
  }, [applyTimelineChange, leaveTarget, runtime]);

  const switchLive = useCallback((preview: (TimelinePreviewTarget & { runtimeInstanceId?: string }) | null) => {
    const token = leaveTarget();
    applyTimelineChange(runtime.detachLive(), true);
    if (!preview) return;
    void reading.preview(preview, () => token === previewTokenRef.current).then(change => {
      if (change && token === previewTokenRef.current) applyTimelineChange(change, true);
    });
  }, [applyTimelineChange, leaveTarget, reading, runtime]);

  /** 多读一条判断是否到头，附件关联独立按索引查询，不扫描全部本地历史。 */
  const openHistory = useCallback(async (target: TimelinePreviewTarget, shown = TIMELINE_RECENT_LIMIT, onHistoryChanged?: () => void): Promise<"ready" | "error" | null> => {
    const token = leaveTarget();
    applyTimelineChange(runtime.showReadOnly([]), true);
    setHistory({ status: "loading", events: [] });
    const current = () => token === previewTokenRef.current;
    const scope = { ...target, leafId: null };
    const limit = Math.min(TIMELINE_PAGE_SIZE, Math.max(shown, TIMELINE_RECENT_LIMIT)) + 1;
    const related = new Map<string, TimelineEvent>();
    const historyView = (rows: TimelineEvent[]): TimelineHistoryState => ({ status: "ready", events: rows, related: [...related.values()] });
    try {
      const events = await loadTimeline(scope, onHistoryChanged, { limit, related });
      if (!current()) return null;
      const attachPage = (rows: TimelineEvent[], count: number, more: boolean) => {
        const pager = new TimelineLocalPager({
          events: rows, shown: count,
          readBefore: more ? async (end) => {
            const page = await loadTimeline(scope, undefined, { end, limit: TIMELINE_PAGE_SIZE + 1, related });
            if (current()) setHistory(state => state && historyView([...page, ...state.events]));
            return page;
          } : undefined,
          ...earlierHandlers({ current, apply: (page) => applyTimelineChange(runtime.prependHistory(page)) }),
        });
        attachEarlier(pager);
        return pager.initialEvents();
      };
      const initial = attachPage(events, Math.max(shown, TIMELINE_RECENT_LIMIT), events.length >= limit);
      await reading.history(target, initial, current, related, joined => {
        if (!current()) return;
        releaseEarlier();
        attachPage(joined, joined.length, (joined[0]?.event_seq ?? 1) > 1);
        setHistory(historyView(joined));
        applyTimelineChange(runtime.showReadOnly(joined), true);
      });
      if (!current()) return null;
      applyTimelineChange(runtime.showReadOnly(initial), true);
      setHistory(historyView(events));
      return "ready";
    } catch {
      if (!current()) return null;
      setHistory({ status: "error", events: [] });
      return "error";
    }
  }, [applyTimelineChange, attachEarlier, earlierHandlers, leaveTarget, reading, releaseEarlier, runtime]);

  const historyShownCount = useCallback((): number | null => {
    const source = earlierSourceRef.current;
    return runtime.readOnlyView && source instanceof TimelineLocalPager ? source.shownCount : null;
  }, [earlierSourceRef, runtime]);

  useEffect(() => () => {
    previewTokenRef.current += 1;
    contextGenerationRef.current += 1;
    streamDisplay.cancel();
    pendingEarlier.current = null;
    earlierSourceRef.current?.dispose();
    reading.disconnect();
  }, [earlierSourceRef, reading, streamDisplay]);

  return {
    items: slice?.items ?? items,
    realtimeItems: items,
    sessionPositions: reading.positions,
    rememberSessionPosition: reading.remember,
    removeDevicePosition: reading.removeDevice,
    readingSlice: slice,
    loadLater: () => reading.request("later"),
    displayPending, reportQueueCommit, queueSnapshotReady, lastSyncedAt, setLastSyncedAt,
    hasEarlier: slice ? slice.earlier : earlier.hasEarlier || earlier.holding || catchupFailed,
    catchupLoading: catchingUp && !quietCatchup,
    loadingEarlier: slice ? slice.busy === "earlier" : queuedEarlier || earlier.busy || (catchingUp && !quietCatchup),
    loadEarlierFailed: slice ? slice.failed === "earlier" : earlier.failed || catchupFailed,
    history, openHistory, historyShownCount, catchupFailed, catchingUp, runtimeRef, historyLoaderRef,
    fragmentAssemblerRef, applyTimelineChange, startLive, retryCatchup, loadEarlier, disconnect, invalidateScope, clearTimeline, switchLive,
    ...viewport,
    receiveRealtimeOutput: noteOutput,
    latestEntryVisible: !!slice || (uncertain && !viewport.followingOutput) || viewport.latestEntryVisible,
    unreadOutput: slice || uncertain && !viewport.followingOutput ? 0 : viewport.unreadOutput,
    showLatest: reading.latest,
  };
}
