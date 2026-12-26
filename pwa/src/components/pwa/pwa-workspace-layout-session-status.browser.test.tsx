import { useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { ConfirmActionDialog } from "./confirm-action-dialog";
import { SessionStatusDrawer } from "./session-status-drawer";
import { useSettingsRoute } from "@/lib/pwa/settings-route";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, render } from "vitest-browser-react";
import { PwaUiProvider } from "./pwa-ui-provider";
import { PwaAppShell } from "./pwa-app-shell";
import { page } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, resetTouch, touch, touchReleaseAtRest } from "@/test/browser/swipe";
import { SessionStatusContent, formatStatusTokens, type SessionStatusProps } from "./session-status";
import type { ProviderQuota } from "@pi-deck/protocol/control";
import { PwaWorkspaceLayout } from "./pwa-workspace-layout";
import { SessionEmptyContent } from "./new-session-workspace";
import "./timeline-content.css";
import { ReaderLayoutContext } from "./reader-layout";
import { PwaMessageActions, PwaStatusError } from "./pwa-app-actions";
import { PwaOperationNotifications } from "./pwa-operation-notifications";
import { createOperationNotificationController, type OperationNotificationController } from "@/lib/pwa/operation-notifications";
import type { SessionStatusView } from "@/lib/pwa/session-status";
import { DESKTOP_LAYOUT_QUERY, MOBILE_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import { SESSION_STATUS_CARD_STORAGE_KEY, useSessionStatusCardPreference } from "@/lib/pwa/session-status-card-preference";

const view: SessionStatusView = { kind: "ready", status: {
  context: { tokens: 84_000, window: 200_000, auto_compact: true, level: "normal" },
  usage: { input: 1_200_000, output: 48_000, cache_read: 840_000, cache_write: 120_000, cost: 0, cache_hit_rate_session: 87.5, cache_hit_rate_latest: 92.4 },
  branch: "feature/session-status", extensions: [{ key: "ci", label: "CI", text: "<b>plain text</b>" }],
} };
const status = { view, title: "Status example", deviceName: "Office", cwd: "/work/pi-deck", identity: "office/session-a" };
const quotaGroupId = "00000000-0000-4000-8000-000000000010";
const providerBinding = { groupId: quotaGroupId, stale: false };
const quotaEntry = (name: string): ProviderQuota => ({ id: "00000000-0000-4000-8000-000000000001", name, value: { kind: "deepseek", balances: [{ currency: "USD", balance: 10 }] } });

function StatusPreferenceToggle() {
  const [, setShow] = useSessionStatusCardPreference();
  return <button type="button" onClick={() => setShow((value) => !value)}>Toggle session status card</button>;
}

function ReaderToggle() {
  const [active, setActive] = useState(false);
  const { setActive: reportActive } = useContext(ReaderLayoutContext)!;
  useLayoutEffect(() => {
    reportActive(active);
    return () => reportActive(false);
  }, [active, reportActive]);
  return <button type="button" onClick={() => setActive((current) => !current)}>Toggle split reader</button>;
}

function Layout({ children, overlays = null, realSettings = false, statusAvailable = true, statusView = view, notifications, togglePreference = false, toggleReader = false, chatMode = false, unpaired = false, quotaSource, savedStatus, identity = status.identity }: { children?: ReactNode; overlays?: ReactNode; realSettings?: boolean; statusAvailable?: boolean; statusView?: SessionStatusView; notifications?: OperationNotificationController; togglePreference?: boolean; toggleReader?: boolean; chatMode?: boolean; unpaired?: boolean; quotaSource?: SessionStatusProps["quotaSource"]; savedStatus?: SessionStatusProps["saved"]; identity?: string }) {
  const settings = useSettingsRoute();
  const chat = chatMode ? { computerFilter: { deviceId: null, onChange() {} }, sessions: [], selectedKey: null, busy: false, onNew() {}, onRefresh() {}, onSelect() {}, onStop() {}, onResume() {} } : undefined;
  return <PwaWorkspaceLayout unpaired={unpaired} sessionStatus={statusAvailable ? { ...status, identity, view: statusView, saved: savedStatus, providerBinding: quotaSource ? providerBinding : undefined, quotaSource } : undefined} navigation={{ chat, devices: [], endpoints: [], history: [], activeDeviceId: null, activeEndpointId: null, selectedHistoryId: null, snapshotReady: true, pairingPresence: {}, onPair() {}, onSettings() {}, onSelectDevice() {}, onSelectEndpoint() {}, onSelectHistory() {}, onRename() {}, onRemove() {} }} titleBar={{ title: status.title, showTitle: !chatMode || statusAvailable, prefix: chatMode ? "Office · pi-deck" : undefined }} toast={<PwaStatusError message="Conversation could not be updated" onDismiss={() => {}} />} operationNotifications={notifications ? <PwaOperationNotifications controller={notifications} /> : null} settingsRoute={realSettings ? settings.route : { open: false, change: 0, animate: false, origin: null }} onOpenSettings={settings.openSettings} onSettingsBack={settings.closeSettings} renderSettings={() => <h2>Settings content</h2>} overlays={overlays} closeBackgroundOverlay={close => close()}>
    {/* 与正式会话共用消息内边距、浮动 footer、Composer 卡片和 Latest，不给夹具另造居中规则。 */}
    <div className="pwa-message-list">{children ?? <div data-reading-content>Conversation{togglePreference ? <StatusPreferenceToggle /> : null}{toggleReader ? <ReaderToggle /> : null}</div>}</div>
    <div className="pwa-chat-footer">
      <PwaMessageActions show showLatest showRetry={false} unreadOutput={0} onRetry={() => {}} onLatest={() => {}} />
      <div className="pwa-composer"><div className="pwa-composer-card">Composer</div></div>
    </div>
  </PwaWorkspaceLayout>;
}

async function renderLayout(props: Parameters<typeof Layout>[0] = {}) {
  return render(<PwaUiProvider><PwaAppShell runtimeNotice={null}><Layout {...props} /></PwaAppShell></PwaUiProvider>);
}

function holdAnimationFrames() {
  const request = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  const pending = new Map<number, FrameRequestCallback>();
  const requestSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => {
    const id = request(() => {});
    pending.set(id, callback);
    return id;
  });
  const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => {
    pending.delete(id);
    cancel(id);
  });
  return () => {
    requestSpy.mockRestore();
    cancelSpy.mockRestore();
    for (const callback of pending.values()) callback(performance.now());
    pending.clear();
  };
}

function observeStatusSideEffects() {
  const push = vi.spyOn(window.history, "pushState");
  const locks: MutationRecord[] = [];
  const observer = new MutationObserver(records => locks.push(...records));
  observer.observe(document.body, { attributes: true, attributeFilter: ["data-scroll-locked"], attributeOldValue: true });
  return {
    assertUnused() {
      locks.push(...observer.takeRecords());
      expect(push.mock.calls.some(([state]) => state?.piDeckSessionStatus)).toBe(false);
      expect(push.mock.calls.filter(([state]) => state?.piDeckSettings)).toHaveLength(1);
      expect(locks).toHaveLength(0);
      expect(document.body.hasAttribute("data-scroll-locked")).toBe(false);
    },
    restore() { observer.disconnect(); push.mockRestore(); },
  };
}

beforeEach(() => {
  window.localStorage.removeItem("pi-deck-sidebar-collapsed");
  window.localStorage.removeItem("pi-deck-sidebar-width");
  window.localStorage.removeItem(SESSION_STATUS_CARD_STORAGE_KEY);
});

afterEach(async () => {
  await resetTouch();
  await cleanup();
  await expect.poll(() => window.history.state?.piDeckSessionStatus).toBeUndefined();
  if (window.history.state?.piDeckSettings) window.history.back();
  await expect.poll(() => window.history.state?.piDeckSettings).toBeUndefined();
  await page.viewport(1280, 900);
});

test("formats the terminal token bands and renders extension status as plain text", async () => {
  expect([999, 1200, 48_000, 1_200_000, 12_000_000].map(formatStatusTokens)).toEqual(["999", "1.2k", "48k", "1.2M", "12M"]);
  const screen = await renderPwa(<SessionStatusContent status={status} />);
  await expect.element(screen.getByText("42.0%")).toBeVisible();
  await expect.element(screen.getByText("$0.000")).toBeVisible();
  await screen.getByRole("button", { name: /^Usage/ }).click();
  await expect.element(screen.getByText("87.5%")).toBeVisible();
  await expect.element(screen.getByText("92.4%")).toBeVisible();
  expect(document.querySelector(".pwa-session-status-content b")).toBeNull();
  await expect.element(screen.getByText("<b>plain text</b>")).toBeVisible();
});

function layoutElement(selector: string) {
  return document.querySelector<HTMLElement>(selector)!;
}

function center(selector: string) {
  const box = layoutElement(selector).getBoundingClientRect();
  return box.left + box.width / 2;
}

