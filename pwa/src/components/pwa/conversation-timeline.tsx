import { Fragment, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { publishedFileFromEvent, type AttachmentPreview, type PublishedFileDescriptor } from "@pi-air/protocol/session";
import { mediaBusy, mediaInfo, useDeliveryScope, useMediaAccess, useMediaNavigation } from "./media-delivery";
import { MediaFileList, mediaFocusTarget, renderDeliveries, useDeliveryFocus, type Delivery, type FileListSelection } from "./timeline-media";
import { MarkdownContent } from "./timeline-content";
import { WorktreeTurnLinks } from "./session-worktree-context";
import { CopyButton } from "./copy-button";
import { useStreamRevealAnimation, useStreamRevealMarks } from "./use-stream-reveal";
import { ToolReader } from "./tool-reader";
import { ThinkingReader } from "./thinking-reader";
import { effectiveProcessStatus, isPartialEntry, observeProcessEntries, timelineActivity } from "./timeline-activity";
import { processGroups, processNoticeBreakKeys, type ProcessEntry, type ProcessGroup as ProcessGroupModel } from "./process-groups";
import { ProcessGroup } from "./process-group";
import { isSettleCollapse } from "./process-group-state";
import { useProcessPresentation } from "./use-process-presentation";
import { useEnteredKeys, useIdleWorking, useSettlingTurns } from "./use-turn-activity";
import { COLLAPSE_EXIT_FALLBACK_MARGIN_MS } from "./collapse";
import { usePwaMotionDuration } from "./use-pwa-motion";
import { SummaryEntry, SummaryReader } from "./summary-reader";
import { isSummaryEvent } from "./summary-presentation";
import { PublishedFileReader } from "./published-file-reader";
import { FileReferenceActions } from "./file-reference";
import { ReaderLayoutContext } from "./reader-layout";
import { ReaderSession } from "./reader-session";
import { usePublishedFilesView } from "./published-files-context";
import { readerFocusable, useReaderIntent, useReaderSelection, type ProcessReaderSelection } from "./reader-shared";
import type { PublishedFileRead } from "./published-file";
import { fileKey, type FileSource } from "@/lib/pwa/file-source";
import { entryGroupId, projectTimelineGaps, isPiOutputEntry, projectTimeline, type PresentationEntry, type PresentationSnapshot, type TextEntry } from "@/lib/pwa/timeline-presentation";
import type { RunCompletion } from "@/lib/pwa/run-completion";
import type { CompactionNotice } from "@/lib/pwa/operation-feedback";
import { LoaderCircle } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { TIMELINE_GEOMETRY_EVENT } from "@/lib/pwa/use-timeline-viewport";

type TimelineReader = ProcessReaderSelection
  | { kind: "summary"; key: string; sessionId: string; trigger: HTMLButtonElement }
  | { kind: "file"; file: FileSource; poster?: AttachmentPreview; trigger: HTMLButtonElement; scopeToken: object; media?: readonly PublishedFileDescriptor[] };
const historyKeys = { tool: "piAirToolReader", thinking: "piAirThinkingReader", summary: "piAirSummaryReader", file: "piAirFileReader" };

type ConversationTimelineProps = {
  sourceKey?: string;
  items: readonly TimelineViewItem[];
  live: boolean;
  fileSourceCurrent?: boolean;
  /** 每一轮的结束时间与状态，仅来自正式 run_end。 */
  completions?: ReadonlyMap<string, RunCompletion>;
  /** 在线 Pi 正在运行（working）：本轮没有具体运行指示时显示「Working…」。 */
  running?: boolean;
  /** 乐观首发没有既有输出，可以直接显示 Working。 */
  immediateWorking?: boolean;
  /** 压缩上下文进行中：本轮没有具体运行指示时在末尾显示压缩状态。 */
  compacting?: boolean;
  /** 压缩终态提示，按 afterSeq 插在对应记录之后。 */
  notices?: readonly CompactionNotice[];
  listRef: RefObject<HTMLDivElement | null>;
  onReadingChange?: (reading: boolean) => void;
  renderRecord: (item: TimelineViewItem, onRead: PublishedFileRead, userMessageIn: boolean, timelineKey: string) => ReactNode;
  /** 列表由空态进入首条本端 pending；初次加载已有内容不播放。 */
  enterInitialPending?: boolean;
  /** 这些正式事件之前缺少记录，在对应条目前显示一行说明。 */
  gapBefore?: ReadonlySet<string>;
  /** 最后一处缺口之后没有可见条目，在时间线末尾显示说明。 */
  gapAtEnd?: boolean;
};

const NO_GAPS: ReadonlySet<string> = new Set();
const NO_NOTICES: readonly CompactionNotice[] = [];
/**
 * 投影快照、过程成员首次被观察到的顺序（决定并行活动的显示次序，不读时间戳），
 * 以及上一份过程分组（新分组据共同成员继承身份，历史补齐与增量更新不重建已有组）。
 */
type TimelineState = { view: PresentationSnapshot; observed: ReadonlyMap<string, number>; groups: readonly ProcessGroupModel[] };

/** Pi 回复靠左占满阅读列、无底色；不显示发送方，只为读屏保留「Pi：」。 */
function TextRow({ entry, entering, afterSettle }: { entry: TextEntry; entering: boolean; afterSettle: boolean }) {
  const { t } = useI18n();
  const row = useRef<HTMLElement | null>(null);
  // 前一过程组确实由展开转为自动收起时，入场等收起结束；
  // 只在行创建时确定，收起结束后不改变已开始的动画。
  const [delayed] = useState(() => entering && afterSettle);
  // 流式新显示的文字淡入；正式版本接管后不再新增片段，已开始的淡入原位完成。
  const reveal = useStreamRevealMarks(entry.text, entry.streaming);
  useStreamRevealAnimation(row, reveal);
  return <article ref={row} className={`pwa-message assistant${entry.streaming ? " partial" : ""}${entering ? " pwa-row-enter" : ""}${delayed ? " pwa-enter-after-settle" : ""}`} data-timeline-key={entry.key} data-viewport-row={entry.key} data-viewport-turn={entry.groupId}>
    <span className="pwa-sr-only">{t.timeline.srPi}</span>
    <MarkdownContent text={entry.text} reveal={reveal} streaming={entry.streaming} fileOrigin={entry.fileOrigin ?? null} />
  </article>;
}

/** 一轮结束后在末尾显示一次完成时间；复制入口与时间共用呈现条件。 */
function TurnMeta({ completion, interrupted, groupId, replyText, entering, afterSettle }: { completion: RunCompletion; interrupted: boolean; groupId: string; replyText?: string; entering: boolean; afterSettle: boolean }) {
  const { t, format } = useI18n();
  // 在线会话新结束的一轮淡入完成时间；没有正文的组同时自动收起时等收起结束再出现。挂载时已有的不播放。
  const [motion] = useState(() => entering ? afterSettle ? " pwa-turn-meta-in pwa-enter-after-settle" : " pwa-turn-meta-in" : "");
  const status = completion.status === "error" ? t.timeline.turnError : completion.status === "interrupted" || interrupted ? t.timeline.turnInterrupted : null;
  return <p className={`pwa-turn-meta${replyText ? " pwa-turn-meta-copy" : ""}${motion}`} data-viewport-completion={groupId}>
    <span><time className="pwa-tabular" dateTime={new Date(completion.timestamp).toISOString()}>{format.time(completion.timestamp)}</time>{status ? <span className={completion.status === "error" ? "pwa-turn-status-error" : "pwa-turn-status"}> · {status}</span> : null}</span>
    {replyText ? <CopyButton className="pwa-turn-copy" text={replyText} label={t.timeline.copyReply} /> : null}
  </p>;
}

/**
 * 本轮活动区：运行期间在时间线末尾保持固定高度，Working 只在界面没有可见动作时淡入；
 * 显隐只改透明度，不改变列表高度。
 */
function TurnActivitySlot({ working }: { working: boolean }) {
  const { t } = useI18n();
  return <p className="pwa-thinking-status pwa-turn-activity" role="status" data-working={working ? "true" : undefined}>
    <span className="pwa-turn-activity-working" aria-hidden={working ? undefined : true}>
      <span className="pwa-working-icon" aria-hidden="true"><LoaderCircle className="pwa-spin" size={16} /></span>
      <span className="pwa-working-label">{t.timeline.working}</span>
    </span>
  </p>;
}

/** 压缩进行中沿用 Working 行的高度与字号，避免与终态切换时跳动。 */
export function CompactionStatus() {
  const { t } = useI18n();
  return <p className="pwa-thinking-status pwa-compaction-status" role="status"><span className="pwa-activity-visual"><LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />{t.operationFeedback.compacting}</span></p>;
}

/** 压缩终态是本地提示，不是会话记录；文案按当前语言渲染，切换语言即时生效。 */
export function CompactionNoticeRow({ notice }: { notice: CompactionNotice }) {
  const { t } = useI18n();
  const text = notice.kind === "failed" ? t.operationFeedback.compactFailed
    : notice.kind === "cancelled" ? t.operationFeedback.compactCancelled : t.operationFeedback.unknown;
  return <p className={`pwa-compaction-notice${notice.kind === "failed" ? " is-error" : ""}`} role="status" data-compaction-id={notice.id}><span className="pwa-compaction-result">{text}</span></p>;
}

export function GapNotice() {
  const { t } = useI18n();
  return <p className="pwa-timeline-notice pwa-timeline-gap">{t.timeline.gapNotSaved}</p>;
}

type CompactReplyEdges = { compactBefore: boolean; compactAfter: boolean };
const isSameTurnReply = (entry: PresentationEntry | undefined, groupId: string) => entry?.kind === "text" && entry.groupId === groupId;

function conversationRows(entries: readonly PresentationEntry[], completions: ConversationTimelineProps["completions"], groupOf: ReadonlyMap<string, ProcessGroupModel>, gapKeys: ReadonlySet<string>, notices: readonly CompactionNotice[], renderGroup: (group: ProcessGroupModel, edges: CompactReplyEdges) => ReactNode, render: (entry: PresentationEntry) => ReactNode, meta: { deliveries: (files: readonly Delivery[]) => ReactNode[]; entering: (groupId: string) => boolean; afterSettle: (groupId: string) => boolean; worktreeLinks: ReadonlyMap<string, readonly ReactNode[]> }) {
  const rows: ReactNode[] = [];
  // 终态提示是本地行，按发生时的最后一条记录插入；不持久化，也不参与分组与序号。
  const pendingNotices = [...notices].sort((left, right) => left.afterSeq - right.afterSeq);
  let noticeIndex = 0;
  const flushNotices = (beforeSeq: number) => {
    while (noticeIndex < pendingNotices.length && pendingNotices[noticeIndex]!.afterSeq < beforeSeq) {
      const notice = pendingNotices[noticeIndex++]!;
      rows.push(<CompactionNoticeRow key={`compaction:${notice.id}`} notice={notice} />);
    }
  };
  const turns = turnEnds(entries);
  let segment = 0;
  entries.forEach((entry, index) => {
    // 上一轮的完成时间已在其最后一条之后输出，再插入发生在两轮之间的本地提示。
    flushNotices(entry.seq ?? Infinity);
    if (gapKeys.has(entry.key)) {
      segment++;
      rows.push(<GapNotice key={`gap:${entry.key}`} />);
    }
    const groupId = entryGroupId(entry);
    const turn = groupId === undefined ? undefined : turns.get(groupId);
    const completion = groupId === undefined ? undefined : completions?.get(groupId);
    // 只移动已结束轮次的展示行。保留过程组断点、缺口和原 key；末条是文件也要走组尾逻辑。
    const group = groupOf.get(entry.key);
    const file = completion && entry.kind === "record" && entry.item.kind === "event" && publishedFileFromEvent(entry.item.event);
    if (turn && file) {
      (turn.files ??= []).push({ entry, file, segment });
    } else if (group === undefined) rows.push(render(entry));
    else if (group.entries[0]!.key === entry.key) rows.push(renderGroup(group, {
      compactBefore: isSameTurnReply(entries[index - 1], group.groupId),
      compactAfter: isSameTurnReply(entries[index + group.entries.length], group.groupId),
    }));
    if (groupId === undefined || turn?.last !== index || !turn.output) return;
    if (turn.files) rows.push(...meta.deliveries(turn.files));
    const links = meta.worktreeLinks.get(groupId);
    if (links) rows.push(<div key={`worktree:${groupId}`} className="pwa-session-worktree-context pwa-turn-worktree-links" data-viewport-turn={groupId}>{links}</div>);
    if (!completion) return;
    rows.push(<TurnMeta key={`turn:${groupId}`} completion={completion} interrupted={turn.interrupted} groupId={groupId} replyText={turn.replyText} entering={meta.entering(groupId)} afterSettle={meta.afterSettle(groupId)} />);
  });
  flushNotices(Infinity);
  return rows;
}

type TurnEnd = { last: number; output: boolean; interrupted: boolean; replyText?: string; files?: Delivery[] };

/**
 * 每轮最后一条的位置、最后一段正文与结束信息。完成时间只在这里输出一次：
 * 压缩摘要等不带轮次的记录会把同一轮隔开，按连续段输出会重复，重复的 key 还会让 React 在更新中残留旧节点。
 */
function turnEnds(entries: readonly PresentationEntry[]): Map<string, TurnEnd> {
  const turns = new Map<string, TurnEnd>();
  entries.forEach((entry, index) => {
    const groupId = entryGroupId(entry);
    if (groupId === undefined) return;
    const turn = turns.get(groupId) ?? { last: index, output: false, interrupted: false };
    turn.last = index;
    if (isPiOutputEntry(entry)) turn.output = true;
    if (entry.kind === "text") {
      if (entry.text.trim()) turn.replyText = entry.text;
      if (entry.interrupted) turn.interrupted = true;
    }
    turns.set(groupId, turn);
  });
  return turns;
}

const sameGroups = (left: readonly ProcessGroupModel[], right: readonly ProcessGroupModel[]) =>
  left.length === right.length && left.every((group, index) => group === right[index]);

/** 投影时间线并划分过程组；缺口与本地提示既是展示位置也是断组边界，提示本身不移动。 */
function useProjectedTimeline(items: readonly TimelineViewItem[], gapBefore: ReadonlySet<string>, notices: readonly CompactionNotice[], enterInitialPending: boolean) {
  const [timeline, setTimeline] = useState<TimelineState>(() => {
    const view = projectTimeline(items, enterInitialPending ? projectTimeline([]) : undefined);
    return { view, observed: observeProcessEntries(view.entries, new Map()), groups: [] };
  });
  let { view, observed } = timeline;
  if (view.items !== items) {
    view = projectTimeline(items, timeline.view);
    observed = observeProcessEntries(view.entries, timeline.observed);
  }
  const projectedGaps = gapBefore.size === 0 ? { keys: NO_GAPS, processBreakKeys: NO_GAPS, atEnd: false } : projectTimelineGaps(items, gapBefore, view.entries);
  const gapKeys = projectedGaps.keys;
  const noticeBreaks = notices.length === 0 ? NO_GAPS : processNoticeBreakKeys(view.entries, notices.map(notice => notice.afterSeq));
  const groups = processGroups(view.entries, new Set([...gapKeys, ...projectedGaps.processBreakKeys, ...noticeBreaks]), timeline.groups);
  if (view !== timeline.view || observed !== timeline.observed || !sameGroups(groups, timeline.groups)) setTimeline({ view, observed, groups });
  const groupOf = new Map<string, ProcessGroupModel>();
  for (const group of groups) for (const entry of group.entries) groupOf.set(entry.key, group);
  return { view, observed, gapKeys, projectedGapAtEnd: projectedGaps.atEnd, groups, groupOf };
}

/** Pi 空闲期间仍在的 partial 不可能是正在进行的输出；记下它们，供新发送消息后识别旧轮残留。 */
function useIdlePartials(entries: readonly PresentationEntry[], idle: boolean): ReadonlySet<string> {
  const [keys, setKeys] = useState<ReadonlySet<string>>(() => new Set());
  const additions = idle ? entries.filter(entry => isPartialEntry(entry) && !keys.has(entry.key)) : [];
  if (additions.length > 0) setKeys(new Set([...keys, ...additions.map(entry => entry.key)]));
  return keys;
}

export function ConversationTimeline({ sourceKey, items, live, fileSourceCurrent = live, completions, running = false, compacting = false, notices = NO_NOTICES, immediateWorking = false, listRef, onReadingChange, renderRecord, enterInitialPending = false, gapBefore = NO_GAPS, gapAtEnd = false }: ConversationTimelineProps) {
  const { changeSelection, acceptsSelection } = useReaderIntent();
  const layout = useContext(ReaderLayoutContext);
  const split = layout?.split === true;
  const setActive = layout?.setActive;
  const [lightbox, setLightbox] = useState(false);
  const owner = useReaderSelection<TimelineReader>();
  const reader = owner.state;
  const selected = reader?.selection;
  const process = selected?.kind === "tool" || selected?.kind === "thinking" ? selected : null;
  const summary = selected?.kind === "summary" ? selected : null;
  const file = selected?.kind === "file" ? selected : null;
  const files = usePublishedFilesView();
  const access = useMediaAccess();
  const mediaScope = useDeliveryScope();
  const navigation = useMediaNavigation();
  const seenNavigation = useRef(navigation);
  const directory = useReaderSelection<FileListSelection>();
  const { open: showList } = directory;
  const mediaAllowed = access !== "blocked" && (fileSourceCurrent || access === "retained");
  const list = mediaAllowed && directory.state?.selection.token === files?.scopeToken ? directory.state : null;
  const [currentMedia, setCurrentMedia] = useState<string | null>(null);
  useDeliveryFocus(listRef);
  const worktreeLinks = useContext(WorktreeTurnLinks);
  const fileReadingChange = files?.onReadingChange;
  const { view, observed, gapKeys, projectedGapAtEnd, groups, groupOf } = useProjectedTimeline(items, gapBefore, notices, enterInitialPending);
  const reference = file && "reference" in file.file ? file.file.reference : undefined;
  const referencePresent = !reference || view.entries.some(entry => entry.kind === "text" && entry.fileOrigin?.event_id === reference.event_id && entry.fileOrigin.block_index === reference.block_index);
  const scopedFile = file && file.scopeToken === files?.scopeToken && referencePresent && (!file.media || mediaAllowed) ? file : null;
  const readerEntry = process ? view.entries.find((entry): entry is ProcessEntry => entry.kind === process.kind && entry.key === process.entryKey && (entry.kind !== "thinking" || !!entry.text.trim())) ?? null : null;
  const summaryItem = summary ? view.entries.find(entry => entry.kind === "record" && entry.key === summary.key) : null;
  const summaryEvent = summaryItem?.kind === "record" && summaryItem.item.kind === "event" && summaryItem.item.event.session_id === summary?.sessionId && isSummaryEvent(summaryItem.item.event) ? summaryItem.item.event : null;
  const present = Boolean(scopedFile || readerEntry || summaryEvent);
  useLayoutEffect(() => {
    if (!present || !setActive) return;
    setActive(reader?.closing ? "closing" : true);
    return () => setActive(false);
  }, [present, reader?.closing, setActive]);
  const idlePartials = useIdlePartials(view.entries, live && !running);
  const runEnded = (groupId: string) => completions?.has(groupId) === true;
  const activity = timelineActivity(view.entries, live, running, runEnded, idlePartials);
  const { states, toolMotionVisible, readingInline, chooseGroup, manualReading, reportFocus, reportIndicators } = useProcessPresentation({
    groups, entries: view.entries, activity, observed, completions, readerEntryKey: process?.entryKey,
  });
  // 活动区跟随本轮运行：开始运行起保留（出现时机与发送过渡、留白优先规则衔接），本轮结束呈现
  // （显示已追上的 run_end）、Pi 空闲或离线时收起；Working 是其中的空窗兜底。
  // 已停止会话的待发气泡可先于实时通道出现，不因此开放实时操作。
  const slotPresent = !compacting && (activity.working || immediateWorking);
  // 立即态不预跑防抖。关联与首包同时可展示的提交，由这里启动新的空窗。
  const workingVisible = useIdleWorking(view.entries, slotPresent && !immediateWorking, toolMotionVisible);
  const entered = useEnteredKeys(view.entries, live);
  const settlingTurns = useSettlingTurns(view.entries, groups, states);
  // 挂载时已有的完成时间（初次载入、重新挂载）不播放入场。
  const [mountedCompletions] = useState(() => new Set(completions?.keys() ?? []));
  // 组由展开转为收起的同一提交里报告预计收回的高度，视口据此按净布局处理，不为同一提交的新增内容先向下追。
  // 必须先于下方活动区显隐通知：同一提交里协调器先得知收起，再处理活动区等新增或移除。
  const collapseDuration = usePwaMotionDuration("--pwa-duration-collapse-out");
  const settleDuration = usePwaMotionDuration("--pwa-duration-collapse-settle");
  const presentedExpansion = useRef<ReadonlyMap<string, boolean>>(new Map());
  useLayoutEffect(() => {
    const previous = presentedExpansion.current;
    const next = new Map([...states].map(([key, state]) => [key, state.expanded]));
    presentedExpansion.current = next;
    const list = listRef.current;
    if (!list) return;
    let removed = 0;
    let duration = 0;
    // 最靠下的收起组决定画面：它的组头已在可见区上方（组比一屏高）时，收起期间要把它带回。
    let lowest: { top: number; duration: number } | null = null;
    for (const [key, expanded] of next) {
      if (expanded || previous.get(key) !== true) continue;
      const root = [...list.querySelectorAll<HTMLElement>(":scope > [data-timeline-key]")].find(node => node.dataset.timelineKey === key);
      removed += root?.querySelector<HTMLElement>(":scope > .pwa-process-details")?.getBoundingClientRect().height ?? 0;
      // 保持期覆盖同一提交里最长的退出：自动收起比手动收起慢。
      const exit = isSettleCollapse(states.get(key)!) ? settleDuration : collapseDuration;
      duration = Math.max(duration, exit);
      const top = root?.getBoundingClientRect().top;
      if (top !== undefined && (lowest === null || top > lowest.top)) lowest = { top, duration: exit };
    }
    if (removed <= 0) return;
    // 只有组头被遮住（在列表顶边或浮动提示占位之上）才带回；落在顶部留白里仍算可见，维持原位不动。
    // 带回后与列表开头的内容同一位置：顶部内边距含留白与浮动提示占位。
    const style = getComputedStyle(list);
    const padding = Number.parseFloat(style.paddingTop) || 0;
    const listTop = list.getBoundingClientRect().top;
    const covered = listTop + padding - (Number.parseFloat(style.getPropertyValue("--pwa-timeline-pad-top")) || 0);
    const lift = lowest === null || lowest.top >= covered ? undefined : { distance: listTop + padding - lowest.top, duration: lowest.duration };
    // live：本轮仍在运行（活动区在），收起后让出的空白留给随后的输出填入。
    list.dispatchEvent(new CustomEvent(TIMELINE_GEOMETRY_EVENT, { detail: { reason: "collapse", removed, duration: duration + COLLAPSE_EXIT_FALLBACK_MARGIN_MS, live: slotPresent, lift } }));
  });
  // 只有活动区的出现与收起改变高度；其中 Working 的显隐只改透明度，不通知视口。
  const previousSlot = useRef(slotPresent);
  useLayoutEffect(() => {
    if (previousSlot.current === slotPresent) return;
    previousSlot.current = slotPresent;
    const list = listRef.current;
    const slot = slotPresent ? list?.querySelector<HTMLElement>(":scope > .pwa-turn-activity") : null;
    let added = 0;
    if (slot) {
      const style = getComputedStyle(slot);
      const previous = slot.previousElementSibling;
      const previousMargin = previous ? Number.parseFloat(getComputedStyle(previous).marginBottom) || 0 : 0;
      // 只在活动区提交时读取它自己的净占高，包含与上一行折叠后的外边距。
      added = slot.getBoundingClientRect().height + (Number.parseFloat(style.marginBottom) || 0)
        + Math.max(0, (Number.parseFloat(style.marginTop) || 0) - previousMargin);
    }
    list?.dispatchEvent(new CustomEvent(TIMELINE_GEOMETRY_EVENT, { detail: { reason: "activity", added } }));
  }, [slotPresent, listRef]);
  // 手动展开独立于阅读器；只有覆盖式阅读（含灯箱退出中）才暂停聊天跟随。
  const reading = !!list || (!split || lightbox) && present || readingInline;
  const latest = useRef({ groups, entries: view.entries, onReadingChange, fileReadingChange });
  useLayoutEffect(() => { latest.current = { groups, entries: view.entries, onReadingChange, fileReadingChange }; });
  const { holds } = owner;
  const { holds: listHolds } = directory;
  const notifyReading = useCallback(() => {
    const current = latest.current;
    const held = listHolds() || (!split || lightbox) && holds() || manualReading();
    current.onReadingChange?.(held);
    current.fileReadingChange?.(held);
  }, [split, lightbox, holds, manualReading, listHolds]);
  useEffect(() => { notifyReading(); }, [onReadingChange, fileReadingChange, reading, notifyReading]);
  // 回调更换（如文件 provider 移除）时释放旧回调持有的锁，新回调随后由上一 effect 补发当前状态。
  useEffect(() => () => { onReadingChange?.(false); fileReadingChange?.(false); }, [onReadingChange, fileReadingChange]);

  const restoreReadingFocus = (trigger?: HTMLElement | null, selection?: ProcessReaderSelection) => {
    const active = document.activeElement;
    // 只补救仍留在阅读器内的焦点；上层 Modal 等其他对话框中的有效焦点保持不动。
    if (readerFocusable(active) && !active.closest(".pwa-tool-reader, .pwa-file-reader")) return;
    let target: HTMLElement | null | undefined = trigger;
    // 原入口失效（含组已收起、明细 inert）时退回仍存在的组头；成员已移除则交给列表。
    if (selection && !readerFocusable(target)) {
      const group = latest.current.groups.find(candidate => candidate.entries.some(entry => entry.key === selection.entryKey));
      const root = group === undefined ? undefined : [...(listRef.current?.querySelectorAll<HTMLElement>("[data-timeline-key]") ?? [])].find(node => node.dataset.timelineKey === group.key);
      target = root?.querySelector<HTMLButtonElement>("button.pwa-process-head") ?? null;
    }
    if (readerFocusable(target)) target.focus({ preventScroll: true });
    else listRef.current?.focus({ preventScroll: true });
  };
  // 选择记在组内全部成员上，分组拆分后仍保留用户的阅读选择。
  const toggleGroup = (groupKey: string, expanded: boolean) => {
    chooseGroup(groupKey, expanded);
    notifyReading();
  };
  const canOpen = () => !listHolds() && acceptsSelection() && (!holds() || split && !reader?.closing && !lightbox);
  const captureProcess = (entry: ProcessEntry, trigger: HTMLButtonElement) => {
    if (!canOpen() || process?.entryKey === entry.key) return;
    const current = latest.current.entries.find(candidate => candidate.key === entry.key && candidate.kind === entry.kind);
    if (!current || (current.kind === "thinking" && !current.text.trim())) return;
    const group = latest.current.groups.find(candidate => candidate.entries.some(member => member.key === entry.key));
    if (group === undefined) return;
    if (!owner.open({ kind: entry.kind, entryKey: entry.key, groupKey: group.key, trigger }, split)) return;
    changeSelection();
    notifyReading();
  };
  const openSummaryReader = (key: string, sessionId: string, trigger: HTMLButtonElement) => {
    if (!canOpen() || summary?.key === key) return;
    if (!owner.open({ kind: "summary", key, sessionId, trigger }, split)) return;
    changeSelection();
    notifyReading();
  };
  const openFileReader = (descriptor: FileSource, trigger: HTMLButtonElement, poster?: AttachmentPreview, group?: readonly PublishedFileDescriptor[]) => {
    if (!files || !canOpen()) return;
    const id = fileKey(descriptor);
    const state = files.getState(id);
    const media = group ?? ("publication_id" in descriptor && mediaInfo(descriptor, state) ? [descriptor] : undefined);
    if (media && !mediaAllowed) return;
    if (scopedFile && (scopedFile.media ? currentMedia : fileKey(scopedFile.file)) === id) return;
    if (media) mediaScope.markAttempted(id);
    if (!("reference" in descriptor) && state?.phase !== "ready") {
      if (!files.canFetch || media && access !== "online") return;
      if (!media || !mediaBusy(files, id)) void files.open(descriptor, "view").catch(() => undefined);
    } else if (!("reference" in descriptor)) files.touch?.(descriptor);
    changeSelection();
    flushSync(() => {
      setCurrentMedia(media ? id : null);
      owner.open({ kind: "file", file: descriptor, trigger, poster, scopeToken: files.scopeToken, media }, split);
    });
  };
  // 关闭、撤回最后一条消息（整条时间线卸载）都释放本次读取。进度更新不更换选择。
  const activeFile = reader?.closing || scopedFile?.media ? null : scopedFile;
  const cancelRead = useEffectEvent((key: string, scope: object) => {
    // 只释放当前阅读器的消费意图，同件卡片下载可以继续。
    if (!files || files.scopeToken !== scope) return;
    const state = files.getState(key);
    if (state?.stream) { files.cancel(key, 'reader'); return; }
    if (files.download && (state?.intent === "download" || files.activeKey === key && files.activeIntent === "download")) return;
    if (state?.phase === "opening" || state?.phase === "reading") files.cancel(key, "reader");
  });
  useLayoutEffect(() => {
    if (!activeFile) return;
    const key = fileKey(activeFile.file);
    // 等本轮切换提交。旧视图失去所有权后不能以卸载为由取消后台完整读取。
    return () => queueMicrotask(() => cancelRead(key, activeFile.scopeToken));
  }, [activeFile]);
  const closeReader = () => { if (reader) owner.close(reader.token); };
  const finishReader = () => {
    if (!reader || !owner.finish(reader.token)) return;
    changeSelection();
    const trigger = reader.selection.trigger;
    const origin = scopedFile?.media && "publication_id" in scopedFile.file ? scopedFile.file.publication_id : null;
    restoreReadingFocus(origin && !readerFocusable(trigger) ? mediaFocusTarget(listRef.current, origin) : trigger, process ?? undefined);
    notifyReading();
  };
  // 来源失效或等待元数据时直接卸载；未进入的 Drawer 没有退出回调。
  const dismissImmediately = (restoreTrigger: boolean) => {
    if (!reader || owner.current.current?.token !== reader.token) return;
    owner.reset();
    restoreReadingFocus(restoreTrigger ? reader.selection.trigger : null, process ?? undefined);
    changeSelection();
    notifyReading();
  };
  // 同会话通知不会卸载时间线。此次跳转已接管历史记录，禁止常规退出回调再回焦。
  useLayoutEffect(() => {
    if (seenNavigation.current !== navigation) {
      seenNavigation.current = navigation;
      directory.reset();
      owner.reset();
      changeSelection();
      notifyReading();
      return;
    }
    if (!list && directory.holds()) directory.reset();
    if (!present) dismissImmediately(false);
  });
  const openList = (trigger: HTMLButtonElement, group: readonly PublishedFileDescriptor[]) => {
    if (!files || !mediaAllowed || !canOpen()) return;
    showList({ trigger, group, token: files.scopeToken });
  };
  const finishList = () => {
    if (!list || !directory.finish(list.token)) return;
    const { trigger, group } = list.selection;
    const fallback = group[0] && mediaFocusTarget(listRef.current, group[0].publication_id, true);
    const target = readerFocusable(trigger) ? trigger : fallback;
    (readerFocusable(target) ? target : listRef.current)?.focus({ preventScroll: true });
    notifyReading();
  };
  const renderEntry = (entry: PresentationEntry) => {
    if (entry.kind === "record") {
      if (entry.item.kind === "event" && isSummaryEvent(entry.item.event)) {
        const event = entry.item.event;
        return <SummaryEntry key={entry.key} timelineKey={entry.key} event={event} onRead={trigger => openSummaryReader(entry.key, event.session_id, trigger)} />;
      }
      return <Fragment key={entry.key}>{renderRecord(entry.item, openFileReader, (live || immediateWorking && entry.item.kind === "pending") && entry.userMessageIn === true, entry.key)}</Fragment>;
    }
    // 思考与工具只经过程组呈现。
    if (entry.kind !== "text") return null;
    return <TextRow entry={entry} entering={entered.has(entry.key)} afterSettle={settlingTurns.has(entry.groupId)} key={entry.key} />;
  };
  const renderGroup = (group: ProcessGroupModel, edges: CompactReplyEdges) => <ProcessGroup
    key={group.key}
    group={group}
    state={states.get(group.key)!}
    {...edges}
    enteredKeys={entered}
    onToggle={toggleGroup}
    onRead={captureProcess}
    onFocusWithinChange={reportFocus}
    onRunningToolsChange={reportIndicators}
  />;
  // 发布记录保留 group_id，同一轮的完成时间仍只在段末追加一次。
  const rows = conversationRows(view.entries, completions, groupOf, gapKeys, notices, renderGroup, renderEntry, {
    worktreeLinks,
    deliveries: items => renderDeliveries(items, mediaAllowed ? files : null,
      mediaScope, renderEntry, (file, trigger, group) => openFileReader(file, trigger, file.poster, group), openList),
    entering: (groupId) => live && !mountedCompletions.has(groupId),
    afterSettle: (groupId) => settlingTurns.has(groupId),
  });

  const controls = { opened: reader?.opened ?? false, onClose: closeReader, onExitTransitionEnd: finishReader };
  return <FileReferenceActions.Provider value={{ live: fileSourceCurrent, canOpen, onRead: openFileReader }}>
    {rows}
    {gapAtEnd || projectedGapAtEnd ? <GapNotice /> : null}
    {compacting ? <CompactionStatus /> : slotPresent ? <TurnActivitySlot working={immediateWorking || workingVisible} /> : null}
    {list ? <MediaFileList group={list.selection.group} opened={list.opened} onClose={() => directory.close(list.token)} onExit={finishList} /> : null}
    {reader && present ? <ReaderSession opened={reader.opened} historyKey={historyKeys[reader.selection.kind]}>
      {readerEntry?.kind === "tool" ? <ToolReader key={reader.generation} {...controls} sourceKey={sourceKey} value={readerEntry.value}
        status={effectiveProcessStatus(readerEntry, view.entries, activity) as Exclude<ReturnType<typeof effectiveProcessStatus>, "neutral">} /> : null}
      {readerEntry?.kind === "thinking" ? <ThinkingReader key={reader.generation} {...controls} entry={readerEntry}
        status={effectiveProcessStatus(readerEntry, view.entries, activity)} /> : null}
      {summaryEvent ? <SummaryReader key={reader.generation} {...controls} event={summaryEvent} /> : null}
      {scopedFile ? <PublishedFileReader key={reader.generation} {...controls} closing={reader.closing} poster={scopedFile.poster} file={scopedFile.file} media={scopedFile.media} onMediaChange={file => setCurrentMedia(file.publication_id)} source={scopedFile.trigger} onDismissPending={() => dismissImmediately(true)} onLightboxChange={setLightbox} /> : null}
    </ReaderSession> : null}
  </FileReferenceActions.Provider>;
}
