import { ActionIcon, Button, Menu, UnstyledButton } from "@mantine/core";
import { Ellipsis, MessagesSquare, Pencil, Pin, PinOff, Plus, RefreshCw } from "lucide-react";
import { useLayoutEffect, useRef, useState, type Ref } from "react";
import { getMessages, useI18n } from "@/lib/i18n";
import type { PwaDeviceRecord } from "@/lib/pwa/db";
import type { UnifiedSession } from "@/lib/pwa/unified-sessions";
import { useFloatingSafeMiddlewares } from "@/lib/ui/safe-area";
import { RunningIndicator } from "./running-indicator";
import { sessionLocation } from "./session-location";
import { useMenuExitAction, usePwaMenuTransition } from "./use-pwa-motion";
import { displayDevice, type ComputerFilter } from "./workspace-device-control";
import "./chat-workspace.css";

export type ChatNavigation = {
  computerFilter: ComputerFilter;
  sessions: readonly UnifiedSession[];
  selectedKey: string | null;
  moreSlots: readonly string[];
  busy: boolean;
  onNew: () => void;
  onRefresh: () => void;
  onSelect: (row: UnifiedSession) => void;
  onReselect?: () => void;
  canRename?: (row: UnifiedSession) => boolean;
  onRename?: (row: UnifiedSession, focusOrigin: HTMLElement | null) => void;
  canPin?: (row: UnifiedSession) => boolean;
  onSetPinned?: (row: UnifiedSession, pinned: boolean) => void;
  pinPendingKeys?: ReadonlySet<string>;
  onMoreSlots: (deviceId: string) => void;
};

