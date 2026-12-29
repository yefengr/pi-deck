import { useEffect, useMemo, useRef, type ReactNode, type Ref } from "react";
import type { HistoryReadBudget } from "@/lib/pwa/history-read-budget";
import { CopyCommand, PAIR_COMMAND } from "@/components/pwa/copy-command";
import { Button } from "@mantine/core";
import { ChevronRight, CloudOff, Computer, Download, History, Link2, LoaderCircle, Radio, WifiOff } from "lucide-react";
import { BrandMark } from "@/components/pwa/brand-mark";
import { OnboardingStepTransition, type OnboardingStepTransitionHandle } from "@/components/pwa/onboarding-step-transition";
import { InstallSteps, useInstallCopy, usePwaInstall, type InstallOffer } from "@/components/pwa/pwa-install";
import type { ConnectionHintStage, ConnectionIssueKind } from "@/lib/pwa/connection-hint";
import { OnlinePiRow } from "@/components/pwa/workspace-view";
import { sortOnlinePis } from "@/components/pwa/online-pi-state";
import { MessageList } from "@/components/pwa/message-list";
import { ReadOnlyComposer } from "@/components/pwa/message-composer";
import { PwaMessageActions } from "@/components/pwa/pwa-app-actions";
import type { ThinkingLevel } from "@/lib/pi-air/types";
import type { TimelineEvent } from "@/lib/pi-air/protocol-v2/schema";
import type { TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import type { TimelineReadingWindow } from "@/lib/pwa/timeline-reading-window";
import { savedRangeGaps } from "@/lib/pwa/timeline-local-pager";
import type { TimelineViewport } from "@/lib/pwa/use-timeline-viewport";
import type { PwaEndpointRecord } from "@/lib/pwa/db";
import { useI18n } from "@/lib/i18n";
import { useDelayedVisibility } from "./use-delayed-visibility";
import type { TimelineEntry } from "./use-timeline-enter-fade";

export { useDelayedVisibility };


type HistoryConversationProps = Pick<React.ComponentProps<typeof MessageList>, "onWithdrawMessage" | "withdrawDisabled" | "fileSourceCurrent" | "timelineKey" | "coldMessage" | "immediateWorking" | "completionMarker"> & {
  initialBudget?: HistoryReadBudget;
  cachedPreview?: boolean;
  /** 只读历史的真实来源；切换历史时清理上一份展示与阅读器选择。 */
  sourceKey: string;
  entry?: TimelineEntry;
  /** 手动展开或阅读器打开期间暂停跟随，与在线会话共用阅读锁。 */
  onReadingChange?: (reading: boolean) => void;
  /** 当前已展开的记录（运行时只读投影）。 */
  items: TimelineViewItem[];
  resolvePosition?: TimelineReadingWindow["resolvePosition"];
  earlierAttempt?: number;
  /** 已读本地页：附件元数据可能落在已展开的范围之外。 */
  savedEvents: readonly TimelineEvent[];
  related?: readonly TimelineEvent[];
  hasEarlier: boolean;
  loadingEarlier: boolean;
  loadEarlierFailed: boolean;
  retryHistory?: () => void;
  onLoadEarlier: (budget?: HistoryReadBudget) => void;
  /** 正在读取本地记录；读完之前不把空列表当作「没有记录」。 */
  loading: boolean;
  viewport: Pick<TimelineViewport, "messageListRef" | "bottomSentinelRef" | "handleScroll" | "followingOutput" | "latestEntryVisible" | "showLatest">;
  /** 该 Pi 最后已知的模型与思考级别，只读输入区按在线样式显示。 */
  modelName: string | null;
  thinking: ThinkingLevel | null;
  displayChannel?: string;
  footer?: ReactNode;
};

const NO_HISTORY: readonly TimelineEvent[] = [];

/** 历史与实时正文始终位于同一 React 层级。Worker 交接不卸载阅读器，也不取消它的独立传输。 */
export function TimelineWorkspace(props: { timeline: ReactNode; footer: ReactNode } | HistoryConversationProps) {
  const { t } = useI18n();
  const history = "timeline" in props ? null : props;
  const savedEvents = history?.savedEvents ?? NO_HISTORY;
  const related = history?.related;
  const projection = useMemo(() => [...savedEvents, ...related ?? []].map((event): TimelineViewItem => ({ kind: "event", event })), [savedEvents, related]);
  const { gapBefore, missingStart } = useMemo(() => savedRangeGaps(savedEvents), [savedEvents]);
  const skeletonVisible = useDelayedVisibility(!!history?.loading);
  if ("timeline" in props) return <>
    {props.timeline}
    <div className="pwa-chat-footer">{props.footer}</div>
  </>;
  const { onWithdrawMessage, withdrawDisabled, fileSourceCurrent, timelineKey, initialBudget, cachedPreview, sourceKey, entry, onReadingChange, items, resolvePosition, earlierAttempt, hasEarlier, loadingEarlier, loadEarlierFailed, retryHistory, onLoadEarlier, loading, viewport, modelName, thinking, displayChannel, footer } = props;
  const following = viewport.followingOutput;
  return <>
    <MessageList completionMarker={props.completionMarker} timelineKey={timelineKey} coldMessage={props.coldMessage} immediateWorking={props.immediateWorking} fileSourceCurrent={fileSourceCurrent} onWithdrawMessage={onWithdrawMessage} withdrawDisabled={withdrawDisabled} initialBudget={initialBudget} cachedPreview={cachedPreview} sourceKey={sourceKey} entry={entry} onReadingChange={onReadingChange} items={items} projectionItems={projection} resolvePosition={resolvePosition} earlierAttempt={earlierAttempt} hasEarlier={hasEarlier} loadingEarlier={loadingEarlier} onLoadEarlier={onLoadEarlier} loadEarlierFailed={loadEarlierFailed} autoLoadEarlier={!following} earlierLocal gapBefore={gapBefore} topNotice={!hasEarlier && missingStart ? t.timeline.earlierNotSaved : null} listRef={viewport.messageListRef} bottomSentinelRef={viewport.bottomSentinelRef} onScroll={viewport.handleScroll} isLive={false} loading={loading || skeletonVisible} skeletonVisible={skeletonVisible} />
    <div className="pwa-chat-footer">
      <PwaMessageActions show={viewport.latestEntryVisible || !!retryHistory} showRetry={!!retryHistory} showLatest={viewport.latestEntryVisible} unreadOutput={0} onRetry={() => retryHistory?.()} onLatest={viewport.showLatest} />
      {footer === undefined ? <ReadOnlyComposer notice={t.workspace.readOnlyNote} modelName={modelName} thinking={thinking} displayChannel={displayChannel} /> : footer}
    </div>
  </>;
}

type WorkspaceStateBodyProps = {
  icon: ReactNode;
  title: string;
  children?: ReactNode;
  detail?: ReactNode;
  action?: ReactNode;
  /** 流程换步时把焦点交给新标题，读屏从标题开始读新的一步。 */
  headingRef?: Ref<HTMLHeadingElement>;
};

function WorkspaceStateBody({ icon, title, children, detail, action, headingRef }: WorkspaceStateBodyProps) {
  return <>
    <span className="pwa-workspace-state-icon" aria-hidden="true">{icon}</span>
    <h2 ref={headingRef} tabIndex={headingRef ? -1 : undefined}>{title}</h2>
    {children ? <p>{children}</p> : null}
    {detail}
    {action}
  </>;
}

/** 主区空状态：阅读列中部偏上，图标、标题、一行说明，最多一个操作。 */
function WorkspaceEmptyState(props: WorkspaceStateBodyProps) {
  return <div className="pwa-workspace-state"><WorkspaceStateBody {...props} /></div>;
}

/**
 * 未配对：浏览器标签页中可以安装时是两步的首次使用流程，一屏只做一件事——先安装，再配对
 * （ADR-20261106「安装引导」）；已从主屏幕、程序坞或应用窗口打开时只有配对。
 */
export function UnpairedWorkspace({ onPair }: { onPair: () => void }) {
  const { t } = useI18n();
  const { offer, deferred, setDeferred, install } = usePwaInstall();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const pairRef = useRef<HTMLButtonElement>(null);
  const transitionRef = useRef<OnboardingStepTransitionHandle>(null);
  // 换步或安装完成后，被点按的按钮随旧的一步卸载：换步时焦点交给新标题，安装后交给「开始配对」。
  const focusAfterChangeRef = useRef<"heading" | "pair" | null>(null);
  useEffect(() => {
    const target = focusAfterChangeRef.current;
    focusAfterChangeRef.current = null;
    if (target === "heading") headingRef.current?.focus({ preventScroll: true });
    if (target === "pair") pairRef.current?.focus();
  }, [offer, deferred]);

  const pairButton = <Button ref={pairRef} type="button" onClick={onPair}>{t.workspace.startPairing}</Button>;
  const pairBody = {
    icon: <Link2 size={24} />,
    detail: <CopyCommand command={PAIR_COMMAND} />,
    children: t.workspace.unpairedBody,
  };
  if (!offer) return <WorkspaceEmptyState {...pairBody} title={t.workspace.unpairedTitle} action={pairButton} />;

  const changeStep = (nextDeferred: boolean) => {
    transitionRef.current?.capture();
    focusAfterChangeRef.current = "heading";
    setDeferred(nextDeferred);
  };
  const step = deferred ? 2 : 1;
  return <div className="pwa-workspace-state pwa-onboarding">
    <OnboardingProgress step={step} />
    <OnboardingStepTransition ref={transitionRef} step={step} offer={offer}>
      {deferred ? <WorkspaceStateBody {...pairBody}
        title={t.install.pairTitle}
        headingRef={headingRef}
        action={<div className="pwa-onboarding-actions">
          {pairButton}
          <Button type="button" variant="transparent" onClick={() => changeStep(false)}>{t.install.backToInstall}</Button>
        </div>}
      /> : <InstallStep
        offer={offer}
        headingRef={headingRef}
        onInstall={() => { focusAfterChangeRef.current = "pair"; void install(); }}
        onContinue={() => changeStep(true)}
      />}
    </OnboardingStepTransition>
  </div>;
}

const ONBOARDING_STEPS = 2;

/** 步骤进度：圆点加「第 N 步，共 2 步」，已到达的步骤圆点为 accent。 */
function OnboardingProgress({ step }: { step: number }) {
  const n = useI18n().t.install;
  return <div className="pwa-onboarding-progress">
    <span className="pwa-onboarding-dots" aria-hidden="true">
      {Array.from({ length: ONBOARDING_STEPS }, (_, index) => <span key={index} data-reached={index < step ? "" : undefined} />)}
    </span>
    {n.stepOf(step, ONBOARDING_STEPS)}
  </div>;
}

function InstallStep({ offer, headingRef, onInstall, onContinue }: { offer: InstallOffer; headingRef: Ref<HTMLHeadingElement>; onInstall: () => void; onContinue: () => void }) {
  const n = useI18n().t.install;
  const { title, lead } = useInstallCopy(offer);
  return <WorkspaceStateBody
    icon={<span className="pwa-onboarding-mark"><BrandMark size={24} /></span>}
    title={title}
    detail={<InstallSteps offer={offer} thenPair />}
    action={<div className="pwa-onboarding-actions">
      {offer === "prompt" ? <Button type="button" leftSection={<Download size={16} />} onClick={onInstall}>{n.install}</Button> : null}
      <Button type="button" variant="transparent" onClick={onContinue}>{n.useInBrowser}</Button>
    </div>}
    headingRef={headingRef}
  >{lead}</WorkspaceStateBody>;
}

export function NoPiWorkspace({ onViewHistory }: { onViewHistory?: () => void }) {
  const { t } = useI18n();
  return <WorkspaceEmptyState
    icon={<Radio size={24} />}
    title={t.workspace.noPiTitle}
    action={onViewHistory ? <Button variant="transparent" type="button" leftSection={<History size={16} />} onClick={onViewHistory}>{t.workspace.viewHistory}</Button> : undefined}
  >{t.workspace.noPiBody}</WorkspaceEmptyState>;
}

/**
 * 未打开会话时的连接问题（ADR-20261105）：此时没有输入框，说明放在主区空态。
 * Relay 断线 3 秒后说明正在重连，10 秒后说明自动重试并提供立即重试；无网络时只说明恢复后自动重连。
 */
export function ConnectionIssueWorkspace({ kind, stage, busy, onRetry, retryDisabled }: { kind: ConnectionIssueKind; stage: ConnectionHintStage; busy: boolean; onRetry: () => void; retryDisabled: boolean }) {
  const { t } = useI18n();
  if (kind === "network") return <WorkspaceEmptyState icon={<WifiOff size={24} />} title={t.connection.networkUnavailableTitle}>{t.connection.networkWaitingBody}</WorkspaceEmptyState>;
  const retry = stage === "retry";
  const body = retry ? (busy ? t.connection.autoRetrying : t.connection.unavailable) : t.connection.reconnectingHint;
  return <WorkspaceEmptyState
    icon={<CloudOff size={24} />}
    title={t.connection.relayUnreachableTitle}
    action={retry ? <Button variant="default" type="button" disabled={retryDisabled} onClick={onRetry}>{t.connection.retryNow}</Button> : undefined}
  ><span className="pwa-workspace-state-busy" role="status">{busy || !retry ? <LoaderCircle className="pwa-spin" size={16} aria-hidden="true" /> : null}{body}</span></WorkspaceEmptyState>;
}

export function ChooseComputerWorkspace() {
  const { t } = useI18n();
  return <WorkspaceEmptyState icon={<Computer size={24} />} title={t.workspace.chooseComputerTitle}>{t.workspace.chooseComputerBody}</WorkspaceEmptyState>;
}

/** 多个在线 Pi 且没有可沿用的选择时，直接在主区列出供选择；与导航同一排序：完成未查看、运行中、其余。 */
export function ChoosePiWorkspace({ endpoints, completedEndpointIds, onSelect }: { endpoints: readonly PwaEndpointRecord[]; completedEndpointIds?: ReadonlySet<string>; onSelect: (endpointId: string) => void }) {
  const { t } = useI18n();
  const ordered = sortOnlinePis(endpoints, completedEndpointIds);
  return <div className="pwa-workspace-state pwa-choose-pi">
    <h2>{t.workspace.choosePiTitle(endpoints.length)}</h2>
    <div className="pwa-choose-pi-list">
      {ordered.map((endpoint) => <OnlinePiRow key={endpoint.id} endpoint={endpoint} current={false} completed={completedEndpointIds?.has(endpoint.endpointId) ?? false} onSelect={() => onSelect(endpoint.endpointId)} trailing={<ChevronRight size={16} aria-hidden="true" />} className="pwa-card pwa-card-row" />)}
    </div>
  </div>;
}

/** 打开会话时按真实消息布局排 3 行骨架，完成后原位替换；可见时机由调用方的 useDelayedVisibility 决定。 */
export function WorkspaceSkeleton({ visible }: { visible: boolean }) {
  const { t } = useI18n();
  return <div className="pwa-message-list pwa-skeleton-list" aria-busy="true">
    <span className="pwa-sr-only" role="status">{t.workspace.loading}</span>
    {visible ? <div className="pwa-skeleton-rows" aria-hidden="true">
      <span className="pwa-skeleton pwa-skeleton-user" />
      <span className="pwa-skeleton pwa-skeleton-line" />
      <span className="pwa-skeleton pwa-skeleton-line pwa-skeleton-short" />
    </div> : null}
  </div>;
}
