import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PeerChannel } from "@/lib/pi-air/peer-channel";
import { TimelineEventFragmentAssembler } from "@/lib/pwa/timeline-transfer";
import { TimelineHistoryLoader, TIMELINE_PAGE_SIZE } from "@/lib/pwa/timeline-history-loader";
import { HistoryBudgetExceeded, HistoryReadBudget } from "./history-read-budget";
import { TimelineLocalPager } from "@/lib/pwa/timeline-local-pager";
import type { ManagedHistoryView } from "./read-worktree-history";
import { readTimelinePreview, TimelineReadingWindow, type TimelinePreview } from "./timeline-reading-window";
import { markOf } from "./timeline-reading";
import { positionKey } from "./session-position-store";
import { QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS, TimelineRuntime, type TimelinePreviewTarget, type TimelineScope, type TimelineRuntimeChange, type TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { TIMELINE_RECENT_LIMIT } from "@/lib/pwa/timeline-reconnect";
import { QUEUE_SNAPSHOT_TIMEOUT_MS } from "./timeline-queue-snapshot";
import { StreamDisplayBuffer } from "@/lib/pwa/stream-display-buffer";
import { StreamDisplayScheduler } from "@/lib/pwa/stream-display-scheduler";
import { bindLiveHistory, clearTimelineBranchCheckpoint, discardTimelineEventsAfter, ensureTimelineBranchCheckpoint, latestTimelineEvent, loadTimeline, mergeTimelineEvents, replaceTimelineEvents, type TimelineBranchCheckpoint, type TimelineScope as StoreScope } from "@/lib/pwa/timeline-store";
import { beginTimelinePersistenceEpoch, currentTimelinePersistenceEpoch, enqueueTimelinePersistence, timelineWriter } from "@/lib/pwa/timeline-persistence";
import { displayOrder } from "./display-snapshot";
import { endDisplayBatch, scheduleContextInvalidation } from "./session-status-persistence";
import { useTimelineViewport } from "@/lib/pwa/use-timeline-viewport";
import { leftQueueIntoTimeline, queuedMessageSnapshot } from "@/lib/pwa/queued-message-display";
import { useTimelineEarlier } from "@/lib/pwa/use-timeline-earlier";
import type { ClientFrame } from "@/lib/pi-air/protocol-v2/frames";
import type { TimelineEvent } from "@/lib/pi-air/protocol-v2/schema";

type MutableRef<T> = { current: T };
type StartLiveOptions = {
  scope: TimelineScope;
  headSeq: number;
  send: (request: ClientFrame) => boolean;
  onHistoryChanged: () => void;
  onBranchMismatch: () => void;
  onQueueResync?: (reason: "snapshot" | "operation") => void;
};
type UseTimelineOptions = {
  channelRef: MutableRef<PeerChannel | null>;
  reportHistoryFailure: (message: string) => void;
  reportRecoveryFailure?: (message: string) => void;
  clearRecoveryFailure?: () => void;
  observeDelivery?: (change: TimelineRuntimeChange, scope: TimelineScope | null) => void;
};

/** 只读历史中已读的本地页，供附件推算与缺口标记。 */
export type TimelineHistoryState = { status: "loading" | "ready" | "error"; events: readonly TimelineEvent[]; related?: readonly TimelineEvent[]; awaitingHead?: boolean; managed?: ManagedHistoryView };

function sameFormalEvents(left: readonly TimelineEvent[], right: readonly TimelineEvent[]): boolean {
  if (left.length !== right.length) return false;
  const rightById = new Map(right.map((event) => [event.event_id, event]));
  return left.every((event) => JSON.stringify(event) === JSON.stringify(rightById.get(event.event_id)));
}

/** 写入期间仍可能收到实时事件。前后台都只在待提交集合稳定后才确认投递。 */
export async function commitTimelineReplacement(runtime: TimelineRuntime, epoch: number, replace: boolean, append: boolean,
  budget: HistoryReadBudget, current: () => boolean): Promise<TimelineRuntimeChange | null> {
  const rows = () => append ? runtime.stagedEvents() : runtime.formalEvents();
  while (current() && runtime.replacing) {
    const scope = runtime.currentScope;
    if (!scope) return null;
    const staged = rows();
    if (!append || staged.length) {
      const persisted = await budget.run(() => enqueueTimelinePersistence(runtime, epoch, () => replace
        ? replaceTimelineEvents(scope, staged) : mergeTimelineEvents(scope, staged)));
      if (!persisted) return null;
    }
    if (!current() || !runtime.replacing) return null;
    if (sameFormalEvents(staged, rows())) return runtime.commitReplacement();
  }
  return null;
}

/** 检查点必须在新帧写入前登记。正常追加也会推进叶节点，只按同一序号核对事件身份。 */
export function branchCheck(runtime: TimelineRuntime, epoch: number, { scope, headSeq, onBranchMismatch }: StartLiveOptions,
  knownStale: boolean, current: () => boolean, report: (message: string) => void, sequenceRegressed = false) {
  const started = timelineWriter(runtime, epoch)?.started ?? displayOrder();
  const onWriteFailure = () => { if (current()) report("Could not update local history."); };
  const invalidateContext = (order: string) => scheduleContextInvalidation(runtime, scope, epoch, order).catch(onWriteFailure);
  let verified = false;
  let head: { event: TimelineEvent | null; stale: boolean } | undefined;
  const readHead = async (budget: HistoryReadBudget) => {
    if (head) return head;
    const event = knownStale ? null : await budget.run(() => latestTimelineEvent(scope).catch(() => null));
    head = { event, stale: knownStale || (event?.event_seq ?? 0) > headSeq };
    // 回退会立即触发重握手，不能依赖可能被 epoch 取消的正文裁剪来保护旧上下文。
    if (!knownStale && head.stale && current()) void invalidateContext(started);
    return head;
  };
  // 清理仅随握手排队一次，重试不能删掉握手之后收到的实时事件。
  if (sequenceRegressed) void invalidateContext(started);
  if (!knownStale) void enqueueTimelinePersistence(runtime, epoch, () => discardTimelineEventsAfter(scope, headSeq, started), true).catch(onWriteFailure);
  const register = (budget: HistoryReadBudget) => {
    let mark: TimelineBranchCheckpoint | null | undefined;
    // 等待也要在写队列内限时。旧查询迟到时不能占着队列，或改写重试的检查点。
    const ready = enqueueTimelinePersistence(runtime, epoch, async () => {
      mark = await budget.run(() => ensureTimelineBranchCheckpoint(scope));
    }).catch(error => !(error instanceof HistoryBudgetExceeded));
    return { ready, get mark() { return mark; } };
  };
  let registration: ReturnType<typeof register> | undefined;
  return {
    prepare(budget: HistoryReadBudget) {
      const result = readHead(budget);
      if (!knownStale && !verified && registration?.mark === undefined) registration = register(budget);
      return result;
    },
    async cached(target: StoreScope, { start, end }: { start: number; end: number }, changed: () => void) {
      if (!head || (head.stale && runtime.replacing) || (!verified && (head.event || registration?.mark))) return [];
      return loadTimeline(target, changed, { start, end, limit: end - start + 1 });
    },
    async verify(loader: TimelineHistoryLoader, budget: HistoryReadBudget, onChecking: () => void) {
      if (verified) return true;
      const pending = registration;
      if (pending && !await budget.run(() => pending.ready)) return false;
      if (!head || !current()) return false;
      // 登记失败时仍用本次握手的本地末条核验；不要在写队列内等待可能超时的末条查询。
      const mark = pending?.mark === undefined ? markOf(head.event ?? undefined) : pending.mark;
      if (!head.stale && mark) {
        if (mark.eventSeq > headSeq) {
          endDisplayBatch(runtime, "invalidate");
          await invalidateContext(started);
          if (current()) onBranchMismatch();
          return false;
        }
        onChecking();
        const remoteId = await loader.fetchEventId(mark.eventSeq, budget);
        if (!remoteId || !current()) return false;
        if (remoteId !== mark.eventId) {
          endDisplayBatch(runtime, "invalidate");
          await invalidateContext(displayOrder());
          if (current()) onBranchMismatch();
          return false;
        }
        await budget.run(() => enqueueTimelinePersistence(runtime, epoch, () => clearTimelineBranchCheckpoint(scope, mark)).catch(() => {}));
      }
      verified = true;
      return current();
    },
  };
}

/** 缺片后走现有通道重握手，不把队列传输故障当作历史换支。每次订阅至多请求一次。 */
export function watchQueue(runtime: TimelineRuntime, current: () => boolean, restart?: StartLiveOptions["onQueueResync"]) {
  let timer: number | undefined;
  let watching: number | undefined;
  let operationTimer: number | undefined;
  let oldest: number | undefined;
  let requested = false;
  const dispose = () => { window.clearTimeout(timer); window.clearTimeout(operationTimer); };
  const resync = (reason: "operation" | "snapshot") => {
    if (requested || !current()) return;
    requested = true;
    dispose();
    // 只重新订阅，不重发操作，也不把离队当成成功回执。
    queueMicrotask(() => { if (current()) restart?.(reason); });
  };
  const watch = () => {
    if (requested || !current()) return;
    if (runtime.queueResyncRequired) return resync("snapshot");
    // 这是定向操作结果的期限，和 Pi 何时在原生边界消费已插入的消息无关。
    if (oldest !== runtime.oldestQueueOperationAt) {
      window.clearTimeout(operationTimer);
      oldest = runtime.oldestQueueOperationAt;
      if (oldest !== undefined) operationTimer = window.setTimeout(() => resync("operation"),
        Math.max(0, oldest + QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS - Date.now()));
    }
    const id = runtime.assemblingQueueSnapshot;
    if (id === watching) return;
    window.clearTimeout(timer);
    watching = id;
    if (id === undefined) return;
    timer = window.setTimeout(() => {
      if (!current()) return;
      runtime.expireQueueSnapshot(id);
      watch();
    }, QUEUE_SNAPSHOT_TIMEOUT_MS);
  };
  return { watch, dispose };
}

/** 在线与只读历史共享视口，展示从最新向前展开的同一份记录。 */
export function useTimeline({ channelRef, reportHistoryFailure, reportRecoveryFailure = reportHistoryFailure, clearRecoveryFailure, observeDelivery }: UseTimelineOptions) {
  const [items, setItems] = useState<TimelineViewItem[]>([]);
  const [lastSyncedAt, setLastSyncedAt] = useState<number>();
  const [history, setHistory] = useState<TimelineHistoryState | null>(null);
  const [verifiedLiveScope, setVerifiedLiveScope] = useState<TimelineScope | null>(null);
  const [catchupFailed, setCatchupFailed] = useState(false);
  const [catchingUp, setCatchingUp] = useState(false);
  const [initialBudget, setInitialBudget] = useState<HistoryReadBudget>();
  const previewBudget = useRef<HistoryReadBudget | undefined>(undefined);
  const historyEntryBudget = useRef<{ key: string; budget: HistoryReadBudget; claimed: boolean } | null>(null);
  const claimHistoryEntryBudget = useCallback((target: TimelinePreviewTarget, renew = false) => {
    const key = positionKey(target);
    const entry = historyEntryBudget.current;
    // 首次远端核验接续本地预览；重试和新控制连接不能再消费上一轮已经认领的预算。
    if (!renew && entry?.key === key && !entry.claimed) {
      entry.claimed = true;
      return entry.budget;
    }
    const budget = new HistoryReadBudget();
    historyEntryBudget.current = { key, budget, claimed: true };
    setInitialBudget(budget);
    return budget;
  }, []);
  const [quietCatchup, setQuietCatchup] = useState(false);
  const [runtime, setRuntime] = useState(() => new TimelineRuntime());
  const runtimeRef = useRef(runtime);
  const queueSnapshotReady = useSyncExternalStore(runtime.subscribeQueueSnapshot, runtime.getQueueSnapshotReady);
  const historyLoaderRef = useRef<TimelineHistoryLoader | null>(null);
  const fragmentAssemblerRef = useRef<TimelineEventFragmentAssembler | null>(null);
  const publishedQueueRef = useRef<ReadonlySet<string>>(new Set());
  const committedQueueRef = useRef<ReadonlySet<string>>(new Set());
  const reportQueueCommit = useCallback((ids: ReadonlySet<string>) => { committedQueueRef.current = ids; }, []);
  const contextGenerationRef = useRef(0);
  const queueSubscription = useRef<{ watch: () => void; dispose: () => void } | null>(null);
  const replacementGateRef = useRef(false);
  const stagedOutput = useRef(new Set<string>());
  const failedCatchupRef = useRef<(() => Promise<boolean>) | null>(null);
  const branchGate = useRef<"preparing" | "checking" | "ready">("ready");
  const [queuedEarlier, setQueuedEarlier] = useState(false);
  const pendingEarlier = useRef<(() => void) | null>(null);
  const forceAuthoritativeReplacementRef = useRef(false);
  const catchingUpRef = useRef(false);
  const previewTokenRef = useRef(0);
  const [uncertain, setUncertain] = useState(false);
  const viewport = useTimelineViewport(items);
  const [reading] = useState(() => new TimelineReadingWindow(runtime, viewport, setUncertain));
  const { receiveRealtimeOutput, prepareHistoryPrepend, reset: resetOutputFollowing, whenScrollIdle, captureOwnSend, followOwnSend, followingNow } = viewport;
  // 尚未展示的首屏也可能已可滚动；此时补页只是准备数据，不能把临时首行当作用户回看。
  const preserveReader = useCallback(() => {
    if (!followingNow()) prepareHistoryPrepend();
  }, [followingNow, prepareHistoryPrepend]);
  const earlier = useTimelineEarlier({ prepareHistoryPrepend: preserveReader, whenScrollIdle });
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
    queueSubscription.current?.watch();
    if (change.pendingCapacityExceeded) reportHistoryFailure("Too many queued messages or attachments. Existing messages were kept. Reconnect after the queue gets smaller.");
    const runtime = runtimeRef.current;
    observeDelivery?.(change, runtime.currentScope);
    for (const frame of change.observed) channelRef.current?.send(frame);
    const displayChange = change.observed.length === 0 ? change : { ...change, observed: [] };
    // 队列快照等帧可能先于 session_ready 到达。仍处理回执，但不让它们把预热的旧位置提前画出来。
    if (replacementGateRef.current || (runtime.previewing && reading.waitingForBoundary)) return;
    renderChange(displayChange, resetDisplay);
  }, [channelRef, observeDelivery, reading, renderChange, reportHistoryFailure]);

  const disposeLoader = useCallback(() => {
    queueSubscription.current?.dispose();
    queueSubscription.current = null;
    setVerifiedLiveScope(null);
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

  const finishReplacement = useCallback(async (generation: number, epoch: number, replace: boolean, append: boolean, budget: HistoryReadBudget): Promise<boolean> => {
    const current = () => generation === contextGenerationRef.current;
    const change = await commitTimelineReplacement(runtimeRef.current, epoch, replace, append, budget, current).catch(error => {
      if (!(error instanceof HistoryBudgetExceeded) && current()) reportRecoveryFailure("Could not update local history.");
      return null;
    });
    if (!change || !current()) return false;
    replacementGateRef.current = false;
    for (const frame of change.observed) channelRef.current?.send(frame);
    renderChange(change, true);
    for (const group of stagedOutput.current) receiveRealtimeOutput(group);
    stagedOutput.current.clear();
    setLastSyncedAt(Date.now());
    return true;
  }, [channelRef, receiveRealtimeOutput, renderChange, reportRecoveryFailure]);

  const startLive = useCallback((options: StartLiveOptions) => {
    const runtime = runtimeRef.current;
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
    const epoch = beginTimelinePersistenceEpoch(runtime, bindLiveHistory(scope));
    const entryBudget = previewBudget.current ?? new HistoryReadBudget();
    previewBudget.current = undefined;
    const pending = reading.begin(scope, force);
    if (runtime.readOnlyView && pending.visible && pending.events.length) {
      // 同一原生会话的已读正文继续作为预览，仍须经过与冷启动相同的分支核验。
      runtime.detachLive();
      runtime.showPreview(scope, pending.events);
    }
    const prepared = runtime.prepareLive(scope, headSeq);
    queueSubscription.current = watchQueue(runtime, current, options.onQueueResync);
    const { plan } = prepared;
    const branch = branchCheck(runtime, epoch, options, force || prepared.sequenceRegressed, current, reportHistoryFailure, prepared.sequenceRegressed);
    const protect = prepared.previewMatched || (pending.visible && plan.earliestSeq !== null) || (!!pending.saved && !pending.saved.following);
    const append = plan.mode === "append" && protect && plan.earliestSeq !== null;
    if (append) runtime.stageAppend();
    setQuietCatchup(pending.visible);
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
    catchingUpRef.current = plan.startSeq !== null || runtime.replacing || protect;
    setCatchingUp(catchingUpRef.current);
    replacementGateRef.current = runtime.replacing;
    if (plan.mode === "append") applyTimelineChange(prepared.change);
    else if (!prepared.previewMatched || pending.visible) {
      renderChange(prepared.change, true);
      streamDisplay.cancel();
    }
    // 已有正文先隔离新帧；空白首开可先展示权威最近页。重试只重做失败的阶段。
    let loaded = plan.startSeq === null, located = false, committed = false;
    const synchronize = async (budget: HistoryReadBudget) => {
      const verify = () => branch.verify(loader, budget, () => { if (current()) branchGate.current = "checking"; });
      const { stale, event } = await branch.prepare(budget);
      if (!current()) return false;
      if (stale && plan.mode === "append" && plan.earliestSeq !== null) { onBranchMismatch(); return false; }
      // 若本地末条落入首屏，先核对再合并，避免同序号换支时写入冲突挡住核验。
      const cachedHead = event?.event_seq ?? 0;
      if ((protect || cachedHead >= (plan.startSeq ?? Infinity)) && !await verify()) return false;
      if (!loaded && plan.startSeq !== null) loaded = await loader.loadRange(plan.startSeq, plan.endSeq, budget);
      if (!loaded || !current()) return false;
      if (!located) located = await reading.prepare({ loader, head: headSeq, mismatch: () => {
        if (!current()) return;
        void scheduleContextInvalidation(runtime, scope, epoch, displayOrder()).catch(() => {});
        onBranchMismatch();
      }, current }, pending, stale, budget);
      if (!located || !current()) return false;
      if (!committed) {
        if (runtime.replacing) {
          if (!await finishReplacement(generation, epoch, stale, append, budget) || !current()) return false;
          onHistoryChanged();
        }
        reading.finish();
        committed = true;
        // 投递和自动补页都要等最后一次分支核验结束。
        branchGate.current = "checking";
      }
      return verify();
    };
    const attempt = async (budget = new HistoryReadBudget()): Promise<boolean> => {
      setInitialBudget(budget);
      const succeeded = await synchronize(budget).catch(error => {
        if (error instanceof HistoryBudgetExceeded) return false;
        throw error;
      });
      if (!current()) return false;
      catchingUpRef.current = false;
      setCatchingUp(false);
      failedCatchupRef.current = succeeded ? null : attempt;
      setCatchupFailed(!succeeded);
      const queued = pendingEarlier.current;
      pendingEarlier.current = null;
      setQueuedEarlier(false);
      if (succeeded) {
        setVerifiedLiveScope(scope);
        branchGate.current = "ready";
        clearRecoveryFailure?.();
        queued?.();
      }
      return succeeded;
    };
    void attempt(entryBudget);
    return plan;
  }, [applyTimelineChange, attachEarlier, clearRecoveryFailure, disposeLoader, earlierHandlers, finishReplacement, reading, renderChange, reportHistoryFailure, reportRecoveryFailure, streamDisplay]);

  const retryCatchup = useCallback(async (): Promise<boolean> => {
    const retry = failedCatchupRef.current;
    if (catchingUpRef.current || !retry) return false;
    catchingUpRef.current = true;
    setCatchingUp(true);
    setEarlierFailed(false);
    return retry();
  }, [setEarlierFailed]);

  const { busy: earlierBusy, request: requestEarlier } = earlier;
  const loadEarlier = useCallback((budget?: HistoryReadBudget) => {
    if (!earlierSourceRef.current || earlierBusy || pendingEarlier.current) return;
    if (failedCatchupRef.current) return;
    if (branchGate.current === "checking") {
      pendingEarlier.current = () => requestEarlier(budget);
      setQueuedEarlier(true);
      return;
    }
    if (branchGate.current !== "ready" || catchingUpRef.current) return;
    requestEarlier(budget);
  }, [earlierBusy, earlierSourceRef, requestEarlier]);

  const disconnect = useCallback(() => {
    const runtime = runtimeRef.current;
    if (runtime.readOnlyView) return;
    contextGenerationRef.current += 1;
    beginTimelinePersistenceEpoch(runtime);
    disposeLoader();
    fragmentAssemblerRef.current?.reset();
    fragmentAssemblerRef.current = null;
    applyTimelineChange(runtime.markDisconnected(), true);
  }, [applyTimelineChange, disposeLoader]);

  const invalidateScope = useCallback((replacedSession = false) => {
    endDisplayBatch(runtimeRef.current, "invalidate");
    forceAuthoritativeReplacementRef.current = !replacedSession;
    previewTokenRef.current++;
    if (replacedSession) reading.remember();
    reading.leave(!replacedSession);
    disconnect();
    setHasEarlierState(false);
    resetOutputFollowing();
    applyTimelineChange(runtimeRef.current.invalidateScope(true), true);
  }, [applyTimelineChange, disconnect, reading, resetOutputFollowing, setHasEarlierState]);

  const leaveTarget = useCallback(() => {
    previewTokenRef.current++;
    previewBudget.current = undefined;
    historyEntryBudget.current = null;
    setInitialBudget(undefined);
    setQuietCatchup(false);
    forceAuthoritativeReplacementRef.current = false;
    reading.leave();
    if (runtimeRef.current.readOnlyView) { contextGenerationRef.current++; disposeLoader(); }
    else disconnect();
    setHistory(null);
    setHasEarlierState(false);
    setLastSyncedAt(undefined);
    resetOutputFollowing();
    return previewTokenRef.current;
  }, [disconnect, disposeLoader, reading, resetOutputFollowing, setHasEarlierState]);

  const clearTimeline = useCallback(() => {
    leaveTarget();
    applyTimelineChange(runtimeRef.current.clear(), true);
  }, [applyTimelineChange, leaveTarget]);

  const selectRuntime = useCallback((next: TimelineRuntime) => {
    reading.select(next);
    runtimeRef.current = next;
    setRuntime(next);
  }, [reading]);

  const park = useCallback((recovering?: TimelineScope) => {
    const runtime = runtimeRef.current;
    const scope = runtime.currentScope;
    if (!scope || runtime.readOnlyView) return null;
    const synchronized = !runtime.replacing && branchGate.current === "ready" && !failedCatchupRef.current;
    // 未同步的运行时只能交给同一批次重新握手，不允许被 take 当作就绪会话。
    if (!synchronized && (!recovering || scope.deviceId !== recovering.deviceId || scope.endpointId !== recovering.endpointId
      || scope.channelId !== recovering.channelId || scope.sessionId !== recovering.sessionId || scope.runtimeInstanceId !== recovering.runtimeInstanceId)) return null;
    ++contextGenerationRef.current;
    ++previewTokenRef.current;
    disposeLoader();
    streamDisplay.cancel();
    runtime.presenting = false;
    const fragments = fragmentAssemblerRef.current;
    fragmentAssemblerRef.current = null;
    selectRuntime(new TimelineRuntime());
    return { runtime, fragments, synchronized };
  }, [disposeLoader, selectRuntime, streamDisplay]);

  const restore = useCallback((data: { runtime: TimelineRuntime; fragments: TimelineEventFragmentAssembler | null },
    options: Pick<StartLiveOptions, "send" | "onQueueResync" | "onHistoryChanged"> & { preserveReading?: boolean }) => {
    const { runtime, fragments } = data;
    const scope = runtime.currentScope!;
    leaveTarget();
    selectRuntime(runtime);
    runtime.presenting = true;
    const generation = ++contextGenerationRef.current;
    const current = () => generation === contextGenerationRef.current;
    const epoch = currentTimelinePersistenceEpoch(runtime);
    const events = runtime.formalEvents();
    const headSeq = events.reduce((max, event) => Math.max(max, event.event_seq ?? 0), 0);
    const boundary = events.reduce((min, event) => Math.min(min, event.event_seq ?? min), headSeq + 1);
    fragmentAssemblerRef.current = fragments;
    queueSubscription.current = watchQueue(runtime, current, options.onQueueResync);
    // 只接回上翻入口。已有的内存窗口及分片继续使用，不重新请求历史或播放积压动画。
    const loader = new TimelineHistoryLoader({ scope, headSeq, boundary, send: options.send,
      currentLeafId: () => runtime.currentScope?.leafId ?? null,
      load: (target, { start, end }) => loadTimeline(target, options.onHistoryChanged, { start, end, limit: end - start + 1 }),
      persist: async (_, rows) => { if (current()) await enqueueTimelinePersistence(runtime, epoch, () => mergeTimelineEvents(scope, rows)); },
      ...earlierHandlers({ current, apply: rows => { applyTimelineChange(runtime.prependHistory(rows)); options.onHistoryChanged(); } }),
    });
    historyLoaderRef.current = loader;
    attachEarlier(loader);
    // 切回按两屏距离判定；同一页从停机历史接回实时通道，保留更远的阅读位置。
    reading.history(scope, !!options.preserveReading, headSeq);
    setVerifiedLiveScope(scope);
    applyTimelineChange(runtime.snapshot(), true);
  }, [applyTimelineChange, attachEarlier, earlierHandlers, leaveTarget, reading, selectRuntime]);

  const switchLive = useCallback((target: TimelinePreview["target"] | null, prepared?: TimelinePreview) => {
    const token = leaveTarget();
    const detached = runtimeRef.current.detachLive();
    if (!target) return applyTimelineChange(detached, true);
    const { events, budget } = prepared && positionKey(prepared.target) === positionKey(target) && !prepared.budget.exhausted
      ? prepared : readTimelinePreview(target);
    previewBudget.current = budget;
    setInitialBudget(budget);
    const show = (rows: TimelineEvent[]) => {
      if (token !== previewTokenRef.current) return;
      const change = reading.preview(target, rows);
      if (change) setQuietCatchup(true);
      if (change || Array.isArray(events)) {
        applyTimelineChange(change ?? detached, true);
        // 同步预热但尚未核验时，隐藏目标缓存也不能留下上一会话的正文。
        if (!change && reading.waitingForBoundary) renderChange(detached, true);
      }
    };
    if (Array.isArray(events)) show(events);
    else {
      applyTimelineChange(detached, true);
      void events.then(show);
    }
  }, [applyTimelineChange, leaveTarget, reading, renderChange]);

  /** 多读一条判断是否到头，附件关联独立按索引查询，不扫描全部本地历史。 */
  const openHistory = useCallback(async (target: TimelinePreviewTarget, shown = TIMELINE_RECENT_LIMIT,
    onHistoryChanged?: () => void, page?: ManagedHistoryView | TimelinePreview): Promise<"ready" | "error" | null> => {
    const runtime = runtimeRef.current;
    const incoming = page && "source" in page ? page : undefined;
    const previous = previewTokenRef.current;
    const handoff = incoming && reading.handoff(target, incoming);
    let managed: ManagedHistoryView | undefined;
    try {
      managed = handoff instanceof Promise ? await handoff : handoff;
    } catch {
      return previous === previewTokenRef.current && incoming?.source.active ? "error" : null;
    }
    if (previous !== previewTokenRef.current || (managed && !managed.source.active)) return null;
    const preserve = !!managed && managed !== incoming;
    if (preserve) reading.remember();
    const token = leaveTarget();
    const key = positionKey(target);
    const preview = page && "target" in page && page.related && positionKey(page.target) === key
      && shown === TIMELINE_RECENT_LIMIT && !page.budget.exhausted ? page : undefined;
    let events = managed?.latest ?? preview?.events;
    if (!managed && (!Array.isArray(events) || !events.length)) {
      applyTimelineChange(runtime.showReadOnly([]), true);
      setHistory({ status: "loading", events: [] });
    }
    const current = () => token === previewTokenRef.current;
    const scope = { ...target, leafId: null };
    const limit = Math.min(TIMELINE_PAGE_SIZE, Math.max(shown, TIMELINE_RECENT_LIMIT)) + 1;
    const budget = managed?.budget ?? preview?.budget ?? new HistoryReadBudget();
    historyEntryBudget.current = { key, budget, claimed: !!managed };
    setInitialBudget(budget);
    setQuietCatchup(preserve);
    const related = managed?.related ?? preview?.related ?? new Map<string, TimelineEvent>();
    const historyView = (rows: TimelineEvent[]): TimelineHistoryState => ({ status: "ready", events: rows, related: [...related.values()], managed });
    try {
      // 已就绪时不能 await，否则标题会先于正文提交。仍在读取时接续同一次查询。
      if (events instanceof Promise) events = await events;
      if (!current()) return null;
      if (!events || (!managed && !events.length)) {
        events = await budget.run(() => loadTimeline(scope, onHistoryChanged, { limit, related }));
        if (!current()) return null;
        budget.consumeEvents(events.length);
      }
      const attachPage = (rows: TimelineEvent[], count: number, more: boolean) => {
        let localTruncated = false;
        const pager = new TimelineLocalPager({
          events: rows, shown: count,
          hasMoreBefore: page => managed?.source.active ? (page[0]?.event_seq ?? 1) > 1 : page.length > TIMELINE_PAGE_SIZE || localTruncated,
          readBefore: more ? async (end, edge, round) => {
            const remote = managed?.source.active ? managed.source : undefined;
            const count = Math.min(TIMELINE_PAGE_SIZE + 1, round.remainingEvents);
            if (!count) throw new Error("History read budget exceeded");
            const page = remote ? await remote.adjacent(edge, related, round)
              : await round.run(() => loadTimeline(scope, undefined, { end, limit: count, related }));
            if (!remote) round.consumeEvents(page.length);
            localTruncated = !remote && page.length === count && count <= TIMELINE_PAGE_SIZE && (page[0]?.event_seq ?? 1) > 1;
            if (current()) setHistory(state => state && historyView([...page, ...state.events]));
            return page;
          } : undefined,
          ...earlierHandlers({ current, apply: (page) => applyTimelineChange(runtime.prependHistory(page)) }),
        });
        attachEarlier(pager);
        return pager.initialEvents();
      };
      const initial = managed ? attachPage(events, events.length, (events[0]?.event_seq ?? 1) > 1)
        : attachPage(events, Math.max(shown, TIMELINE_RECENT_LIMIT), events.length >= limit);
      // 分页器、定位和正文同步交接，避免首帧先撤掉旧提示而下一帧才恢复位置。
      const needsPosition = reading.history(target, preserve);
      applyTimelineChange(runtime.showReadOnly(initial), true);
      // 仅首次打开时与本地读取并行的核验可以暂缓展示，离线阅读后再连接不能清屏。
      setHistory({ ...historyView(events), awaitingHead: !managed && needsPosition && historyEntryBudget.current?.claimed });
      return "ready";
    } catch {
      if (!current()) return null;
      // 未成功接管的来源不得继续前插。
      releaseEarlier();
      setHasEarlierState(false);
      setHistory({ status: "error", events: [] });
      return "error";
    }
  }, [applyTimelineChange, attachEarlier, earlierHandlers, leaveTarget, reading, releaseEarlier, setHasEarlierState]);

  const historyShownCount = useCallback((): number | null => {
    const source = earlierSourceRef.current;
    return runtime.readOnlyView && source instanceof TimelineLocalPager ? source.shownCount : null;
  }, [earlierSourceRef, runtime]);

  useEffect(() => () => {
    previewTokenRef.current += 1;
    contextGenerationRef.current += 1;
    streamDisplay.cancel();
    queueSubscription.current?.dispose();
    queueSubscription.current = null;
    pendingEarlier.current = null;
    earlierSourceRef.current?.dispose();
    reading.disconnect();
  }, [earlierSourceRef, reading, streamDisplay]);

  return {
    items, park, restore, selectRuntime,
    sessionPositions: reading.positions,
    rememberSessionPosition: reading.remember,
    removeDevicePosition: reading.removeDevice,
    resolvePosition: reading.resolvePosition,
    earlierAttempt: earlier.attempt,
    displayPending, reportQueueCommit, queueSnapshotReady, lastSyncedAt, setLastSyncedAt,
    // 原页重连的核验期间保留正文；等新通道可读后再接续被中断的上翻。
    hasEarlier: !catchupFailed && !(catchingUp && quietCatchup) && (earlier.hasEarlier || earlier.holding),
    initialBudget, cachedPreview: quietCatchup,
    catchupLoading: catchingUp && !quietCatchup,
    loadingEarlier: queuedEarlier || earlier.busy || (catchingUp && !quietCatchup),
    loadEarlierFailed: earlier.failed,
    history, verifiedLiveScope, openHistory, claimHistoryEntryBudget, historyShownCount, catchupFailed, catchingUp, runtimeRef, historyLoaderRef,
    fragmentAssemblerRef, applyTimelineChange, startLive, retryCatchup, loadEarlier, disconnect, invalidateScope, clearTimeline, switchLive,
    ...viewport,
    receiveRealtimeOutput: noteOutput,
    latestEntryVisible: (uncertain && !viewport.followingOutput) || viewport.latestEntryVisible,
    unreadOutput: uncertain && !viewport.followingOutput ? 0 : viewport.unreadOutput,
    showLatest: reading.latest,
    forceLatest: reading.forceLatest,
  };
}
