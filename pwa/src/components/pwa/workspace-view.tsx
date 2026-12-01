import { useRef, type ReactNode } from "react";
import { ActionIcon, Button, NavLink } from "@mantine/core";
import { Bot, History, LoaderCircle, Settings } from "lucide-react";
import { WorkspaceDeviceControl, type WorkspaceDeviceControlVariant } from "@/components/pwa/workspace-device-control";
import { displayPi } from "@/components/pwa/session-title";
import type { PwaDeviceRecord, PwaEndpointRecord } from "@/lib/pwa/db";
import { historySessionTitle } from "@/lib/pwa/history-preview";
import type { TimelineSessionSummary } from "@/lib/pwa/timeline-store";
import type { DeviceActivity, PairingPresence } from "@/lib/pwa/pwa-view-model";
import { BrandMark } from "@/components/pwa/brand-mark";
import { PwaRuntimeNoticeSlot } from "@/components/pwa/pwa-app-shell";
import { useI18n } from "@/lib/i18n";
import { useDelayedVisibility } from "./use-delayed-visibility";
import { RunningIndicator } from "./running-indicator";
import { FLIP_KEY_ATTRIBUTE, useFlipLayout } from "./use-flip-layout";
import { getOnlinePiStatus, sortOnlinePis } from "./online-pi-state";
import "./device-console.css";

export { displayDevice } from "@/components/pwa/workspace-device-control";
export { displayPi } from "@/components/pwa/session-title";
export type { PairingPresence, PairingStatus } from "@/lib/pwa/pwa-view-model";
export type ConnectionViewState = "offline" | "connecting" | "online" | "retrying" | "no_network";

const navigationNavLinkClassNames = {
  body: "pwa-nav-link-body",
  label: "pwa-nav-link-label",
  description: "pwa-nav-link-description",
  section: "pwa-nav-link-section",
} as const;

/** 移动导航中选中、待导航退出后执行的切换目标。 */
export type NavigationSwitchTarget =
  | { kind: "device"; deviceId: string }
  | { kind: "endpoint"; endpointId: string }
  | { kind: "history"; historyId: string };

export type WorkspaceNavigationProps = {
  devices: PwaDeviceRecord[];
  endpoints: PwaEndpointRecord[];
  history: TimelineSessionSummary[];
  historyListStatus?: "idle" | "loading" | "success" | "error";
  onRetryHistory?: () => void;
  activeDeviceId: string | null;
  activeEndpointId: string | null;
  selectedHistoryId: string | null;
  snapshotReady: boolean;
  onOpenConsole?: () => void;
  consoleActive?: boolean;
  controlOnline?: boolean;
  pairingPresence?: Record<string, PairingPresence>;
  /** 电脑行状态：完成未查看优先于运行中，只服务电脑列表行。 */
  deviceActivity?: Readonly<Record<string, DeviceActivity>>;
  /** 后台完成提醒：非当前查看、由运行中变为空闲的在线 Pi。 */
  completedEndpointIds?: ReadonlySet<string>;
  onPair: () => void;
  onSettings: () => void;
  onSelectDevice: (deviceId: string) => void;
  onSelectEndpoint: (endpointId: string) => void;
  onSelectHistory: (history: TimelineSessionSummary) => void;
  /** 移动导航开始退出、随后将切换到该目标时调用，主区可随导航同步淡出旧内容。 */
  onSwitchIntent?: (target: NavigationSwitchTarget) => void;
  onRename: (device: PwaDeviceRecord) => void;
  onRemove: (device: PwaDeviceRecord) => void;
  idPrefix?: string;
};

type NavigationVariant = WorkspaceDeviceControlVariant;

type WorkspaceRunningPiSectionProps = Pick<WorkspaceNavigationProps, "endpoints" | "activeEndpointId" | "selectedHistoryId" | "snapshotReady" | "completedEndpointIds" | "onSelectEndpoint" | "controlOnline" | "onOpenConsole"> & {
  activeDevice: PwaDeviceRecord | null;
  headingId: string;
  variant?: NavigationVariant;
};

