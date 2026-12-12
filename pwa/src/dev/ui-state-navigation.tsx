import { useState, type ReactNode } from "react";
import { NativeSelect } from "@mantine/core";
import { DesktopSidebar, type WorkspaceNavigationProps } from "@/components/pwa/workspace-view";
import { SessionSheet } from "@/components/pwa/session-sheet";
import { SidebarToggle } from "@/components/pwa/sidebar-toggle";
import { WorkspaceTitleBar } from "@/components/pwa/workspace-title-bar";
import { SessionStatusCard } from "@/components/pwa/session-status";
import { SessionStatusDrawer } from "@/components/pwa/session-status-drawer";
import { useSessionStatusSpace } from "@/components/pwa/use-session-status-space";
import type { SessionStatusView } from "@/lib/pwa/session-status";
import { ConfirmActionDialog } from "@/components/pwa/confirm-action-dialog";
import { readerFocusable } from "@/components/pwa/reader-shared";
import { UnpairedWorkspace } from "@/components/pwa/workspace-content";
import { GalleryNewSession } from "./ui-state-main";
import type { PwaDeviceRecord } from "@/lib/pwa/db";
import { GALLERY_DEVICES, GALLERY_ENDPOINTS, gallerySessionGroups } from "./ui-state-shell-fixtures";
import type { GallerySurface } from "./ui-state-surfaces";
import type { GalleryState } from "./ui-state-fixtures";

type NavigationScene = "paired" | "unpaired" | "new-session";
type UiStateNavigationProps = {
  enabled: boolean;
  settingsOpen: boolean;
  /** 重命名弹窗保存的演示名称；与正式版一样，保存后导航立即显示新名称。 */
  nicknames: Readonly<Record<string, string>>;
  children: ReactNode;
  onSceneChange: (state: GalleryState) => void;
  onOpenSurface: (surface: GallerySurface, device?: PwaDeviceRecord) => void;
};

