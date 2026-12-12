import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { ActionIcon, Badge, Button, Drawer, Menu, NavLink, Popover, UnstyledButton } from "@mantine/core";
import { usePwaMotionDuration, PWA_DRAWER_EASE, pwaDrawerTransitions, useMenuExitAction, usePwaMenuTransition } from "@/components/pwa/use-pwa-motion";
import { Check, ChevronDown, Computer, Ellipsis, Link2, MonitorPc, Pencil, Trash2 } from "lucide-react";
import type { PwaDeviceRecord } from "@/lib/pwa/db";
import type { DeviceActivity, PairingPresence } from "@/lib/pwa/pwa-view-model";
import { RunningIndicator } from "@/components/pwa/running-indicator";
import { getMessages, useI18n } from "@/lib/i18n";
import { useFloatingSafeMiddlewares } from "@/lib/ui/safe-area";
import { useDrawerSwipeClose } from "@/components/pwa/use-drawer-swipe-close";
import { useSwipe } from "@/components/pwa/use-swipe";
import "./chat-workspace.css";

/** 底部面板可从移动导航打开：下方的导航 Drawer 不算阻断下拉关闭的叠层。 */
const SHEET_UNDERLAY = ".pwa-navigation-drawer";
/** 面板正文纵向溢出时标在滚动容器上：此时正文交给浏览器滚动，只有头部可下拉关闭。 */
const SHEET_SCROLLABLE_ATTRIBUTE = "data-swipe-vertical";

export type WorkspaceDeviceControlVariant = "desktop" | "sheet";

/** 使用会话行的 deviceId；本地记录 id 只用于查配对状态和原电脑选择器。 */
export type ComputerFilter = { deviceId: string | null; onChange: (deviceId: string | null) => void };

export type WorkspaceDeviceControlProps = {
  devices: PwaDeviceRecord[];
  activeDeviceId: string | null;
  pairingPresence?: Record<string, PairingPresence>;
  /** 电脑行状态：完成未查看优先于运行中；按本地 device.id 索引。 */
  deviceActivity?: Readonly<Record<string, DeviceActivity>>;
  onPair: () => void;
  onSelectDevice?: (deviceId: string) => void;
  onRename: (device: PwaDeviceRecord) => void;
  onRemove: (device: PwaDeviceRecord) => void;
  variant?: WorkspaceDeviceControlVariant;
  computerFilter?: ComputerFilter;
  onOverlayChange?: (opened: boolean) => void;
  onMenuChange?: (opened: boolean) => void;
};

const computerNavLinkClassNames = {
  body: "pwa-peer-copy",
  label: "pwa-peer-label",
  description: "pwa-peer-description",
  section: "pwa-peer-section",
} as const;

export function displayDevice(device: PwaDeviceRecord): string {
  const nickname = device.nickname?.trim();
  if (nickname) return nickname;
  const hostname = device.hostname?.trim();
  if (hostname) return hostname;
  return getMessages().devices.fallbackName(device.deviceId.slice(0, 8));
}