function pixels(value: number) {
  return Math.round(value) || 0;
}

async function expectLane(visible: boolean) {
  // 让位可能先于侧栏网格结束；下一次改窗口宽度前需等真实网格收尾，避免人为制造中途反向。
  await expect.poll(() => layoutElement(".pwa-layout").getAnimations().length).toBe(0);
  const reserve = visible ? 272 : 0;
  await expect.poll(() => {
    const main = layoutElement(".pwa-main");
    const mainStyle = getComputedStyle(main);
    const safeLeft = parseFloat(mainStyle.getPropertyValue("--pwa-main-safe-left"));
    const safeRight = parseFloat(mainStyle.getPropertyValue("--pwa-main-safe-right"));
    const body = getComputedStyle(layoutElement(".pwa-workspace-body"));
    const notices = getComputedStyle(layoutElement(".pwa-main-notices"));
    const mainBox = main.getBoundingClientRect();
    const laneCenter = (mainBox.left + safeLeft + mainBox.right - safeRight - reserve) / 2;
    const reading = layoutElement("[data-reading-content]").getBoundingClientRect();
    // 消息列表固定预留滚动条位置：经典滚动条（如 Linux CI）在右侧占宽，覆盖式滚动条为 0。按实测宽度还原阅读列。
    const list = layoutElement(".pwa-message-list");
    const gutter = list.offsetWidth - list.clientWidth;
    return {
      visible: main.hasAttribute("data-session-status-card"),
      reserve: main.style.getPropertyValue("--pwa-status-reserve"),
      padding: Math.round(parseFloat(body.paddingRight)),
      noticeRight: Math.round(parseFloat(notices.right)),
      readingWidth: Math.round(reading.width + gutter),
      readingCenter: pixels(reading.left + (reading.width + gutter) / 2 - laneCenter),
      composerWidth: Math.round(layoutElement(".pwa-composer-card").getBoundingClientRect().width),
      centers: [".pwa-composer-card", ".pwa-latest-button", ".pwa-status-error"].map(selector => pixels(center(selector) - laneCenter)),
      gapDifference: pixels(reading.left - mainBox.left - safeLeft - (mainBox.right - safeRight - reserve - reading.right - gutter)),
      safeRight: Math.round(parseFloat(body.paddingRight) - safeRight),
    };
  }, { timeout: 5000 }).toEqual({
    visible, reserve: `${reserve}px`,
    padding: Math.round(parseFloat(getComputedStyle(layoutElement(".pwa-main")).getPropertyValue("--pwa-main-safe-right"))) + reserve,
    noticeRight: reserve, readingWidth: 680, readingCenter: 0, composerWidth: 680, centers: [0, 0, 0],
    gapDifference: 0, safeRight: reserve,
  });
}

test("desktop reading, composer, Latest, error and Toast share the fixed status lane", async () => {
  await page.viewport(1600, 900);
  const notifications = createOperationNotificationController();
  await renderLayout({ notifications });
  expect(layoutElement(".pwa-root").hasAttribute("data-sidebar-collapsed")).toBe(false);
  await expectLane(true);
  const main = layoutElement(".pwa-main");
  expect(Math.round(center(".pwa-composer-card") - (main.getBoundingClientRect().left + main.clientWidth / 2))).toBe(-136);
  const card = layoutElement(".pwa-session-status-card").getBoundingClientRect();
  expect(Math.round(card.width)).toBe(248);
  expect(Math.round(main.getBoundingClientRect().right - card.right)).toBe(12);
  expect(Math.round(card.top - layoutElement(".pwa-title-bar").getBoundingClientRect().bottom)).toBe(24);
  expect(Math.round(card.left - layoutElement(".pwa-message-list").getBoundingClientRect().right)).toBe(12);
  notifications.show("model_set-error");
  await expect.poll(() => document.querySelector(".pwa-operation-notification")).not.toBeNull();
  await expect.poll(() => Math.round(center(".pwa-operation-notification") - center(".pwa-composer-card"))).toBe(0);
});

test("desktop hysteresis retains both directions at 1002 and crosses only 992 / 1012", async () => {
  await page.viewport(1284, 900);
  const screen = await renderLayout();
  await expectLane(true);
  // 默认侧栏占 292px；第一次测量主区恰为 992 即显示。
  await page.viewport(1294, 900);
  await expectLane(true);
  await page.viewport(1283, 900);
  await expectLane(false);
  await page.viewport(1294, 900);
  await expectLane(false);
  await page.viewport(1303, 900);
  await expectLane(false);
  await page.viewport(1304, 900);
  await expectLane(true);
  await screen.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
  await expectLane(true);
  await page.viewport(992, 900);
  await expectLane(true);
  await page.viewport(991, 900);
  await expectLane(false);
  await page.viewport(1002, 900);
  await expectLane(false);
  await page.viewport(1012, 900);
  await expectLane(true);
  await page.viewport(1200, 900);
  await expectLane(true);
  await screen.getByRole("button", { name: "Expand sidebar", exact: true }).click();
  await expectLane(false);
});

test("safe areas are deducted once and a taller title keeps the card below it", async () => {
  await page.viewport(1600, 900);
  const screen = await renderLayout();
  const root = layoutElement(".pwa-root");
  root.style.setProperty("--pwa-safe-left", "30px");
  root.style.setProperty("--pwa-safe-right", "47px");
  await expectLane(true);
  expect(Math.round(layoutElement(".pwa-main").getBoundingClientRect().right - layoutElement(".pwa-session-status-card").getBoundingClientRect().right)).toBe(12 + 47);
  const title = layoutElement(".pwa-title-bar");
  title.style.minHeight = "120px";
  await expect.poll(() => Math.round(layoutElement(".pwa-session-status-card").getBoundingClientRect().top - title.getBoundingClientRect().bottom)).toBe(24);
  await screen.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
  await expectLane(true);
  await page.viewport(1069, 900);
  await expectLane(true);
  await page.viewport(1068, 900);
  await expectLane(false);
});

test("window resize and sidebar width changes run real lane and card opacity transitions", async () => {
  await page.viewport(1200, 900);
  const screen = await renderLayout();
  await expectLane(false);
  await screen.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
  await expectLane(true);
  const main = layoutElement(".pwa-main");
  const body = layoutElement(".pwa-workspace-body");
  const notices = layoutElement(".pwa-main-notices");
  const card = layoutElement(".pwa-session-status-card");
  const grid = getComputedStyle(layoutElement(".pwa-layout"));
  for (const element of [body, notices]) {
    expect(getComputedStyle(element).transitionDuration).toBe(grid.transitionDuration);
    expect(getComputedStyle(element).transitionTimingFunction).toBe(grid.transitionTimingFunction);
  }
  const transitions: string[] = [];
  const record = (event: Event) => {
    const transition = event as TransitionEvent;
    if (event.target === body) transitions.push(`body:${transition.propertyName}`);
    if (event.target === notices) transitions.push(`notices:${transition.propertyName}`);
    if (event.target === card) transitions.push(`card:${transition.propertyName}`);
  };
  main.addEventListener("transitionrun", record);
  try {
    await page.viewport(991, 900);
    await expectLane(false);
    expect(main.hasAttribute("data-session-status-instant")).toBe(false);
    expect(transitions).toEqual(expect.arrayContaining(["body:padding-right", "notices:right", "card:opacity"]));
    transitions.length = 0;
    await page.viewport(1012, 900);
    await expectLane(true);
    expect(transitions).toEqual(expect.arrayContaining(["body:padding-right", "notices:right", "card:opacity"]));
    await page.viewport(1200, 900);
    await expectLane(true);
    transitions.length = 0;
    // 拖动门禁不应禁用状态列过渡；直接改变同一个宽度输入，避免鼠标时钟影响断言。
    const root = layoutElement(".pwa-root");
    root.setAttribute("data-sidebar-resizing", "");
    try {
      await screen.getByRole("button", { name: "Expand sidebar", exact: true }).click();
      await expectLane(false);
      expect(transitions).toEqual(expect.arrayContaining(["body:padding-right", "notices:right", "card:opacity"]));
    } finally { root.removeAttribute("data-sidebar-resizing"); }
  } finally { main.removeEventListener("transitionrun", record); }
});

