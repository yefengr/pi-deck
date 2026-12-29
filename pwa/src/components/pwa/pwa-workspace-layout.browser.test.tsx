import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { PwaUiProvider } from "./pwa-ui-provider";
import { PwaAppShell } from "./pwa-app-shell";
import { PwaStatusError } from "./pwa-app-actions";
import { useToast } from "./pwa-operation-notifications";
import { ServiceWorkerNotice } from "./service-worker-register";
import { SettingsPage } from "./settings-page";
import { getLanguageState, setLanguagePreference, type LanguagePreference } from "@/lib/i18n/locale";
import { useSettingsRoute } from "@/lib/pwa/settings-route";
import { isAppleKeyboard, shortcutLabel } from "@/lib/pwa/keyboard-shortcuts";
import { ConfirmActionDialog } from "./confirm-action-dialog";
import { PwaWorkspaceLayout } from "./pwa-workspace-layout";
import type { WorkspaceNavigationProps } from "./workspace-view";
import { UnpairedWorkspace } from "./workspace-content";
import type { PwaDeviceRecord, PwaEndpointRecord } from "@/lib/pwa/db";
import type { TimelineSessionSummary } from "@/lib/pwa/timeline-store";
import { applyStandaloneRules } from "@/test/browser/standalone";
import { minimumControlHeight } from "@/test/browser/button-height";
import { finishCssTransitions } from "@/test/browser/motion";

const device: PwaDeviceRecord = {
  id: "device:office",
  deviceId: "office-device-id",
  relayUrl: "https://relay.example.test",
  pairedAt: "2026-01-01T00:00:00.000Z",
  nickname: "Office Pi",
};
const endpoints: PwaEndpointRecord[] = [
  { id: "endpoint:main", deviceId: device.deviceId, endpointId: "main", runtimeInstanceId: "main-runtime", name: "Main Pi", online: true, updatedAt: 1 },
  { id: "endpoint:other", deviceId: device.deviceId, endpointId: "other", runtimeInstanceId: "other-runtime", name: "Other Pi", online: true, updatedAt: 2 },
];
const history: TimelineSessionSummary[] = [];
const longHistory: TimelineSessionSummary[] = Array.from({ length: 20 }, (_, index) => ({
  id: `history:${index}`, deviceId: device.deviceId, endpointId: "main", runtimeInstanceId: "main-runtime", sessionId: `session-${index}`, leafId: null, selfSenderRef: "self", channelId: "channel",
  startedAt: index, updatedAt: Date.now() - index * 60_000, eventCount: 2, preview: `Saved conversation ${index}`,
}));

type LayoutHarnessProps = {
  events: string[];
  rejectClose?: boolean;
  historyMode?: boolean;
  runtimeNotice?: boolean;
  toastTrigger?: boolean;
  title?: string;
  unpaired?: boolean;
  computers?: Pick<WorkspaceNavigationProps, "devices" | "activeDeviceId" | "pairingPresence">;
  savedHistory?: TimelineSessionSummary[];
  statusError?: string;
  onRefreshApp?: () => void;
};

function LayoutHarness({ events, rejectClose = false, historyMode = false, runtimeNotice = false, toastTrigger = false, title = "Main Pi", unpaired = false, computers, savedHistory = history, statusError, onRefreshApp }: LayoutHarnessProps) {
  const [count, setCount] = useState(0);
  const [noticeVisible, setNoticeVisible] = useState(runtimeNotice);
  const { route, openSettings, closeSettings } = useSettingsRoute();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const navigation: WorkspaceNavigationProps = {
    devices: unpaired ? [] : [device],
    endpoints: unpaired ? [] : endpoints,
    history: savedHistory,
    activeDeviceId: unpaired ? null : device.id,
    activeEndpointId: unpaired ? null : "main",
    selectedHistoryId: null,
    snapshotReady: true,
    pairingPresence: { [device.id]: { status: "online", onlineEndpoints: 2, totalEndpoints: 2 } },
    ...computers,
    onPair: () => events.push("pair"),
    onSettings: () => events.push("settings"),
    onSelectDevice: (deviceId) => events.push(`device:${deviceId}`),
    onSelectEndpoint: (endpointId) => events.push(`endpoint:${endpointId}`),
    onSelectHistory: (entry) => events.push(`history:${entry.id}`),
    onRename: (target) => events.push(`rename:${target.id}`),
    onRemove: (target) => events.push(`remove:${target.id}`),
  };

  return <PwaAppShell runtimeNotice={noticeVisible && <ServiceWorkerNotice onDismiss={() => setNoticeVisible(false)} />}><PwaWorkspaceLayout
    navigation={navigation}
    titleBar={unpaired ? { title: "Navigation", showTitle: false } : historyMode ? { title: "Saved Pi", showTitle: true } : { title, showTitle: true }}
    toast={unpaired ? null : statusError ? <PwaStatusError message={statusError} onDismiss={() => {}} /> : null}
    settingsRoute={route}
    onSettingsBack={closeSettings}
    onOpenSettings={(origin) => { events.push(`settings:${origin.kind}`); openSettings(origin); }}
    renderSettings={({ backLabel, titleRef, onShowShortcuts }) => <SettingsPage onShowShortcuts={onShowShortcuts} relayUrl="https://relay.example.test" defaultRelayUrl="https://relay.example.test" relayVersion={null} relayStatus="offline" extensionVersion={null} extensionStatus="offline" extensionTarget={null} onSave={async () => {}} onBack={closeSettings} backLabel={backLabel} titleRef={titleRef} onClearData={() => setConfirmOpen(true)} onRefreshApp={onRefreshApp} />}
    overlays={<ConfirmActionDialog action={confirmOpen ? { kind: "clear-local-data" } : null} pending={false} error={null} onConfirm={() => {}} onClose={() => setConfirmOpen(false)} />}
    closeBackgroundOverlay={(close) => { events.push("close-request"); if (!rejectClose) close(); }}
  >
    {toastTrigger ? <ToastTrigger events={events} /> : null}{unpaired ? <UnpairedWorkspace onPair={navigation.onPair} /> : <button type="button" data-testid="stateful-child" onClick={() => setCount((value) => value + 1)}>Child count {count}</button>}
  </PwaWorkspaceLayout></PwaAppShell>;
}

const LONG_TOAST = "The model change could not be confirmed because the connection dropped while Pi was replying; check the computer and try again.";

function ToastTrigger({ events }: { events: string[] }) {
  const toast = useToast();
  return <>
    <button type="button" onClick={() => toast?.show("model_set-error")}>Show toast</button>
    <button type="button" onClick={() => toast?.notify(LONG_TOAST, { kind: "info", action: { label: "Undo", onClick: () => events.push("toast-action") } })}>Show long toast</button>
  </>;
}

function overlaps(a: DOMRect, b: DOMRect) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

// 按坐标命中后派发完整点击序列；Playwright 的 click 遇到遮挡会滚动重试，会掩盖浮层拦截。
function clickAt(x: number, y: number) {
  const target = document.elementFromPoint(x, y)!;
  const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, pointerType: "mouse", isPrimary: true };
  target.dispatchEvent(new PointerEvent("pointerdown", init));
  target.dispatchEvent(new MouseEvent("mousedown", init));
  target.dispatchEvent(new PointerEvent("pointerup", init));
  target.dispatchEvent(new MouseEvent("mouseup", init));
  target.dispatchEvent(new MouseEvent("click", init));
}

function renderLayout(props: LayoutHarnessProps) {
  return render(<PwaUiProvider><LayoutHarness {...props} /></PwaUiProvider>);
}

test.each([[1280, 844], [844, 390]])("keeps the sidebar toggle clear of brand and navigation rows at %ix%i", async (width, height) => {
  await page.viewport(width, height);
  const screen = await renderLayout({ events: [], savedHistory: longHistory });
  const toggle = screen.getByRole("button", { name: "Collapse sidebar" });
  await expect.element(toggle).toBeVisible();
  const box = toggle.element().getBoundingClientRect();
  const brandCopy = [...document.querySelectorAll<HTMLElement>(".pwa-desktop-navigation .pwa-sidebar-brand > *")];
  const rows = [...document.querySelectorAll<HTMLElement>(".pwa-desktop-navigation .pwa-navigation-scroll a, .pwa-desktop-navigation .pwa-navigation-scroll button")];
  expect(rows.length).toBeGreaterThan(20);
  for (const element of [...brandCopy, ...rows]) {
    const rect = element.getBoundingClientRect();
    const overlaps = rect.left < box.right && rect.right > box.left && rect.top < box.bottom && rect.bottom > box.top;
    expect(overlaps, element.textContent ?? "").toBe(false);
  }
  const scroll = document.querySelector<HTMLElement>(".pwa-desktop-navigation .pwa-navigation-scroll")!.getBoundingClientRect();
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    const y = rect.top + rect.height / 2;
    if (y < scroll.top || y > scroll.bottom) continue;
    expect(row.contains(document.elementFromPoint(rect.right - 4, y)), row.textContent ?? "").toBe(true);
  }
});

test("keeps desktop brand, toggle and title bar below a translucent status bar", async () => {
  const safeTop = 24;
  // 悬浮侧栏与窗口四周等距 12（--pwa-float-inset），标题区上方同样留 12，首行与品牌行共用中线。
  const inset = 12;
  await page.viewport(1024, 768);
  document.documentElement.style.setProperty("--pwa-safe-top", `${safeTop}px`);
  try {
    const screen = await renderLayout({ events: [] });
    const toggle = screen.getByRole("button", { name: "Collapse sidebar" });
    await expect.element(toggle).toBeVisible();
    const center = (element: Element) => { const rect = element.getBoundingClientRect(); return rect.top + rect.height / 2; };
    const brand = document.querySelector(".pwa-desktop-navigation .pwa-sidebar-brand")!;
    const titleBar = document.querySelector(".pwa-title-bar")!;
    // 主区平铺贴顶；侧栏外框在安全区下方再留 12，品牌从外框内侧发丝线之后开始。
    const frame = document.querySelector<HTMLElement>(".pwa-desktop-navigation")!;
    const frameBox = frame.getBoundingClientRect();
    expect(Math.round(frameBox.top)).toBe(safeTop + inset);
    expect([Math.round(frameBox.left), Math.round(window.innerHeight - frameBox.bottom)]).toEqual([inset, inset]);
    const border = Number.parseFloat(getComputedStyle(frame).borderTopWidth);
    expect(Math.round(brand.getBoundingClientRect().top)).toBe(Math.round(safeTop + inset + border));
    expect(Math.round(toggle.element().getBoundingClientRect().top)).toBeGreaterThanOrEqual(safeTop + inset);
    expect(Math.round(document.querySelector(".pwa-main")!.getBoundingClientRect().top)).toBe(0);
    expect(Math.round(titleBar.getBoundingClientRect().top)).toBe(0);
    expect(Math.round(titleBar.getBoundingClientRect().height)).toBe(64 + inset + safeTop);
    const visible = [...titleBar.children].filter(child => child.getBoundingClientRect().height > 0);
    expect(visible.length).toBeGreaterThan(0);
    for (const child of visible) expect(Math.round(child.getBoundingClientRect().top), child.className).toBeGreaterThanOrEqual(safeTop + inset);
    expect(Math.abs(center(toggle.element()) - center(brand))).toBeLessThanOrEqual(1);
    await toggle.click();
    const expand = screen.getByRole("button", { name: "Expand sidebar" });
    await expect.element(expand).toBeVisible();
    expect(Math.abs(center(expand.element()) - (safeTop + inset + 24))).toBeLessThanOrEqual(1);
    // 收起后主区仍贴顶，标题区高度与首行位置不变，收展不引起纵向跳动。
    await expect.poll(() => Math.round(document.querySelector(".pwa-main")!.getBoundingClientRect().top)).toBe(0);
    await expect.poll(() => Math.round(titleBar.getBoundingClientRect().height)).toBe(64 + inset + safeTop);
    for (const child of visible) expect(Math.round(child.getBoundingClientRect().top), child.className).toBeGreaterThanOrEqual(safeTop + inset);
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-top");
  }
});