function WorkspaceSessionMenu({ onRename, onSetPinned, pinned, pinPending, disabled }: {
  onRename?: (origin: HTMLElement | null) => void;
  onSetPinned?: (pinned: boolean) => void;
  pinned: boolean;
  pinPending: boolean;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const transitionProps = usePwaMenuTransition();
  const middlewares = useFloatingSafeMiddlewares();
  const exitAction = useMenuExitAction();
  const [opened, setOpened] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeAfter = (action: () => void) => {
    exitAction.queue(action);
    setOpened(false);
  };
  return <Menu opened={opened} onChange={(next) => {
    if (!next || !exitAction.hasPending()) setOpened(next);
  }} onExitTransitionEnd={exitAction.finish} position="bottom-end" returnFocus withinPortal portalProps={{ target: ".pwa-root" }} zIndex="var(--pwa-z-device-menu)" transitionProps={transitionProps} middlewares={middlewares}>
    <Menu.Target><ActionIcon ref={triggerRef} className="pwa-chat-row-menu" type="button" aria-label={t.chat.sessionActions} title={t.chat.sessionActions} data-testid="chat-session-menu" data-chat-opened={opened || undefined} disabled={disabled}><Ellipsis size={20} /></ActionIcon></Menu.Target>
    <Menu.Dropdown className="pwa-peer-menu-panel pwa-menu-motion" inert={!opened || disabled} data-mantine-stop-propagation="true" onKeyDown={(event) => {
      if (event.key === "Escape") event.stopPropagation();
    }}>
      {onRename ? <Menu.Item closeMenuOnClick={false} leftSection={<Pencil size={16} />} onClick={() => {
        const origin = triggerRef.current;
        closeAfter(() => onRename(origin));
      }}>{t.chat.renameSession}</Menu.Item> : null}
      {onSetPinned ? <Menu.Item closeMenuOnClick={false} aria-disabled={pinPending || undefined} data-disabled={pinPending || undefined}
        leftSection={pinned ? <PinOff size={16} /> : <Pin size={16} />} onClick={() => {
          if (!pinPending) closeAfter(() => onSetPinned(!pinned));
        }}>{pinned ? t.chat.unpinSession : t.chat.pinSession}</Menu.Item> : null}
    </Menu.Dropdown>
  </Menu>;
}

function ChatSessionRow({ row, deviceName, chat, rowRef, onRowFocus }: { row: UnifiedSession; deviceName: string; chat: ChatNavigation; rowRef: Ref<HTMLDivElement>; onRowFocus: (key: string, element: HTMLElement) => void }) {
  const { t } = useI18n();
  const selected = row.key === chat.selectedKey;
  const normalizedProjectName = row.projectName?.trim();
  const project = normalizedProjectName !== row.title.trim() ? normalizedProjectName : undefined;
  const detail = sessionLocation(deviceName, project, row.slot?.workspace, t.sessionStatus.worktree, row.launchWorktreeName);
  const canRename = chat.onRename && chat.canRename?.(row);
  const canPin = chat.onSetPinned && chat.canPin?.(row);
  return <div ref={rowRef} onFocusCapture={(event) => onRowFocus(row.key, event.target)} className="pwa-chat-session-row" data-testid="chat-session-row" data-liveness={row.liveness} data-current={selected || undefined}>
    <UnstyledButton className="pwa-chat-session-select" type="button" aria-label={row.title} aria-description={detail.description} aria-current={selected ? "true" : undefined} title={row.title} onClick={() => { if (selected) chat.onReselect?.(); else chat.onSelect(row); }}>
      <span className="pwa-chat-session-copy"><strong>{row.title}</strong><span title={detail.description}>{detail.content}</span></span>
      {row.working || row.completedUnseen ? <span className="pwa-chat-session-status">
        {row.working ? <RunningIndicator size="compact" label={t.actions.running} /> : <span className="pwa-notice-dot" role="img" aria-label={t.navigation.newReply} title={t.navigation.newReply} />}
      </span> : null}
    </UnstyledButton>
    {canRename || canPin ? <WorkspaceSessionMenu onRename={canRename ? (origin) => chat.onRename?.(row, origin) : undefined}
      onSetPinned={canPin ? (pinned) => chat.onSetPinned?.(row, pinned) : undefined}
      pinned={row.pinnedAt !== undefined} pinPending={chat.pinPendingKeys?.has(row.key) ?? false} disabled={chat.busy} /> : null}
  </div>;
}

function pairedDeviceName(devices: readonly PwaDeviceRecord[], deviceId: string) {
  const device = devices.find((item) => item.deviceId === deviceId);
  return device ? displayDevice(device) : getMessages().devices.fallbackName(deviceId.slice(0, 8));
}

export function SessionNavigation({ chat, devices, idPrefix }: { chat: ChatNavigation; devices: readonly PwaDeviceRecord[]; idPrefix: string }) {
  const { t } = useI18n();
  const nodes = useRef(new Map<string, HTMLDivElement>());
  const focus = useRef<{ key: string; element: HTMLElement } | null>(null);
  useLayoutEffect(() => {
    const previous = focus.current;
    if (!previous || previous.element.isConnected || document.activeElement !== document.body) return;
    const row = nodes.current.get(previous.key);
    if (!row) return;
    // 跨组移动会重新挂载行；保留原来的操作入口，权限失效时才交还阅读入口。
    const menu = !previous.element.matches(".pwa-chat-session-select")
      ? row.querySelector<HTMLButtonElement>(".pwa-chat-row-menu:not(:disabled)") : null;
    (menu ?? row.querySelector<HTMLButtonElement>(".pwa-chat-session-select"))?.focus({ preventScroll: true });
  });
  if (devices.length === 0) return null;
  // 只裁剪展示行和分页入口，当前会话与其他电脑的读取保持不变。
  const filterId = chat.computerFilter.deviceId;
  const pinned: UnifiedSession[] = [];
  const regular: UnifiedSession[] = [];
  for (const row of chat.sessions) {
    if (filterId !== null && row.deviceId !== filterId) continue;
    (row.pinnedAt === undefined ? regular : pinned).push(row);
  }
  const heading = `${idPrefix}-chat-sessions`;
  const pinnedHeading = `${idPrefix}-chat-pinned`;
  const moreSlots = filterId === null ? chat.moreSlots : chat.moreSlots.filter((id) => id === filterId);
  const renderRow = (row: UnifiedSession) => <ChatSessionRow key={row.key} row={row} deviceName={pairedDeviceName(devices, row.deviceId)} chat={chat}
    rowRef={(node) => { if (node) { nodes.current.set(row.key, node); return () => { if (nodes.current.get(row.key) === node) nodes.current.delete(row.key); }; } }}
    onRowFocus={(key, element) => { focus.current = { key, element }; }} />;
  return <>
    <div className="pwa-chat-nav-actions">
      <Button className="pwa-chat-new-button" variant="default" justify="flex-start" type="button" data-testid="chat-new" leftSection={<Plus size={16} />} onClick={chat.onNew}>{t.chat.newSession}</Button>
      <ActionIcon className="pwa-chat-refresh" type="button" data-testid="chat-refresh" aria-label={t.chat.refresh} title={t.chat.refresh} onClick={chat.onRefresh} disabled={chat.busy}><RefreshCw size={20} /></ActionIcon>
    </div>
    {pinned.length > 0 ? <section className="pwa-nav-section pwa-chat-nav-group" aria-labelledby={pinnedHeading}>
      <h2 className="pwa-nav-section-heading" id={pinnedHeading}><Pin size={16} aria-hidden="true" />{t.chat.pinnedSessions}</h2>
      {pinned.map(renderRow)}
    </section> : null}
    {regular.length > 0 || pinned.length === 0 ? <section className="pwa-nav-section pwa-chat-nav-group" aria-labelledby={heading}>
      <h2 className="pwa-nav-section-heading" id={heading}><MessagesSquare size={16} />{t.chat.sessions}</h2>
      {!regular.length ? <p className="pwa-nav-empty">{t.chat.noSessions}</p> : null}
      {regular.map(renderRow)}
    </section> : null}
    {moreSlots.length ? <div className="pwa-chat-nav-more">
      {moreSlots.map((deviceId) => {
        const label = `${t.chat.moreSlots} · ${pairedDeviceName(devices, deviceId)}`;
        return <Button type="button" key={deviceId} variant="transparent" data-testid="chat-more-slots" title={label} disabled={chat.busy} onClick={() => chat.onMoreSlots(deviceId)}>{label}</Button>;
      })}
    </div> : null}
  </>;
}
