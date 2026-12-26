import { ActionIcon, Button, Menu, UnstyledButton } from "@mantine/core";
import { Ellipsis, LoaderCircle, MessagesSquare, Pencil, Pin, PinOff, Plus, RefreshCw } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState, type Ref, type RefObject } from "react";
import { getMessages, useI18n } from "@/lib/i18n";
import type { PwaDeviceRecord } from "@/lib/pwa/db";
import type { UnifiedSession } from "@/lib/pwa/unified-sessions";
import { useFloatingSafeMiddlewares } from "@/lib/ui/safe-area";
import { RunningIndicator } from "./running-indicator";
import { sessionLocation } from "./session-location";
import { useFlipLayout } from "./use-flip-layout";
import { useDelayedVisibility } from "./use-delayed-visibility";
import { useNavigationAnchor } from "./use-navigation-anchor";
import { useNavigationScroll, type NavigationReading } from "./use-navigation-scroll";
import { useSessionPinLayout } from "./use-session-pin-layout";
import { useMenuExitAction, usePwaMenuTransition } from "./use-pwa-motion";
import { displayDevice, type ComputerFilter } from "./workspace-device-control";
import "./chat-workspace.css";

export type ChatNavigation = {
  computerFilter: ComputerFilter;
  sessions: readonly UnifiedSession[];
  selectedKey: string | null;
  scopeKey?: string;
  paging?: { more: boolean; manualOnly?: boolean; loading: boolean; failed: boolean; load: () => void; retry: () => void; setVisible: (visible: boolean) => void };
  pinMotion?: { token: symbol; keys: ReadonlySet<string> };
  canSelect?: (row: UnifiedSession) => boolean;
  busy: boolean;
  onNew: () => void;
  onRefresh: () => void;
  onSelect: (row: UnifiedSession) => void;
  onReselect?: () => void;
  canRename?: (row: UnifiedSession) => boolean;
  onRename?: (row: UnifiedSession, focusOrigin: HTMLElement | null) => void;
  canPin?: (row: UnifiedSession) => boolean;
  onSetPinned?: (row: UnifiedSession, pinned: boolean) => boolean;
  pinPendingKeys?: ReadonlySet<string>;
};

function WorkspaceSessionMenu({ onRename, onSetPinned, pinned, pinPending }: {
  onRename?: (origin: HTMLElement | null) => void;
  onSetPinned?: (pinned: boolean) => (() => void) | undefined;
  pinned: boolean;
  pinPending: boolean;
}) {
  const { t } = useI18n();
  const transitionProps = usePwaMenuTransition();
  const middlewares = useFloatingSafeMiddlewares();
  const exitAction = useMenuExitAction();
  const available = !!onRename || !!onSetPinned;
  const [opened, setOpened] = useState(false);
  const [wasAvailable, setWasAvailable] = useState(available);
  if (wasAvailable !== available) {
    setWasAvailable(available);
    if (!available) setOpened(false);
  }
  const [exiting, setExiting] = useState<{ rename: boolean; pin: boolean; pinned: boolean } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeAfter = (action: () => void) => {
    setExiting({ rename: !!onRename, pin: !!onSetPinned, pinned });
    exitAction.queue(() => { action(); setExiting(null); });
    setOpened(false);
  };
  if (!available && !exiting) return null;
  const menuPinned = exiting?.pinned ?? pinned;
  return <Menu opened={opened} onChange={(next) => {
    if (!next || !exitAction.hasPending()) setOpened(next);
  }} onExitTransitionEnd={exitAction.finish} position="bottom-end" returnFocus withinPortal portalProps={{ target: ".pwa-root" }} zIndex="var(--pwa-z-device-menu)" transitionProps={transitionProps} middlewares={middlewares}>
    <Menu.Target><ActionIcon ref={triggerRef} className="pwa-chat-row-menu" type="button" aria-label={t.chat.sessionActions} title={t.chat.sessionActions} data-testid="chat-session-menu" data-chat-opened={opened || undefined}><Ellipsis size={20} /></ActionIcon></Menu.Target>
    <Menu.Dropdown className="pwa-peer-menu-panel pwa-menu-motion" inert={!opened} data-mantine-stop-propagation="true" onKeyDown={(event) => {
      if (event.key === "Escape") event.stopPropagation();
    }}>
      {(exiting?.rename ?? !!onRename) ? <Menu.Item closeMenuOnClick={false} leftSection={<Pencil size={16} />} onClick={() => {
        const origin = triggerRef.current;
        closeAfter(() => onRename?.(origin));
      }}>{t.chat.renameSession}</Menu.Item> : null}
      {(exiting?.pin ?? !!onSetPinned) ? <Menu.Item closeMenuOnClick={false} aria-disabled={!exiting && pinPending || undefined} data-disabled={!exiting && pinPending || undefined}
        leftSection={menuPinned ? <PinOff size={16} /> : <Pin size={16} />} onClick={() => {
          if (pinPending || exiting) return;
          const finish = onSetPinned?.(!menuPinned);
          closeAfter(() => finish?.());
        }}>{menuPinned ? t.chat.unpinSession : t.chat.pinSession}</Menu.Item> : null}
    </Menu.Dropdown>
  </Menu>;
}

