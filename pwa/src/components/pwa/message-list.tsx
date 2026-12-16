import { useEffect, useLayoutEffect, useMemo, useState, type RefObject } from "react";
import type { HistoryReadBudget } from "@/lib/pwa/history-read-budget";
import { isVisibleItem } from "@/lib/pwa/timeline-reading";
import type { ReadingSlice } from "@/lib/pwa/timeline-reading-window";
import { Button } from "@mantine/core";
import { LoaderCircle } from "lucide-react";
import { CompactionNoticeRow, CompactionStatus, ConversationTimeline, GapNotice } from "./conversation-timeline";
import { WorktreeSourceLink } from "./session-worktree-context";
import { TimelineStatusHandoff } from "./timeline-status-handoff";
import { useTimelineEnterFade, type TimelineEntry } from "./use-timeline-enter-fade";
import "./timeline-reconnect.css";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";
import type { TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { useI18n } from "@/lib/i18n";
import { runCompletions } from "@/lib/pwa/run-completion";
import { attachmentMessageKey, projectAttachmentMetadata, type TimelineAttachmentProjection } from "@/lib/pwa/timeline-attachments";
import { publishedFileFromEvent, type AttachmentMetadata } from "@pi-deck/protocol/session";
import { PublishedFile, type PublishedFileRead } from "./published-file";
import { UserMessage, type ColdMessagePresentation } from "./user-message";
import { useAutoLoadEarlier } from "./use-auto-load-earlier";
import { useDelayedVisibility } from "./use-delayed-visibility";
import { EmptyHintExitContext } from "./empty-hint-exit";
import { useEmptyHintExit } from "./use-empty-hint-exit";
import { SessionEmptyContent } from "./new-session-workspace";
import { TIMELINE_GEOMETRY_EVENT } from "@/lib/pwa/use-timeline-viewport";
import { observeKeyboardDismissOnLookBack } from "@/lib/pwa/dismiss-keyboard-on-look-back";
import type { CompactionNotice } from "@/lib/pwa/operation-feedback";

const NO_NOTICES: readonly CompactionNotice[] = [];

type MessageListProps = {
  items: TimelineViewItem[];
  /** 调用方提供的真实 viewer 来源；未提供时保留既有实例行为。 */
  sourceKey?: string;
  /** 工作区切换的视觉代次，不参与时间线或阅读器的来源判定。 */
  entry?: TimelineEntry;
  /** 冷启动与接管后的同一会话共享渲染节点，但工具仍使用真实来源。 */
  timelineKey?: string;
  coldMessage?: ColdMessagePresentation;
  immediateWorking?: boolean;
  hasEarlier: boolean;
  catchupLoading?: boolean;
  loadingEarlier?: boolean;
  onLoadEarlier?: (budget?: HistoryReadBudget) => void;
  initialBudget?: HistoryReadBudget;
  cachedPreview?: boolean;
  readingSlice?: ReadingSlice | null;
  onLoadLater?: () => void;
  /** 上次向前加载失败：停止自动加载，改为显示重试，避免失败后连续重试。 */
  loadEarlierFailed?: boolean;
  /** 视口已离开跟随状态，保留当前阅读内容，不再重新准备首屏。 */
  autoLoadEarlier?: boolean;
  /** 这些正式事件之前缺少记录（只读历史中未保存的区间），在其前方标出。 */
  gapBefore?: ReadonlySet<string>;
  listRef: RefObject<HTMLDivElement | null>;
  bottomSentinelRef: RefObject<HTMLDivElement | null>;
  onScroll: (nearBottom: boolean) => void;
  onRetryFailed?: (clientRequestId: string) => void;
  onCheckStatus?: (clientRequestId: string) => void;
  onCancelQueued?: (clientRequestId: string) => void;
  /** 离线时保留未知提示但不提供无效核对入口。 */
  canCheckStatus?: boolean;
  isLive?: boolean;
  /** 当前源会话断线仍可显示已获取内容；只读历史不借用远程缓存。 */
  fileSourceCurrent?: boolean;
  onReadingChange?: (reading: boolean) => void;
  /** 时间线开头居中的一行说明，如「Pi 已切换到新会话」。 */
  topNotice?: string | null;
  /** 打开会话、尚无内容时为 true；列表保持挂载，骨架行按 skeletonVisible 显示。 */
  loading?: boolean;
  /** 已确认的在线空态可以先接入，写入能力仍按 isLive 与原有门槛决定。 */
  liveEmpty?: boolean;
  /** 更早的记录已在本地（只读历史），不依赖实时连接即可展开。 */
  earlierLocal?: boolean;
  /** 附件投影读取的完整集合；只读历史分页只限制渲染的记录，附件元数据可能落在窗口之外。默认等于 items。 */
  projectionItems?: TimelineViewItem[];
  skeletonVisible?: boolean;
  /** 在线 Pi 是否正在运行（整次运行）；历史阅读恒为 false。 */
  running?: boolean;
  /** 压缩上下文进行中；历史阅读恒为 false。 */
  compacting?: boolean;
  /** 压缩终态提示，按 afterSeq 插在对应记录之后；不写入历史。 */
  notices?: readonly CompactionNotice[];
};

/** 缺口标在隐藏记录上时顺延到其后第一条可见记录；其后没有可见记录时标在时间线末尾，过滤后提示不丢失。 */
function visibleGaps(items: readonly TimelineViewItem[], gapBefore: ReadonlySet<string> | undefined): { before?: ReadonlySet<string>; atEnd: boolean } {
  if (!gapBefore || gapBefore.size === 0) return { before: gapBefore, atEnd: false };
  const before = new Set<string>();
  let pending = false;
  for (const item of items) {
    if (item.kind === "event" && gapBefore.has(item.event.event_id)) pending = true;
    if (!pending || !isVisibleItem(item) || item.kind !== "event") continue;
    before.add(item.event.event_id);
    pending = false;
  }
  return { before, atEnd: pending };
}

function EventCard({ event, metadata, timelineKey }: { event: Exclude<TimelineEvent, { kind: "tool" }>; metadata?: AttachmentMetadata; timelineKey: string }) {
  if (event.kind === "user") return <UserMessage value={event} metadata={metadata} entering={false} timelineKey={timelineKey} />;
  // 回复与思考由投影转为正文和过程组；摘要和服务错误由 ConversationTimeline 提供安全阅读入口，不在会话中铺开正文。
  return null;
}

function renderItem(item: TimelineViewItem, onRetryFailed: MessageListProps["onRetryFailed"], onCheckStatus: MessageListProps["onCheckStatus"], onCancelQueued: MessageListProps["onCancelQueued"], canCheckStatus: boolean, projection: TimelineAttachmentProjection, live: boolean, onRead: PublishedFileRead, userMessageIn: boolean, timelineKey: string, cold?: ColdMessagePresentation) {
  if (item.kind === "event") {
    const file = publishedFileFromEvent(item.event);
    if (file) return <PublishedFile key={item.event.event_id} file={file} live={live} onRead={onRead} timelineKey={timelineKey} />;
  }
  if (item.kind === "pending") return <UserMessage value={item} cold={cold?.clientRequestId === item.clientRequestId ? cold : undefined} timelineKey={timelineKey} entering={userMessageIn} onRetryFailed={onRetryFailed} onCheckStatus={onCheckStatus} onCancelQueued={onCancelQueued} canCheckStatus={canCheckStatus} />;
  if (item.kind === "event" && item.event.kind === "user") return <UserMessage value={item.event} timelineKey={timelineKey} entering={userMessageIn} metadata={projection.messages.get(attachmentMessageKey(item.event.session_id, item.event.message_id))} onReadFile={live ? onRead : undefined} />;
  const value = item.kind === "event" ? item.event : item.partial;
  // projectTimeline 将全部工具投影为 ToolEntry，由 ConversationTimeline 提供详情入口。
  if (value.kind === "tool") return null;
  if (item.kind === "event" && item.event.kind !== "tool") return <EventCard event={item.event} key={item.event.event_id} timelineKey={timelineKey} />;
  return null;
}

function returnFocusOnRemoval(button: HTMLButtonElement | null) {
  if (!button) return;
  const list = button.closest<HTMLElement>(".pwa-message-list");
  return () => {
    if (button === document.activeElement) list?.focus({ preventScroll: true });
  };
}

/** 空闲入口脱离排版，Tab 聚焦时显现；加载过程中复用按钮，避免焦点回到页面开头。 */
function EarlierRecords({ loading, failed, offline, manual, interactive, onLoad }: { loading: boolean; failed: boolean; offline: boolean; manual: boolean; interactive: boolean; onLoad: () => void }) {
  const { t } = useI18n();
  const loaderVisible = useDelayedVisibility(loading);

  if (offline) return <p className="pwa-earlier">{t.timeline.earlierOffline}</p>;
  if (!interactive && !loaderVisible) return <span className="pwa-sr-only" role="status">{t.timeline.loadingRecords}</span>;
  const retry = failed && !loading;
  return <div className="pwa-earlier" data-floating={!retry && !manual || undefined} aria-busy={loading}>
    {retry ? <span role="status">{t.timeline.loadEarlierFailed}</span> : null}
    {interactive ? <Button ref={returnFocusOnRemoval} variant="default" className="pwa-earlier-button" aria-disabled={loading} type="button" onClick={() => { if (!loading) onLoad(); }} aria-label={retry ? t.timeline.retryEarlier : t.timeline.loadMore}>{retry ? t.common.retry : t.timeline.loadMore}</Button> : null}
    {loading ? <span className="pwa-sr-only" role="status">{t.timeline.loadingRecords}</span> : null}
    {loading && loaderVisible ? <span className="pwa-earlier-loading" aria-hidden="true"><LoaderCircle className="pwa-spin" size={16} />{!interactive && t.timeline.loadingRecords}</span> : null}
  </div>;
}

export function MessageList({ items, sourceKey, entry, timelineKey, coldMessage, immediateWorking, hasEarlier, catchupLoading = false, loadingEarlier = false, onLoadEarlier, initialBudget, cachedPreview, readingSlice, onLoadLater, loadEarlierFailed = false, autoLoadEarlier = false, gapBefore, listRef, bottomSentinelRef, onScroll, onRetryFailed, onCheckStatus, onCancelQueued, canCheckStatus = true, isLive = true, fileSourceCurrent = isLive, earlierLocal = false, projectionItems, onReadingChange, topNotice = null, loading = false, liveEmpty = isLive, skeletonVisible = false, running = false, compacting = false, notices = NO_NOTICES }: MessageListProps) {
  const { t } = useI18n();
  // 必须读取完整集合，不能在隐藏 custom 后丢失历史附件关联。
  const related = readingSlice?.related;
  const attachmentProjection = useMemo(() => projectAttachmentMetadata(
    projectionItems ?? (related?.length ? [...items, ...related] : items),
  ), [projectionItems, items, related]);
  const visibleItems = items.filter(isVisibleItem);
  const loadingEmpty = visibleItems.length === 0 && loading;
  const emptyHint = visibleItems.length === 0 && !loadingEmpty && !hasEarlier && !readingSlice ? liveEmpty ? "live" : "history" : null;
  const [emptyGeneration, setEmptyGeneration] = useState(entry?.generation);
  if (emptyHint === "live" && emptyGeneration !== entry?.generation) setEmptyGeneration(entry?.generation);
  // 切换到另一会话的正文不是本会话首发，不保留旧空态或执行它的退场回调。
  const sameEmpty = emptyGeneration === entry?.generation;
  const emptyExit = useEmptyHintExit(emptyHint, sameEmpty && visibleItems.length > 0, listRef);
  const { slotRef } = emptyExit;
  const leaving = sameEmpty && emptyExit.leaving;
  const shownHint = leaving ? emptyExit.shownHint : emptyHint;
  const gaps = useMemo(() => visibleGaps(items, gapBefore), [items, gapBefore]);
  const liveRunning = isLive && running;
  const liveCompacting = isLive && compacting;
  // 压缩行与终态提示不随 items 变化，尺寸感知不到它们的高度变化，需主动通知时间线重新贴底或恢复锚点。
  // 用提示 id 作为依赖，避免每次渲染的新数组触发重复贴底。
  const noticeKey = notices.map((notice) => notice.id).join("|");
  useLayoutEffect(() => {
    listRef.current?.dispatchEvent(new Event(TIMELINE_GEOMETRY_EVENT));
  }, [liveCompacting, noticeKey, listRef]);
  useEffect(() => {
    const list = listRef.current;
    return list ? observeKeyboardDismissOnLookBack(list) : undefined;
  }, [listRef]);
  const completions = useMemo(() => runCompletions(
    items.flatMap((item) => item.kind === "event" ? [item.event] : []),
  ), [items]);
  const earlierOffline = !isLive && !earlierLocal;
  const showEarlier = hasEarlier && !loadingEmpty;
  const firstEvent = items.find(item => item.kind === "event")?.event;
  const source = entry?.generation ?? sourceKey;
  const auto = useAutoLoadEarlier({
    listRef, source, cursor: firstEvent?.event_id, initialBudget, cachedPreview, opening: !items.length || loadingEmpty,
    enabled: showEarlier && !loadEarlierFailed && !earlierOffline && !!onLoadEarlier,
    preserve: !!readingSlice || cachedPreview || autoLoadEarlier,
    loading: loadingEarlier || catchupLoading || !!readingSlice?.busy, onLoad: budget => onLoadEarlier?.(budget),
    onLoadLater: readingSlice && !earlierOffline && !readingSlice.failed ? onLoadLater : undefined,
  });
  const preparing = auto.preparing && showEarlier && !loadEarlierFailed && !cachedPreview && !readingSlice;
  const skeleton = useDelayedVisibility(loadingEmpty || preparing, undefined, undefined, source);
  useTimelineEnterFade(listRef, visibleItems.length === 0 || preparing, loading || preparing, auto.preparingRef, entry);
  return <div className="pwa-message-list" data-preparing={preparing || undefined} data-empty-leaving={leaving || undefined} data-empty-live={shownHint === "live" && !leaving ? "" : undefined} data-scroll-hold={loadingEarlier ? "true" : undefined} ref={listRef} tabIndex={-1} onScroll={(event) => {
    const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
    onScroll(scrollHeight - scrollTop - clientHeight <= 1);
  }}>
    <WorktreeSourceLink />
    {showEarlier || catchupLoading ? <EarlierRecords interactive={showEarlier} manual={auto.manual && !loadingEarlier && !catchupLoading} loading={loadingEarlier || catchupLoading}
      failed={showEarlier && (loadEarlierFailed || auto.stalled)} offline={showEarlier && earlierOffline} onLoad={auto.load} /> : null}
    {preparing && (skeleton || skeletonVisible) ? <div className="pwa-skeleton-rows" aria-busy="true"><span className="pwa-skeleton pwa-skeleton-user" /><span className="pwa-skeleton pwa-skeleton-line" /><span className="pwa-skeleton pwa-skeleton-line pwa-skeleton-short" /></div> : null}
    {topNotice ? <p className="pwa-timeline-notice" role="status">{topNotice}</p> : null}
    {loadingEmpty ? <div className="pwa-skeleton-rows" aria-busy="true"><span className="pwa-sr-only" role="status">{t.workspace.loading}</span>{skeletonVisible ? <><span className="pwa-skeleton pwa-skeleton-user" aria-hidden="true" /><span className="pwa-skeleton pwa-skeleton-line" aria-hidden="true" /><span className="pwa-skeleton pwa-skeleton-line pwa-skeleton-short" aria-hidden="true" /></> : null}</div> : <>{shownHint === "live" ? <div ref={slotRef} className="pwa-chat-empty-slot" data-leaving={leaving ? "" : undefined} inert={leaving || undefined} aria-hidden={leaving || undefined}><SessionEmptyContent /></div> : shownHint === "history" ? <div className="pwa-chat-empty"><p>{t.timeline.emptyHistory}</p></div> : null}<EmptyHintExitContext.Provider value={leaving}>{visibleItems.length === 0 ? <>{gaps.atEnd ? <GapNotice /> : null}{notices.map((notice) => <CompactionNoticeRow key={notice.id} notice={notice} />)}{liveCompacting ? <CompactionStatus /> : null}</> : <ConversationTimeline key={timelineKey ?? sourceKey} sourceKey={sourceKey} immediateWorking={immediateWorking} items={visibleItems} live={isLive} enterInitialPending={leaving} gapBefore={gaps.before} gapAtEnd={gaps.atEnd} completions={completions} running={liveRunning} compacting={liveCompacting} notices={notices} listRef={listRef} onReadingChange={onReadingChange} renderRecord={(item, onRead, userMessageIn, timelineKey) => renderItem(item, isLive ? onRetryFailed : undefined, isLive ? onCheckStatus : undefined, isLive ? onCancelQueued : undefined, canCheckStatus && isLive, attachmentProjection, fileSourceCurrent, onRead, userMessageIn, timelineKey, coldMessage)} />}</EmptyHintExitContext.Provider></>}
    {readingSlice ? <div className="pwa-earlier">{earlierOffline ? <span role="status">{t.timeline.laterOffline}</span> : <Button ref={returnFocusOnRemoval} type="button" variant="default" aria-busy={readingSlice.busy === "later"} aria-disabled={!!readingSlice.busy} onClick={() => { if (!readingSlice.busy) onLoadLater?.(); }}>{readingSlice.busy === "later" ? t.timeline.loadingRecords : readingSlice.failed === "later" ? t.timeline.retryLater : t.timeline.loadLater}</Button>}</div> : null}
    <div ref={bottomSentinelRef} aria-hidden="true" className="pwa-bottom-sentinel" />
    <TimelineStatusHandoff key={timelineKey ?? sourceKey} listRef={listRef} compacting={liveCompacting} running={liveRunning} notices={notices} completions={completions} />
  </div>;
}