function ComputerActionsMenu({ device, onRename, onRemove, onMenuChange }: { device: PwaDeviceRecord; onRename: () => void; onRemove: () => void; onMenuChange?: (opened: boolean) => void }) {
  const { t } = useI18n();
  const menuTransition = usePwaMenuTransition();
  const floatingMiddlewares = useFloatingSafeMiddlewares();
  const menuAction = useMenuExitAction();
  const [opened, setOpened] = useState(false);
  const label = displayDevice(device);
  const setMenuOpened = (nextOpened: boolean) => {
    if (nextOpened && menuAction.hasPending()) return;
    setOpened(nextOpened);
    onMenuChange?.(nextOpened || menuAction.hasPending());
  };
  const closeThen = (action: () => void) => {
    if (menuAction.hasPending()) return;
    menuAction.queue(action);
    setMenuOpened(false);
  };
  return <Menu
    middlewares={floatingMiddlewares}
    opened={opened}
    withinPortal
    portalProps={{ target: ".pwa-root" }}
    position="bottom-end"
    preventPositionChangeWhenVisible={false}
    zIndex="var(--pwa-z-device-menu)"
    returnFocus
    onChange={setMenuOpened}
    onExitTransitionEnd={() => { onMenuChange?.(false); menuAction.finish(); }}
    transitionProps={menuTransition}
  >
    <Menu.Target><ActionIcon className="pwa-peer-menu-trigger" type="button" aria-label={t.devices.actionsFor(label)} title={t.devices.actions}><Ellipsis size={20} /></ActionIcon></Menu.Target>
    <Menu.Dropdown inert={!opened} className="pwa-peer-menu-panel pwa-menu-motion" data-mantine-stop-propagation="true" onKeyDown={(event) => {
      if (event.key === "Escape") event.stopPropagation();
    }}>
      <Menu.Item leftSection={<Pencil size={16} />} aria-label={t.devices.renameLabel(label)} onClick={() => closeThen(onRename)}>{t.devices.rename}</Menu.Item>
      <Menu.Item color="var(--pwa-error)" leftSection={<Trash2 size={16} />} aria-label={t.devices.removeLabel(label)} onClick={() => closeThen(onRemove)}>{t.devices.removePairing}</Menu.Item>
    </Menu.Dropdown>
  </Menu>;
}

export function ComputerRow({ device, active, presence, activity = null, manage = false, onSelect, onRename, onRemove, onMenuChange }: { device: PwaDeviceRecord; active: boolean; presence?: PairingPresence; activity?: DeviceActivity; manage?: boolean; onSelect: () => void; onRename: () => void; onRemove: () => void; onMenuChange?: (opened: boolean) => void }) {
  const { t } = useI18n();
  const status = presence?.status ?? "checking";
  if (manage) return <div className={`pwa-peer-card pwa-peer-card-manage${active ? " active" : ""}`}>
    <UnstyledButton type="button" className="pwa-computer-select pwa-chat-computer-row" aria-pressed={active} onClick={onSelect}>
      <Computer size={20} aria-hidden="true" />
      <span className="pwa-chat-computer-copy"><strong title={displayDevice(device)}>{displayDevice(device)}</strong><span data-status={status}><i className="pwa-status-dot" aria-hidden="true" />{t.devices.status[status]}</span></span>
      {active ? <Check size={16} aria-hidden="true" className="pwa-chat-filter-check" /> : null}
    </UnstyledButton>
    <ComputerActionsMenu device={device} onRename={onRename} onRemove={onRemove} onMenuChange={onMenuChange} />
  </div>;
  const onlinePis = presence?.onlineEndpoints ?? 0;
  const summary = status === "checking" ? t.devices.checking : t.devices.piRunning(onlinePis);
  return <div className={`pwa-peer-card ${active ? "active" : ""}`}>
    <NavLink
      className="pwa-peer-select pwa-computer-select"
      classNames={computerNavLinkClassNames}
      component="button"
      type="button"
      label={displayDevice(device)}
      description={<span className="pwa-peer-presence"><Badge className={`pwa-presence-label ${status}`}>{t.devices.status[status]}</Badge>{active ? <Badge className="pwa-current-label">{t.common.current}</Badge> : null}<span className="pwa-peer-summary">{summary}</span></span>}
      leftSection={<span className={`pwa-peer-icon ${onlinePis > 0 ? "online" : ""}`}><Computer size={20} /></span>}
      // 固定 16px 状态槽始终占位；完成点优先于运行中，且不参与 Pi 行的 running 优先规则。
      rightSection={<span className="pwa-peer-status-slot">{activity === "completed"
        ? <span className="pwa-notice-dot" role="img" aria-label={t.navigation.newReply} title={t.navigation.newReply} />
        : activity === "running"
          ? <RunningIndicator size="compact" label={t.actions.running} />
          : null}</span>}
      active={active}
      noWrap
      onClick={onSelect}
    />
    <ComputerActionsMenu device={device} onRename={onRename} onRemove={onRemove} onMenuChange={onMenuChange} />
  </div>;
}