test("desktop card follows the persisted switch in the same tab with lane transitions", async () => {
  await page.viewport(1600, 900);
  const screen = await renderLayout({ togglePreference: true });
  await expectLane(true);
  const main = layoutElement(".pwa-main");
  const transitions: string[] = [];
  const record = (event: Event) => {
    const transition = event as TransitionEvent;
    if (event.target === layoutElement(".pwa-workspace-body")) transitions.push(`body:${transition.propertyName}`);
    if (event.target === layoutElement(".pwa-main-notices")) transitions.push(`notices:${transition.propertyName}`);
    if (event.target instanceof HTMLElement && event.target.classList.contains("pwa-session-status-card")) transitions.push(`card:${transition.propertyName}`);
  };
  main.addEventListener("transitionrun", record);
  try {
    await screen.getByRole("button", { name: "Toggle session status card", exact: true }).click();
    await expectLane(false);
    expect(window.localStorage.getItem(SESSION_STATUS_CARD_STORAGE_KEY)).toBe("false");
    expect(transitions).toEqual(expect.arrayContaining(["body:padding-right", "notices:right", "card:opacity"]));
    await expect.poll(() => document.querySelector(".pwa-session-status-card"), { timeout: 5000 }).toBeNull();
    transitions.length = 0;
    await screen.getByRole("button", { name: "Toggle session status card", exact: true }).click();
    await expectLane(true);
    expect(window.localStorage.getItem(SESSION_STATUS_CARD_STORAGE_KEY)).toBe("true");
    expect(transitions).toEqual(expect.arrayContaining(["body:padding-right", "notices:right", "card:opacity"]));
  } finally { main.removeEventListener("transitionrun", record); }
});

test("mobile status keeps its top-bar trigger and drawer with the desktop card switched off", async () => {
  window.localStorage.setItem(SESSION_STATUS_CARD_STORAGE_KEY, "false");
  await page.viewport(390, 700);
  const screen = await renderLayout();
  const main = layoutElement(".pwa-main");
  await expect.poll(() => main.style.getPropertyValue("--pwa-status-reserve")).toBe("0px");
  expect(main.hasAttribute("data-session-status-card")).toBe(false);
  expect(document.querySelector(".pwa-session-status-card")).toBeNull();
  await screen.getByRole("button", { name: "Session status", exact: true }).click();
  await expect.element(page.getByRole("dialog", { name: "Session status", exact: true })).toBeVisible();
});

test("desktop card subscribes only in the visible lane and reopens after settings", async () => {
  await page.viewport(1200, 900);
  const entry = quotaEntry("Account quota");
  const close = vi.fn();
  const subscribe = vi.fn<NonNullable<SessionStatusProps["quotaSource"]>["subscribe"]>((_group, update) => {
    update({ kind: "reset", ids: [entry.id] });
    update({ kind: "item", entry, refreshing: false });
    return { close, async refresh() {} };
  });
  const screen = await renderLayout({ realSettings: true, quotaSource: { scope: "session", subscribe } });
  await expectLane(false);
  expect(subscribe).not.toHaveBeenCalled();
  await page.viewport(1600, 900);
  await expect.element(screen.getByText("Account quota")).toBeVisible();
  expect(subscribe.mock.calls.map(([group]) => group)).toEqual([quotaGroupId]);
  await screen.getByRole("button", { name: "Open settings", exact: true }).click();
  await expect.poll(() => layoutElement(".pwa-workspace-view").inert).toBe(true);
  expect(subscribe).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
  window.history.back();
  await expect.poll(() => subscribe.mock.calls.map(([group]) => group)).toEqual([quotaGroupId, quotaGroupId]);
});

test("split reader and drawer reuse visible results without overlapping subscriptions", async () => {
  await page.viewport(1600, 900);
  const entry = quotaEntry("Shared balance");
  let live = 0;
  let peak = 0;
  const subscribe = vi.fn<NonNullable<SessionStatusProps["quotaSource"]>["subscribe"]>((_group, update) => {
    peak = Math.max(peak, ++live);
    update({ kind: "reset", ids: [entry.id] });
    if (subscribe.mock.calls.length === 1) update({ kind: "item", entry, refreshing: false });
    return { close() { live--; }, async refresh() {} };
  });
  const screen = await renderLayout({ chatMode: true, toggleReader: true, quotaSource: { scope: "session", subscribe } });
  const toggle = screen.getByRole("button", { name: "Toggle split reader" });
  const drawer = page.getByRole("dialog", { name: "Session status" });
  for (let i = 0; i < 2; i++) {
    await expect.element(screen.getByText("Shared balance")).toBeVisible();
    await expect.poll(() => live).toBe(1);
    await toggle.click();
    await expect.poll(() => live).toBe(0);
    await screen.getByRole("button", { name: "Session status", exact: true }).click();
    await expect.poll(() => live).toBe(1);
    await expect.element(drawer.getByText("Shared balance")).toBeVisible();
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => live).toBe(0);
    await expect.element(drawer).not.toBeInTheDocument();
    await toggle.click();
  }
  await expect.poll(() => live).toBe(1);
  expect(subscribe).toHaveBeenCalledTimes(5);
  expect(peak).toBe(1);
});

test("drawer preserves displayed quotas through exit and drops quota updates after close", async () => {
  await page.viewport(390, 700);
  const entry = quotaEntry("Current account");
  const accepted = Promise.withResolvers<void>();
  const refresh = vi.fn(() => accepted.promise);
  const close = vi.fn();
  const subscribe = vi.fn<NonNullable<SessionStatusProps["quotaSource"]>["subscribe"]>((_group, update) => {
    update({ kind: "reset", ids: [entry.id] });
    update({ kind: "item", entry, refreshing: false });
    return { close, refresh };
  });
  const screen = await renderLayout({ chatMode: true, quotaSource: { scope: "session", subscribe } });
  const trigger = screen.getByRole("button", { name: "Session status", exact: true });
  await expect.element(trigger).toBeVisible();
  expect(subscribe).not.toHaveBeenCalled();
  await trigger.click();
  const drawer = page.getByRole("dialog", { name: "Session status", exact: true });
  await expect.element(drawer.getByText("Current account")).toBeVisible();
  const element = drawer.element();
  // 首帧仅左侧内容进入视口，右端刷新按钮仍在屏幕外；也不能把入场位移误判为下方的退场。
  await expect.poll(() => [element.getBoundingClientRect().right, element.getAnimations().length]).toEqual([window.innerWidth, 0]);
  await drawer.getByRole("button", { name: "Refresh quotas" }).click();
  expect(refresh).toHaveBeenCalledTimes(1);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.poll(() => element.getAnimations().some((animation) => animation instanceof CSSTransition && animation.transitionProperty === "transform")).toBe(true);
  expect(close).toHaveBeenCalledTimes(1);
  subscribe.mock.calls[0][1]({ kind: "item", entry: quotaEntry("Late account"), refreshing: false });
  accepted.resolve();
  await Promise.resolve();
  expect(element.textContent).toContain("Current account");
  expect(element.textContent).not.toContain("Late account");
  await expect.element(drawer).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
  await trigger.click();
  await expect.element(drawer.getByText("Current account")).toBeVisible();
  expect(subscribe.mock.calls.map(([group]) => group)).toEqual([quotaGroupId, quotaGroupId]);
});

test("empty state keeps measuring the width latch and leaving a session fades before unmount", async () => {
  await page.viewport(1284, 900);
  const fixture = (available: boolean) => <PwaUiProvider><PwaAppShell runtimeNotice={null}><Layout statusAvailable={available} /></PwaAppShell></PwaUiProvider>;
  const screen = await render(fixture(false));
  await expectLane(false);
  expect(document.querySelector(".pwa-session-status-card")).toBeNull();
  // 没有会话时初次主区 992 仍使 latch 进入 fit，主区 1002 打开会话即可让位。
  await page.viewport(1294, 900);
  await screen.rerender(fixture(true));
  await expectLane(true);
  const root = layoutElement(".pwa-root");
  root.style.setProperty("--pwa-duration-fade", "1s");
  await screen.rerender(fixture(false));
  const leaving = layoutElement(".pwa-session-status-card");
  expect(leaving.dataset.presence).toBe("leaving");
  expect(leaving.inert).toBe(true);
  expect(leaving.getAttribute("aria-hidden")).toBe("true");
  expect(leaving.querySelector(".pwa-session-status-content")).toBeNull();
  expect(getComputedStyle(leaving).visibility).toBe("visible");
  await expect.poll(() => leaving.getAnimations().length).toBeGreaterThan(0);
  await expect.poll(() => document.querySelector(".pwa-session-status-card"), { timeout: 5000 }).toBeNull();
  await expectLane(false);
  await screen.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
  await expectLane(false);
  await page.viewport(991, 900);
  await expectLane(false);
  await page.viewport(1002, 900);
  await screen.rerender(fixture(true));
  await expectLane(false);
  await page.viewport(1012, 900);
  await expectLane(true);
});

