import { ActionIcon, Button, Menu, UnstyledButton } from "@mantine/core";
import { Ellipsis, MessagesSquare, Pencil, Plus, RefreshCw } from "lucide-react";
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
  onMoreSlots: (deviceId: string) => void;
};

function WorkspaceSessionMenu({ onRename, disabled }: { onRename: (origin: HTMLElement | null) => void; disabled: boolean }) {
  const { t } = useI18n();
  const transitionProps = usePwaMenuTransition();
  const middlewares = useFloatingSafeMiddlewares();
  const exitAction = useMenuExitAction();
  const [opened, setOpened] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return <Menu opened={opened} onChange={(next) => {
    if (!next || !exitAction.hasPending()) setOpened(next);
  }} onExitTransitionEnd={exitAction.finish} position="bottom-end" returnFocus withinPortal portalProps={{ target: ".pwa-root" }} zIndex="var(--pwa-z-device-menu)" transitionProps={transitionProps} middlewares={middlewares}>
    <Menu.Target><ActionIcon ref={triggerRef} className="pwa-chat-row-menu" type="button" aria-label={t.chat.sessionActions} title={t.chat.sessionActions} data-testid="chat-session-menu" data-chat-opened={opened || undefined} disabled={disabled}><Ellipsis size={20} /></ActionIcon></Menu.Target>
    <Menu.Dropdown className="pwa-peer-menu-panel pwa-menu-motion" inert={!opened || disabled} data-mantine-stop-propagation="true" onKeyDown={(event) => {
      if (event.key === "Escape") event.stopPropagation();
    }}>
      <Menu.Item closeMenuOnClick={false} leftSection={<Pencil size={16} />} onClick={() => {
        const origin = triggerRef.current;
        exitAction.queue(() => onRename(origin));
        setOpened(false);
      }}>{t.chat.renameSession}</Menu.Item>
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
  return <div ref={rowRef} onFocusCapture={(event) => onRowFocus(row.key, event.target)} className="pwa-chat-session-row" data-testid="chat-session-row" data-liveness={row.liveness} data-current={selected || undefined}>
    <UnstyledButton className="pwa-chat-session-select" type="button" aria-label={row.title} aria-description={detail.description} aria-current={selected ? "true" : undefined} title={row.title} onClick={() => { if (selected) chat.onReselect?.(); else chat.onSelect(row); }}>
      <span className="pwa-chat-session-copy"><strong>{row.title}</strong><span title={detail.description}>{detail.content}</span></span>
      {row.working || row.completedUnseen ? <span className="pwa-chat-session-status">
        {row.working ? <RunningIndicator size="compact" label={t.actions.running} /> : <span className="pwa-notice-dot" role="img" aria-label={t.navigation.newReply} title={t.navigation.newReply} />}
      </span> : null}
    </UnstyledButton>
    {canRename ? <WorkspaceSessionMenu onRename={(origin) => chat.onRename?.(row, origin)} disabled={chat.busy} /> : null}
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
    // 行本身保留，失去改名权限而移除行尾入口时，把键盘焦点交还阅读入口。
    nodes.current.get(previous.key)?.querySelector<HTMLButtonElement>(".pwa-chat-session-select")?.focus({ preventScroll: true });
  }, [chat.sessions]);
  if (devices.length === 0) return null;
  // 只裁剪展示行和分页入口，当前会话与其他电脑的读取保持不变。
  const filterId = chat.computerFilter.deviceId;
  const items = filterId === null ? chat.sessions : chat.sessions.filter((row) => row.deviceId === filterId);
  const heading = `${idPrefix}-chat-sessions`;
  const moreSlots = filterId === null ? chat.moreSlots : chat.moreSlots.filter((id) => id === filterId);
  return <>
    <div className="pwa-chat-nav-actions">
      <Button className="pwa-chat-new-button" variant="default" justify="flex-start" type="button" data-testid="chat-new" leftSection={<Plus size={16} />} onClick={chat.onNew}>{t.chat.newSession}</Button>
      <ActionIcon className="pwa-chat-refresh" type="button" data-testid="chat-refresh" aria-label={t.chat.refresh} title={t.chat.refresh} onClick={chat.onRefresh} disabled={chat.busy}><RefreshCw size={20} /></ActionIcon>
    </div>
    <section className="pwa-nav-section pwa-chat-nav-group" aria-labelledby={heading}>
      <h2 className="pwa-nav-section-heading" id={heading}><MessagesSquare size={16} />{t.chat.sessions}</h2>
      {!items.length ? <p className="pwa-nav-empty">{t.chat.noSessions}</p> : null}
      {items.map((row) => <ChatSessionRow key={row.key} row={row} deviceName={pairedDeviceName(devices, row.deviceId)} chat={chat}
        rowRef={(node) => { if (node) { nodes.current.set(row.key, node); return () => { if (nodes.current.get(row.key) === node) nodes.current.delete(row.key); }; } }}
        onRowFocus={(key, element) => { focus.current = { key, element }; }} />)}
    </section>
    {moreSlots.length ? <div className="pwa-chat-nav-more">
      {moreSlots.map((deviceId) => {
        const label = `${t.chat.moreSlots} · ${pairedDeviceName(devices, deviceId)}`;
        return <Button type="button" key={deviceId} variant="transparent" data-testid="chat-more-slots" title={label} disabled={chat.busy} onClick={() => chat.onMoreSlots(deviceId)}>{label}</Button>;
      })}
    </div> : null}
  </>;
}