function DevicePanel({ devices, activeDeviceId, pairingPresence = {}, deviceActivity = {}, computerFilter, onPair, onSelectDevice, onRename, onRemove, onMenuChange, panelRef }: Omit<WorkspaceDeviceControlProps, "variant" | "onOverlayChange"> & { panelRef?: Ref<HTMLDivElement> }) {
  const { t } = useI18n();
  const all = computerFilter?.deviceId === null;
  return <div ref={panelRef} className="pwa-device-panel">
    <div className="pwa-device-panel-list">
      {computerFilter ? <div className="pwa-chat-filter-all">
        <div className={`pwa-peer-card${all ? " active" : ""}`}>
          <UnstyledButton type="button" className="pwa-computer-select pwa-chat-computer-row" aria-pressed={all} onClick={() => computerFilter.onChange(null)}>
            <MonitorPc size={20} aria-hidden="true" /><strong>{t.chat.allComputers}</strong>
            {all ? <Check size={16} aria-hidden="true" className="pwa-chat-filter-check" /> : null}
          </UnstyledButton>
        </div>
      </div> : null}
      {devices.length === 0 ? <p className="pwa-device-panel-empty">{t.devices.noneYet}</p> : devices.map((device) => <ComputerRow
        key={device.id}
        device={device}
        active={computerFilter ? device.deviceId === computerFilter.deviceId : device.id === activeDeviceId}
        presence={pairingPresence[device.id]}
        activity={deviceActivity[device.id] ?? null}
        manage={Boolean(computerFilter)}
        onSelect={() => computerFilter ? computerFilter.onChange(device.deviceId) : onSelectDevice?.(device.id)}
        onRename={() => onRename(device)}
        onRemove={() => onRemove(device)}
        onMenuChange={onMenuChange}
      />)}
    </div>
    <Button className="pwa-device-panel-pair" variant="default" type="button" onClick={onPair} leftSection={<Link2 size={16} />}>{computerFilter ? t.chat.pairComputer : t.navigation.pairComputer}</Button>
  </div>;
}