test("all view kinds keep the same named card shell and lane while stale live values disappear immediately", async () => {
  await page.viewport(1600, 900);
  const fixture = (statusView: SessionStatusView) => <PwaUiProvider><PwaAppShell runtimeNotice={null}><Layout statusView={statusView} /></PwaAppShell></PwaUiProvider>;
  const screen = await render(fixture(view));
  await expectLane(true);
  const card = layoutElement(".pwa-session-status-card");
  expect(card.getAttribute("aria-label")).toBe("Session status");
  expect(card.querySelector("h2")).toBeNull();
  const shellBox = card.getBoundingClientRect();
  const reserveWrites: MutationRecord[] = [];
  const main = layoutElement(".pwa-main");
  const observer = new MutationObserver(records => reserveWrites.push(...records));
  observer.observe(main, { attributes: true, attributeFilter: ["style", "data-session-status-card"] });
  try {
    for (const kind of ["offline", "loading", "unsupported", "unavailable"] as const) {
      await screen.rerender(fixture(view));
      expect(card.textContent).toContain("42.0%");
      await screen.rerender(fixture({ kind }));
      expect(layoutElement(".pwa-session-status-card")).toBe(card);
      expect(card.querySelector("h2")).toBeNull();
      expect(card.textContent).not.toContain("42.0%");
      expect(card.textContent).not.toContain("1.2M");
      expect(card.textContent).not.toContain("$0.000");
      expect(card.querySelector('[role="status"]')).toBeNull();
      expect(card.textContent).toBe("");
      const box = card.getBoundingClientRect();
      expect([box.left, box.top, box.width].map(Math.round)).toEqual([shellBox.left, shellBox.top, shellBox.width].map(Math.round));
      await expectLane(true);
    }
    reserveWrites.push(...observer.takeRecords());
    expect(reserveWrites).toHaveLength(0);
  } finally { observer.disconnect(); }
});

test.each([
  ["loading", "offline"],
  ["offline", "loading"],
] as const)("switches from %s to %s without drawing lifecycle copy or duplicating the title", async (from, to) => {
  await page.viewport(1600, 900);
  const fixture = (statusView: SessionStatusView) => <PwaUiProvider><PwaAppShell runtimeNotice={null}><Layout statusView={statusView} /></PwaAppShell></PwaUiProvider>;
  const screen = await render(fixture({ kind: from }));
  await expectLane(true);
  layoutElement(".pwa-root").style.setProperty("--pwa-duration-fade", "1s");
  const card = layoutElement(".pwa-session-status-card");
  expect(card.textContent).toBe("");
  await screen.rerender(fixture({ kind: to }));
  expect(layoutElement(".pwa-session-status-card")).toBe(card);
  expect(card.querySelector('[role="status"]')).toBeNull();
  expect(card.textContent).toBe("");
  await expectLane(true);
});

test("chat keeps the desktop lane without a session; only the preference or breakpoint releases it", async () => {
  await page.viewport(1440, 900);
  const fixture = (available: boolean) => <PwaUiProvider><PwaAppShell runtimeNotice={null}><Layout chatMode togglePreference statusAvailable={available} /></PwaAppShell></PwaUiProvider>;
  const screen = await render(fixture(false));
  const main = layoutElement(".pwa-main");
  const body = layoutElement(".pwa-workspace-body");
  const notices = layoutElement(".pwa-main-notices");
  const original = layoutElement(".pwa-session-status-card");
  expect(original.textContent).toBe("");
  const title = layoutElement(".pwa-title-bar");
  const position = () => [".pwa-title-bar-heading", "[data-reading-content]", ".pwa-composer-card"].map(selector => layoutElement(selector).getBoundingClientRect().left);
  const initial = position();
  // 空草稿也要预留标题位置，首发或切回已有会话时不应触发侧栏的平移动画。
  expect(initial[0]).toBeCloseTo(initial[2], 0);
  for (const available of [true, false]) {
    await screen.rerender(fixture(available));
    expect(Boolean(title.querySelector(".pwa-title-bar-name"))).toBe(available);
    expect(title.getAnimations().some(a => a instanceof CSSTransition && a.transitionProperty === "padding-left")).toBe(false);
    expect(layoutElement(".pwa-session-status-card")).toBe(original);
    expect(main.hasAttribute("data-chat-status-card")).toBe(true);
    expect(position()).toEqual(initial);
    expect(body.getAnimations()).toHaveLength(0);
  }
  await page.viewport(1280, 900);
  await expect.poll(() => main.hasAttribute("data-chat-status-card")).toBe(false);
  expect(main.querySelector(".pwa-session-status-trigger")).toBeNull();
  const toggle = screen.getByRole("button", { name: "Toggle session status card", exact: true });
  await toggle.click();
  await page.viewport(1440, 900);
  await expect.poll(() => document.querySelector(".pwa-session-status-card")).toBeNull();
  await expect.poll(() => main.getAnimations().length).toBe(0);
  const from = parseFloat(getComputedStyle(body).paddingRight);
  layoutElement(".pwa-root").style.setProperty("--pwa-sidebar-motion", "1s");
  await toggle.click();
  expect(main.hasAttribute("data-chat-status-card")).toBe(true);
  const card = layoutElement(".pwa-session-status-card");
  const transition = (element: HTMLElement, property: string) => element.getAnimations().find(animation => animation instanceof CSSTransition && animation.transitionProperty === property);
  const motion = [transition(main, "--pwa-chat-status-progress"), transition(card, "opacity")];
  expect(motion.map(animation => animation?.effect?.getTiming().duration)).toEqual([1000, 1000]);
  for (const animation of motion) animation!.currentTime = 500;
  const during = parseFloat(getComputedStyle(body).paddingRight);
  const opacity = parseFloat(getComputedStyle(card).opacity);
  expect(during).toBeGreaterThan(from);
  expect(during).toBeLessThan(from + 296);
  expect(parseFloat(getComputedStyle(notices).right)).toBeCloseTo(during - from, 0);
  const [heading, row, composer] = position();
  expect(row).toBeCloseTo(heading!, 0);
  expect(composer).toBeCloseTo(heading!, 0);
  expect(card.getBoundingClientRect().left - layoutElement(".pwa-composer-card").getBoundingClientRect().right).toBeGreaterThanOrEqual(48);
  expect(opacity).toBeGreaterThan(0);
  expect(opacity).toBeLessThan(1);
  for (const animation of motion) animation!.finish();
  expect(parseFloat(getComputedStyle(body).paddingRight)).toBe(from + 296);
  expect(Math.round(card.getBoundingClientRect().left - layoutElement(".pwa-composer-card").getBoundingClientRect().right)).toBe(48);
});

test.each([true, false])("wide desktop restores the card preference %s after split and keeps full status available", async (pinned) => {
  await page.viewport(1440, 900);
  window.localStorage.setItem(SESSION_STATUS_CARD_STORAGE_KEY, String(pinned));
  const notifications = createOperationNotificationController();
  const screen = await renderLayout({ chatMode: true, toggleReader: true, notifications });
  const main = layoutElement(".pwa-main");
  const body = layoutElement(".pwa-workspace-body");
  const root = layoutElement(".pwa-root");
  const reserve = () => parseFloat(getComputedStyle(body).paddingRight);
  const entry = screen.getByRole("button", { name: "Session status", exact: true });
  await expect.poll(reserve).toBe(pinned ? 296 : 0);
  if (pinned) await expect.element(entry).not.toBeInTheDocument();
  else await expect.element(entry).toHaveAttribute("aria-description", "Used 42.0%");
  const toggle = screen.getByRole("button", { name: "Toggle split reader" });
  await toggle.click();
  await expect.poll(() => root.hasAttribute("data-reader-split")).toBe(true);
  await expect.poll(reserve).toBe(0);
  await expect.poll(() => document.querySelector(".pwa-session-status-card")).toBeNull();
  await expect.element(entry).toHaveAttribute("aria-description", "Used 42.0%");
  expect(entry.element().textContent).toBe("");
  expect(entry.element().querySelector("svg")?.getAttribute("data-level")).toBe("normal");
  notifications.show("model_set-error");
  await expect.poll(() => document.querySelector(".pwa-operation-notification")).not.toBeNull();
  await expect.poll(() => [".pwa-operation-notification", ".pwa-latest-button", ".pwa-status-error", ".pwa-composer-card"].map(selector => pixels(center(selector) - center(".pwa-main")))).toEqual([0, 0, 0, 0]);
  await entry.click();
  const drawer = page.getByRole("dialog", { name: "Session status", exact: true });
  await expect.element(drawer.getByText("42.0%")).toBeVisible();
  expect(root.hasAttribute("data-reader-split")).toBe(true);
  drawer.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.element(drawer).not.toBeInTheDocument();
  await expect.element(entry).toHaveFocus();
  notifications.clearAction("model_set");
  await expect.poll(() => document.querySelector(".pwa-operation-notification")).toBeNull();
  await toggle.click();
  await expect.poll(() => main.hasAttribute("data-chat-status-card")).toBe(pinned);
  await expect.poll(reserve).toBe(pinned ? 296 : 0);
  expect(root.hasAttribute("data-reader-split")).toBe(false);
  expect(localStorage.getItem(SESSION_STATUS_CARD_STORAGE_KEY)).toBe(String(pinned));
  if (pinned) await expect.element(entry).not.toBeInTheDocument();
  else await expect.element(entry).toHaveAttribute("aria-description", "Used 42.0%");
});