type WorkspaceHistorySectionProps = Pick<WorkspaceNavigationProps, "history" | "selectedHistoryId" | "onSelectHistory" | "historyListStatus" | "onRetryHistory"> & {
  activeDevice: PwaDeviceRecord | null;
  headingId: string;
  variant?: NavigationVariant;
};

type WorkspaceNavigationFooterProps = Pick<WorkspaceNavigationProps, "devices" | "activeDeviceId" | "pairingPresence" | "deviceActivity" | "onPair" | "onSelectDevice" | "onRename" | "onRemove" | "onSettings"> & {
  variant?: NavigationVariant;
  /** 桌面侧栏收起变化时重置所属 Portal；移动导航不传。 */
  collapsed?: boolean;
  /** 从设置页返回导航时，焦点落在设置入口上。 */
  autoFocusSettings?: boolean;
  className?: string;
  onOverlayChange?: (opened: boolean) => void;
};

type WorkspaceNavigationContentProps = WorkspaceNavigationProps & {
  collapsed?: boolean;
};

type DesktopSidebarProps = WorkspaceNavigationProps & {
  collapsed?: boolean;
};

export function getActiveDevice(devices: PwaDeviceRecord[], activeDeviceId: string | null): PwaDeviceRecord | null {
  return devices.find((device) => device.id === activeDeviceId) ?? null;
}

function sectionClassName(variant: NavigationVariant): string {
  return variant === "sheet" ? "pwa-nav-section pwa-session-sheet-section" : "pwa-nav-section";
}

function sectionHeadingClassName(variant: NavigationVariant): string {
  return variant === "sheet" ? "pwa-nav-section-heading pwa-sheet-section-head" : "pwa-nav-section-heading";
}

export function cwdName(cwd?: string | null): string | null {
  return cwd?.split(/[\\/]/).filter(Boolean).at(-1) ?? null;
}

/** 在线 Pi 行：会话名与目录在左，右侧固定状态槽按整行居中；缺少目录时不补替代文案。 */
export function OnlinePiRow({ endpoint, current, completed, onSelect, variant = "desktop", trailing, className }: { endpoint: PwaEndpointRecord; current: boolean; completed: boolean; onSelect: () => void; variant?: NavigationVariant; trailing?: ReactNode; className?: string }) {
  const { t } = useI18n();
  const directory = cwdName(endpoint.cwd);
  // 行状态与列表档位同源；提醒记录本身不清除，运行结束后完成点自动恢复。
  const status = getOnlinePiStatus(endpoint, current, completed);
  const statusMark = status === "running"
    ? <RunningIndicator size="compact" label={t.actions.running} />
    : status === "completed"
      ? <span className="pwa-notice-dot" role="img" aria-label={t.navigation.newReply} title={t.navigation.newReply} />
      : null;
  return <NavLink
    className={`pwa-nav-session${variant === "sheet" ? " pwa-sheet-room" : ""}${className ? ` ${className}` : ""}`}
    {...{ [FLIP_KEY_ATTRIBUTE]: endpoint.id }}
    classNames={navigationNavLinkClassNames}
    component="button"
    type="button"
    label={<span className="pwa-pi-title">{displayPi(endpoint)}</span>}
    title={displayPi(endpoint)}
    description={directory ? <span className="pwa-pi-directory">{directory}</span> : null}
    rightSection={<span className="pwa-pi-row-end"><span className="pwa-pi-status-slot">{statusMark}</span>{trailing}</span>}
    active={current}
    aria-current={current ? "true" : undefined}
    noWrap
    onClick={() => { if (!current) onSelect(); }}
  />;
}

function SkeletonRows() {
  return <div className="pwa-nav-skeleton" aria-hidden="true"><span className="pwa-skeleton" /><span className="pwa-skeleton" /></div>;
}