function ChatSessionRow({ row, pinned, deviceName, chat, rowRef, onRowFocus, startPin, available, rename }: {
  row: UnifiedSession; pinned: boolean; deviceName: string; chat: ChatNavigation; rowRef: Ref<HTMLDivElement>;
  available: boolean; rename: (row: UnifiedSession, origin: HTMLElement | null) => void;
  onRowFocus: (key: string, element: HTMLElement) => void;
  startPin: (row: UnifiedSession, pinned: boolean) => (() => void) | undefined;
}) {
  const { t } = useI18n();
  const selected = row.key === chat.selectedKey;
  const normalizedProjectName = row.projectName?.trim();
  const project = normalizedProjectName !== row.title.trim() ? normalizedProjectName : undefined;
  const detail = sessionLocation(deviceName, project, row.slot?.workspace ?? row.navigationWorkspace, t.sessionStatus.worktree, row.launchWorktreeName);
  const selectable = available && chat.canSelect?.(row) !== false;
  const canRename = selectable && chat.onRename && chat.canRename?.(row);
  const canPin = selectable && chat.onSetPinned && chat.canPin?.(row);
  return <div ref={rowRef} onFocusCapture={(event) => onRowFocus(row.key, event.target)} className="pwa-chat-session-row" data-flip-key={`row:${row.key}`} data-testid="chat-session-row" data-liveness={row.liveness} data-current={selected || undefined}>
    <UnstyledButton className="pwa-chat-session-select" type="button" aria-label={row.title} aria-description={detail.description} aria-current={selected ? "true" : undefined} title={row.title} aria-disabled={!selectable || undefined} onClick={() => {
      if (!selectable || chat.canSelect?.(row) === false) return;
      if (selected) chat.onReselect?.(); else chat.onSelect(row);
    }}>
      <span className="pwa-chat-session-copy"><strong>{row.title}</strong><span title={detail.description}>{detail.content}</span></span>
      {row.working || row.completedUnseen ? <span className="pwa-chat-session-status">
        {row.working ? <RunningIndicator size="compact" label={t.actions.running} /> : <span className="pwa-notice-dot" role="img" aria-label={t.navigation.newReply} title={t.navigation.newReply} />}
      </span> : null}
    </UnstyledButton>
    <WorkspaceSessionMenu onRename={canRename ? (origin) => rename(row, origin) : undefined}
      onSetPinned={canPin ? (desired) => startPin(row, desired) : undefined}
      pinned={pinned} pinPending={chat.pinPendingKeys?.has(row.key) ?? false} />
  </div>;
}