/** 复用无存储的正式导航；固定主区子树，切换展示区域不会卸载 Composer。 */
export function UiStateNavigation({ enabled, settingsOpen, nicknames, children, onSceneChange, onOpenSurface }: UiStateNavigationProps) {
  const [scene, setScene] = useState<NavigationScene>("paired");
  const [collapsed, setCollapsed] = useState(false);
  const [filterId, setFilterId] = useState<string | null>(null);
  const [statusOpen, setStatusOpen] = useState(false);
  const [mainElement, setMainElement] = useState<HTMLDivElement | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(GALLERY_ENDPOINTS[0].id);
  const [notice, setNotice] = useState("");
  const [removeDevice, setRemoveDevice] = useState<PwaDeviceRecord | null>(null);
  const [removedIds, setRemovedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [origin, setOrigin] = useState<HTMLButtonElement | null>(null);
  const devices = scene === "unpaired" ? [] : GALLERY_DEVICES.filter(device => !removedIds.has(device.id))
    .map(device => nicknames[device.id] === undefined ? device : { ...device, nickname: nicknames[device.id] });
  const groups = gallerySessionGroups(devices, GALLERY_ENDPOINTS);
  const selected = scene === "paired" ? [...groups.online, ...groups.offline].find((row) => row.key === selectedKey) : undefined;
  const selectedHistory = selected?.history;
  const selectedDevice = devices.find((device) => device.deviceId === selected?.deviceId);
  const endpoint = GALLERY_ENDPOINTS.find((item) => item.endpointId === selected?.endpointId);
  const title = selected?.title ?? "Pi Deck";
  const emptyWorkspace = enabled && !selected;
  const statusView: SessionStatusView = selectedHistory ? { kind: "offline" } : { kind: "ready", status: { context: { tokens: 84_000, window: 200_000, auto_compact: true, level: "normal" }, usage: { input: 1_200_000, output: 48_000, cache_read: 840_000, cache_write: 120_000, cost: 1.284, cache_hit_rate_session: 87.5, cache_hit_rate_latest: 92.4 }, branch: "feature/session-status", extensions: [{ key: "ci", label: "CI", text: "Checks passed" }] } };
  const status = { view: statusView, title, deviceName: selectedDevice?.nickname, cwd: endpoint?.cwd };
  const statusAvailable = enabled && !emptyWorkspace;
  useSessionStatusSpace(mainElement, statusAvailable);
  const [statusWasAvailable, setStatusWasAvailable] = useState(statusAvailable);
  if (statusWasAvailable !== statusAvailable) {
    setStatusWasAvailable(statusAvailable);
    if (!statusAvailable) setStatusOpen(false);
  }
  const openNew = () => { setScene("new-session"); setSelectedKey(null); };
  const navigation: WorkspaceNavigationProps = {
    devices,
    pairingPresence: {
      [GALLERY_DEVICES[0].id]: { status: "online", onlineEndpoints: 3, totalEndpoints: 3 },
      [GALLERY_DEVICES[1].id]: { status: "offline", onlineEndpoints: 0, totalEndpoints: 0 },
    },
    onPair: () => onOpenSurface("pairing"), onSettings: () => { setSheetOpen(false); onOpenSurface("settings"); },
    onRename: device => onOpenSurface("rename", device), onRemove: setRemoveDevice,
    chat: {
      ...groups, selectedKey: selected?.key ?? null, moreSlots: [], busy: false,
      computerFilter: { deviceId: filterId, onChange: setFilterId },
      onNew: openNew, onRefresh: () => setNotice("已演示刷新，未连接远程服务。"),
      onSelect: (row) => { setScene("paired"); setSelectedKey(row.key); onSceneChange(row.history ? "history" : row.working ? "tools" : "tool-types"); },
      onStop: () => {}, onResume: () => {}, onMoreSlots: () => {},
    },
  };
  return <div className="pwa-ui-states-frame" data-navigation={enabled || undefined} data-collapsed={collapsed || undefined}>
    {enabled ? <div className="pwa-ui-states-actions">
      <NativeSelect label="导航状态" value={scene} onChange={event => {
        const next = event.currentTarget.value as NavigationScene;
        if (next === "paired") setSelectedKey(GALLERY_ENDPOINTS[0].id);
        setScene(next);
      }} data={[
        { value: "paired", label: "已配对 · 在线与离线会话" }, { value: "unpaired", label: "未配对" }, { value: "new-session", label: "新会话" },
      ]} />
      <span>导航、会话选择和刷新只改变本页；路由与跟手手势请在测试环境验收。</span>
    </div> : null}
    <div className="pwa-layout">
      <div className="pwa-desktop-navigation" hidden={!enabled} inert={!enabled || collapsed} aria-hidden={!enabled || collapsed || undefined}>
        <DesktopSidebar {...navigation} collapsed={collapsed} />
      </div>
      {/* 与正式工作区同一个收展入口，展开时在品牌行右端，收起后停在标题区左端。 */}
      {enabled ? <SidebarToggle collapsed={collapsed} onToggle={() => setCollapsed(value => !value)} /> : null}
      <div className="pwa-main" ref={setMainElement}>
        {enabled ? <WorkspaceTitleBar chatMode title={title} prefix={selectedDevice?.nickname} showTitle={Boolean(selected)} navigationExpanded={sheetOpen}
          onOpenNavigation={button => { if (statusOpen) return; setOrigin(button); setSheetOpen(true); }}
          onOpenStatus={emptyWorkspace ? undefined : () => { if (!sheetOpen && !settingsOpen) setStatusOpen(true); }} statusExpanded={statusOpen} /> : null}
        <SessionStatusCard status={statusAvailable ? status : undefined} />
        {enabled && notice ? <p className="pwa-ui-states-local-result" role="status">{notice}</p> : null}
        <div className="pwa-ui-states-frame-content" hidden={emptyWorkspace} inert={emptyWorkspace}>{children}</div>
        {emptyWorkspace ? scene === "unpaired" ? <UnpairedWorkspace onPair={() => onOpenSurface("pairing")} />
          : <GalleryNewSession onResult={setNotice} /> : null}
      </div>
    </div>
    <SessionStatusDrawer {...(statusAvailable ? status : { ...status, view: { kind: "offline" } })} opened={statusOpen && statusAvailable && !settingsOpen} gesture={null} onClose={() => setStatusOpen(false)} onExitTransitionEnd={() => {}} />
    <SessionSheet {...navigation} opened={enabled && sheetOpen && !settingsOpen} onClose={() => setSheetOpen(false)} focusOrigin={origin}
      portalTarget=".pwa-ui-states-workspace" preview={settingsOpen} instant={settingsOpen} />
    <ConfirmActionDialog action={removeDevice ? { kind: "remove-pairing", label: removeDevice.nickname ?? removeDevice.hostname ?? "演示电脑" } : null} pending={false}
      onExitTransitionEnd={() => {
        if (readerFocusable(document.activeElement)) return;
        const fallback = [...document.querySelectorAll<HTMLElement>(".pwa-session-sheet button, .pwa-desktop-navigation .pwa-device-trigger, .pwa-desktop-navigation .pwa-nav-pair, .pwa-session-trigger")].find(readerFocusable);
        fallback?.focus({ preventScroll: true });
      }}
      onClose={() => setRemoveDevice(null)} onConfirm={() => {
        if (!removeDevice) return;
        if (filterId === removeDevice.deviceId) setFilterId(null);
        setRemovedIds(current => new Set([...current, removeDevice.id]));
        setRemoveDevice(null);
        onSceneChange("empty");
        setNotice("已在本页移除演示电脑；真实配对记录保持不变，刷新展厅可恢复。");
      }} />
  </div>;
}