test("only unpaired onboarding hides the chat card; paired new sessions and uncached history keep it", async () => {
  await page.viewport(1440, 900);
  const fixture = (unpaired: boolean, available = false, statusView: SessionStatusView = { kind: "loading" }) => <PwaUiProvider><PwaAppShell runtimeNotice={null}>
    <Layout chatMode unpaired={unpaired} statusAvailable={available} statusView={statusView} />
  </PwaAppShell></PwaUiProvider>;
  const screen = await render(fixture(true));
  const main = layoutElement(".pwa-main");
  expect(main.hasAttribute("data-chat-status-card")).toBe(false);
  expect(document.querySelector(".pwa-session-status-card")).toBeNull();
  expect(center(".pwa-composer-card")).toBe(center(".pwa-main"));
  await screen.rerender(fixture(false));
  await expect.poll(() => Math.round(parseFloat(getComputedStyle(layoutElement(".pwa-workspace-body")).paddingRight))).toBe(296);
  const card = layoutElement(".pwa-session-status-card");
  expect(card.textContent).toBe("");
  for (const kind of ["loading", "unavailable", "offline"] as const) {
    await screen.rerender(fixture(false, true, { kind }));
    expect(layoutElement(".pwa-session-status-card")).toBe(card);
    expect(main.hasAttribute("data-chat-status-card")).toBe(true);
    await expect.poll(() => layoutElement(".pwa-status-size").getBoundingClientRect().height).toBe(12);
  }
  await screen.rerender(fixture(true));
  await expect.poll(() => document.querySelector(".pwa-session-status-card")).toBeNull();
  await expect.poll(() => center(".pwa-composer-card") - center(".pwa-main")).toBe(0);
});

test("status top follows the three message gaps without following transient notices", async () => {
  await page.viewport(1440, 900);
  await renderLayout({ chatMode: true });
  const root = layoutElement(".pwa-root");
  const app = layoutElement(".pwa-app-shell");
  const main = layoutElement(".pwa-main");
  const list = layoutElement(".pwa-message-list");
  const gap = () => layoutElement(".pwa-session-status-card").getBoundingClientRect().top - layoutElement(".pwa-title-bar").getBoundingClientRect().bottom;
  expect(gap()).toBe(24);
  const worktree = document.createElement("div");
  worktree.className = "pwa-worktree-source";
  list.prepend(worktree);
  expect(gap()).toBe(12);
  app.toggleAttribute("data-compact-height", true);
  expect(gap()).toBe(8);
  expect(parseFloat(getComputedStyle(list).paddingTop) - parseFloat(root.style.getPropertyValue("--pwa-top-notices-space") || "0")).toBe(8);
  app.removeAttribute("data-compact-height");
  main.toggleAttribute("data-composer-budget", true);
  expect(gap()).toBe(8);
  main.removeAttribute("data-composer-budget");
  worktree.remove();
  layoutElement(".pwa-status-error").style.height = "150px";
  await new Promise(requestAnimationFrame);
  expect(gap()).toBe(24);
});

for (const width of [390, 1100]) test(`status drawer uses a panel surface, visible title and scroll edge at ${width}px`, async () => {
  await page.viewport(width, 900);
  const screen = await renderLayout({ chatMode: true });
  await screen.getByRole("button", { name: "Session status", exact: true }).click();
  await expect.element(page.getByRole("dialog", { name: "Session status", exact: true })).toBeVisible();
  const head = layoutElement(".pwa-session-status-head");
  const drawer = layoutElement(".pwa-session-status-drawer");
  const body = layoutElement(".pwa-session-status-body");
  expect(head.getBoundingClientRect().height).toBe(width < 768 ? 48 : 76);
  const panel = getComputedStyle(layoutElement(".pwa-root")).getPropertyValue("--pwa-panel").trim();
  const backdrop = getComputedStyle(layoutElement(".pwa-root")).getPropertyValue("--pwa-status-backdrop").trim();
  expect(backdrop).toBe(panel);
  expect(getComputedStyle(drawer).backgroundColor).toBe(getComputedStyle(head).backgroundColor);
  expect(getComputedStyle(head, "::after").opacity).toBe("0");
  body.setAttribute("data-scroll-edge", "");
  await expect.poll(() => getComputedStyle(head, "::after").opacity).toBe("1");
  body.removeAttribute("data-scroll-edge");
  await expect.poll(() => getComputedStyle(head, "::after").opacity).toBe("0");
});

test("empty status has neither a trigger nor a swipe-open path", async () => {
  await page.viewport(390, 700);
  await enableTouch();
  const screen = await renderLayout({ chatMode: true, statusView: { kind: "offline" }, savedStatus: {} });
  await expect.element(screen.getByRole("button", { name: "Session status" })).not.toBeInTheDocument();
  await touch("touchStart", [{ x: 300, y: 350, id: 1 }]);
  for (const x of [285, 70]) {
    await touch("touchMove", [{ x, y: 350, id: 1 }]);
    await new Promise(requestAnimationFrame);
    expect(document.querySelector(".pwa-session-status-drawer")).toBeNull();
  }
  await touchReleaseAtRest();
  await new Promise(requestAnimationFrame);
  expect(document.querySelector(".pwa-session-status-drawer")).toBeNull();
  expect(window.history.state?.piDeckSessionStatus).toBeUndefined();
});

test("open drawer keeps the same session during a slow reconnect but releases on confirmed empty or replacement", async () => {
  await page.viewport(390, 700);
  const fixture = (statusView: SessionStatusView, identity = "A") => <PwaUiProvider><PwaAppShell runtimeNotice={null}>
    <Layout chatMode statusView={statusView} identity={identity} />
  </PwaAppShell></PwaUiProvider>;
  const screen = await render(fixture(view));
  const trigger = screen.getByRole("button", { name: "Session status" });
  const drawer = page.getByRole("dialog", { name: "Session status" });
  for (const target of ["A", "B"]) {
    await screen.rerender(fixture(view));
    await trigger.click();
    await expect.element(drawer.getByText("42.0%")).toBeVisible();
    await screen.rerender(fixture({ kind: "loading" }));
    await expect.element(drawer.getByText("42.0%")).toBeVisible();
    await screen.rerender(fixture({ kind: target === "A" ? "offline" : "loading" }, target));
    expect(document.body.textContent).not.toContain("42.0%");
    await expect.element(drawer).not.toBeInTheDocument();
    expect(document.body.hasAttribute("data-scroll-locked")).toBe(false);
  }
});

test("narrow desktop offers an icon-only status entry when occupancy is unknown", async () => {
  await page.viewport(1100, 900);
  const screen = await renderLayout({ chatMode: true, statusView: { kind: "offline" }, savedStatus: { model: "Recorded model" } });
  const entry = screen.getByRole("button", { name: "Session status", exact: true });
  await expect.element(entry).toBeVisible();
  expect(entry.element().textContent).toBe("");
  expect(entry.element().querySelector("svg")?.getAttribute("data-level")).toBe("unknown");
  expect(entry.element().querySelector(".pwa-session-status-pie-fill")).toBeNull();
  await entry.click();
  const drawer = page.getByRole("dialog", { name: "Session status", exact: true });
  await expect.element(drawer.getByText("Recorded model")).toBeVisible();
  await expect.element(drawer.getByText("Status example")).not.toBeInTheDocument();
  await expect.element(drawer.getByText("Session is offline.")).not.toBeInTheDocument();
});

for (const width of [390, 1100]) test(`saved status opens in the existing drawer with a shared pie and no visible badge at ${width}px`, async () => {
  await page.viewport(width, 900);
  if (view.kind !== "ready") throw new Error("Expected ready fixture");
  const screen = await renderLayout({ chatMode: true, statusView: { kind: "offline" }, savedStatus: {
    model: "Recorded model", thinking: "high", lastStatus: {
      context: view.status.context, usage: view.status.usage, branch: "fix/recorded", updatedAt: Date.UTC(2026, 11, 23, 4, 25),
    },
  } });
  const trigger = screen.getByRole("button", { name: "Session status", exact: true });
  await expect.element(trigger).toBeVisible();
  expect(trigger.element().textContent).toBe("");
  await expect.element(trigger).toHaveAttribute("aria-description", "Used 42.0%");
  const pie = trigger.element().querySelector("svg")?.outerHTML;
  await trigger.click();
  const drawer = page.getByRole("dialog", { name: "Session status", exact: true });
  await expect.element(drawer.getByText("Recorded model")).toBeVisible();
  expect(drawer.element().querySelector(".pwa-session-status-pie")?.outerHTML).toBe(pie);
  await expect.element(drawer.getByText("42.0%")).toBeVisible();
  expect(document.body.hasAttribute("data-scroll-locked")).toBe(true);
  drawer.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.element(drawer).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
  expect(document.body.hasAttribute("data-scroll-locked")).toBe(false);
});