function pairedDeviceName(devices: readonly PwaDeviceRecord[], deviceId: string) {
  const device = devices.find((item) => item.deviceId === deviceId);
  return device ? displayDevice(device) : getMessages().devices.fallbackName(deviceId.slice(0, 8));
}

type NavigationProps = { chat: ChatNavigation; devices: readonly PwaDeviceRecord[]; idPrefix: string; restoreScrollTop?: number };

/** 只监听导航滚区；分组重挂、空列表与分页改变内容高度时同样更新底边。 */
function useNavigationBottomEdge(scroll: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const measure = () => {
      const remaining = node.scrollHeight - node.scrollTop - node.clientHeight > 1;
      if (node.hasAttribute("data-scroll-bottom-edge") !== remaining) node.toggleAttribute("data-scroll-bottom-edge", remaining);
    };
    const resize = new ResizeObserver(measure);
    const observeContent = () => {
      resize.disconnect();
      resize.observe(node);
      for (const child of node.children) resize.observe(child);
      measure();
    };
    const mutation = new MutationObserver(observeContent);
    mutation.observe(node, { childList: true, subtree: true, characterData: true });
    node.addEventListener("scroll", measure, { passive: true });
    observeContent();
    return () => {
      resize.disconnect();
      mutation.disconnect();
      node.removeEventListener("scroll", measure);
      node.removeAttribute("data-scroll-bottom-edge");
    };
  }, [scroll]);
}

export function SessionNavigation({ chat, devices, idPrefix, active = true, scrollRef, restoreScrollTop }: NavigationProps & {
  active?: boolean; scrollRef?: (node: HTMLDivElement | null) => void;
}) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement | null>(null);
  useNavigationBottomEdge(rootRef);
  const attach = useCallback((node: HTMLDivElement | null) => { rootRef.current = node; scrollRef?.(node); }, [scrollRef]);
  const { paging } = chat;
  const { visible, reading } = useNavigationScroll(rootRef, paging, active && devices.length > 0, chat.sessions.length, restoreScrollTop, chat.scopeKey);
  const loading = useDelayedVisibility(!!paging?.loading, undefined, 0, chat.scopeKey);
  const restoreRetryFocus = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return;
    return () => {
      if (document.activeElement === node) rootRef.current?.focus({ preventScroll: true });
    };
  }, []);
  return <>
    <div className="pwa-navigation-scroll" ref={attach} tabIndex={-1}>
      {devices.length > 0 && <NavigationRows key={chat.scopeKey} chat={chat} devices={devices} idPrefix={idPrefix}
        rootRef={rootRef} reading={reading} visible={visible} restoreScrollTop={restoreScrollTop} />}
    </div>
    {devices.length > 0 && (paging?.failed || paging?.loading && loading) && <div className="pwa-chat-nav-status" role="status">
      {paging.failed ? <Button ref={restoreRetryFocus} type="button" variant="transparent" data-testid="chat-retry-sessions" onClick={paging.retry}>{t.chat.retrySessions}</Button>
        : <><LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />{t.chat.loadingSessions}</>}
    </div>}
  </>;
}