test("mobile title bar and navigation head share the top bar below a translucent status bar", async () => {
  const safeTop = 24;
  await page.viewport(390, 844);
  document.documentElement.style.setProperty("--pwa-safe-top", `${safeTop}px`);
  try {
    const screen = await renderLayout({ events: [] });
    const open = screen.getByRole("button", { name: "Open navigation" });
    await expect.element(open).toBeVisible();
    const center = (rect: DOMRect) => rect.top + rect.height / 2;
    const titleBar = document.querySelector(".pwa-title-bar")!.getBoundingClientRect();
    expect(Math.round(titleBar.height)).toBe(48 + safeTop);
    const menuIcon = document.querySelector(".pwa-session-trigger-icon")!.getBoundingClientRect();
    expect(Math.round(menuIcon.left)).toBe(4);
    // 移动导航入口为三条递减横线：比等长横线轻，长短错落提示内容从左侧展开。
    expect(document.querySelector(".pwa-session-trigger-icon svg")).toHaveClass("lucide-text-align-start");
    expect(Math.abs(center(menuIcon) - (safeTop + 24))).toBeLessThanOrEqual(1);
    await open.click();
    await expect.element(screen.getByRole("dialog", { name: /Workspace/ })).toBeVisible();
    // 等进入动画落位后再量：导航头与标题区同一规格；品牌与下方导航列表左缘对齐。
    await expect.poll(() => Math.round(document.querySelector(".pwa-session-sheet")!.getBoundingClientRect().left)).toBe(0);
    expect(getComputedStyle(document.querySelector(".pwa-session-sheet")!).borderRadius).toBe("0px");
    const head = document.querySelector(".pwa-session-sheet-head")!.getBoundingClientRect();
    expect(Math.round(head.height)).toBe(48 + safeTop);
    const title = document.querySelector(".pwa-session-sheet-head .pwa-sidebar-brand")!;
    expect(title.querySelector("svg")).toBeNull();
    expect(title.firstElementChild).toHaveTextContent("Pi Air");
    expect(getComputedStyle(title).fontSize).toBe("18px");
    expect(getComputedStyle(title).fontWeight).toBe("600");
    const brand = title.firstElementChild!.getBoundingClientRect();
    expect(Math.round(brand.left)).toBe(16);
    expect(Math.abs(center(brand) - (safeTop + 24))).toBeLessThanOrEqual(1);
    // 移动导航是盖在内容上的抽屉，头部右端与其他浮层同为 Lucide X 关闭。
    expect(document.querySelector(".pwa-session-sheet-head .pwa-icon-button svg")).toHaveClass("lucide-x");
    const close = document.querySelector(".pwa-session-sheet-head .pwa-icon-button")!.getBoundingClientRect();
    expect(Math.abs(center(close) - (safeTop + 24))).toBeLessThanOrEqual(1);
    const heading = document.querySelector(".pwa-session-sheet .pwa-nav-section-heading")!.getBoundingClientRect();
    expect(Math.round(heading.left)).toBe(8);
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-top");
  }
});

test.each([[1280, 844], [844, 390]])("real clicks on the right edge of every visible history row select it without collapsing the sidebar at %ix%i", async (width, height) => {
  await page.viewport(width, height);
  const events: string[] = [];
  const screen = await renderLayout({ events, savedHistory: longHistory });
  await expect.element(screen.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
  const scroll = document.querySelector<HTMLElement>(".pwa-desktop-navigation .pwa-navigation-scroll")!;
  let clicked = 0;
  for (const offset of [0, scroll.scrollHeight / 3, scroll.scrollHeight]) {
    scroll.scrollTop = offset;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const area = scroll.getBoundingClientRect();
    const rows = longHistory.map((entry) => ({ entry, row: screen.getByRole("button", { name: new RegExp(`^${entry.preview}(?!\\d)`) }).element() as HTMLElement }))
      .filter(({ row }) => { const rect = row.getBoundingClientRect(); return rect.bottom > area.top + 8 && rect.top < area.bottom - 8; });
    for (const { entry, row } of rows) {
      clicked += 1;
      const rect = row.getBoundingClientRect();
      const visibleMiddle = (Math.max(rect.top, area.top) + Math.min(rect.bottom, area.bottom)) / 2;
      for (const inset of [6, 24, 44]) {
        events.length = 0;
        clickAt(rect.right - inset, visibleMiddle);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        expect(events, `${entry.id} at right - ${inset}px`).toEqual([`history:${entry.id}`]);
        expect(document.querySelector(".pwa-root")!.hasAttribute("data-sidebar-collapsed")).toBe(false);
      }
    }
  }
  expect(clicked).toBeGreaterThanOrEqual(width === 1280 ? 12 : 4);
});

test.each([
  { width: 1280, height: 844, title: "Main Pi" },
  { width: 1280, height: 844, title: `Main Pi ${"with a very long conversation title ".repeat(8)}` },
  { width: 844, height: 390, title: `Main Pi ${"with a very long conversation title ".repeat(8)}` },
  { width: 768, height: 900, title: `主会话${"很长的会话名称".repeat(12)}` },
])("keeps the collapsed toggle clear of the title and its actions at $width×$height for a $title.length-character title", async ({ width, height, title }) => {
  await page.viewport(width, height);
  const screen = await renderLayout({ events: [], title });
  await screen.getByRole("button", { name: "Collapse sidebar" }).click();
  const toggle = screen.getByRole("button", { name: "Expand sidebar" }).element();
  // 收起后主区贴边，入口距窗口左缘 8。
  await expect.poll(() => Math.round(toggle.getBoundingClientRect().left)).toBe(8);
  await Promise.allSettled(document.getAnimations().map((animation) => animation.finished));
  const box = toggle.getBoundingClientRect();
  const name = document.querySelector<HTMLElement>(".pwa-title-bar-name")!;
  const actions = document.querySelector<HTMLElement>(".pwa-title-bar-actions")!;
  expect(overlaps(box, document.querySelector(".pwa-title-bar-heading")!.getBoundingClientRect())).toBe(false);
  expect(overlaps(box, actions.getBoundingClientRect())).toBe(false);
  expect(name.getBoundingClientRect().right).toBeLessThanOrEqual(actions.getBoundingClientRect().left);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  const heading = name.getBoundingClientRect();
  expect(name.contains(document.elementFromPoint(heading.left + 4, heading.top + heading.height / 2))).toBe(true);
  expect(toggle.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))).toBe(true);
});

test("keeps the toggle in the header band and on top throughout both sidebar transitions", async () => {
  await page.viewport(1280, 844);
  const screen = await renderLayout({ events: [], savedHistory: longHistory });
  const toggle = screen.getByRole("button", { name: "Collapse sidebar" }).element() as HTMLElement;
  await expect.element(page.elementLocator(toggle)).toBeVisible();
  const start = toggle.getBoundingClientRect();
  const rows = [...document.querySelectorAll<HTMLElement>(".pwa-desktop-navigation .pwa-navigation-scroll a, .pwa-desktop-navigation .pwa-navigation-scroll button")];
  const brandCopy = [...document.querySelectorAll<HTMLElement>(".pwa-desktop-navigation .pwa-sidebar-brand > *")];
  for (const name of ["Collapse sidebar", "Expand sidebar"]) {
    await screen.getByRole("button", { name }).click();
    let frames = 0;
    const until = performance.now() + 400;
    while (performance.now() < until) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      frames += 1;
      const box = toggle.getBoundingClientRect();
      // 品牌行与顶栏入口仍在上方 12 留白之下的首行 48 带内，标题区改为两行后入口也不下移，过渡中只水平移动。
      expect(Math.round(box.top)).toBe(Math.round(start.top));
      expect(box.bottom).toBeLessThanOrEqual(12 + 48);
      expect(toggle.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))).toBe(true);
      for (const element of [...brandCopy, ...rows]) {
        if (getComputedStyle(element).visibility === "hidden") continue;
        expect(overlaps(box, element.getBoundingClientRect()), element.textContent ?? "").toBe(false);
      }
    }
    expect(frames).toBeGreaterThan(5);
  }
});

const toastCases = [
  { width: 1280, height: 844, long: false, safeTop: 0 },
  { width: 1280, height: 844, long: true, safeTop: 0 },
  { width: 844, height: 390, long: true, safeTop: 0 },
  { width: 390, height: 844, long: false, safeTop: 0 },
  { width: 390, height: 844, long: true, safeTop: 0 },
  { width: 390, height: 844, long: true, safeTop: 47 },
  { width: 390, height: 600, long: true, safeTop: 47 },
] as const;

const LONG_STATUS_ERROR = "The saved conversation could not be updated because the browser storage is full; free some space and try again.";

test.each([1440, 390])("anchors the same toast to the active surface at %ipx", async (width) => {
  const mobile = width < 768;
  await page.viewport(width, 844);
  const screen = await renderLayout({ events: [], toastTrigger: true, statusError: LONG_STATUS_ERROR });
  const html = document.documentElement;
  try {
    // 工作区的局部错误仍在背后，但不能影响设置页上的 Toast 定位。
    (screen.getByRole("button", { name: "Show toast" }).element() as HTMLButtonElement).click();
    await expect.poll(() => document.querySelector(".pwa-operation-notification")?.isConnected).toBe(true);
    const toast = document.querySelector<HTMLElement>(".pwa-operation-notification")!;
    await expect.poll(() => getComputedStyle(toast).opacity).toBe("1");
    const workspaceBox = toast.getBoundingClientRect();
    if (mobile) await screen.getByRole("button", { name: "Open navigation" }).click();
    await screen.getByRole("button", { name: "Open settings" }).click();
    await settleAnimations();
    if (mobile) html.style.setProperty("--pwa-safe-left", "24px");
    const center = width / 2 + (mobile ? 12 : 0);
    await expect.poll(() => Math.round(toast.getBoundingClientRect().left + toast.getBoundingClientRect().width / 2)).toBe(center);
    const settingsBox = toast.getBoundingClientRect();
    expect(settingsBox.top).toBeLessThan(workspaceBox.top);
    expect(settingsBox.left).toBeGreaterThanOrEqual(mobile ? 40 : 16);
    expect(settingsBox.right).toBeLessThanOrEqual(width - 16);
    if (!mobile) {
      await screen.getByRole("button", { name: "Back to workspace" }).click();
      await settleAnimations();
      expect(toast.getBoundingClientRect().left).toBeCloseTo(workspaceBox.left);
    }
  } finally {
    html.style.removeProperty("--pwa-safe-left");
    await screen.unmount();
  }
});