export function WorkspaceRunningPiSection({ activeDevice, endpoints, activeEndpointId, selectedHistoryId, snapshotReady, completedEndpointIds, onSelectEndpoint, controlOnline, onOpenConsole, headingId, variant = "desktop" }: WorkspaceRunningPiSectionProps) {
  const { t } = useI18n();
  const sectionRef = useRef<HTMLElement>(null);
  // Pi 上线或离线时其余行平滑补位。
  const flip = useFlipLayout(sectionRef);
  if (!activeDevice) return null;
  // 阅读本地历史不算查看在线 Pi；当前项抑制完成档，排序与行状态使用同一个判断。
  const currentEndpointId = selectedHistoryId === null ? activeEndpointId : null;
  const activePis = sortOnlinePis(
    endpoints.filter((endpoint) => endpoint.deviceId === activeDevice.deviceId && endpoint.online !== false),
    completedEndpointIds,
    currentEndpointId,
  );
  return <section ref={sectionRef} className={sectionClassName(variant)} aria-labelledby={headingId} aria-busy={!snapshotReady || undefined}>
    {flip}
    <div className={sectionHeadingClassName(variant)} id={headingId}><Bot size={16} /><span>{t.navigation.onlinePi}</span>{snapshotReady ? <small className="pwa-tabular">{activePis.length}</small> : null}</div>
    {!snapshotReady ? <><span className="pwa-sr-only">{t.navigation.checkingPi}</span><SkeletonRows /></> : activePis.length === 0 ? <p className="pwa-nav-empty">{controlOnline ? t.console.noRunningPi : t.navigation.noPiOnline}{controlOnline && onOpenConsole ? <Button variant="transparent" onClick={onOpenConsole}>{t.console.openConsole}</Button> : null}</p> : activePis.map((endpoint) => <OnlinePiRow
      key={endpoint.id}
      endpoint={endpoint}
      current={currentEndpointId !== null && endpoint.endpointId === currentEndpointId}
      completed={completedEndpointIds?.has(endpoint.endpointId) ?? false}
      onSelect={() => onSelectEndpoint(endpoint.endpointId)}
      variant={variant}
    />)}
  </section>;
}

export function WorkspaceHistorySection({ activeDevice, history, selectedHistoryId, onSelectHistory, historyListStatus = "success", onRetryHistory, headingId, variant = "desktop" }: WorkspaceHistorySectionProps) {
  const { t, format } = useI18n();
  const loadingVisible = useDelayedVisibility(historyListStatus === "loading" && history.length === 0);
  if (!activeDevice) return null;
  return <section className={sectionClassName(variant)} aria-labelledby={headingId} aria-busy={historyListStatus === "loading" || undefined}>
    <div className={sectionHeadingClassName(variant)} id={headingId}><History size={16} /><span className="pwa-nav-heading-copy"><strong>{t.navigation.localHistory}</strong></span>{history.length > 0 || historyListStatus === "success" ? <small className="pwa-tabular">{history.length}</small> : null}</div>
    {loadingVisible && history.length === 0 ? <p className="pwa-nav-empty pwa-nav-empty-status" role="status"><LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />{t.operationFeedback.historyLoading}</p> : null}
    {historyListStatus === "error" && !loadingVisible ? <div className="pwa-nav-empty" role="status">{t.operationFeedback.historyError}<Button variant="transparent" type="button" onClick={onRetryHistory}>{t.common.retry}</Button></div> : null}
    {history.length === 0 ? historyListStatus === "success" && !loadingVisible ? <p className="pwa-nav-empty">{t.navigation.historyEmpty}</p> : null : history.map((entry) => {
      const current = entry.id === selectedHistoryId;
      const title = historySessionTitle(entry);
      return <NavLink
        className={`pwa-history-row${variant === "sheet" ? " pwa-sheet-history" : ""}`}
        classNames={navigationNavLinkClassNames}
        component="button"
        type="button"
        key={entry.id}
        label={title}
        title={title}
        description={<time className="pwa-tabular" dateTime={new Date(entry.updatedAt).toISOString()}>{format.historyTime(entry.updatedAt)}</time>}
        active={current}
        aria-current={current ? "true" : undefined}
        noWrap
        onClick={() => { if (!current) onSelectHistory(entry); }}
      />;
    })}
  </section>;
}