function NavigationRows({ chat, devices, idPrefix, rootRef, reading, visible, restoreScrollTop }: NavigationProps & {
  rootRef: RefObject<HTMLElement | null>; reading: NavigationReading; visible: boolean;
}) {
  const { t } = useI18n();
  const nodes = useRef(new Map<string, HTMLDivElement>());
  const focus = useRef<{ key: string; element: HTMLElement } | null>(null);
  const movingFocus = useRef<HTMLElement | null>(null);
  const layout = useSessionPinLayout(chat, visible, reading);
  const { pinned, regular, animate, start, availableRows, commit, changed, measured, structureChanged } = layout;
  const latest = useRef<{ chat: ChatNavigation; availableRows: typeof availableRows } | null>(null);
  useLayoutEffect(() => {
    latest.current = { chat, availableRows };
    return () => { latest.current = null; };
  });
  const rename = (origin: UnifiedSession, button: HTMLElement | null) => {
    const active = latest.current;
    const row = active?.availableRows.get(origin.key);
    if (!active || !row || origin.sessionId !== row.sessionId || origin.endpoint?.runtime_instance_id !== row.endpoint?.runtime_instance_id
      || origin.slot?.runtime_instance_id !== row.slot?.runtime_instance_id
      || active.chat.canSelect?.(row) === false || !active.chat.canRename?.(row)) return;
    active.chat.onRename?.(row, button);
  };
  const capture = useNavigationAnchor(rootRef, nodes, layout, restoreScrollTop);
  const flip = useFlipLayout(rootRef, { reset: !visible || structureChanged && !animate,
    lift: key => key.startsWith("row:") && layout.movingKeys.has(key.slice(4)), shouldCapture: () => {
    capture();
    if (!changed) return false;
    const active = document.activeElement;
    if (active instanceof HTMLElement && rootRef.current?.contains(active)) movingFocus.current = active;
    return animate;
  } });
  useLayoutEffect(() => {
    if (measured) return;
    const previous = focus.current;
    const moved = movingFocus.current;
    movingFocus.current = null;
    if (document.activeElement !== document.body) return;
    if (moved?.isConnected) { moved.focus({ preventScroll: true }); return; }
    if (!previous || previous.element.isConnected) return;
    const row = nodes.current.get(previous.key);
    if (!row) return;
    // 跨组移动会重新挂载行；保留原来的操作入口，权限失效时才交还阅读入口。
    const menu = !previous.element.matches(".pwa-chat-session-select")
      ? row.querySelector<HTMLButtonElement>(".pwa-chat-row-menu:not(:disabled)") : null;
    (menu ?? row.querySelector<HTMLButtonElement>(".pwa-chat-session-select"))?.focus({ preventScroll: true });
  });
  const heading = `${idPrefix}-chat-sessions`;
  const pinnedHeading = `${idPrefix}-chat-pinned`;
  const renderRow = ({ row, pinned }: (typeof regular)[number]) => <ChatSessionRow key={row.key} row={row} pinned={pinned} startPin={start} available={availableRows.has(row.key)} rename={rename} deviceName={pairedDeviceName(devices, row.deviceId)} chat={chat}
    rowRef={(node) => { if (node) { nodes.current.set(row.key, node); return () => { if (nodes.current.get(row.key) === node) nodes.current.delete(row.key); }; } }}
    onRowFocus={(key, element) => { focus.current = { key, element }; }} />;
  return <>
    {flip}
    <div className="pwa-chat-nav-actions" ref={commit}>
      <Button className="pwa-chat-new-button" variant="default" justify="flex-start" type="button" data-testid="chat-new" leftSection={<Plus size={16} />} onClick={chat.onNew}>{t.chat.newSession}</Button>
      <ActionIcon className="pwa-chat-refresh" type="button" data-testid="chat-refresh" aria-label={t.chat.refresh} title={t.chat.refresh} onClick={chat.onRefresh} disabled={chat.busy}><RefreshCw size={20} /></ActionIcon>
    </div>
    {pinned.length > 0 ? <section className="pwa-nav-section pwa-chat-nav-group" aria-labelledby={pinnedHeading}>
      <h2 className="pwa-nav-section-heading" id={pinnedHeading} data-flip-key={pinnedHeading} data-flip-fade><Pin size={16} aria-hidden="true" />{t.chat.pinnedSessions}</h2>
      {pinned.map(renderRow)}
    </section> : null}
    {regular.length > 0 || pinned.length === 0 ? <section className="pwa-nav-section pwa-chat-nav-group" aria-labelledby={heading}>
      <h2 className="pwa-nav-section-heading" id={heading} data-flip-key={heading} data-flip-fade><MessagesSquare size={16} />{t.chat.sessions}</h2>
      {!regular.length && !chat.paging?.loading && !chat.paging?.failed ? <p className="pwa-nav-empty">{t.chat.noSessions}</p> : null}
      {regular.map(renderRow)}
    </section> : null}
  </>;
}
