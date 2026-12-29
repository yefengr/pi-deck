import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { ActionIcon } from "@mantine/core";
import { useLocalStorage, useMediaQuery } from "@mantine/hooks";
import { Plus } from "lucide-react";
import { type WorkspaceNavigationProps } from "@/components/pwa/workspace-view";
import { PwaDesktopNavigation } from "@/components/pwa/pwa-desktop-chrome";
import { PwaMobileNavigation } from "@/components/pwa/pwa-mobile-chrome";
import { WorkspaceTitleBar, type WorkspaceTitleBarProps } from "@/components/pwa/workspace-title-bar";
import { usePageTransition } from "@/components/pwa/use-page-transition";
import { useSidebarWidth } from "./use-sidebar-width";
import { useReaderWidth } from "./use-reader-width";
import { ReaderLayoutContext, type ReaderPresence } from "./reader-layout";
import { FileReferenceWaitContext } from "./file-reference-wait";
import { useMainNoticesSpace } from "./use-main-notices-space";
import { SIDEBAR_MIN_WIDTH, SIDEBAR_OUTER_GAP } from "@/lib/ui/sidebar-width";
import { READER_MIN_WIDTH, SPLIT_CHAT_MIN_WIDTH } from "@/lib/ui/reader-width";
import { useWorkspaceDrag } from "@/components/pwa/use-workspace-drag";
import { useNavigationDrag } from "@/components/pwa/use-navigation-drag";
import { useSwipe } from "@/components/pwa/use-swipe";
import type { SettingsOrigin, SettingsRoute } from "@/lib/pwa/settings-route";
import { notifyTimelineOverlayExit } from "@/lib/pwa/timeline-viewport-observers";
import { useI18n } from "@/lib/i18n";
import { KeyboardShortcutsDialog } from "./keyboard-shortcuts-dialog";
import { SidebarToggle } from "./sidebar-toggle";
import { hasKeyboardOverlay, isKeyboardInput, workspaceShortcut } from "@/lib/pwa/keyboard-shortcuts";
import { useSessionStatusCardPreference } from "@/lib/pwa/session-status-card-preference";
import { SessionStatusCard, hasStatusContent, sessionContextGauge, statusQuotaInput, useStatusDisclosure, type SessionStatusProps, type StatusCardMotion } from "./session-status";
import { useProviderQuota, type ProviderQuotaView } from "./provider-quota";
import { SessionStatusDrawer } from "./session-status-drawer";
import { useSessionStatusSpace } from "./use-session-status-space";
import { swipeBlocked, SWIPE_EDGE_EXCLUSION_PX } from "./swipe-guards";
import { CHAT_STATUS_DRAWER_QUERY, DESKTOP_LAYOUT_QUERY, MOBILE_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";

function focusable(element: HTMLElement | null): element is HTMLElement {
  return Boolean(element?.isConnected && !element.matches(":disabled") && !element.closest('[aria-hidden="true"], [inert]') && element.getClientRects().length > 0);
}

type PwaWorkspaceLayoutProps = {
  navigation: WorkspaceNavigationProps;
  titleBar: Omit<WorkspaceTitleBarProps, "onOpenNavigation" | "navigationExpanded">;
  sessionStatus?: SessionStatusProps;
  /** 仅无已配对电脑的引导空态隐藏卡片，不能用是否已有状态数据推断。 */
  unpaired?: boolean;
  statusMotion?: StatusCardMotion;
  /** 当前连接状态，只反映到主区的 data-connection 上；界面不再在标题区显示连接状态（ADR-20261105）。 */
  connectionState?: string;
  children: ReactNode;
  toast: ReactNode;
  operationNotifications?: ReactNode;
  settingsRoute: SettingsRoute;
  notificationEntry?: number;
  onOpenSettings: (origin: SettingsOrigin) => void;
  onSettingsBack: () => void;
  /** 设置页内容；返回按钮文案由来源决定，故以函数接收。 */
  renderSettings: (props: { backLabel: string; titleRef: RefObject<HTMLHeadingElement | null>; onShowShortcuts: (origin?: HTMLElement) => void }) => ReactNode;
  overlays: ReactNode;
  closeBackgroundOverlay: (close: () => void) => void;
};

export function PwaWorkspaceLayout({
  navigation,
  titleBar,
  connectionState,
  sessionStatus,
  unpaired = false,
  statusMotion,
  children,
  toast,
  operationNotifications,
  settingsRoute,
  notificationEntry = 0,
  onOpenSettings,
  onSettingsBack,
  renderSettings,
  overlays,
  closeBackgroundOverlay,
}: PwaWorkspaceLayoutProps) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const noticesRef = useRef<HTMLDivElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const [settingsElement, setSettingsElement] = useState<HTMLDivElement | null>(null);
  const setSettingsRef = useCallback((element: HTMLDivElement | null) => {
    settingsRef.current = element;
    setSettingsElement(element);
  }, []);
  const scrimRef = useRef<HTMLDivElement | null>(null);
  const settingsTitleRef = useRef<HTMLHeadingElement | null>(null);
  // 设置页在进入与返回转场期间保持挂载；返回转场结束后卸载。
  const [settingsMounted, setSettingsMounted] = useState(settingsRoute.open);
  const [transitioning, setTransitioning] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcutsRouteChange, setShortcutsRouteChange] = useState(settingsRoute.change);
  const [seenChange, setSeenChange] = useState(settingsRoute.change);
  const [sheetInstant, setSheetInstant] = useState(false);
  const [sheetRestore, setSheetRestore] = useState<{ scrollTop: number } | null>(null);

  const chatMode = Boolean(navigation.chat);
  const [sidebarCollapsed, setSidebarCollapsed] = useLocalStorage<boolean>({ key: "pi-air-sidebar-collapsed", defaultValue: false });
  const canResize = !settingsRoute.open && !transitioning;
  const sidebarWidth = useSidebarWidth(rootRef, !sidebarCollapsed && canResize, chatMode);
  const [readerActive, setReaderActive] = useState<ReaderPresence>(false);
  const [referenceWaiting, setReferenceWaiting] = useState(false);
  const [readerTarget, setReaderTarget] = useState<HTMLDivElement | null>(null);
  const leftWidth = sidebarCollapsed ? 0 : sidebarWidth.width + (chatMode ? 0 : SIDEBAR_OUTER_GAP);
  const readerWidth = useReaderWidth(sidebarWidth.space, leftWidth, readerActive === true, canResize);
  const readerSplit = readerActive === true && readerWidth.split;
  const readerLayout = useMemo(() => ({ target: readerTarget, split: readerWidth.split, setActive: setReaderActive }), [readerTarget, readerWidth.split]);
  const sidebarToggleRef = useRef<HTMLButtonElement | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const sheetOpenRef = useRef(sheetOpen);
  useLayoutEffect(() => { sheetOpenRef.current = sheetOpen; }, [sheetOpen]);
  const [sheetMounted, setSheetMounted] = useState(false);
  const sheetMountedRef = useRef(sheetMounted);
  useLayoutEffect(() => { sheetMountedRef.current = sheetMounted; }, [sheetMounted]);
  const [sheetFocusOrigin, setSheetFocusOrigin] = useState<HTMLElement | null>(null);
  const [mainElement, setMainElement] = useState<HTMLElement | null>(null);
  const [showSessionStatusCard] = useSessionStatusCardPreference();
  const mobileLayout = useMediaQuery(MOBILE_LAYOUT_QUERY);
  const statusDrawerQuery = chatMode ? CHAT_STATUS_DRAWER_QUERY : MOBILE_LAYOUT_QUERY;
  const useStatusDrawer = useMediaQuery(statusDrawerQuery);
  // 分屏时让出预留；与用户开关或窗口变窄一样，只改变状态的展示位置。
  const allowWideStatusDrawer = chatMode && (!showSessionStatusCard || readerSplit);
  const statusDisclosure = useStatusDisclosure();
  const showDesktopStatus = !unpaired && showSessionStatusCard && (!chatMode || !useStatusDrawer);
  const desktopStatus = showDesktopStatus ? sessionStatus : undefined;
  const reserveEmptyStatus = showDesktopStatus && chatMode && !desktopStatus;
  const [cardVisible, setCardVisible] = useState(false);
  const statusOwner = sessionStatus?.quotaOwner ?? sessionStatus?.identity;
  const statusAllowed = useRef(false);
  const canPresentStatus = useCallback(() => statusAllowed.current && (allowWideStatusDrawer || window.matchMedia(statusDrawerQuery).matches), [allowWideStatusDrawer, statusDrawerQuery]);
  const statusGauge = sessionContextGauge(sessionStatus);
  const [statusOpen, setStatusOpen] = useState(false);
  const [statusMounted, setStatusMounted] = useState(false);
  const statusBlockedRef = useRef(false);
  const statusPresentFrameRef = useRef<number | null>(null);
  const pendingSettingsRef = useRef<SettingsOrigin | null>(null);
  const releaseStatus = useCallback(() => {
    setStatusMounted(false);
    const origin = pendingSettingsRef.current;
    pendingSettingsRef.current = null;
    if (origin) onOpenSettings(origin);
  }, [onOpenSettings]);
  const cancelPendingStatus = useCallback(() => {
    if (statusPresentFrameRef.current === null) return false;
    cancelAnimationFrame(statusPresentFrameRef.current);
    statusPresentFrameRef.current = null;
    // 收起态尚未经历打开，Mantine 不会发出退出通知，必须在这里释放实例和待交接动作。
    releaseStatus();
    return true;
  }, [releaseStatus]);
  const closeStatus = useCallback(() => {
    if (!cancelPendingStatus()) setStatusOpen(false);
  }, [cancelPendingStatus]);
  const requestSettings = useCallback((origin: SettingsOrigin) => {
    if (referenceWaiting) return;
    if (!statusMounted) { onOpenSettings(origin); return; }
    closeBackgroundOverlay(() => {
      pendingSettingsRef.current = origin;
      closeStatus();
    });
  }, [referenceWaiting, statusMounted, onOpenSettings, closeBackgroundOverlay, closeStatus]);
  useSessionStatusSpace(mainElement, !chatMode && !readerSplit && Boolean(desktopStatus));
  const openStatus = useCallback(() => {
    if (!canPresentStatus()) return;
    if (statusPresentFrameRef.current !== null) {
      cancelAnimationFrame(statusPresentFrameRef.current);
      statusPresentFrameRef.current = null;
    }
    setStatusMounted(true);
    setStatusOpen(true);
  }, [canPresentStatus]);
  const statusDrag = useNavigationDrag({ rootRef, mainElement, sheetOpen: statusOpen, setSheetOpen: setStatusOpen, openNavigation: openStatus, selector: ".pwa-session-status-drawer", triggerSelector: ".pwa-session-status-trigger", side: "right" });
  const quotaVisible = !settingsRoute.open && ((cardVisible && Boolean(desktopStatus) && !readerSplit) || (statusOpen && statusDrag.gesture === null));
  const quota = useProviderQuota(statusQuotaInput(sessionStatus), quotaVisible);
  const readable = hasStatusContent(sessionStatus, quota);
  const inDrawer = allowWideStatusDrawer || useStatusDrawer;
  const showStatusEntry = readable && inDrawer;
  useLayoutEffect(() => { statusAllowed.current = showStatusEntry && !settingsRoute.open && !transitioning && !referenceWaiting; }, [showStatusEntry, settingsRoute.open, transitioning, referenceWaiting]);

  // 慢读仅延续同一目标已打开的展示，不据此重新订阅或开放入口。
  const [lastOpen, setLastOpen] = useState<{ owner: string; status: SessionStatusProps; rows: ProviderQuotaView["rows"] }>();
  const retaining = statusOpen && lastOpen && lastOpen.owner === statusOwner && !readable
    && sessionStatus?.view.kind === "loading" && !sessionStatus.preview && !sessionStatus.saved;
  const drawerStatus = retaining ? lastOpen.status : sessionStatus;
  const drawerQuota = retaining ? { ...quota, active: false, rows: lastOpen.rows } : quota;
  if (statusOpen && statusOwner && sessionStatus && readable && (lastOpen?.status !== sessionStatus || lastOpen.rows !== quota.rows)) {
    setLastOpen({ owner: statusOwner, status: sessionStatus, rows: quota.rows });
  } else if (lastOpen && !retaining && (!statusOpen || !readable || lastOpen.owner !== statusOwner)) setLastOpen(undefined);
  if (statusOpen && (settingsRoute.open || !inDrawer || (!readable && !retaining))) setStatusOpen(false);

  const presentStatus = useCallback(() => {
    if (!showStatusEntry || !canPresentStatus() || settingsRoute.open || transitioning || sheetOpen || statusMounted || statusPresentFrameRef.current !== null || (mainElement && swipeBlocked(mainElement))) return;
    flushSync(() => setStatusMounted(true));
    statusPresentFrameRef.current = requestAnimationFrame(() => {
      if (!canPresentStatus()) {
        cancelPendingStatus();
        return;
      }
      statusPresentFrameRef.current = null;
      setStatusOpen(true);
    });
  }, [showStatusEntry, settingsRoute.open, transitioning, sheetOpen, statusMounted, mainElement, cancelPendingStatus, canPresentStatus]);
  useEffect(() => () => {
    if (statusPresentFrameRef.current !== null) cancelAnimationFrame(statusPresentFrameRef.current);
  }, []);
  useEffect(() => {
    if (!mainElement) return;
    const down = (event: PointerEvent) => { statusBlockedRef.current = !window.matchMedia("(display-mode: standalone)").matches && event.clientX > window.innerWidth - SWIPE_EDGE_EXCLUSION_PX; };
    mainElement.addEventListener("pointerdown", down, true);
    return () => mainElement.removeEventListener("pointerdown", down, true);
  }, [mainElement]);
  useSwipe(mainElement, { direction: "left", enabled: showStatusEntry && !referenceWaiting && !settingsRoute.open && !transitioning && (!statusOpen || statusDrag.gesture === "dragging"), onSwipe: () => { if (!statusBlockedRef.current) presentStatus(); }, canSwipe: () => !statusBlockedRef.current && (!sheetOpen || Boolean(rootRef.current?.querySelector('.pwa-session-sheet[data-swipe-drag]'))) && statusDrag.canSwipe(), drag: statusDrag.drag });
  useLayoutEffect(() => {
    if (settingsRoute.open || !showStatusEntry || transitioning || sheetOpen) cancelPendingStatus();
  }, [settingsRoute.open, showStatusEntry, transitioning, sheetOpen, cancelPendingStatus]);
  const openNavigation = useCallback((origin: HTMLElement | null) => {
    if (statusMounted || referenceWaiting) return;
    setSheetFocusOrigin(origin);
    setSheetMounted(true);
    setSheetOpen(true);
  }, [statusMounted, referenceWaiting]);
  const presentFrameRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (presentFrameRef.current !== null) cancelAnimationFrame(presentFrameRef.current);
  }, []);
  /**
   * 点击图标或触发式滑动打开导航。Drawer 随 opened=true 一起挂载时 Mantine 视为初始已进入、不播放进入动画，
   * 因此未挂载时先同步挂载收起态，下一帧再打开；跟手拖动需要同步打开，仍直接调用 openNavigation。
   */
  const presentNavigation = useCallback((origin: HTMLElement | null) => {
    if (statusMounted || referenceWaiting || presentFrameRef.current !== null) return;
    if (sheetMountedRef.current) {
      openNavigation(origin);
      return;
    }
    flushSync(() => {
      setSheetFocusOrigin(origin);
      setSheetMounted(true);
    });
    presentFrameRef.current = requestAnimationFrame(() => {
      presentFrameRef.current = null;
      // 等待的一帧内已切到桌面布局则放弃；收起态实例保留，下次打开直接过渡。
      if (window.matchMedia(MOBILE_LAYOUT_QUERY).matches) setSheetOpen(true);
    });
  }, [openNavigation, statusMounted, referenceWaiting]);
  const navigationDrag = useNavigationDrag({ rootRef, mainElement, sheetOpen, setSheetOpen, openNavigation });
  const releaseNavigationDrag = navigationDrag.onExitTransitionEnd;
  const onNavigationExitTransitionEnd = useCallback(() => {
    // 旧退出通知不得释放新一轮手势或卸载快速重开的导航。
    if (sheetOpenRef.current) return;
    releaseNavigationDrag();
    // 完整退出后释放实例，让下一轮跟手打开同步挂载全新的 Drawer；点击打开由 presentNavigation 先挂载再打开。
    setSheetMounted(false);
    notifyTimelineOverlayExit(rootRef.current);
  }, [releaseNavigationDrag]);
  useSwipe(mainElement, {
    direction: "right",
    // 只豁免本次拖动自己设置的 sheetOpen；设置页、转场等其余门禁照常生效。
    enabled: !referenceWaiting && (!statusMounted || statusDrag.gesture === "dragging") && !settingsRoute.open && !transitioning && (!sheetOpen || navigationDrag.gesture === "dragging"),
    onSwipe: () => presentNavigation(mainElement?.querySelector<HTMLElement>(".pwa-session-trigger") ?? null),
    canSwipe: navigationDrag.canSwipe,
    drag: navigationDrag.drag,
  });
  const [seenNotification, setSeenNotification] = useState(notificationEntry);
  if (seenNotification !== notificationEntry) {
    setSeenNotification(notificationEntry);
    setSheetOpen(false);
    setSheetRestore(null);
    setStatusOpen(false);
    setShortcutsOpen(false);
  }
  if (seenChange !== settingsRoute.change) {
    setSeenChange(settingsRoute.change);
    // 帮助只属于打开它的页面；路由交接同时释放焦点陷阱。
    setShortcutsOpen(false);
    if (settingsRoute.open) {
      setSettingsMounted(true);
      // 重新进入即结束前次恢复请求；连续反向即使值相同，也必须形成新的恢复边界。
      setSheetRestore(null);
    }
    setTransitioning(settingsRoute.animate);
    const origin = settingsRoute.origin;
    if (!settingsRoute.open && origin?.kind === "navigation" && typeof window !== "undefined" && window.matchMedia(MOBILE_LAYOUT_QUERY).matches) {
      // 返回导航：以展开态直接呈现（不播放打开动画），恢复滚动位置，焦点落在设置入口。
      setSheetInstant(true);
      setSheetRestore({ scrollTop: origin.scrollTop });
      setSheetMounted(true);
      setSheetOpen(true);
    }
  }
  useEffect(() => {
    const viewport = window.matchMedia(MOBILE_LAYOUT_QUERY);
    const closeOnDesktop = (event: MediaQueryListEvent) => {
      if (!event.matches) setSheetOpen(false);
    };
    viewport.addEventListener("change", closeOnDesktop);
    return () => viewport.removeEventListener("change", closeOnDesktop);
  }, []);
  const onSettled = useCallback((change: number) => {
    if (change !== settingsRoute.change) return;
    setTransitioning(false);
    if (settingsRoute.open) {
      // 从导航进入：导航叠层被设置层覆盖后直接关闭，不单独播放关闭动画；状态已记入设置页记录。
      setSheetOpen(false);
      setSheetMounted(false);
    } else {
      setSettingsMounted(false);
      setSheetInstant(false);
      setSheetRestore(null);
      notifyTimelineOverlayExit(rootRef.current);
    }
  }, [settingsRoute.change, settingsRoute.open]);
  const pageTransition = usePageTransition({ open: settingsRoute.open, change: settingsRoute.change, animate: settingsRoute.animate, rootRef, workspaceRef, settingsRef, scrimRef, onSettled });
  const beginNavigationPreview = useCallback((scrollTop: number) => {
    // 与返回导航的路由分支一致：展开态直接呈现并恢复滚动位置，但工作区仍 inert，导航只是返回预览。
    setSheetInstant(true);
    setSheetRestore({ scrollTop });
    setSheetMounted(true);
    setSheetOpen(true);
  }, []);
  const endNavigationPreview = useCallback(() => {
    setSheetOpen(false);
    setSheetMounted(false);
    setSheetInstant(false);
    setSheetRestore(null);
  }, []);
  const workspaceDrag = useWorkspaceDrag({ settingsRoute, transitioning, rootRef, settingsRef, scrimRef, pageTransition, onSettingsBack, beginNavigationPreview, endNavigationPreview });
  useSwipe(settingsElement, {
    direction: "right",
    enabled: settingsRoute.open && (!transitioning || workspaceDrag.dragging),
    onSwipe: onSettingsBack,
    canSwipe: workspaceDrag.canSwipe,
    // 二级页右滑只返回设置，不能露出底下的工作区或移动导航。
    drag: settingsRoute.worktrees ? undefined : workspaceDrag.drag,
  });

  useMainNoticesSpace(rootRef, noticesRef);
  const worktreesShown = useRef(false);
  const settingsScroll = useRef(0);
  useLayoutEffect(() => {
    const view = settingsRef.current;
    const worktrees = Boolean(settingsRoute.worktrees);
    if (!view || !settingsRoute.open || worktreesShown.current === worktrees) return;
    worktreesShown.current = worktrees;
    view.scrollTop = worktrees ? 0 : settingsScroll.current;
    view.querySelector<HTMLElement>(worktrees ? "#pwa-settings-title" : '[data-testid="settings-worktrees"]')?.focus({ preventScroll: true });
  }, [settingsRoute.open, settingsRoute.worktrees]);

  useLayoutEffect(() => {
    if (settingsRoute.change === 0) return;
    if (!settingsRoute.open) return;
    settingsTitleRef.current?.focus({ preventScroll: true });
  }, [settingsRoute.change, settingsRoute.open]);

  // 设置层与所属叠层（如快捷键帮助）完全卸载后再恢复焦点，避免弹窗清理覆盖入口焦点。
  // 退出动画期间工作区已解除 inert，用户可能已将焦点移到其他控件；只在焦点丢失或仍停留在已卸载叠层时才补救。
  // 返回导航时焦点由导航内设置入口的 data-autofocus 接管。
  useLayoutEffect(() => {
    if (settingsRoute.change === 0 || settingsRoute.open || settingsMounted) return;
    if (settingsRoute.origin?.kind === "navigation" && window.matchMedia(MOBILE_LAYOUT_QUERY).matches) return;
    const active = document.activeElement;
    const lost = !active || active === document.body || !active.isConnected
      || Boolean(active.closest?.(".pwa-settings-view, .pwa-keyboard-dialog"));
    if (!lost) return;
    const target = [".pwa-desktop-navigation .pwa-nav-settings", ".pwa-session-trigger"]
      .map((selector) => document.querySelector<HTMLElement>(selector))
      .find(focusable);
    target?.focus({ preventScroll: true });
  }, [settingsMounted, settingsRoute.change, settingsRoute.open, settingsRoute.origin]);

  useEffect(() => {
    if (!settingsRoute.open) return;
    const previous = document.title;
    document.title = settingsRoute.worktrees ? t.workspace.manageWorktrees : t.settings.pageTitle;
    return () => { document.title = previous; };
  }, [settingsRoute.open, settingsRoute.worktrees, t.settings.pageTitle, t.workspace.manageWorktrees]);

  const navigationActive = !settingsRoute.open && !transitioning && !workspaceDrag.dragging;
  const desktopNavigation: WorkspaceNavigationProps = { ...navigation, navigationActive: navigationActive && !mobileLayout && !sidebarCollapsed, onSettings: () => requestSettings({ kind: "workspace" }) };
  const mobileNavigation: WorkspaceNavigationProps = {
    ...navigation, navigationActive: navigationActive && !!mobileLayout,
    onSettings: () => requestSettings({ kind: "navigation", scrollTop: document.querySelector<HTMLElement>(".pwa-session-sheet .pwa-navigation-scroll")?.scrollTop ?? 0 }),
    onRename: (device) => {
      navigation.onRename(device);
      setSheetOpen(false);
    },
  };
  const toggleSidebar = useCallback(() => {
    if (!sidebarCollapsed) {
      const activeElement = document.activeElement;
      const navigationOwnsFocus = activeElement instanceof HTMLElement && (
        document.getElementById("pwa-desktop-navigation")?.contains(activeElement)
        || Boolean(activeElement.closest(".pwa-device-panel, .pwa-peer-menu-panel:not(.pwa-chat-target-panel)"))
      );
      if (navigationOwnsFocus) sidebarToggleRef.current?.focus({ preventScroll: true });
    }
    setSidebarCollapsed((value) => !value);
  }, [sidebarCollapsed, setSidebarCollapsed]);
  const showShortcuts = useCallback((origin?: HTMLElement) => {
    // 指针点击不一定聚焦按钮，先建立实际来源，再由 Mantine 记录与还焦。
    if (origin && focusable(origin)) origin.focus({ preventScroll: true });
    // 快捷键入口沿用当前有效焦点；从页面根发出时仍建立后备来源。
    const activeElement = document.activeElement;
    if (activeElement === document.body || activeElement === document.documentElement
      || !focusable(activeElement instanceof HTMLElement ? activeElement : null)) {
      const fallback = settingsRoute.open ? settingsTitleRef.current : sidebarToggleRef.current;
      fallback?.focus({ preventScroll: true });
    }
    setShortcutsRouteChange(settingsRoute.change);
    setShortcutsOpen(true);
  }, [settingsRoute.change, settingsRoute.open]);

  // 转场收尾、拖动交接等提交不会等 passive effect：data-view-transition 撤下与该订阅必须同一次提交生效，
  // 否则旧 handler 仍按转场中（或旧路由）门禁丢弃按键，把一次快捷键整个吞掉。
  useLayoutEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      const root = rootRef.current;
      // 统一叠层门禁也包含非菜单语义的 Composer 内嵌面板。
      if (!root || referenceWaiting || transitioning || workspaceDrag.dragging || !window.matchMedia(DESKTOP_LAYOUT_QUERY).matches
        || isKeyboardInput(event.target) || hasKeyboardOverlay(root)) return;
      if (event.target instanceof Element && event.target !== document.body && !root.contains(event.target)) return;
      const action = workspaceShortcut(event);
      if (!action || (settingsRoute.open && action !== "showHelp")) return;
      event.preventDefault();
      if (action === "toggleSidebar") toggleSidebar();
      else if (action === "openSettings") requestSettings({ kind: "workspace" });
      else showShortcuts();
    };
    document.addEventListener("keydown", handleShortcut);
    return () => document.removeEventListener("keydown", handleShortcut);
  }, [referenceWaiting, requestSettings, settingsRoute.open, showShortcuts, toggleSidebar, transitioning, workspaceDrag.dragging]);

  const referenceWaitBlocked = settingsRoute.open || transitioning || sheetMounted || statusMounted || shortcutsOpen;
  const referenceWait = useMemo(() => ({ blocked: referenceWaitBlocked, setWaiting: setReferenceWaiting }), [referenceWaitBlocked]);
  const backLabel = settingsRoute.origin?.kind === "navigation" ? t.settings.backToNavigation : t.settings.backToWorkspace;
  const settingsView = settingsRoute.open ? "settings" : "workspace";

  return <div ref={rootRef} className="pwa-root" style={{ "--pwa-sidebar-width": `${sidebarWidth.width}px`, "--pwa-reader-width": `${readerWidth.width}px`, "--pwa-chat-min": readerSplit ? `calc(${SPLIT_CHAT_MIN_WIDTH}px + var(--pwa-main-safe-left))` : undefined } as CSSProperties} data-sidebar-resizing={sidebarWidth.dragging || undefined} data-reader-resizing={readerWidth.dragging || undefined} data-reader-split={readerSplit || undefined} data-view={settingsView} data-view-transition={transitioning || workspaceDrag.dragging || undefined} data-sidebar-collapsed={sidebarCollapsed || undefined} data-chat-workspace={chatMode || undefined}>
    <div className="pwa-status-backdrop" aria-hidden="true" />
    <div ref={workspaceRef} className="pwa-workspace-view" inert={settingsRoute.open || undefined}>
    <div className="pwa-layout">
      <div id="pwa-desktop-navigation" className="pwa-desktop-navigation" inert={sidebarCollapsed} aria-hidden={sidebarCollapsed || undefined}>{!chatMode || !mobileLayout ? <PwaDesktopNavigation navigation={desktopNavigation} collapsed={sidebarCollapsed} /> : null}</div>
      <div className="pwa-sidebar-resizer" role="separator" aria-label={t.navigation.resizeSidebar} aria-orientation="vertical" aria-controls="pwa-desktop-navigation" aria-valuemin={SIDEBAR_MIN_WIDTH} aria-valuemax={sidebarWidth.cap} aria-valuenow={sidebarWidth.width} tabIndex={sidebarWidth.enabled ? 0 : -1} aria-hidden={!sidebarWidth.enabled || undefined} onPointerDown={sidebarWidth.onPointerDown} onKeyDown={sidebarWidth.onKeyDown} onDoubleClick={sidebarWidth.onDoubleClick} />
      {/* 收展入口展开时在侧栏品牌行右端，收起后在会话标题区左端。 */}
      <SidebarToggle ref={sidebarToggleRef} collapsed={sidebarCollapsed} onToggle={toggleSidebar} />
      {!mobileLayout && sidebarCollapsed && navigation.chat && navigation.devices.length > 0 ? <ActionIcon className="pwa-chat-collapsed-new" type="button" data-testid="chat-new" aria-label={t.chat.newSession} title={t.chat.newSession} onClick={navigation.chat.onNew}><Plus size={20} /></ActionIcon> : null}
      <main ref={setMainElement} className="pwa-main" data-connection={connectionState} data-chat-status-card={chatMode && !readerSplit && (Boolean(desktopStatus) || reserveEmptyStatus) || undefined}>
        <WorkspaceTitleBar {...titleBar} chatMode={chatMode} navigationExpanded={sheetOpen} onOpenNavigation={presentNavigation} onOpenStatus={presentStatus} showStatusEntry={showStatusEntry} statusGauge={statusGauge} statusExpanded={statusOpen} />
        <div ref={noticesRef} className="pwa-main-notices">
          {toast}
          {operationNotifications}
        </div>
        <div className="pwa-workspace-body"><div className="pwa-workspace-column"><ReaderLayoutContext.Provider value={readerLayout}><FileReferenceWaitContext.Provider value={referenceWait}>{children}</FileReferenceWaitContext.Provider></ReaderLayoutContext.Provider></div></div>
        <SessionStatusCard status={desktopStatus} reserveEmpty={reserveEmptyStatus} motion={statusMotion} yielding={readerSplit} disclosure={statusDisclosure} quota={quota} onVisibleChange={setCardVisible} />
      </main>
      {readerSplit ? <div className="pwa-reader-resizer" role="separator" aria-label={t.navigation.resizeReader} aria-orientation="vertical" aria-controls="pwa-reader-dock" aria-valuemin={READER_MIN_WIDTH} aria-valuemax={readerWidth.cap} aria-valuenow={readerWidth.width} tabIndex={readerWidth.enabled ? 0 : -1} data-resizable={readerWidth.enabled || undefined} onPointerDown={readerWidth.onPointerDown} onKeyDown={readerWidth.onKeyDown} onDoubleClick={readerWidth.onDoubleClick} /> : null}
      <div id="pwa-reader-dock" ref={setReaderTarget} className="pwa-reader-dock" hidden={!readerActive || !readerWidth.split} />
    </div>
    {statusMounted ? <SessionStatusDrawer {...(drawerStatus ?? { view: undefined })} quota={drawerQuota} disclosure={statusDisclosure} opened={Boolean(drawerStatus) && (statusOpen || statusDrag.gesture === "dragging")} gesture={statusDrag.gesture} onClose={() => closeBackgroundOverlay(closeStatus)} onExitTransitionEnd={() => {
      if (statusOpen) return;
      statusDrag.onExitTransitionEnd();
      releaseStatus();
      notifyTimelineOverlayExit(rootRef.current);
    }} /> : null}
    {sheetMounted ? <PwaMobileNavigation navigation={mobileNavigation} opened={sheetOpen || navigationDrag.gesture === "dragging"} onClose={() => closeBackgroundOverlay(() => setSheetOpen(false))} focusOrigin={navigationDrag.gesture === "rollback" ? null : sheetFocusOrigin} instant={sheetInstant} restoreScrollTop={sheetRestore?.scrollTop} focusSettings={sheetRestore !== null} preview={workspaceDrag.previewing} gesture={navigationDrag.gesture} onExitTransitionEnd={onNavigationExitTransitionEnd} /> : null}
    </div>
    {settingsMounted ? <div ref={scrimRef} className="pwa-page-scrim" aria-hidden="true" /> : null}
    {settingsMounted ? <div ref={setSettingsRef} className="pwa-settings-view" onScroll={(event) => { if (!settingsRoute.worktrees) settingsScroll.current = event.currentTarget.scrollTop; }} inert={!settingsRoute.open || undefined} role="main" aria-labelledby="pwa-settings-title">{renderSettings({ backLabel, titleRef: settingsTitleRef, onShowShortcuts: showShortcuts })}</div> : null}
    {overlays}
    <KeyboardShortcutsDialog opened={shortcutsOpen} onClose={() => setShortcutsOpen(false)} returnFocus={shortcutsRouteChange === settingsRoute.change} />
  </div>;
}