// 主区提示区只剩浮在标题区下方的局部错误（ADR-20261105）：Toast 落在其下方 8，两者都不占布局。
test.each(toastCases)("keeps the $width×$height toast (long: $long, safe top: $safeTop) below the status error and clear of the title bar", async ({ width, height, long, safeTop }) => {
  await page.viewport(width, height);
  try {
    const events: string[] = [];
    const screen = await renderLayout({ events, toastTrigger: true, runtimeNotice: true, statusError: long ? LONG_STATUS_ERROR : "Couldn't update the saved conversation." });
    if (safeTop) {
      // 渲染后才出现的安全区只让标题区变高，用来验证提示区位移时 Toast 仍会重新避让。
      document.documentElement.style.setProperty("--pwa-safe-top", `${safeTop}px`);
      await expect.poll(() => Math.round(document.querySelector(".pwa-title-bar")!.getBoundingClientRect().height)).toBe(48 + safeTop);
    }
    await expect.poll(() => document.querySelector(".pwa-runtime-notice")?.isConnected).toBe(true);
    const errorCard = document.querySelector<HTMLElement>(".pwa-status-error")!;
    // 提示区高度同步为列表顶部留白：卡片上外边距 8 加卡片高度。
    await expect.poll(() => getComputedStyle(document.querySelector(".pwa-root")!).getPropertyValue("--pwa-top-notices-space")).toBe(`${Math.round(errorCard.getBoundingClientRect().height) + 8}px`);
    // 标题区随安全区变高后，提示区随尺寸观察跟到标题区下沿。
    await expect.poll(() => Math.round(errorCard.getBoundingClientRect().top - document.querySelector(".pwa-title-bar")!.getBoundingClientRect().bottom)).toBe(8);
    // 触发按钮位于工作区顶部、被浮动错误卡片盖住（设计如此），直接派发点击。
    (screen.getByRole("button", { name: long ? "Show long toast" : "Show toast" }).element() as HTMLButtonElement).click();
    await expect.poll(() => document.querySelector(".pwa-operation-notification")?.isConnected).toBe(true);
    const toast = document.querySelector<HTMLElement>(".pwa-operation-notification")!;
    await expect.element(page.elementLocator(toast)).toBeVisible();
    await expect.poll(() => getComputedStyle(toast).opacity).toBe("1");
    await expect.poll(() => Math.round(toast.getBoundingClientRect().top - errorCard.getBoundingClientRect().bottom)).toBe(8);

    const box = toast.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(width);
    expect(box.bottom).toBeLessThanOrEqual(height);
    const covered = [document.querySelector<HTMLElement>(".pwa-runtime-notice")!, document.querySelector<HTMLElement>(".pwa-title-bar")!, errorCard];
    for (const element of covered) expect(overlaps(box, element.getBoundingClientRect()), element.className).toBe(false);
    const main = document.querySelector(".pwa-main")!.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(main.left + 15.5);
    expect(box.right).toBeLessThanOrEqual(main.right - 15.5);
    expect(Math.abs((box.left + box.right) / 2 - (main.left + main.right) / 2)).toBeLessThanOrEqual(1);
    if (width >= 768) expect(overlaps(box, document.querySelector(".pwa-desktop-navigation")!.getBoundingClientRect())).toBe(false);
    await page.screenshot({ path: `../../../.vitest/screenshots/toast-notices-${width}x${height}-${long ? "long" : "short"}-top${safeTop}.png` });
    if (long) {
      const action = screen.getByRole("button", { name: "Undo" });
      const actionBox = action.element().getBoundingClientRect();
      expect(action.element().scrollWidth).toBeLessThanOrEqual(action.element().clientWidth);
      expect(actionBox.height).toBeLessThanOrEqual(44);
      expect(actionBox.width).toBeGreaterThan(actionBox.height);
      expect(action.element().contains(document.elementFromPoint(actionBox.left + actionBox.width / 2, actionBox.top + actionBox.height / 2))).toBe(true);
      await action.click();
      expect(events).toContain("toast-action");
    }
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-top");
  }
});

test.each([1280, 390])("keeps the notice below navigation/settings and confirmation overlays at $0px", async (width) => {
  await page.viewport(width, 844);
  const screen = await renderLayout({ events: [], runtimeNotice: true });
  const notice = screen.getByRole("status", { name: "Offline app mode unavailable" });
  // 移动布局的提示在导航底部，导航打开后才可见。
  if (width === 390) await expect.poll(() => document.querySelector(".pwa-runtime-notice")).not.toBeNull();
  else await expect.element(notice).toBeVisible();
  const root = document.querySelector(".pwa-root")!;
  if (width === 390) {
    const navigation = screen.getByRole("button", { name: "Open navigation" });
    navigation.element().focus();
    await navigation.click();
    const dialog = screen.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    expect(root.contains(dialog.element())).toBe(true);
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(navigation).toHaveFocus();
    await navigation.click();
    // 点击打开先挂载收起态、下一帧才打开，等导航可见再操作其中的入口。
    await expect.element(screen.getByRole("dialog")).toBeVisible();
  }
  const settingsButton = screen.getByRole("button", { name: "Open settings" });
  settingsButton.element().focus();
  await settingsButton.click();
  const settings = screen.getByRole("main", { name: "Settings" });
  await expect.element(settings).toBeVisible();
  expect(root.contains(settings.element())).toBe(true);
  const clear = screen.getByRole("button", { name: "Clear local data", exact: true });
  clear.element().focus();
  await clear.click();
  const confirm = screen.getByRole("dialog", { name: /Clear this browser/ });
  await expect.element(confirm).toBeVisible();
  expect(root.contains(confirm.element())).toBe(true);
  // 设置页覆盖工作区时，工作区内的运行提示随工作区隐藏。
  await expect.poll(() => document.querySelector(".pwa-runtime-notice")!.checkVisibility({ visibilityProperty: true })).toBe(false);
  await screen.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.poll(() => document.querySelector(".pwa-confirm-dialog")).toBeNull();
  await expect.element(clear).toHaveFocus();
  await expect.element(settings).toBeVisible();
  await screen.getByRole("button", { name: width === 390 ? "Back to navigation" : "Back to workspace" }).click();
  await expect.poll(() => document.querySelector(".pwa-settings-view")).toBeNull();
  await expect.element(notice).toBeVisible();
  await screen.unmount();
});

let previousLanguage: LanguagePreference;
beforeEach(async () => {
  // 普通动效的布局断言不依赖 runner 系统偏好；减少动效的用例会显式切换。
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
  // 布局断言使用英文的可访问名称，不依赖浏览器语言或上一测试文件的偏好。
  previousLanguage = getLanguageState().preference;
  setLanguagePreference("en");
  window.history.replaceState(null, "");
  window.localStorage.removeItem("pi-air-sidebar-collapsed");
  window.localStorage.removeItem("pi-air-sidebar-width");
  await page.viewport(1280, 900);
});
afterEach(async () => {
  setLanguagePreference(previousLanguage);
  window.history.replaceState(null, "");
  window.localStorage.removeItem("pi-air-enter-sends");
  await page.viewport(1280, 900);
});

test("preserves one main and the stateful workspace child through boundary and desktop/mobile viewport changes", async () => {
  const screen = await renderLayout({ events: [], runtimeNotice: true });
  const child = screen.getByTestId("stateful-child");
  const childElement = child.element();
  const sidebar = document.querySelector<HTMLElement>(".pwa-desktop-navigation");
  const trigger = document.querySelector<HTMLElement>(".pwa-session-trigger");
  expect(sidebar).not.toBeNull();
  expect(trigger).not.toBeNull();
  expect(document.querySelectorAll("main")).toHaveLength(1);
  expect(document.querySelectorAll(".pwa-root")).toHaveLength(1);
  await expect.element(screen.getByRole("status", { name: "Offline app mode unavailable" })).toBeVisible();
  // 运行时提示位于侧栏底部、电脑入口上方（ADR-20261105）。
  const noticeSlot = document.querySelector(".pwa-desktop-navigation .pwa-navigation-notice-slot");
  expect(document.querySelector(".pwa-runtime-notice")!.parentElement).toBe(noticeSlot);
  expect(noticeSlot!.nextElementSibling!.classList.contains("pwa-sidebar-foot")).toBe(true);

  for (const width of [766, 767]) {
    await page.viewport(width, 844);
    expect(getComputedStyle(sidebar!).display).toBe("none");
    expect(getComputedStyle(trigger!).display).not.toBe("none");
    // 移动布局主区占满视口宽度，不随内容收缩。
    expect(document.querySelector("main")!.getBoundingClientRect().width).toBe(width);
  }

  await page.viewport(768, 844);
  expect(getComputedStyle(sidebar!).display).not.toBe("none");
  expect(getComputedStyle(trigger!).display).toBe("none");

  await child.click();
  await expect.element(child).toHaveTextContent("Child count 1");
  for (const width of [1280, 390]) {
    await page.viewport(width, 844);
    expect(document.querySelectorAll("main")).toHaveLength(1);
    expect(document.querySelector("[data-testid='stateful-child']")).toBe(childElement);
    await expect.element(child).toHaveTextContent("Child count 1");
  }
});

test("shows saved history without realtime status in the title area", async () => {
  const screen = await renderLayout({ events: [], historyMode: true, runtimeNotice: true });

  await expect.element(screen.getByRole("heading", { level: 1, name: "Saved Pi" })).toBeVisible();
  await expect.element(screen.getByLabelText("Connected")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("status", { name: "Offline app mode unavailable" })).toBeVisible();
  const slot = document.querySelector(".pwa-navigation-notice-slot")!;
  const close = screen.getByRole("button", { name: "Dismiss PWA notice" });
  close.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("button", { name: "Open settings" })).toHaveFocus();
  expect(slot.getBoundingClientRect().height).toBe(0);
});

test("routes mobile navigation choices and closes the chooser before rename", async () => {
  const events: string[] = [];
  await page.viewport(390, 844);
  const screen = await renderLayout({ events, runtimeNotice: true });
  const trigger = screen.getByRole("button", { name: "Open navigation" });

  await trigger.click();
  await expect.element(screen.getByRole("dialog", { name: /Workspace/ })).toBeVisible();
  await screen.getByRole("button", { name: /Other Pi/ }).click();
  await expect.poll(() => events).toEqual(["close-request", "endpoint:other"]);

  await trigger.click();
  await screen.getByRole("button", { name: "Choose computer, current Office Pi" }).click();
  await expect.element(screen.getByRole("dialog", { name: "Choose computer" })).toBeVisible();
  await screen.getByRole("button", { name: "Computer actions for Office Pi" }).click();
  await screen.getByRole("menuitem", { name: "Rename Office Pi" }).click();
  await expect.poll(() => events).toEqual(["close-request", "endpoint:other", "close-request", "rename:device:office"]);
});

test("standalone overlays fill the app height instead of the clipped initial containing block", async () => {
  await page.viewport(390, 844);
  const screen = await renderLayout({ events: [] });
  await screen.getByRole("button", { name: "Open navigation" }).click();
  await expect.element(screen.getByRole("dialog", { name: /Workspace/ })).toBeVisible();
  const inner = () => getComputedStyle(document.querySelector(".pwa-root .mantine-Drawer-inner")!).position;
  // 浏览器标签页保持 fixed 定位与 100dvh。
  expect(getComputedStyle(document.documentElement).getPropertyValue("--pwa-app-height").trim()).toBe("100dvh");
  expect(inner()).toBe("fixed");
  const standalone = applyStandaloneRules();
  try {
    expect(standalone.blocks).toBeGreaterThanOrEqual(2);
    // iOS 透明状态栏会缩短 fixed 叠层的包含块；独立窗口改以整屏高的 .pwa-root 定位。浏览器不能复现缩短，只校验叠层仍铺满整屏。
    expect(getComputedStyle(document.documentElement).getPropertyValue("--pwa-app-height").trim()).toBe("100lvh");
    expect(inner()).toBe("absolute");
    const bottom = (selector: string) => Math.round(document.querySelector(selector)!.getBoundingClientRect().bottom);
    for (const selector of [".pwa-root", ".pwa-session-sheet", ".pwa-root .mantine-Drawer-overlay", ".pwa-root .mantine-Drawer-inner"]) expect(bottom(selector), selector).toBe(window.innerHeight);
    expect(Math.round(document.querySelector(".pwa-session-sheet")!.getBoundingClientRect().top)).toBe(0);
    await screen.getByRole("button", { name: "Choose computer, current Office Pi" }).click();
    await expect.element(screen.getByRole("dialog", { name: "Choose computer" })).toBeVisible();
    await expect.poll(() => bottom(".pwa-device-drawer")).toBe(window.innerHeight);
  } finally {
    standalone.remove();
  }
});