export function WorkspaceDeviceControl({ devices, activeDeviceId, pairingPresence = {}, deviceActivity = {}, onPair, onSelectDevice, onRename, onRemove, variant = "desktop", computerFilter, onOverlayChange }: WorkspaceDeviceControlProps) {
  const chooserDuration = usePwaMotionDuration("--pwa-duration-drawer");
  const chooserExitDuration = usePwaMotionDuration("--pwa-duration-drawer-out");
  const floatingMiddlewares = useFloatingSafeMiddlewares();
  const menuTransition = usePwaMenuTransition();
  const { t } = useI18n();
  const [opened, setOpened] = useState(false);
  const openedRef = useRef(false);
  const menuOwnsDismissRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const pendingActionRef = useRef<(() => void) | null>(null);
  // 下拉关闭收尾到终点后面板已移出屏幕，随后的关闭不再播放退出动画。
  const [sheetSurface, setSheetSurface] = useState<HTMLElement | null>(null);
  const [exitInstant, setExitInstant] = useState(false);
  const [seenOpened, setSeenOpened] = useState(false);
  if (seenOpened !== opened) {
    setSeenOpened(opened);
    if (opened) setExitInstant(false);
  }
  const setPanelRef = useCallback((panel: HTMLDivElement | null) => {
    setSheetSurface(panel?.closest<HTMLElement>(".pwa-device-drawer") ?? null);
    // 多台电脑时只滚动面板自己的滚区，不移动底层导航，也不抢键盘焦点。
    const selected = panel?.querySelector<HTMLElement>(".pwa-peer-card-manage.active");
    if (!selected) return;
    const scroll = selected.closest<HTMLElement>(".pwa-device-drawer-body") ?? panel?.querySelector<HTMLElement>(".pwa-device-panel-list");
    // Popover 正在缩放，使用布局尺寸而非动画中的屏幕坐标。
    if (scroll) scroll.scrollTop = Math.max(0, selected.offsetTop + selected.offsetHeight - scroll.offsetTop - scroll.clientHeight);
  }, []);
  const completionDescriptionId = useId();
  const hasOtherComputerCompletion = devices.some((device) => device.id !== activeDeviceId && deviceActivity[device.id] === "completed");
  const activeDevice = devices.find((device) => device.id === activeDeviceId) ?? null;
  const label = activeDevice ? displayDevice(activeDevice) : devices.length > 0 ? t.devices.chooseComputer : t.devices.noComputerPaired;
  const title = computerFilter ? t.chat.filterComputers : t.devices.chooseTitle;
  const filtered = devices.find((device) => device.deviceId === computerFilter?.deviceId);
  const filterLabel = filtered ? displayDevice(filtered) : t.chat.allComputers;
  const computersOnline = devices.filter(({ id }) => pairingPresence[id]?.status === "online" || pairingPresence[id]?.status === "partial").length;

  const setPanelOpened = (nextOpened: boolean) => {
    openedRef.current = nextOpened;
    setOpened(nextOpened);
    onOverlayChange?.(nextOpened);
  };
  const dismissPanel = () => {
    if (!menuOwnsDismissRef.current) setPanelOpened(false);
  };
  // 底部入口与展开面板共用同一个开关状态：重复点击或快速连点可反向，不另建状态机。
  const skipExit = useCallback(() => setExitInstant(true), []);
  const resetSkipExit = useCallback(() => setExitInstant(false), []);
  const sheetSwipe = useDrawerSwipeClose({ surface: sheetSurface, opened, direction: "down", requestClose: dismissPanel, skipExit, resetSkipExit });
  useSwipe(sheetSurface, { direction: "down", enabled: opened && variant === "sheet", onSwipe: dismissPanel, canSwipe: sheetSwipe.canSwipe, drag: sheetSwipe.drag, underlay: SHEET_UNDERLAY });
  useLayoutEffect(() => {
    const body = sheetSurface?.querySelector<HTMLElement>(".pwa-device-drawer-body");
    if (!body) return;
    const measure = () => body.toggleAttribute(SHEET_SCROLLABLE_ATTRIBUTE, body.scrollHeight > body.clientHeight);
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    if (body.firstElementChild) observer.observe(body.firstElementChild);
    measure();
    return () => observer.disconnect();
  }, [sheetSurface]);
  const togglePanel = () => {
    if (openedRef.current) dismissPanel();
    // 面板正在退出且已排队业务动作时不再重开，避免动作挂在被取消的退场里。
    else if (!pendingActionRef.current) setPanelOpened(true);
  };
  const handleMenuChange = (nextOpened: boolean) => {
    menuOwnsDismissRef.current = nextOpened;
  };
  const runAfterClose = (action: () => void) => {
    pendingActionRef.current = action;
    setPanelOpened(false);
  };
  const finishClose = () => {
    if (openedRef.current) return;
    const action = pendingActionRef.current;
    pendingActionRef.current = null;
    // 关闭结束后只在焦点落空或仍停在旧面板内时回焦入口；用户已移到其他有效控件时不抢占。
    const active = document.activeElement;
    const validPageFocus = active instanceof HTMLElement && active !== document.body && active.isConnected
      && !active.closest(".pwa-device-popover, .pwa-device-drawer")
      && !active.matches(":disabled") && active.getClientRects().length > 0
      && !active.closest('[aria-hidden="true"], [inert]');
    if (!validPageFocus) triggerRef.current?.focus({ preventScroll: true });
    action?.();
  };
  const panel = <DevicePanel
    devices={devices}
    activeDeviceId={activeDeviceId}
    pairingPresence={pairingPresence}
    deviceActivity={deviceActivity}
    computerFilter={computerFilter && { deviceId: computerFilter.deviceId, onChange: (deviceId) => runAfterClose(() => computerFilter.onChange(deviceId)) }}
    onMenuChange={handleMenuChange}
    onPair={() => runAfterClose(onPair)}
    onSelectDevice={(deviceId) => runAfterClose(() => onSelectDevice?.(deviceId))}
    onRename={(device) => runAfterClose(() => onRename(device))}
    onRemove={(device) => runAfterClose(() => onRemove(device))}
    panelRef={setPanelRef}
  />;
  if (devices.length === 0) return <Button className="pwa-nav-pair" variant="transparent" type="button" onClick={onPair} leftSection={<Link2 size={16} />}>{t.navigation.pairComputer}</Button>;

  const trigger: ReactNode = computerFilter ? <Button
    ref={triggerRef}
    className="pwa-manage-computers pwa-chat-manage-trigger"
    data-filtered={Boolean(filtered) || undefined}
    title={filterLabel}
    variant="transparent"
    type="button"
    aria-expanded={opened}
    onClick={togglePanel}
    leftSection={<Computer size={16} />}
  >
    <span className="pwa-chat-manage-copy">
      <strong><span>{filterLabel}</span><ChevronDown className="pwa-device-trigger-chevron" size={16} aria-hidden="true" /></strong>
      <span className="pwa-tabular">{filtered ? t.devices.status[pairingPresence[filtered.id]?.status ?? "checking"] : t.chat.computersOnline(computersOnline, devices.length)}</span>
    </span>
  </Button> : <Button
    ref={triggerRef}
    className="pwa-device-trigger pwa-device-trigger-compact"
    variant="default"
    type="button"
    aria-expanded={opened}
    onClick={togglePanel}
    aria-label={t.devices.triggerLabel(label)}
    aria-describedby={hasOtherComputerCompletion ? completionDescriptionId : undefined}
    rightSection={<><span className="pwa-device-trigger-status">{hasOtherComputerCompletion ? <span className="pwa-device-trigger-dot pwa-notice-dot" aria-hidden="true" title={t.devices.otherComputerCompletion} /> : null}</span><ChevronDown className="pwa-device-trigger-chevron" size={16} /></>}
  ><span className="pwa-device-trigger-copy"><strong>{label}</strong></span>{hasOtherComputerCompletion ? <span id={completionDescriptionId} className="pwa-sr-only">{t.devices.otherComputerCompletion}</span> : null}</Button>;

  if (variant === "sheet") return <>
    {trigger}
    <Drawer
      opened={opened}
      onClose={dismissPanel}
      onExitTransitionEnd={finishClose}
      position="bottom"
      size="auto"
      withinPortal
      portalProps={{ target: ".pwa-root" }}
      zIndex="var(--pwa-z-device-panel)"
      padding={0}
      title={title}
      // 下拉关闭按该类名找到遮罩，随面板位移同步淡化。
      overlayProps={{ className: "pwa-scrim" }}
      closeButtonProps={{ "aria-label": t.devices.closeChooser, title: t.devices.closeChooser }}
      classNames={{ content: "pwa-device-drawer", header: "pwa-device-drawer-head", title: computerFilter ? "pwa-device-manage-drawer-title" : undefined, body: "pwa-device-drawer-body", close: "pwa-icon-button" }}
      styles={{ inner: { justifyContent: "flex-end" }, content: { maxHeight: "min(72dvh, 560px)" } }}
      returnFocus={false}
      closeOnEscape={false}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || !openedRef.current || menuOwnsDismissRef.current) return;
        event.stopPropagation();
        dismissPanel();
      }}
      transitionProps={{ transition: pwaDrawerTransitions.bottom, duration: chooserDuration, exitDuration: exitInstant ? 0 : chooserExitDuration, timingFunction: PWA_DRAWER_EASE }}
    >{panel}</Drawer>
  </>;

  return <Popover
    middlewares={floatingMiddlewares}
    opened={opened}
    onChange={(nextOpened) => { if (nextOpened) setPanelOpened(true); else dismissPanel(); }}
    onExitTransitionEnd={finishClose}
    width="min(calc(var(--pwa-sidebar-width) - var(--pwa-space-md)), calc(100vw - var(--pwa-space-2xl)))"
    position="top-start"
    offset={8}
    withinPortal
    portalProps={{ target: ".pwa-root" }}
    zIndex="var(--pwa-z-device-panel)"
    transitionProps={menuTransition}
    returnFocus={false}
  >
    <Popover.Target>{trigger}</Popover.Target>
    <Popover.Dropdown className="pwa-device-popover pwa-menu-motion" aria-label={title}>{panel}</Popover.Dropdown>
  </Popover>;
}