test("status height holds for feedback and incomplete quota rows, then shrinks smoothly", async () => {
  await page.viewport(1600, 900);
  const subscribe = vi.fn<NonNullable<SessionStatusProps["quotaSource"]>["subscribe"]>(() => ({ close() {}, async refresh() {} }));
  const source = { scope: "quota", subscribe };
  const fixture = (statusView: SessionStatusView) => <PwaUiProvider><PwaAppShell runtimeNotice={null}><Layout chatMode statusView={statusView} quotaSource={source} /></PwaAppShell></PwaUiProvider>;
  const screen = await render(fixture(view));
  const entry = quotaEntry("Initial account");
  const ids = [entry.id, quotaGroupId];
  await expect.poll(() => subscribe.mock.calls.length).toBe(1);
  const update = subscribe.mock.calls[0][1];
  update({ kind: "reset", ids });
  update({ kind: "item", entry, refreshing: false });
  update({ kind: "item", entry: { ...entry, name: "Second account", id: ids[1] }, refreshing: false });
  await expect.element(screen.getByText("Second account")).toBeVisible();
  const card = layoutElement(".pwa-session-status-card");
  const box = layoutElement(".pwa-status-size");
  const height = () => card.getBoundingClientRect().height;
  const settled = () => Math.abs(box.getBoundingClientRect().height - layoutElement(".pwa-status-body").getBoundingClientRect().height) < 1 && !box.getAnimations().length;
  await expect.poll(settled).toBe(true);
  const full = height();
  for (const kind of ["loading", "unavailable"] as const) {
    await screen.rerender(fixture({ kind }));
    expect(card.textContent).not.toContain("42.0%");
    expect(height()).toBe(full);
    expect(box.getAnimations()).toHaveLength(0);
  }
  await screen.rerender(fixture(view));
  await expect.poll(() => subscribe.mock.calls.length).toBe(2);
  const next = subscribe.mock.calls[1][1];
  next({ kind: "reset", ids: [entry.id] });
  await expect.element(screen.getByText("Checking quotas…")).toBeVisible();
  await new Promise(requestAnimationFrame);
  expect(height()).toBe(full);
  expect(box.getAnimations()).toHaveLength(0);
  layoutElement(".pwa-root").style.setProperty("--pwa-duration-content", "1s");
  next({ kind: "item", entry, refreshing: false });
  await expect.poll(() => box.getAnimations().length).toBe(1);
  const shrink = box.getAnimations()[0]!;
  shrink.pause();
  shrink.currentTime = 250;
  const middle = height();
  expect(middle).toBeLessThan(full);
  shrink.finish();
  expect(height()).toBeLessThan(middle);
  expect(settled()).toBe(true);
});

test("a different saved session releases the held height and can fold while offline", async () => {
  await page.viewport(1600, 900);
  const saved = { model: "Second model", thinking: "high" };
  const fixture = (statusView: SessionStatusView, identity: string, savedStatus?: SessionStatusProps["saved"]) => <PwaUiProvider>
    <PwaAppShell runtimeNotice={null}><Layout statusView={statusView} identity={identity} savedStatus={savedStatus} /></PwaAppShell>
  </PwaUiProvider>;
  const screen = await render(fixture(view, "session-a"));
  await screen.getByRole("button", { name: /^Usage/ }).click();
  const box = layoutElement(".pwa-status-size");
  const body = layoutElement(".pwa-status-body");
  const height = () => box.getBoundingClientRect().height;
  const settled = () => !box.getAnimations({ subtree: true }).some(a => a instanceof CSSTransition) && Math.abs(height() - body.getBoundingClientRect().height) < 1;
  await expect.poll(settled).toBe(true);
  const original = height();
  await screen.rerender(fixture({ kind: "unavailable" }, "session-a", saved));
  await expect.element(screen.getByText("Second model")).toBeVisible();
  expect(height()).toBe(original);
  await screen.getByRole("button", { name: /^Model/ }).click();
  await expect.poll(settled).toBe(true);
  expect(height()).toBeLessThan(original);
  await screen.rerender(fixture(view, "session-a"));
  await expect.poll(settled).toBe(true);
  await screen.rerender(fixture({ kind: "offline" }, "session-b", saved));
  await expect.poll(settled).toBe(true);
  expect(height()).toBeLessThan(original);
  await expect.element(screen.getByRole("button", { name: /^Model/ })).toHaveAttribute("aria-expanded", "false");
});

test("manual folds follow the detail height even while quotas are loading, without restarting the subscription", async () => {
  await page.viewport(1536, 910);
  const subscribe = vi.fn<NonNullable<SessionStatusProps["quotaSource"]>["subscribe"]>(() => ({ close() {}, async refresh() {} }));
  const screen = await renderLayout({ chatMode: true, quotaSource: { scope: "quota", subscribe } });
  await expect.element(screen.getByText("Checking quotas…")).toBeVisible();
  const card = layoutElement(".pwa-session-status-card");
  const box = layoutElement(".pwa-status-size");
  const body = layoutElement(".pwa-status-body");
  const height = (element: HTMLElement) => element.getBoundingClientRect().height;
  const settled = () => !box.getAnimations({ subtree: true }).some(animation => animation instanceof CSSTransition)
    && Math.abs(height(box) - height(body)) < 1;
  await expect.poll(settled).toBe(true);
  const top = card.getBoundingClientRect().top;
  const initial = height(card);
  const toggle = screen.getByRole("button", { name: /^Usage/ });
  await toggle.click();
  await expect.poll(settled).toBe(true);
  const expanded = height(card);
  expect(expanded).toBeGreaterThan(initial);
  layoutElement(".pwa-root").style.setProperty("--pwa-duration-collapse-out", "1s");
  await toggle.click();
  const fold = document.getElementById(toggle.element().getAttribute("aria-controls")!)!;
  const animation = fold.getAnimations().find(a => a instanceof CSSTransition && a.transitionProperty === "grid-template-rows")!;
  animation.pause();
  animation.currentTime = 250;
  await expect.poll(() => Math.abs(height(box) - height(body))).toBeLessThan(1);
  expect(height(card)).toBeLessThan(expanded);
  expect(height(card)).toBeGreaterThan(initial);
  expect(box.getAnimations()).toHaveLength(0);
  await toggle.click();
  await expect.poll(settled).toBe(true);
  expect(height(card)).toBeCloseTo(expanded, 0);
  // 只有上面的中间帧需要拉长动画；恢复正常时长，避免 1s 收起与 poll 超时同帧竞速。
  layoutElement(".pwa-root").style.removeProperty("--pwa-duration-collapse-out");
  await screen.getByRole("button", { name: /^Model/ }).click();
  await expect.poll(settled).toBe(true);
  expect(height(card)).toBeLessThan(expanded);
  expect(card.getBoundingClientRect().top).toBe(top);
  expect(subscribe).toHaveBeenCalledTimes(1);
});

test("chat centers reading, gap and card together while keeping the native scrollbar at the work area's right edge", async () => {
  await page.viewport(1680, 900);
  const notifications = createOperationNotificationController();
  const screen = await renderLayout({ chatMode: true, togglePreference: true, notifications });
  const main = layoutElement(".pwa-main");
  const list = layoutElement(".pwa-message-list");
  const content = layoutElement("[data-reading-content]");
  const composer = layoutElement(".pwa-composer-card");
  const root = layoutElement(".pwa-root");
  content.style.height = "2400px";
  const check = async (width: number, left: number, gap: number, safeRight = 0, readingWidth = 680) => {
    await page.viewport(width, 900);
    await expect.poll(() => {
      const area = main.getBoundingClientRect();
      const lane = composer.getBoundingClientRect();
      const card = layoutElement(".pwa-session-status-card").getBoundingClientRect();
      const row = content.getBoundingClientRect();
      return [lane.left - area.left, lane.width, card.left - lane.right, card.width,
        row.left - lane.left, row.width + list.offsetWidth - list.clientWidth - lane.width,
        list.getBoundingClientRect().right - area.right + safeRight, list.scrollWidth - list.clientWidth,
        layoutElement(".pwa-title-bar-heading").getBoundingClientRect().left - lane.left,
        center(".pwa-latest-button") - center(".pwa-composer-card"), center(".pwa-status-error") - center(".pwa-composer-card")].map(pixels);
    }).toEqual([left, readingWidth, gap, 248, 0, 0, 0, 0, 0, 0, 0]);
  };
  await check(1680, 212, 48);
  const toggle = screen.getByRole("button", { name: "Toggle session status card", exact: true });
  await toggle.click();
  await expect.poll(() => main.querySelector(".pwa-session-status-card")).toBeNull();
  await expect.poll(() => center(".pwa-composer-card") - center(".pwa-main")).toBe(0);
  await toggle.click();
  await expect.poll(() => main.getAnimations().length).toBe(0);
  await check(1576, 160, 48);
  await check(1440, 92, 48);
  await check(1281, 20, 33);
  root.style.setProperty("--pwa-sidebar-width", "360px");
  await check(1281, 20, 32, 0, 601);
  root.style.removeProperty("--pwa-sidebar-width");
  await check(1440, 92, 48);
  root.style.setProperty("--pwa-sidebar-motion", "1s");
  await screen.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
  const motion = layoutElement(".pwa-layout").getAnimations().find(animation => animation instanceof CSSTransition && animation.transitionProperty === "grid-template-columns")!;
  motion.pause();
  for (const time of [80, 200, 500]) {
    motion.currentTime = time;
    const lane = composer.getBoundingClientRect();
    expect(layoutElement(".pwa-session-status-card").getBoundingClientRect().left - lane.right).toBeCloseTo(48, 0);
    expect(content.getBoundingClientRect().left).toBeCloseTo(lane.left, 0);
    expect(list.getBoundingClientRect().right).toBeCloseTo(main.getBoundingClientRect().right, 0);
  }
  motion.finish();
  await check(1920, 472, 48);
  root.style.setProperty("--pwa-safe-left", "30px");
  root.style.setProperty("--pwa-safe-right", "46px");
  await check(1680, 344, 48, 46);
  notifications.show("model_set-error");
  await expect.poll(() => pixels(center(".pwa-operation-notification") - center(".pwa-composer-card"))).toBe(0);
  // 设置页独占整个视口，不沿用聊天阅读列。
  root.dataset.view = "settings";
  await page.viewport(1281, 900);
  await expect.poll(() => center(".pwa-operation-notification")).toBeCloseTo((1281 + 30 - 46) / 2, 0);
});