test("standalone status bar backdrop is a top-layer fixed element that only exposes the status bar color", async () => {
  await page.viewport(1280, 844);
  const screen = await renderLayout({ events: [] });
  await expect.element(screen.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
  const backdrop = document.querySelector<HTMLElement>(".pwa-root > .pwa-status-backdrop")!;
  const style = () => getComputedStyle(backdrop);
  const color = (selector: string) => getComputedStyle(document.querySelector(selector)!).backgroundColor;
  const layer = (name: string) => Number(getComputedStyle(document.documentElement).getPropertyValue(`--pwa-z-${name}`));
  // 浏览器标签页不参与 iOS 状态栏取色。
  expect(style().display).toBe("none");
  const standalone = applyStandaloneRules();
  try {
    // iOS 在顶边中点下方约 4px 处命中检测，只认真实 fixed 元素，盒高超过 10px 才直接读背景色；
    // 它须高于所有叠层，背景只裁到零高内容盒，不绘制也不接收点击。
    const rect = backdrop.getBoundingClientRect();
    expect([rect.top, rect.left, rect.width, rect.height].map(Math.round)).toEqual([0, 0, window.innerWidth, 12]);
    expect([style().position, style().paddingTop, style().backgroundClip, style().pointerEvents]).toEqual(["fixed", "12px", "content-box", "none"]);
    expect(Number(style().zIndex)).toBeGreaterThan(layer("feedback"));
    // 独立原生标题栏下的网页背景始终是 bg，悬浮侧栏不再给整条状态区铺 panel。
    expect(style().backgroundColor).toBe(color(".pwa-main"));
    await screen.getByRole("button", { name: "Collapse sidebar" }).click();
    await expect.poll(() => style().backgroundColor).toBe(color(".pwa-main"));
    // 移动端为 bg；导航打开时取导航头部的 panel。
    await page.viewport(390, 844);
    await expect.poll(() => style().backgroundColor).toBe(color(".pwa-main"));
    await screen.getByRole("button", { name: "Open navigation" }).click();
    await expect.element(screen.getByRole("dialog", { name: /Workspace/ })).toBeVisible();
    expect(style().backgroundColor).toBe(color(".pwa-session-sheet-head"));
    // 设置层盖在导航之上时取设置页顶栏的 grouped-bg。
    await screen.getByRole("button", { name: "Open settings" }).click();
    await expect.element(screen.getByRole("main", { name: "Settings" })).toBeVisible();
    await expect.poll(() => style().backgroundColor).toBe(color(".pwa-settings-header"));
  } finally {
    standalone.remove();
  }
});

const computerDevices = [
  { ...device, nickname: "Office Pi" },
  { ...device, id: "device:offline", deviceId: "offline-device", nickname: "Offline workstation with a very long computer name that must stay truncated even across the wide landscape navigation drawer" },
  { ...device, id: "device:partial", deviceId: "partial-device", nickname: "Partial Pi" },
  { ...device, id: "device:checking", deviceId: "checking-device", nickname: "Checking Pi" },
];
const computerFixtures: NonNullable<LayoutHarnessProps["computers"]> = {
  devices: computerDevices,
  activeDeviceId: device.id,
  pairingPresence: {
    [device.id]: { status: "online", onlineEndpoints: 2, totalEndpoints: 2 },
    "device:offline": { status: "offline", onlineEndpoints: 0, totalEndpoints: 1 },
    "device:partial": { status: "partial", onlineEndpoints: 1, totalEndpoints: 2 },
  },
};

test.each([1280, 390].flatMap((width) => [false, true].map((standalone) => ({ width, standalone }))))(
  "opens About and refreshes once from an unpaired workspace at $width px (standalone=$standalone)",
  async ({ width, standalone }) => {
    await page.viewport(width, 844);
    const standaloneRules = standalone ? applyStandaloneRules() : null;
    const matchMedia = window.matchMedia.bind(window);
    const simulatedMode = standalone ? vi.spyOn(window, "matchMedia").mockImplementation((query) => {
      const result = matchMedia(query);
      if (query === "(display-mode: standalone)") Object.defineProperty(result, "matches", { value: true });
      return result;
    }) : null;
    const onRefreshApp = vi.fn();
    try {
      const screen = await renderLayout({ events: [], unpaired: true, onRefreshApp });
      try {
        await expect.element(screen.getByRole("heading", { name: "No computers paired yet" })).toBeVisible();
        await expect.element(screen.getByRole("button", { name: "Refresh app", exact: true })).not.toBeInTheDocument();
        if (width < 768) await screen.getByRole("button", { name: "Open navigation" }).click();
        await screen.getByRole("button", { name: "Open settings" }).click();
        await expect.poll(() => document.querySelector(".pwa-root")?.hasAttribute("data-view-transition")).toBe(false);
        const about = screen.getByRole("main", { name: "Settings" }).getByRole("region", { name: "About", exact: true });
        expect(onRefreshApp).not.toHaveBeenCalled();
        await about.getByRole("button", { name: "Refresh app", exact: true }).click();
        expect(onRefreshApp).toHaveBeenCalledOnce();
      } finally {
        await screen.unmount();
      }
    } finally {
      simulatedMode?.mockRestore();
      standaloneRules?.remove();
    }
  },
);

const emptyViewports = [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
  { width: 390, height: 500 },
  { width: 756, height: 413 },
];

test.each(emptyViewports.flatMap((viewport) => ["light", "dark"].map((scheme) => ({ ...viewport, scheme }))))(
  "keeps unpaired empty states aligned and actionable at $width x $height in $scheme",
  async ({ width, height, scheme }) => {
    await page.viewport(width, height);
    const events: string[] = [];
    const originalScheme = document.documentElement.getAttribute("data-mantine-color-scheme");
    const screen = await renderLayout({ events, unpaired: true });
    try {
      document.documentElement.setAttribute("data-mantine-color-scheme", scheme);
      const main = screen.getByRole("main");
      const pair = main.getByRole("button", { name: "Start pairing", exact: true });
      await expect.element(main.getByRole("heading", { name: "No computers paired yet" })).toBeVisible();
      await expect.element(main.getByText("pi-air pair", { exact: true })).toBeVisible();
      await expect.element(main.getByRole("button", { name: "Copy command" })).toBeVisible();
      const empty = document.querySelector<HTMLElement>(".pwa-workspace-state")!;
      const icon = empty.querySelector<SVGElement>(".pwa-workspace-state-icon svg")!;
      const heading = empty.querySelector<HTMLElement>("h2")!;
      const body = empty.querySelector<HTMLElement>("p")!;
      const command = empty.querySelector<HTMLElement>(".pwa-command-block")!;
      // 命令单独成行：说明句完整，不夹复制按钮，也不在按钮后留下孤立标点。
      expect(body.contains(command)).toBe(false);
      expect(body.textContent).toBe("Run this command in your computer terminal.");
      expect(command.getBoundingClientRect().top).toBeGreaterThanOrEqual(body.getBoundingClientRect().bottom);
      expect(command.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      const mainRect = main.element().getBoundingClientRect();
      const headingRect = heading.getBoundingClientRect();
      const buttonRect = pair.element().getBoundingClientRect();
      // 空状态位于阅读列中部偏上：水平居中，标题在主区上半部分；24px 图标，不用插画。
      expect(headingRect.x + headingRect.width / 2).toBeCloseTo(mainRect.x + mainRect.width / 2, 0);
      expect(headingRect.top).toBeLessThan(mainRect.top + mainRect.height * 0.6);
      expect(icon.getBoundingClientRect().width).toBe(24);
      expect(empty.querySelector(".pwa-zero-mark")).toBeNull();
      expect(buttonRect.height).toBeGreaterThanOrEqual(minimumControlHeight(pair.element()));
      expect(pair.element().getAttribute("data-variant")).toBe("filled");
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await page.screenshot({ path: `../../../.vitest/screenshots/empty-main-${width}x${height}-${scheme}.png` });
      pair.element().focus();
      await expect.element(pair).toHaveFocus();
      await userEvent.keyboard("{Enter}");
      expect(events).toEqual(["pair"]);

      const mobile = width < 768;
      const trigger = screen.getByRole("button", { name: "Open navigation" });
      if (mobile) {
        trigger.element().focus();
        await trigger.click();
        await expect.poll(() => Math.round(screen.getByRole("dialog", { name: /Workspace/ }).element().getBoundingClientRect().bottom)).toBe(height);
      }
      const container = mobile ? screen.getByRole("dialog", { name: /Workspace/ }) : screen.getByRole("complementary", { name: "Workspace navigation" });
      // 桌面底部直接配对；移动导航复用同一直接入口，不再先开空面板。
      await expect.element(container.getByText("No computer paired", { exact: true })).not.toBeInTheDocument();
      expect(container.element().querySelector(".pwa-nav-section")).toBeNull();
      const navigationPair = container.getByRole("button", { name: "Pair a computer", exact: true });
      const navigationPairRect = navigationPair.element().getBoundingClientRect();
      expect(navigationPairRect.height).toBeGreaterThanOrEqual(minimumControlHeight(navigationPair.element()));
      expect(container.element().scrollWidth).toBeLessThanOrEqual(container.element().clientWidth);
      await page.screenshot({ path: `../../../.vitest/screenshots/empty-navigation-${width}x${height}-${scheme}.png` });
      navigationPair.element().focus();
      await expect.element(navigationPair).toHaveFocus();
      await userEvent.keyboard(" ");
      if (mobile) {
        await expect.poll(() => events).toEqual(["pair", "close-request", "pair"]);
        await expect.element(trigger).toHaveFocus();
      } else {
        expect(events).toEqual(["pair", "pair"]);
      }
    } finally {
      await screen.unmount();
      if (originalScheme === null) document.documentElement.removeAttribute("data-mantine-color-scheme");
      else document.documentElement.setAttribute("data-mantine-color-scheme", originalScheme);
    }
  },
);

test.each(emptyViewports.flatMap((viewport) => ["light", "dark"].map((scheme) => ({ ...viewport, scheme }))))(
  "preserves selectable computers and independent actions at $width x $height in $scheme",
  async ({ width, height, scheme }) => {
    await page.viewport(width, height);
    const originalScheme = document.documentElement.getAttribute("data-mantine-color-scheme");
    const events: string[] = [];
    const screen = await renderLayout({ events, computers: computerFixtures });
    const mobile = width < 768;
    const trigger = screen.getByRole("button", { name: "Open navigation" });
    const navigation = () => mobile
      ? screen.getByRole("dialog", { name: /Workspace/ })
      : screen.getByRole("complementary", { name: "Workspace navigation" });
    const chooser = () => {
      const element = document.querySelector<HTMLElement>(mobile ? ".pwa-device-drawer" : ".pwa-device-popover");
      if (!element) throw new Error("Expected computer chooser.");
      return element;
    };
    const openNavigation = async () => {
      if (!mobile || document.querySelector('.pwa-session-sheet')) return;
      trigger.element().focus();
      await trigger.click();
      await expect.poll(() => Math.round(navigation().element().getBoundingClientRect().bottom)).toBe(height);
    };
    const openChooser = async () => {
      await openNavigation();
      await navigation().getByRole("button", { name: "Choose computer, current Office Pi" }).click();
      if (mobile) {
        const panel = screen.getByRole("dialog", { name: "Choose computer" });
        await expect.element(panel).toBeVisible();
        await expect.poll(() => Math.round(panel.element().getBoundingClientRect().bottom)).toBe(height);
        // 模态 Drawer 靠遮罩与模态阴影分离，不额外描边。
        const drawer = getComputedStyle(document.querySelector<HTMLElement>(".pwa-device-drawer")!);
        expect([drawer.borderTopWidth, drawer.borderLeftWidth, drawer.borderRightWidth]).toEqual(["0px", "0px", "0px"]);
        // 底部弹出、不占满屏幕的面板上沿圆角 16，贴屏幕的下沿为直角。
        expect(drawer.borderRadius).toBe("16px 16px 0px 0px");
        expect(drawer.boxShadow).not.toBe("none");
      } else {
        await expect.poll(() => document.querySelector<HTMLElement>(".pwa-device-popover")?.getClientRects().length ?? 0).toBeGreaterThan(0);
        // Mantine 可能在检测到挂载后的下一帧才启动过渡；测量前直接等缩放到最终尺寸。
        await expect.poll(() => new DOMMatrix(getComputedStyle(chooser()).transform).isIdentity).toBe(true);
        await finishCssTransitions();
      }
    };
    const select = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name} (?:Online|Offline|Partial|Checking)`) });
    const expectSelection = async (id: string) => {
      await expect.poll(() => events).toEqual(mobile ? ["close-request", `device:${id}`] : [`device:${id}`]);
      if (mobile) await expect.poll(() => document.querySelector('.pwa-session-sheet')).toBeNull();
      events.length = 0;
    };
    try {
      document.documentElement.setAttribute("data-mantine-color-scheme", scheme);
      await openChooser();
      const rows = chooser().querySelectorAll<HTMLElement>(".pwa-peer-card");
      expect(rows).toHaveLength(4);
      for (const [index, row] of Array.from(rows).entries()) {
        const button = row.querySelector<HTMLButtonElement>(".pwa-peer-select")!;
        const menu = row.querySelector<HTMLButtonElement>(".pwa-peer-menu-trigger")!;
        expect(button.tagName).toBe("BUTTON");
        expect(button.type).toBe("button");
        expect(button.disabled).toBe(false);
        expect(button.classList.contains("mantine-NavLink-root")).toBe(true);
        // 电脑行属于紧凑卡片：上下 6、左右 8。
        expect([getComputedStyle(button).paddingTop, getComputedStyle(button).paddingLeft]).toEqual(["6px", "8px"]);
        expect(button.hasAttribute("data-active")).toBe(index === 0);
        expect(button.hasAttribute("data-disabled")).toBe(false);
        expect(button.querySelector("button")).toBeNull();
        expect(button.contains(menu)).toBe(false);
        expect(button.parentElement).toBe(menu.parentElement);
        expect(row.classList.contains("active")).toBe(index === 0);
        expect(button.querySelector(".pwa-current-label")?.textContent ?? "").toBe(index === 0 ? "Current" : "");
        expect(button.querySelector(".pwa-presence-label")?.textContent).toBe(["Online", "Offline", "Partial", "Checking"][index]);
        const presenceBox = button.querySelector<HTMLElement>(".pwa-peer-presence")!.getBoundingClientRect();
        for (const text of button.querySelectorAll<HTMLElement>(".pwa-presence-label, .pwa-current-label, .pwa-peer-summary")) {
          expect(text.scrollWidth, text.textContent ?? "").toBeLessThanOrEqual(text.clientWidth);
          expect(text.getBoundingClientRect().right, text.textContent ?? "").toBeLessThanOrEqual(presenceBox.right + 0.5);
        }
        expect(button.querySelector(".pwa-peer-presence")?.textContent).toContain(["2 Pis running", "0 Pis running", "1 Pi running", "Checking"][index]);
        expect(button.querySelector(".pwa-peer-icon")?.classList.contains("online")).toBe(index === 0 || index === 2);
        // 行首为裸图标：不加色调底块，盒子只包住图标本身，图标到文字 10。
        const peerIcon = button.querySelector<HTMLElement>(".pwa-peer-icon")!;
        expect(getComputedStyle(peerIcon).backgroundColor).toBe("rgba(0, 0, 0, 0)");
        expect(Math.round(peerIcon.getBoundingClientRect().width)).toBe(Math.round(peerIcon.querySelector("svg")!.getBoundingClientRect().width));
        expect(Math.round(button.querySelector(".pwa-peer-copy")!.getBoundingClientRect().left - peerIcon.getBoundingClientRect().right)).toBe(10);
        if (index === 0 || index === 2) {
          // 在线电脑的图标与标签只用正文色，标签为中性色调底，不铺主色底。
          const probe = document.createElement("span");
          probe.style.color = "var(--pwa-ink)";
          probe.style.background = "var(--pwa-tonal)";
          row.append(probe);
          expect(getComputedStyle(button.querySelector(".pwa-peer-icon")!).color).toBe(getComputedStyle(probe).color);
          if (index === 0) {
            expect(getComputedStyle(button.querySelector(".pwa-presence-label")!).color).toBe(getComputedStyle(probe).color);
            expect(getComputedStyle(button.querySelector(".pwa-presence-label")!).backgroundColor).toBe(getComputedStyle(probe).backgroundColor);
          }
          probe.remove();
        }
        expect(getComputedStyle(button).backgroundColor).toBe("rgba(0, 0, 0, 0)");
        expect(getComputedStyle(button).color).toBe(getComputedStyle(row).color);
        expect(getComputedStyle(button.querySelector(".pwa-peer-copy")!).overflow).toBe("hidden");
        expect(getComputedStyle(button.querySelector(".pwa-peer-description")!).overflow).toBe("hidden");
        expect(Math.round(button.getBoundingClientRect().height)).toBeGreaterThanOrEqual(62);
        expect(Math.round(menu.getBoundingClientRect().width)).toBeGreaterThanOrEqual(44);
        expect(Math.round(menu.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
        const label = button.querySelector<HTMLElement>(".pwa-peer-label")!;
        expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
        expect(getComputedStyle(label).whiteSpace).toBe("nowrap");
        if (index === 1) expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
      }
      expect(chooser().scrollWidth).toBeLessThanOrEqual(chooser().clientWidth);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await Promise.allSettled(document.getAnimations().filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity).map((animation) => animation.finished));
      await page.screenshot({ path: `../../../.vitest/screenshots/computers-${width}x${height}-${scheme}.png` });
      const current = select("Office Pi");
      current.element().focus();
      await userEvent.keyboard("{Enter}");
      await expectSelection(device.id);
      await openChooser();
      const offline = select(computerDevices[1].nickname!);
      offline.element().scrollIntoView({ block: "nearest" });
      offline.element().focus();
      await userEvent.keyboard(" ");
      await expectSelection("device:offline");
      for (const target of computerDevices.slice(2)) {
        await openChooser();
        const choice = select(target.nickname!);
        choice.element().scrollIntoView({ block: "nearest" });
        choice.element().focus();
        await userEvent.keyboard("{Enter}");
        await expectSelection(target.id);
      }
      await openChooser();
      const menu = screen.getByRole("button", { name: "Computer actions for Office Pi" });
      menu.element().focus();
      await menu.click();
      const rename = screen.getByRole("menuitem", { name: "Rename Office Pi" });
      await expect.element(rename).toBeVisible();
      expect(rename.element().closest(".pwa-root")).not.toBeNull();
      expect(events).toEqual([]);
      await userEvent.keyboard("{Escape}");
      await expect.element(rename).not.toBeInTheDocument();
      await expect.element(menu).toHaveFocus();
      await menu.click();
      await screen.getByRole("menuitem", { name: "Remove Office Pi" }).click();
      await expect.poll(() => events).toEqual([`remove:${device.id}`]);
      events.length = 0;
      await openChooser();
      const renameMenu = screen.getByRole("button", { name: "Computer actions for Office Pi" });
      await renameMenu.click();
      await screen.getByRole("menuitem", { name: "Rename Office Pi" }).click();
      await expect.poll(() => events).toEqual([...(mobile ? ["close-request"] : []), `rename:${device.id}`]);
    } finally {
      await screen.unmount();
      if (originalScheme === null) document.documentElement.removeAttribute("data-mantine-color-scheme");
      else document.documentElement.setAttribute("data-mantine-color-scheme", originalScheme);
    }
  },
);

test("keeps the mobile drawer open when the background close is rejected", async () => {
  const events: string[] = [];
  await page.viewport(390, 844);
  const screen = await renderLayout({ events, rejectClose: true });
  await screen.getByRole("button", { name: "Open navigation" }).click();
  const dialog = screen.getByRole("dialog");
  await screen.getByRole("button", { name: "Close navigation" }).click();
  await expect.element(dialog).toBeVisible();
  expect(events).toEqual(["close-request"]);
});

const macosPr = { tags: ["macos-pr"] };

test("fades navigation and settings without movement under reduced motion and preserves return focus", macosPr, async () => {
  await page.viewport(390, 700);
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const events: string[] = [];
  const screen = await renderLayout({ events, savedHistory: longHistory });
  try {
    const trigger = screen.getByRole("button", { name: "Open navigation" });
    trigger.element().focus();
    await trigger.click();
    const sheet = screen.getByRole("dialog", { name: /Workspace/ });
    await expect.element(sheet).toBeVisible();
    const drawer = sheet.element();
    await expect.poll(() => getComputedStyle(drawer).transitionDuration).toBe("0.12s");
    expect(getComputedStyle(drawer).transitionProperty.split(",").map((name) => name.trim())).toContain("opacity");
    // Drawer 的静止态是 translate(0)：计算值为单位矩阵而非 none，只要求没有位移。
    expect(new DOMMatrix(getComputedStyle(drawer).transform).m41).toBe(0);
    expect(drawer.closest(".pwa-root")).not.toBeNull();
    const overlay = document.querySelector<HTMLElement>(".mantine-Drawer-overlay")!;
    await expect.poll(() => getComputedStyle(overlay).transitionDuration).toBe("0.12s");

    await screen.getByRole("button", { name: "Open settings" }).click();
    const root = document.querySelector<HTMLElement>(".pwa-root")!;
    expect(root.dataset.viewTransition).toBeDefined();
    const settings = document.querySelector<HTMLElement>(".pwa-settings-view")!;
    const workspace = document.querySelector<HTMLElement>(".pwa-workspace-view")!;
    expect(getComputedStyle(settings).transform).toBe("none");
    expect(getComputedStyle(workspace).transform).toBe("none");
    const animations = settings.getAnimations();
    expect(animations).toHaveLength(1);
    expect(animations[0].effect?.getComputedTiming().duration).toBe(120);
    await settleAnimations();
    await expect.poll(() => root.dataset.viewTransition).toBeUndefined();
    expect(document.querySelector(".pwa-session-sheet")).toBeNull();
    await expect.element(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveFocus();

    await screen.getByRole("button", { name: "Back to navigation" }).click();
    const returned = screen.getByRole("dialog", { name: /Workspace/ });
    await expect.element(returned).toBeVisible();
    expect(getComputedStyle(returned.element()).transform).toBe("none");
    await settleAnimations();
    await expect.element(returned.getByRole("button", { name: "Open settings" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(returned).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
  } finally {
    await screen.unmount();
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

// 注入 UA 信号但仍使用真实 React、Portal 与动画；不模拟 Safari 的原生转场。
function nativePageAnimations(root: HTMLElement) {
  return root.getAnimations({ subtree: true }).filter((animation) => {
    const target = (animation.effect as KeyframeEffect | null)?.target;
    return target instanceof Element && target.matches(".pwa-workspace-view, .pwa-settings-view, .pwa-page-scrim, .pwa-session-sheet, .mantine-Drawer-overlay");
  });
}

function nativePopstate(state: unknown) {
  window.history.replaceState(state, "");
  const event = new PopStateEvent("popstate", { state });
  Object.defineProperty(event, "hasUAVisualTransition", { value: true });
  window.dispatchEvent(event);
}

test.each([false, true])("restores native navigation back without page animations or lost Portal hints (reduced=%s)", macosPr, async (reduced) => {
  await page.viewport(390, 700);
  if (reduced) await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const screen = await renderLayout({ events: [], savedHistory: longHistory });
  try {
    const trigger = screen.getByRole("button", { name: "Open navigation" });
    trigger.element().focus();
    await trigger.click();
    await settleAnimations();
    const scroll = document.querySelector<HTMLElement>(".pwa-session-sheet .pwa-navigation-scroll")!;
    scroll.scrollTop = 120;
    const scrollTop = scroll.scrollTop;
    expect(scrollTop).toBeGreaterThan(0);
    await screen.getByRole("button", { name: "Open settings" }).click();
    const settingsState = window.history.state;
    await settleAnimations();
    await expect.poll(() => document.querySelector(".pwa-session-sheet")).toBeNull();

    nativePopstate(null);
    const root = document.querySelector<HTMLElement>(".pwa-root")!;
    expect(root.dataset.view).toBe("workspace");
    expect(root.dataset.viewTransition).toBeUndefined();
    expect(document.querySelector(".pwa-settings-view")).toBeNull();
    expect(document.querySelector(".pwa-workspace-view")!.getAnimations()).toHaveLength(0);
    await expect.poll(() => document.querySelector<HTMLElement>(".pwa-session-sheet .pwa-navigation-scroll")?.scrollTop).toBe(scrollTop);
    const sheet = screen.getByRole("dialog", { name: /Workspace/ });
    const entry = sheet.getByRole("button", { name: "Open settings" });
    await expect.element(entry).toHaveFocus();
    expect(Math.round(sheet.element().getBoundingClientRect().left)).toBe(0);
    expect(nativePageAnimations(root)).toHaveLength(0);

    // 恢复提示只消费一次；用户滚动与后续 rerender 不应回滚或抢焦点。
    const restoredScroll = document.querySelector<HTMLElement>(".pwa-session-sheet .pwa-navigation-scroll")!;
    restoredScroll.scrollTop = 240;
    const userScrollTop = restoredScroll.scrollTop;
    const close = sheet.getByRole("button", { name: "Close navigation" });
    close.element().focus();
    await screen.rerender(<PwaUiProvider><LayoutHarness events={[]} savedHistory={longHistory} title="Updated Pi" /></PwaUiProvider>);
    expect(restoredScroll.scrollTop).toBe(userScrollTop);
    expect(entry.element().hasAttribute("data-autofocus")).toBe(false);
    await settleAnimations();
    await expect.element(close).toHaveFocus();

    // 原生 forward 同步进入、无页面动画；随后原生 back 再次恢复。
    nativePopstate(settingsState);
    expect(root.dataset.view).toBe("settings");
    expect(root.dataset.viewTransition).toBeUndefined();
    expect(document.querySelector(".pwa-session-sheet")).toBeNull();
    expect(nativePageAnimations(root)).toHaveLength(0);
    await expect.element(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveFocus();
    nativePopstate(null);
    await expect.element(sheet.getByRole("button", { name: "Open settings" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => getComputedStyle(sheet.element()).transitionDuration).toBe(reduced ? "0.12s" : "0.28s");
    await expect.element(sheet).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
    await trigger.click();
    await expect.poll(() => getComputedStyle(sheet.element()).transitionDuration).toBe(reduced ? "0.12s" : "0.36s");
    await settleAnimations();
    await sheet.getByRole("button", { name: "Open settings" }).click();
    const animations = document.querySelector(".pwa-settings-view")!.getAnimations();
    expect(animations).toHaveLength(1);
    expect(animations[0].effect!.getTiming().duration).toBe(reduced ? 120 : 360);
    await settleAnimations();
  } finally {
    await screen.unmount();
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

test.each([
  { reduced: false, settled: true },
  { reduced: true, settled: true },
  { reduced: false, settled: false },
  { reduced: true, settled: false },
])("restores a mounted mobile navigation on native back during ordinary forward (reduced=$reduced, firstReturnSettled=$settled)", async ({ reduced, settled }) => {
  await page.viewport(390, 700);
  if (reduced) await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const screen = await renderLayout({ events: [], savedHistory: longHistory });
  try {
    await screen.getByRole("button", { name: "Open navigation" }).click();
    await settleAnimations();
    document.querySelector<HTMLElement>(".pwa-session-sheet .pwa-navigation-scroll")!.scrollTop = 120;
    await screen.getByRole("button", { name: "Open settings" }).click();
    await settleAnimations();
    await expect.poll(() => document.querySelector(".pwa-session-sheet")).toBeNull();
    await screen.getByRole("button", { name: "Back to navigation" }).click();
    if (settled) {
      await expect.poll(() => document.querySelector(".pwa-settings-view")).toBeNull();
      await settleAnimations();
    } else {
      // 首次返回还未收尾，相同滚动值/焦点提示不能吞掉下一次返回请求。
      const root = document.querySelector<HTMLElement>(".pwa-root")!;
      await expect.poll(() => {
        const animations = nativePageAnimations(root);
        animations.forEach((animation) => { animation.pause(); animation.currentTime = 60; });
        return animations.length;
      }).toBe(2);
    }
    const sheet = screen.getByRole("dialog", { name: /Workspace/ });
    const drawer = sheet.element();
    const entry = sheet.getByRole("button", { name: "Open settings" });
    const close = sheet.getByRole("button", { name: "Close navigation" });
    const scroll = drawer.querySelector<HTMLElement>(".pwa-navigation-scroll")!;
    expect(scroll.scrollTop).toBe(120);
    await expect.element(entry).toHaveFocus();
    scroll.scrollTop = 240;
    close.element().focus();
    await expect.element(close).toHaveFocus();

    window.history.forward();
    const root = document.querySelector<HTMLElement>(".pwa-root")!;
    await expect.poll(() => root.dataset.view).toBe("settings");
    await expect.poll(() => {
      const animations = nativePageAnimations(root);
      animations.forEach((animation) => { animation.pause(); animation.currentTime = 60; });
      return animations.length;
    }).toBe(2);
    expect(document.querySelector(".pwa-session-sheet")).toBe(drawer);
    expect(scroll.scrollTop).toBe(240);
    nativePopstate(null);
    expect(document.querySelector(".pwa-session-sheet")).toBe(drawer);
    expect(root.dataset.view).toBe("workspace");
    expect(document.querySelector(".pwa-settings-view")).toBeNull();
    expect.soft(scroll.scrollTop).toBe(120);
    await expect.element(entry).toHaveFocus();
    expect(nativePageAnimations(root)).toHaveLength(0);

    // 同一 DOM 上的新请求只消费一次，之后用户操作及 rerender 不应被恢复提示覆盖。
    scroll.scrollTop = 240;
    close.element().focus();
    await screen.rerender(<PwaUiProvider><LayoutHarness events={[]} savedHistory={longHistory} title="Updated Pi" /></PwaUiProvider>);
    await settleAnimations();
    expect(scroll.scrollTop).toBe(240);
    expect(entry.element().hasAttribute("data-autofocus")).toBe(false);
    await expect.element(close).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    // 静止的 entered 状态可为 0s；验证真正退出阶段仍使用正常导航时长。
    await expect.poll(() => getComputedStyle(sheet.element()).transitionDuration).toBe(reduced ? "0.12s" : "0.28s");
    await expect.element(sheet).not.toBeInTheDocument();
  } finally {
    await screen.unmount();
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

test.each(["running", "queued"] as const)("settles a native back synchronously during a $0 enter without stale animation cleanup", macosPr, async (phase) => {
  const screen = await renderLayout({ events: [] });
  try {
    const entry = screen.getByRole("button", { name: "Open settings" });
    await entry.click();
    const settingsState = window.history.state;
    const root = document.querySelector<HTMLElement>(".pwa-root")!;
    const animations = nativePageAnimations(root);
    expect(animations).toHaveLength(2);
    animations.forEach((animation) => {
      if (phase === "queued") animation.finish();
      else { animation.pause(); animation.currentTime = 80; }
    });
    nativePopstate(null);
    expect(root.dataset.view).toBe("workspace");
    expect(root.dataset.viewTransition).toBeUndefined();
    expect(document.querySelector(".pwa-settings-view")).toBeNull();
    expect(animations.every((animation) => animation.playState === "idle")).toBe(true);
    expect(document.activeElement).toBe(entry.element());
    // 在旧 finished Promise 执行前立即反向；旧完成通知不能卸载新设置页。
    nativePopstate(settingsState);
    expect(root.dataset.view).toBe("settings");
    expect(root.dataset.viewTransition).toBeUndefined();
    expect(nativePageAnimations(root)).toHaveLength(0);
    await settleAnimations();
    await expect.element(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveFocus();
    expect(root.dataset.view).toBe("settings");
    expect(nativePageAnimations(root)).toHaveLength(0);
  } finally { await screen.unmount(); }
});

async function settleAnimations() {
  await Promise.allSettled(document.getAnimations().filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity).map((animation) => animation.finished));
  await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
}

test("pushes the desktop settings page over the workspace and restores it through in-page and browser back", async () => {
  const events: string[] = [];
  const screen = await renderLayout({ events });
  const child = screen.getByTestId("stateful-child");
  await child.click();
  const childElement = child.element();
  const previousTitle = document.title;
  const entry = screen.getByRole("button", { name: "Open settings" });
  entry.element().focus();
  await entry.click();
  expect(events).toEqual(["settings:workspace"]);
  const title = screen.getByRole("heading", { level: 1, name: "Settings" });
  // 进入即聚焦页面标题；转场期间两层都可见，设置页从右侧推入。
  await expect.element(title).toHaveFocus();
  const root = document.querySelector<HTMLElement>(".pwa-root")!;
  expect(root.dataset.viewTransition).toBeDefined();
  expect(document.querySelector(".pwa-settings-view")!.getBoundingClientRect().left).toBeGreaterThan(0);
  expect(window.history.state?.piAirSettings?.origin).toEqual({ kind: "workspace" });
  expect(document.title).toBe("Settings · Pi Air");
  await settleAnimations();
  await expect.poll(() => root.dataset.viewTransition).toBeUndefined();
  expect(document.querySelector(".pwa-settings-view")!.getBoundingClientRect().left).toBe(0);
  expect(getComputedStyle(document.querySelector(".pwa-workspace-view")!).visibility).toBe("hidden");
  expect(document.querySelector(".pwa-workspace-view")!.hasAttribute("inert")).toBe(true);
  expect(document.querySelector(".pwa-settings-view .pwa-desktop-navigation")).toBeNull();

  await screen.getByRole("button", { name: "Back to workspace" }).click();
  await expect.element(entry).toHaveFocus();
  await settleAnimations();
  await expect.poll(() => document.querySelector(".pwa-settings-view")).toBeNull();
  expect(document.title).toBe(previousTitle);
  expect(document.querySelector("[data-testid='stateful-child']")).toBe(childElement);
  await expect.element(child).toHaveTextContent("Child count 1");

  // 浏览器前进重新进入设置页（正常进入转场），后退回到工作区。
  window.history.forward();
  await expect.element(title).toHaveFocus();
  await settleAnimations();
  window.history.back();
  await expect.poll(() => document.querySelector(".pwa-settings-view")).toBeNull();
  await expect.element(entry).toHaveFocus();
});

test("returns from settings to the expanded mobile navigation with its scroll position and settings entry focus", macosPr, async () => {
  const events: string[] = [];
  await page.viewport(390, 700);
  const screen = await renderLayout({ events, savedHistory: longHistory });
  await screen.getByRole("button", { name: "Open navigation" }).click();
  const sheet = screen.getByRole("dialog", { name: /Workspace/ });
  await expect.element(sheet).toBeVisible();
  await settleAnimations();
  const scroll = document.querySelector<HTMLElement>(".pwa-session-sheet .pwa-navigation-scroll")!;
  scroll.scrollTop = 120;
  expect(scroll.scrollTop).toBeGreaterThan(0);
  const scrollTop = scroll.scrollTop;
  await screen.getByRole("button", { name: "Open settings" }).click();
  // 导航不先播放关闭动画，也不经过背景关闭请求；推入完成后直接卸载。
  expect(events).toEqual(["settings:navigation"]);
  expect(document.querySelector(".pwa-session-sheet")).not.toBeNull();
  await settleAnimations();
  await expect.poll(() => document.querySelector(".pwa-session-sheet")).toBeNull();
  await expect.element(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveFocus();

  await screen.getByRole("button", { name: "Back to navigation" }).click();
  await expect.poll(() => document.querySelector<HTMLElement>(".pwa-session-sheet .pwa-navigation-scroll")?.scrollTop).toBe(scrollTop);
  const restoredEntry = screen.getByRole("dialog", { name: /Workspace/ }).getByRole("button", { name: "Open settings" });
  await expect.element(restoredEntry).toHaveFocus();
  await settleAnimations();
  await expect.poll(() => document.querySelector(".pwa-settings-view")).toBeNull();
  await expect.element(screen.getByRole("dialog", { name: /Workspace/ })).toBeVisible();
  expect(events).toEqual(["settings:navigation"]);
});

test("the navigation icon slides the drawer in on every open, including after returning from settings", async () => {
  await page.viewport(390, 700);
  const screen = await renderLayout({ events: [] });
  // 逐帧记录导航左缘：随 opened=true 一起挂载时 Mantine 跳过进入过渡，导航会直接停在 0。
  const openAndSample = async () => {
    const lefts: number[] = [];
    let stop = false;
    const tick = () => {
      const sheet = document.querySelector<HTMLElement>(".pwa-session-sheet");
      if (sheet) lefts.push(Math.round(sheet.getBoundingClientRect().left));
      if (!stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    await screen.getByRole("button", { name: "Open navigation" }).click();
    await expect.element(screen.getByRole("dialog", { name: /Workspace/ })).toBeVisible();
    // 过渡在打开后的下一帧才开始，不能用当时的动画列表判断结束；等导航真正到达终点。
    await expect.poll(() => Math.round(document.querySelector<HTMLElement>(".pwa-session-sheet")!.getBoundingClientRect().left)).toBe(0);
    await settleAnimations();
    stop = true;
    return lefts;
  };
  const closeNavigation = async () => {
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector(".pwa-session-sheet")).toBeNull();
  };
  try {
    for (let round = 0; round < 2; round += 1) {
      const lefts = await openAndSample();
      expect(Math.min(...lefts)).toBeLessThan(0);
      await closeNavigation();
    }
    // 从导航进入设置后导航实例被卸载，返回工作区再点图标仍须滑入。
    await screen.getByRole("button", { name: "Open navigation" }).click();
    await expect.element(screen.getByRole("dialog", { name: /Workspace/ })).toBeVisible();
    await screen.getByRole("button", { name: "Open settings" }).click();
    await settleAnimations();
    await screen.getByRole("button", { name: "Back to navigation" }).click();
    await expect.poll(() => document.querySelector(".pwa-settings-view")).toBeNull();
    await settleAnimations();
    await closeNavigation();
    const lefts = await openAndSample();
    expect(Math.min(...lefts)).toBeLessThan(0);
  } finally {
    await screen.unmount();
  }
});

test("desktop main stays flat beside the floating 280px sidebar, while the mobile main stays flush", async () => {
  await page.viewport(1280, 844);
  const screen = await renderLayout({ events: [] });
  await expect.element(screen.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
  const main = document.querySelector<HTMLElement>(".pwa-main")!;
  const layout = document.querySelector<HTMLElement>(".pwa-layout")!;
  const sidebar = document.querySelector<HTMLElement>(".pwa-desktop-navigation .pwa-sidebar")!;
  // 主区四边贴边、直角且无阴影；仅桌面侧栏外框有发丝线。
  const frame = layout.getBoundingClientRect();
  const card = main.getBoundingClientRect();
  expect([card.left - frame.left, card.top - frame.top, frame.right - card.right, frame.bottom - card.bottom].map(Math.round)).toEqual([292, 0, 0, 0]);
  const style = getComputedStyle(main);
  expect(style.borderRadius).toBe("0px");
  const navigationFrame = document.querySelector<HTMLElement>(".pwa-desktop-navigation")!;
  expect(getComputedStyle(navigationFrame).borderRightStyle).toBe("solid");
  expect(Number.parseFloat(getComputedStyle(navigationFrame).borderRightWidth)).toBeGreaterThan(0);
  expect(getComputedStyle(sidebar).borderRightWidth).toBe("0px");
  expect(style.boxShadow).toBe("none");
  expect(getComputedStyle(layout).backgroundColor).not.toBe(getComputedStyle(sidebar).backgroundColor);
  expect(style.backgroundColor).toBe(getComputedStyle(layout).backgroundColor);
  // 收起侧栏：主区贴满窗口，四边不留 panel 底，圆角为 0。
  await screen.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect.element(screen.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
  await expect.poll(() => {
    const flush = main.getBoundingClientRect();
    return [flush.left - frame.left, flush.top - frame.top, frame.right - flush.right, frame.bottom - flush.bottom].map(Math.round);
  }).toEqual([0, 0, 0, 0]);
  await expect.poll(() => getComputedStyle(main).borderRadius).toBe("0px");
  await screen.getByRole("button", { name: "Expand sidebar" }).click();
  await expect.poll(() => Math.round(main.getBoundingClientRect().left - frame.left)).toBe(292);
  await page.viewport(390, 844);
  await expect.poll(() => getComputedStyle(main).borderRadius).toBe("0px");
  const mobile = main.getBoundingClientRect();
  const mobileFrame = layout.getBoundingClientRect();
  expect([mobile.left - mobileFrame.left, mobile.top - mobileFrame.top, mobileFrame.right - mobile.right, mobileFrame.bottom - mobile.bottom].map(Math.round)).toEqual([0, 0, 0, 0]);
});

test("landscape side safe areas are avoided once by the edge-touching layers", async () => {
  const safe = 47;
  await page.viewport(844, 390);
  document.documentElement.style.setProperty("--pwa-safe-left", `${safe}px`);
  document.documentElement.style.setProperty("--pwa-safe-right", `${safe}px`);
  try {
    const screen = await renderLayout({ events: [] });
    const toggle = screen.getByRole("button", { name: "Collapse sidebar" });
    await expect.element(toggle).toBeVisible();
    // 展开：844 - 两侧安全区94 - 外距12 - 主区预算480 = 有效宽258；安全区在面板外消费。
    const navigation = document.querySelector<HTMLElement>(".pwa-desktop-navigation")!;
    expect(Math.round(navigation.getBoundingClientRect().width)).toBe(258);
    const border = Number.parseFloat(getComputedStyle(navigation).borderLeftWidth);
    expect(Math.round(document.querySelector(".pwa-desktop-navigation .pwa-sidebar-brand")!.getBoundingClientRect().left)).toBe(Math.round(safe + 12 + border + 8));
    const main = document.querySelector<HTMLElement>(".pwa-main")!;
    await expect.poll(() => Math.round(main.getBoundingClientRect().left)).toBe(258 + safe + 12);
    expect(Math.round(main.getBoundingClientRect().right)).toBe(844);
    const titleBar = document.querySelector<HTMLElement>(".pwa-title-bar")!;
    expect(getComputedStyle(titleBar).paddingLeft).toBe("20px");
    expect(getComputedStyle(titleBar).paddingRight).toBe(`${8 + safe}px`);
    for (const child of titleBar.children) {
      if (child.getBoundingClientRect().width === 0) continue;
      expect(Math.round(child.getBoundingClientRect().right), child.className).toBeLessThanOrEqual(844 - safe - 8);
    }
    const notices = getComputedStyle(document.querySelector(".pwa-main-notices")!);
    expect([notices.paddingLeft, notices.paddingRight]).toEqual(["0px", `${safe}px`]);
    // 收起：主区贴满窗口，入口、标题区与提示区各自避让一次安全区。
    await toggle.click();
    const expand = screen.getByRole("button", { name: "Expand sidebar" });
    await expect.element(expand).toBeVisible();
    await expect.poll(() => Math.round(expand.element().getBoundingClientRect().left)).toBe(safe + 8);
    await expect.poll(() => [main.getBoundingClientRect().left, main.getBoundingClientRect().right].map(Math.round)).toEqual([0, 844]);
    expect(Math.round(Number.parseFloat(getComputedStyle(titleBar).paddingLeft))).toBe(56 + safe);
    expect(Math.round(Number.parseFloat(getComputedStyle(titleBar).paddingRight))).toBe(8 + safe);
    const collapsedNotices = getComputedStyle(document.querySelector(".pwa-main-notices")!);
    expect([collapsedNotices.paddingLeft, collapsedNotices.paddingRight].map(value => Math.round(Number.parseFloat(value)))).toEqual([safe, safe]);
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-left");
    document.documentElement.style.removeProperty("--pwa-safe-right");
  }
});

test("keeps the desktop safe areas inside the flat main without vertical jumping", async () => {
  const safeTop = 24;
  const safeRight = 47;
  await page.viewport(1024, 768);
  document.documentElement.style.setProperty("--pwa-safe-top", `${safeTop}px`);
  document.documentElement.style.setProperty("--pwa-safe-right", `${safeRight}px`);
  try {
    const screen = await renderLayout({ events: [] });
    await expect.element(screen.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
    const main = document.querySelector<HTMLElement>(".pwa-main")!;
    const heading = document.querySelector<HTMLElement>(".pwa-title-bar-heading")!;
    const actions = document.querySelector<HTMLElement>(".pwa-title-bar-actions")!;
    const headingTop = Math.round(heading.getBoundingClientRect().top);
    const actionsRight = Math.round(actions.getBoundingClientRect().right);
    for (const name of ["Collapse sidebar", "Expand sidebar"]) {
      await screen.getByRole("button", { name }).click();
      const mainTops = new Set<number>();
      const until = performance.now() + 400;
      while (performance.now() < until) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        mainTops.add(Math.round(main.getBoundingClientRect().top));
        // 平铺主区始终贴顶，安全区不再随侧栏收展换手，标题和右侧操作保持原位。
        expect(Math.abs(Math.round(heading.getBoundingClientRect().top) - headingTop)).toBeLessThanOrEqual(1);
        expect(Math.abs(Math.round(actions.getBoundingClientRect().right) - actionsRight)).toBeLessThanOrEqual(1);
      }
      expect([...mainTops]).toEqual([0]);
    }
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-top");
    document.documentElement.style.removeProperty("--pwa-safe-right");
  }
});

function dispatchWorkspaceShortcut(key: string, target: EventTarget = document.body, overrides: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, metaKey: isAppleKeyboard(), ctrlKey: !isAppleKeyboard(), ...overrides });
  target.dispatchEvent(event);
  return event;
}

test("keyboard shortcuts toggle the desktop sidebar through its existing action without remounting content", macosPr, async () => {
  const screen = await renderLayout({ events: [] });
  const child = screen.getByTestId("stateful-child");
  await child.click();
  const element = child.element();
  element.focus();
  const mod = isAppleKeyboard() ? "Meta" : "Control";
  await userEvent.keyboard(`{${mod}>}\\{/${mod}}`);
  await expect.element(screen.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
  expect(child.element()).toBe(element);
  await expect.element(child).toHaveTextContent("Child count 1");
  expect(window.localStorage.getItem("pi-air-sidebar-collapsed")).toBe("true");
  dispatchWorkspaceShortcut("\\");
  await expect.element(screen.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
});

test("keyboard shortcuts open help in the app Portal and Escape restores its valid origin", macosPr, async () => {
  const screen = await renderLayout({ events: [] });
  const child = screen.getByTestId("stateful-child");
  child.element().focus();
  expect(dispatchWorkspaceShortcut("/").defaultPrevented).toBe(true);
  const help = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect.element(help).toBeVisible();
  expect(help.element().closest(".pwa-root")).toBe(document.querySelector(".pwa-root"));
  expect(document.querySelector('[data-shortcut="showHelp"] dd')?.textContent).toBe(shortcutLabel("showHelp"));
  await expect.element(help.getByText(/Messages you send are queued/)).toBeVisible();
  // 帮助本身阻断工作区，不能收起其背后的侧栏或打开设置。
  dispatchWorkspaceShortcut("\\");
  dispatchWorkspaceShortcut(",");
  expect(document.querySelector(".pwa-root")?.getAttribute("data-view")).toBe("workspace");
  expect(document.querySelector(".pwa-root")?.hasAttribute("data-sidebar-collapsed")).toBe(false);
  await expect.poll(() => getComputedStyle(help.element()).opacity).toBe("1");
  await page.screenshot({ path: "../../../../.pi/tmp/desktop-shortcuts-help.png" });
  await userEvent.keyboard("{Escape}");
  await expect.element(help).not.toBeInTheDocument();
  await expect.element(child).toHaveFocus();
});

test.each(["workspace", "settings"] as const)("keyboard shortcuts restore a valid fallback when help opens from body in %s", macosPr, async (view) => {
  const screen = await renderLayout({ events: [] });
  if (view === "settings") {
    dispatchWorkspaceShortcut(",");
    await expect.poll(() => document.querySelector(".pwa-root")?.hasAttribute("data-view-transition")).toBe(false);
    await expect.element(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  }
  const origin = view === "settings"
    ? screen.getByRole("heading", { level: 1, name: "Settings" })
    : screen.getByRole("button", { name: "Collapse sidebar" });
  origin.element().focus();
  (origin.element() as HTMLElement).blur();
  expect(document.activeElement).toBe(document.body);
  dispatchWorkspaceShortcut("/");
  const help = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect.element(help).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(help).not.toBeInTheDocument();
  await expect.element(origin).toHaveFocus();
});

test("keyboard shortcuts answer help on the commit that ends the settings transition", { tags: [...macosPr.tags, "macos-pr-settings-transition"] }, async () => {
  const screen = await renderLayout({ events: [] });
  const root = document.querySelector<HTMLElement>(".pwa-root")!;
  // 转场收尾由动画 promise 触发，属性消失与快捷键监听同步必须在同一次提交内完成；
  // 于是直接在属性变化的首个回调里按键，不受 poll 或下一帧的影响。
  let answered: boolean | null = null;
  let blurred = false;
  const observer = new MutationObserver(() => {
    if (answered !== null || root.dataset.view !== "settings" || root.hasAttribute("data-view-transition")) return;
    const title = document.getElementById("pwa-settings-title")!;
    title.focus();
    title.blur();
    blurred = document.activeElement === document.body;
    answered = dispatchWorkspaceShortcut("/").defaultPrevented;
  });
  observer.observe(root, { attributes: true, attributeFilter: ["data-view-transition"] });
  try {
    dispatchWorkspaceShortcut(",");
    await expect.poll(() => answered).toBe(true);
  } finally {
    observer.disconnect();
  }
  expect(blurred).toBe(true);
  const help = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect.element(help).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(help).not.toBeInTheDocument();
  await expect.element(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveFocus();
});

test("keyboard shortcuts ignore editors, IME, repeats, handled events and extra modifiers", macosPr, async () => {
  await renderLayout({ events: [] });
  const root = document.querySelector<HTMLElement>(".pwa-root")!;
  for (const tag of ["input", "textarea", "select", "div"]) {
    const editor = document.createElement(tag);
    if (tag === "div") editor.contentEditable = "true";
    root.append(editor);
    expect(dispatchWorkspaceShortcut("\\", editor).defaultPrevented, tag).toBe(false);
    expect(root.hasAttribute("data-sidebar-collapsed"), tag).toBe(false);
    editor.remove();
  }
  for (const overrides of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, { shiftKey: true }, { altKey: true }]) {
    expect(dispatchWorkspaceShortcut("/", document.body, overrides).defaultPrevented).toBe(false);
  }
  const handled = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true, metaKey: isAppleKeyboard(), ctrlKey: !isAppleKeyboard() });
  handled.preventDefault();
  document.body.dispatchEvent(handled);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test("keyboard shortcuts pause behind a real computer Popover and recover after Escape", macosPr, async () => {
  const screen = await renderLayout({ events: [] });
  const chooser = document.querySelector<HTMLButtonElement>(".pwa-desktop-navigation .pwa-device-trigger")!;
  chooser.focus();
  await userEvent.click(chooser);
  await expect.poll(() => document.querySelector('.pwa-device-popover[role="dialog"]')).not.toBeNull();
  expect(dispatchWorkspaceShortcut("\\").defaultPrevented).toBe(false);
  expect(document.querySelector(".pwa-root")?.hasAttribute("data-sidebar-collapsed")).toBe(false);
  document.querySelector<HTMLButtonElement>(".pwa-device-panel button")!.focus();
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.querySelector('.pwa-device-panel')).toBeNull();
  dispatchWorkspaceShortcut("\\");
  await expect.element(screen.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
});

test("keyboard shortcuts use the settings route and the clickable help entry shares the same dialog", macosPr, async () => {
  const events: string[] = [];
  const screen = await renderLayout({ events });
  screen.getByTestId("stateful-child").element().focus();
  dispatchWorkspaceShortcut(",");
  await expect.element(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect.poll(() => document.querySelector(".pwa-root")?.hasAttribute("data-view-transition")).toBe(false);
  expect(events).toEqual(["settings:workspace"]);
  expect(dispatchWorkspaceShortcut("\\").defaultPrevented).toBe(false);
  await screen.getByRole("switch", { name: "Enter sends messages" }).click();
  const helpButton = screen.getByRole("button", { name: "Keyboard shortcuts" });
  await helpButton.click();
  const help = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect.element(help).toBeVisible();
  expect(document.querySelector('[data-shortcut="send"] dd')?.textContent).toBe(shortcutLabel("send", false));
  expect(document.querySelector('[data-shortcut="newline"] dd')?.textContent).toBe("Enter");
  expect(document.querySelector('[data-shortcut="sendAlternative"]')).toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.element(help).not.toBeInTheDocument();
  await expect.element(helpButton).toHaveFocus();
  expect(document.querySelector(".pwa-root")?.getAttribute("data-view")).toBe("settings");
});

test.each([
  { width: 1280, native: false, reduced: false },
  { width: 390, native: false, reduced: false },
  { width: 1280, native: true, reduced: false },
  { width: 390, native: true, reduced: false },
  { width: 1280, native: false, reduced: true },
  { width: 390, native: false, reduced: true },
])("keyboard shortcuts close help on settings back and restore route focus ($width px, native=$native, reduced=$reduced)", macosPr, async ({ width, native, reduced }) => {
  await page.viewport(width, 844);
  if (reduced) await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const screen = await renderLayout({ events: [] });
  try {
    if (width < 768) await screen.getByRole("button", { name: "Open navigation" }).click();
    await screen.getByRole("button", { name: "Open settings" }).click();
    await expect.poll(() => document.querySelector(".pwa-root")?.hasAttribute("data-view-transition")).toBe(false);
    const settingsState = window.history.state;
    const helpButton = screen.getByRole("button", { name: "Keyboard shortcuts" });
    await helpButton.click();
    const help = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    await expect.element(help).toBeVisible();
    await expect.poll(() => help.element().contains(document.activeElement)).toBe(true);

    if (native) nativePopstate(null);
    else window.history.back();
    await expect.poll(() => window.history.state?.piAirSettings).toBeUndefined();
    await expect.element(help).not.toBeInTheDocument();
    await expect.poll(() => document.querySelector(".pwa-settings-view")).toBeNull();
    const entry = screen.getByRole("button", { name: "Open settings" });
    await expect.element(entry).toHaveFocus();
    expect(entry.element().closest('[inert], [aria-hidden="true"]')).toBeNull();
    // 返回后的 Tab 必须仍在当前页面／导航中工作，不能被旧帮助的焦点陷阱截走。
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.closest(".pwa-workspace-view")).not.toBeNull();

    if (native) nativePopstate(settingsState);
    else window.history.forward();
    await expect.element(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveFocus();
    await expect.poll(() => document.querySelector(".pwa-root")?.hasAttribute("data-view-transition")).toBe(false);
    await expect.element(help).not.toBeInTheDocument();
    // 再次打开后，普通 Escape 关闭仍返回本次有效入口。
    await helpButton.click();
    await expect.element(help).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(help).not.toBeInTheDocument();
    await expect.element(helpButton).toHaveFocus();
  } finally {
    await screen.unmount();
    if (reduced) await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

test("settings back keeps a focus the user moved during the exit animation at 1280 px", macosPr, async () => {
  await page.viewport(1280, 844);
  const screen = await renderLayout({ events: [] });
  try {
    await screen.getByRole("button", { name: "Open settings" }).click();
    await expect.poll(() => document.querySelector(".pwa-root")?.hasAttribute("data-view-transition")).toBe(false);
    window.history.back();
    // 退出动画期间工作区已解除 inert；模拟键盘用户此时把焦点移到侧栏收展入口。
    await expect.poll(() => document.querySelector(".pwa-workspace-view")?.hasAttribute("inert")).toBe(false);
    expect(document.querySelector(".pwa-settings-view")).not.toBeNull();
    const target = screen.getByRole("button", { name: "Collapse sidebar" }).element();
    target.focus();
    expect(document.activeElement).toBe(target);
    await expect.poll(() => document.querySelector(".pwa-settings-view")).toBeNull();
    await expect.poll(() => document.querySelector(".pwa-root")?.hasAttribute("data-view-transition")).toBe(false);
    // 设置层卸载后的补救聚焦不能覆盖用户已经移动的焦点。
    expect(document.activeElement).toBe(target);
  } finally {
    await screen.unmount();
  }
});

test.each([
  { width: 1280, prior: "body" },
  { width: 1280, prior: "control" },
  { width: 390, prior: "body" },
  { width: 390, prior: "control" },
])("keyboard shortcuts return help focus to the clicked button without pointer autofocus ($width px, $prior)", macosPr, async ({ width, prior }) => {
  await page.viewport(width, 844);
  const screen = await renderLayout({ events: [] });
  if (width < 768) {
    await screen.getByRole("button", { name: "Open navigation" }).click();
    await screen.getByRole("button", { name: "Open settings" }).click();
  } else {
    dispatchWorkspaceShortcut(",");
  }
  await expect.element(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect.poll(() => document.querySelector(".pwa-root")?.hasAttribute("data-view-transition")).toBe(false);
  const previous = prior === "control"
    ? screen.getByRole("switch", { name: "Enter sends messages" }).element()
    : screen.getByRole("heading", { level: 1, name: "Settings" }).element();
  previous.focus();
  if (prior === "body") (previous as HTMLElement).blur();
  const previousFocus = document.activeElement;
  expect(previousFocus).toBe(prior === "body" ? document.body : previous);

  const helpButton = screen.getByRole("button", { name: "Keyboard shortcuts" });
  const trigger = helpButton.element();
  let focusAtClick: Element | null | undefined;
  // 保留真实指针点击，但阻止 Chromium 的按下聚焦，模拟 Safari 不自动聚焦按钮的路径。
  trigger.addEventListener("mousedown", (event) => event.preventDefault(), { once: true });
  trigger.addEventListener("click", () => { focusAtClick = document.activeElement; }, { capture: true, once: true });
  await helpButton.click();
  expect(focusAtClick).toBe(previousFocus);
  const help = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect.element(help).toBeVisible();
  await expect.poll(() => help.element().contains(document.activeElement)).toBe(true);
  if (prior === "body") await userEvent.keyboard("{Escape}");
  else await screen.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(help).not.toBeInTheDocument();
  await expect.element(helpButton).toHaveFocus();
  expect(document.querySelector(".pwa-root")?.getAttribute("data-view")).toBe("settings");
});

test.each([767, 390])("keyboard shortcuts remain inactive in mobile layout at %ipx and help stays clickable", macosPr, async (width) => {
  await page.viewport(width, 844);
  const screen = await renderLayout({ events: [] });
  for (const key of ["\\", ",", "/"]) expect(dispatchWorkspaceShortcut(key).defaultPrevented).toBe(false);
  expect(document.querySelector(".pwa-root")?.getAttribute("data-view")).toBe("workspace");
  await screen.getByRole("button", { name: "Open navigation" }).click();
  await screen.getByRole("button", { name: "Open settings" }).click();
  await expect.poll(() => document.querySelector(".pwa-root")?.hasAttribute("data-view-transition")).toBe(false);
  const helpButton = screen.getByRole("button", { name: "Keyboard shortcuts" });
  await helpButton.click();
  const help = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect.element(help).toBeVisible();
  const box = help.element().getBoundingClientRect();
  expect(Math.round(box.left)).toBeGreaterThanOrEqual(16);
  expect(Math.round(box.right)).toBeLessThanOrEqual(width - 16);
  expect(help.element().scrollWidth).toBeLessThanOrEqual(help.element().clientWidth);
  await expect.poll(() => getComputedStyle(help.element()).opacity).toBe("1");
  await page.screenshot({ path: `../../../../.pi/tmp/desktop-shortcuts-help-mobile-${width}.png` });
  await screen.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(help).not.toBeInTheDocument();
  await expect.element(helpButton).toHaveFocus();
});

// 移动布局不显示侧栏：导航打开时抽屉后登记插槽，提示移入抽屉底部；关闭后回到侧栏位置。
test("moves the runtime notice into the mobile navigation while it is open", async () => {
  await page.viewport(390, 844);
  const screen = await renderLayout({ events: [], runtimeNotice: true });
  const sidebarSlot = document.querySelector(".pwa-desktop-navigation .pwa-navigation-notice-slot");
  const placedIn = (slot: Element | null) => slot !== null && document.querySelector(".pwa-runtime-notice")?.parentElement === slot;
  await expect.poll(() => placedIn(sidebarSlot)).toBe(true);
  expect(document.querySelector(".pwa-main-notices .pwa-runtime-notice")).toBeNull();

  await screen.getByRole("button", { name: "Open navigation" }).click();
  await expect.poll(() => placedIn(document.querySelector(".pwa-session-sheet .pwa-navigation-notice-slot"))).toBe(true);
  await expect.element(screen.getByRole("status", { name: "Offline app mode unavailable" })).toBeVisible();
  const sheet = document.querySelector(".pwa-session-sheet")!.getBoundingClientRect();
  const notice = document.querySelector(".pwa-runtime-notice")!.getBoundingClientRect();
  expect(notice.left).toBeGreaterThanOrEqual(sheet.left);
  expect(notice.right).toBeLessThanOrEqual(sheet.right);
  expect(notice.bottom).toBeLessThanOrEqual(document.querySelector(".pwa-session-sheet-foot")!.getBoundingClientRect().top);
  const dismiss = screen.getByRole("button", { name: "Dismiss PWA notice", exact: true }).element();
  // 抽屉滑入期间按钮仍在移动，等落定后再按坐标命中。
  await expect.poll(() => {
    const box = dismiss.getBoundingClientRect();
    return dismiss.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }).toBe(true);

  await screen.getByRole("button", { name: "Close navigation" }).click();
  await expect.poll(() => placedIn(sidebarSlot)).toBe(true);
});