/** 桌面与移动导航共用底部入口：当前电脑选择器与设置操作同行固定；其上方是浏览器能力提示的展示位置。 */
export function WorkspaceNavigationFooter({ devices, activeDeviceId, pairingPresence, deviceActivity, onPair, onSelectDevice, onRename, onRemove, onSettings, variant = "desktop", collapsed, autoFocusSettings = false, className = "pwa-sidebar-foot", onOverlayChange }: WorkspaceNavigationFooterProps) {
  const { t } = useI18n();
  return <>
    <PwaRuntimeNoticeSlot className="pwa-navigation-notice-slot" />
    <div className={className}>
    <WorkspaceDeviceControl key={variant === "desktop" ? `pwa-device-picker-${collapsed}` : undefined} devices={devices} activeDeviceId={activeDeviceId} pairingPresence={pairingPresence} deviceActivity={deviceActivity} onPair={onPair} onSelectDevice={onSelectDevice} onRename={onRename} onRemove={onRemove} variant={variant} onOverlayChange={onOverlayChange} />
    <ActionIcon className="pwa-nav-settings" type="button" data-autofocus={autoFocusSettings || undefined} onClick={onSettings} aria-label={t.navigation.openSettings} title={t.navigation.settings}><Settings size={20} /></ActionIcon>
    </div>
  </>;
}

export function WorkspaceConsoleEntry({ onOpenConsole, consoleActive, controlOnline }: Pick<WorkspaceNavigationProps, "onOpenConsole" | "consoleActive" | "controlOnline">) {
  const { t } = useI18n();
  if (!onOpenConsole) return null;
  return <div className="pwa-console-entry"><Button variant="transparent" type="button" data-active={consoleActive || undefined} aria-current={consoleActive ? "page" : undefined} onClick={onOpenConsole}><span className="pwa-console-entry-copy"><span className="pwa-console-entry-label">{t.console.entry}</span><span className="pwa-console-entry-status" data-online={controlOnline ? "true" : "false"}>{controlOnline ? t.console.controlOnline : t.console.controlOffline}</span></span></Button></div>;
}

export function WorkspaceNavigationContent({ onOpenConsole, consoleActive, controlOnline, devices, endpoints, history, historyListStatus, onRetryHistory, activeDeviceId, activeEndpointId, selectedHistoryId, snapshotReady, pairingPresence = {}, deviceActivity, completedEndpointIds, onPair, onSettings, onSelectDevice, onSelectEndpoint, onSelectHistory, onRename, onRemove, idPrefix = "pwa-navigation", collapsed = false }: WorkspaceNavigationContentProps) {
  const activeDevice = getActiveDevice(devices, activeDeviceId);
  const runningHeading = `${idPrefix}-running-heading`;
  const historyHeading = `${idPrefix}-history-heading`;
  return <div className="pwa-navigation-content">
    <div className="pwa-sidebar-brand"><BrandMark className="pwa-brand-mark" size={20} /><span>Pi Deck</span></div>
    <div className="pwa-navigation-scroll">
      {activeDevice ? <>
        <WorkspaceConsoleEntry onOpenConsole={onOpenConsole} consoleActive={consoleActive} controlOnline={controlOnline} />
        <WorkspaceRunningPiSection controlOnline={controlOnline} onOpenConsole={onOpenConsole} activeDevice={activeDevice} endpoints={endpoints} activeEndpointId={activeEndpointId} selectedHistoryId={selectedHistoryId} snapshotReady={snapshotReady} completedEndpointIds={completedEndpointIds} onSelectEndpoint={onSelectEndpoint} headingId={runningHeading} />
        <WorkspaceHistorySection activeDevice={activeDevice} history={history} historyListStatus={historyListStatus} onRetryHistory={onRetryHistory} selectedHistoryId={selectedHistoryId} onSelectHistory={onSelectHistory} headingId={historyHeading} />
      </> : null}
    </div>
    <WorkspaceNavigationFooter devices={devices} activeDeviceId={activeDeviceId} pairingPresence={pairingPresence} deviceActivity={deviceActivity} onPair={onPair} onSelectDevice={onSelectDevice} onRename={onRename} onRemove={onRemove} onSettings={onSettings} collapsed={collapsed} />
  </div>;
}

export function DesktopSidebar({ collapsed = false, ...props }: DesktopSidebarProps) {
  const { t } = useI18n();
  return <aside className="pwa-sidebar" aria-label={t.navigation.workspaceNavigation}><WorkspaceNavigationContent {...props} idPrefix="pwa-desktop" collapsed={collapsed} /></aside>;
}