test("the live empty hint keeps its bounds while leaving a narrow desktop reading column", async () => {
  await page.viewport(1281, 900);
  await renderLayout({ chatMode: true, children: <div className="pwa-chat-empty-slot"><SessionEmptyContent /></div> });
  layoutElement(".pwa-root").style.setProperty("--pwa-sidebar-width", "360px");
  await expect.poll(() => layoutElement(".pwa-composer-card").offsetWidth).toBe(601);
  const hint = layoutElement(".pwa-chat-new-content");
  const before = hint.getBoundingClientRect();
  layoutElement(".pwa-chat-empty-slot").toggleAttribute("data-leaving", true);
  const after = hint.getBoundingClientRect();
  expect(getComputedStyle(hint).position).toBe("absolute");
  expect([after.left, after.width]).toEqual([before.left, before.width]);
});

test("chat scrolls through both margins, leaving the footer, scrollbar and tall card independently reachable", async () => {
  await page.viewport(1680, 228);
  await renderLayout({ chatMode: true });
  const list = layoutElement(".pwa-message-list");
  const card = layoutElement(".pwa-session-status-card");
  layoutElement("[data-reading-content]").style.height = "2400px";
  const box = list.getBoundingClientRect();
  const panel = card.getBoundingClientRect();
  for (const x of [box.left + 16, box.right - 16]) {
    for (const y of [box.top + 90, box.bottom - 28]) expect(document.elementFromPoint(x, y)?.closest(".pwa-message-list")).toBe(list);
  }
  expect(document.elementFromPoint(panel.left + 20, panel.bottom - 16)?.closest(".pwa-session-status-card")).toBe(card);
  list.scrollTop = 900;
  expect(list.scrollTop).toBe(900);
  expect(card.getBoundingClientRect().top).toBe(panel.top);
  await expect.poll(() => card.scrollHeight - card.clientHeight).toBeGreaterThan(0);
  card.scrollTop = card.scrollHeight;
  expect(card.scrollTop).toBeGreaterThan(0);
  expect(list.scrollTop).toBe(900);
});

test("desktop chat heading follows the reading lane as sidebar and status card visibility change", async () => {
  await page.viewport(1600, 900);
  const screen = await renderLayout({ chatMode: true, togglePreference: true });
  const start = (selector: string) => layoutElement(selector).getBoundingClientRect().left;
  const expectAligned = async () => {
    await expect.poll(() => Math.max(...[".pwa-title-bar-name", ".pwa-title-bar-heading .pwa-title-bar-project", ".pwa-composer-card"]
      .map(selector => Math.abs(start(selector) - start("[data-reading-content]"))))).toBeLessThan(1);
  };
  await expectAligned();
  const stickyRight = layoutElement(".pwa-title-bar-actions").getBoundingClientRect().right;
  await screen.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
  await expectAligned();
  await screen.getByRole("button", { name: "Toggle session status card", exact: true }).click();
  await expect.poll(() => layoutElement(".pwa-main").hasAttribute("data-chat-status-card")).toBe(false);
  await expectAligned();
  expect(layoutElement(".pwa-title-bar-actions").getBoundingClientRect().right).toBeCloseTo(stickyRight);
  await screen.getByRole("button", { name: "Expand sidebar", exact: true }).click();
  await expect.poll(() => layoutElement(".pwa-root").hasAttribute("data-sidebar-collapsed")).toBe(false);
  await expectAligned();
});

test("mobile left-swipe preview rolls back without history, then commits and closes by system Back", async () => {
  await page.viewport(390, 700);
  await enableTouch();
  const subscribe = vi.fn<NonNullable<SessionStatusProps["quotaSource"]>["subscribe"]>((_group, update) => {
    update({ kind: "reset", ids: [] });
    return { close() {}, async refresh() {} };
  });
  await renderLayout({ quotaSource: { scope: "session", subscribe } });
  const point = { x: 300, y: 350, id: 1 };
  const move = async (x: number) => {
    await touch("touchMove", [{ ...point, x }]);
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  };
  await touch("touchStart", [point]);
  await move(285);
  await move(245);
  await expect.poll(() => document.querySelector(".pwa-session-status-drawer")?.hasAttribute("data-swipe-drag")).toBe(true);
  expect(window.history.state?.piDeckSessionStatus).toBeUndefined();
  expect(document.querySelector(".pwa-session-status-drawer")?.contains(document.activeElement)).toBe(false);
  await touchReleaseAtRest();
  await expect.poll(() => document.querySelector(".pwa-session-status-drawer")).toBeNull();
  expect(subscribe).not.toHaveBeenCalled();
  await touch("touchStart", [point]);
  await move(285);
  await move(70);
  await touchReleaseAtRest();
  await expect.poll(() => window.history.state?.piDeckSessionStatus).toBe(true);
  await expect.poll(() => document.querySelector(".pwa-session-status-drawer")?.hasAttribute("data-swipe-drag")).toBe(false);
  await expect.poll(() => subscribe.mock.calls.map(([group]) => group)).toEqual([quotaGroupId]);
  window.history.back();
  await expect.poll(() => document.querySelector(".pwa-session-status-drawer")).toBeNull();
});

test("crossing to desktop before the opening frame leaves settings and mobile drawers usable", async () => {
  await page.viewport(390, 700);
  const screen = await renderLayout({ realSettings: true });
  const resumeFrames = holdAnimationFrames();
  const effects = observeStatusSideEffects();
  try {
    try {
      // 原生点击同步进入真实布局入口，冻结挂载收起态和正式打开之间的那一帧。
      (screen.getByRole("button", { name: "Session status", exact: true }).element() as HTMLButtonElement).click();
      expect(window.history.state?.piDeckSessionStatus).toBeUndefined();
      await page.viewport(1280, 700);
      await expect.poll(() => window.matchMedia(DESKTOP_LAYOUT_QUERY).matches).toBe(true);
    } finally {
      resumeFrames();
    }
    await screen.getByRole("button", { name: "Open settings", exact: true }).click();
    await expect.poll(() => Boolean(window.history.state?.piDeckSettings)).toBe(true);
    effects.assertUnused();
  } finally {
    effects.restore();
  }
  window.history.back();
  await expect.poll(() => document.querySelector(".pwa-settings-view")).toBeNull();
  await page.viewport(390, 700);
  await screen.getByRole("button", { name: "Open navigation", exact: true }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  document.querySelector<HTMLButtonElement>(".pwa-session-sheet .mantine-Drawer-close")!.click();
  await expect.poll(() => document.querySelector(".pwa-session-sheet")).toBeNull();
  const trigger = screen.getByRole("button", { name: "Session status", exact: true });
  (trigger.element() as HTMLButtonElement).focus();
  await trigger.click();
  await expect.element(page.getByRole("dialog", { name: "Session status", exact: true })).toBeVisible();
  await expect.poll(() => window.history.state?.piDeckSessionStatus).toBe(true);
  document.querySelector<HTMLButtonElement>(".pwa-session-status-drawer .mantine-Drawer-close")!.click();
  await expect.poll(() => document.querySelector(".pwa-session-status-drawer")).toBeNull();
  expect(window.history.state?.piDeckSessionStatus).toBeUndefined();
  expect(document.body.hasAttribute("data-scroll-locked")).toBe(false);
  expect(document.activeElement).toBe(trigger.element());
});

test("the opening frame discards a no-longer-mobile instance before a media change notification", async () => {
  await page.viewport(390, 700);
  const screen = await renderLayout({ realSettings: true });
  const resumeFrames = holdAnimationFrames();
  const effects = observeStatusSideEffects();
  const matchMedia = window.matchMedia.bind(window);
  let mobile = true;
  const mediaSpy = vi.spyOn(window, "matchMedia").mockImplementation(query => {
    const media = matchMedia(query);
    if (!mobile && query === MOBILE_LAYOUT_QUERY) Object.defineProperty(media, "matches", { value: false });
    return media;
  });
  try {
    (screen.getByRole("button", { name: "Session status", exact: true }).element() as HTMLButtonElement).click();
    // 只改变回调读取到的实时结果，不给已登记的 MediaQueryList 派发 change。
    mobile = false;
    resumeFrames();
    mediaSpy.mockRestore();
    await page.viewport(1280, 700);
    await screen.getByRole("button", { name: "Open settings", exact: true }).click();
    await expect.poll(() => Boolean(window.history.state?.piDeckSettings)).toBe(true);
    effects.assertUnused();
  } finally {
    mediaSpy.mockRestore();
    resumeFrames();
    effects.restore();
  }
  window.history.back();
  await expect.poll(() => document.querySelector(".pwa-settings-view")).toBeNull();
});

test("a settings request during the unopened status frame is handed off once without status side effects", async () => {
  await page.viewport(390, 700);
  const screen = await renderLayout({ realSettings: true });
  const resumeFrames = holdAnimationFrames();
  const effects = observeStatusSideEffects();
  try {
    (screen.getByRole("button", { name: "Session status", exact: true }).element() as HTMLButtonElement).click();
    // 工作区入口与桌面快捷键共用 requestSettings；在一帧窗口内同步登记请求。
    document.querySelector<HTMLButtonElement>(".pwa-desktop-navigation .pwa-nav-settings")!.click();
    await expect.poll(() => Boolean(window.history.state?.piDeckSettings)).toBe(true);
    effects.assertUnused();
  } finally {
    resumeFrames();
    effects.restore();
  }
  await expect.poll(() => document.querySelector(".pwa-settings-view")).not.toBeNull();
  expect(window.history.state?.piDeckSessionStatus).toBeUndefined();
  window.history.back();
  await expect.poll(() => document.querySelector(".pwa-settings-view")).toBeNull();
});

test("crossing to desktop releases status history and the next settings route survives", async () => {
  await page.viewport(390, 700);
  const screen = await renderLayout({ realSettings: true });
  await screen.getByRole("button", { name: "Session status", exact: true }).click();
  await expect.poll(() => window.history.state?.piDeckSessionStatus).toBe(true);
  await page.viewport(1280, 700);
  await expect.poll(() => document.querySelector(".pwa-session-status-drawer")).toBeNull();
  await expect.poll(() => window.history.state?.piDeckSessionStatus).toBeUndefined();
  await screen.getByRole("button", { name: "Open settings", exact: true }).click();
  await expect.poll(() => Boolean(window.history.state?.piDeckSettings)).toBe(true);
  expect(window.history.state?.piDeckSessionStatus).toBeUndefined();
  window.history.back();
  await expect.poll(() => window.history.state?.piDeckSettings).toBeUndefined();
});

test("losing the active session while status is open releases history, scroll lock and navigation", async () => {
  await page.viewport(390, 700);
  const fixture = (available: boolean) => <PwaUiProvider><PwaAppShell runtimeNotice={null}><Layout statusAvailable={available} /></PwaAppShell></PwaUiProvider>;
  const screen = await render(fixture(true));
  await screen.getByRole("button", { name: "Session status", exact: true }).click();
  await expect.poll(() => window.history.state?.piDeckSessionStatus).toBe(true);
  await screen.rerender(fixture(false));
  expect(screen.getByText("<b>plain text</b>").query()).toBeNull();
  await expect.poll(() => window.history.state?.piDeckSessionStatus).toBeUndefined();
  await expect.poll(() => document.querySelector(".pwa-session-status-drawer")).toBeNull();
  expect(document.body.hasAttribute("data-scroll-locked")).toBe(false);
  await screen.getByRole("button", { name: "Open navigation", exact: true }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
});

test("an upper confirmation consumes Escape without closing status", async () => {
  function Harness() {
    const [opened, setOpened] = useState(true);
    const [confirm, setConfirm] = useState(false);
    return <><SessionStatusDrawer {...status} opened={opened} gesture={null} onClose={() => setOpened(false)} onExitTransitionEnd={() => {}} /><button onClick={() => setConfirm(true)}>Show confirmation</button><ConfirmActionDialog action={confirm ? { kind: "clear-local-data" } : null} pending={false} onConfirm={() => {}} onClose={() => setConfirm(false)} /></>;
  }
  const screen = await renderPwa(<Harness />);
  await expect.poll(() => window.history.state?.piDeckSessionStatus).toBe(true);
  (screen.getByRole("button", { name: "Show confirmation" }).element() as HTMLButtonElement).click();
  await expect.poll(() => document.querySelectorAll('[role="dialog"]').length).toBe(2);
  document.querySelector<HTMLElement>('.pwa-confirm-dialog button')?.focus();
  document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.poll(() => document.querySelectorAll('[role="dialog"]').length).toBe(1);
  expect(window.history.state?.piDeckSessionStatus).toBe(true);
  document.querySelector<HTMLElement>('.pwa-session-status-drawer button')?.click();
  await expect.poll(() => window.history.state?.piDeckSessionStatus).toBeUndefined();
});

test("the card and reopened drawer share one fold choice, while Escape closes the full name first", async () => {
  await page.viewport(1600, 900);
  if (view.kind !== "ready") throw new Error("Expected ready fixture");
  const model = "Synthetic long model name that stays truncated in the card and in the narrow drawer";
  const screen = await renderLayout({ chatMode: true, statusView: { ...view, status: { ...view.status,
    model: { id: "demo", provider: "demo", name: model, reasoning: true, vision: false, context_window: 200_000 },
  } } });
  const disclosureName = `Model ${model}`;
  await screen.getByRole("button", { name: disclosureName, exact: true }).click();
  await expect.element(screen.getByRole("button", { name: disclosureName, exact: true })).toHaveAttribute("aria-expanded", "false");
  await page.viewport(390, 750);
  const trigger = screen.getByRole("button", { name: /Session status/ });
  await trigger.click();
  const drawer = page.getByRole("dialog", { name: "Session status" });
  const toggle = drawer.getByRole("button", { name: disclosureName, exact: true });
  const name = drawer.getByRole("button", { name: model, exact: true });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(name).toBeVisible();
  await name.click();
  const tooltip = page.getByRole("tooltip");
  await expect.element(tooltip).toHaveTextContent(model);
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.element(tooltip).not.toBeInTheDocument();
  await expect.element(name).toHaveFocus();
  await expect.element(drawer).toBeVisible();
  document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.element(drawer).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
  await trigger.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  const usage = drawer.getByRole("button", { name: /^Usage/ });
  await usage.click();
  await expect.element(usage).toHaveAttribute("aria-expanded", "true");
  await drawer.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(drawer).not.toBeInTheDocument();
  await page.viewport(1600, 900);
  await expect.element(screen.getByRole("button", { name: disclosureName, exact: true })).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByRole("button", { name: /^Usage/ })).toHaveAttribute("aria-expanded", "true");
});

test("mobile status owns one history entry, closes on Escape, and restores its trigger", async () => {
  await page.viewport(390, 700);
  const screen = await renderLayout();
  const trigger = screen.getByRole("button", { name: "Session status", exact: true });
  (trigger.element() as HTMLElement).focus();
  await trigger.click();
  const drawer = page.getByRole("dialog", { name: "Session status" });
  await expect.element(drawer).toBeVisible();
  await expect.poll(() => window.history.state?.piDeckSessionStatus).toBe(true);
  expect(drawer.element().closest(".pwa-root")).not.toBeNull();
  const title = drawer.getByText("Session status", { exact: true }).element();
  expect(title.classList.contains("pwa-sr-only")).toBe(false);
  expect(title.getBoundingClientRect().width).toBeGreaterThan(1);
  await expect.element(drawer.getByText("Session status", { exact: true })).toBeVisible();
  await expect.element(drawer.getByRole("button", { name: "Close" })).toBeVisible();
  await expect.poll(() => document.body.hasAttribute("data-scroll-locked")).toBe(true);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.element(drawer).not.toBeInTheDocument();
  await expect.poll(() => document.body.hasAttribute("data-scroll-locked")).toBe(false);
  await expect.element(trigger).toHaveFocus();
});
