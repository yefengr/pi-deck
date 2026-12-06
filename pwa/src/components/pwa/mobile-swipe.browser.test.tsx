import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { Menu } from "@mantine/core";
import { enableTouch, pointer, resetTouch, syntheticCapture, syntheticSwipe, touch, touchDrag, touchOrigin, touchTap } from "@/test/browser/swipe";
import { useSettingsRoute } from "@/lib/pwa/settings-route";
import { hasKeyboardOverlay, isAppleKeyboard } from "@/lib/pwa/keyboard-shortcuts";
import { COMPOSER_INLINE_DISMISS_EVENT, pointerDownHadOverlay } from "./use-outside-tap-guard";
import { swipeBlocked } from "./swipe-guards";
import { PwaUiProvider } from "./pwa-ui-provider";
import { PwaAppShell } from "./pwa-app-shell";
import { PwaWorkspaceLayout } from "./pwa-workspace-layout";
import { MarkdownContent } from "./timeline-content";
import type { SessionStatusProps } from "./session-status";
import type { WorkspaceNavigationProps } from "./workspace-view";
import "./tool-reader.css";

const wide = "unbroken_long_line_".repeat(60);
const columns = Array.from({ length: 18 }, (_, index) => `Column ${index}`);
const markdown = `Body **child text** for swipe.\n\n\`\`\`text\n${wide}\n\`\`\`\n\n| ${columns.join(" | ")} |\n| ${columns.map(() => "---").join(" | ")} |\n| ${columns.map(() => "Cell value").join(" | ")} |`;
let showMenu: (value: boolean) => void;
let enterSettings: () => void;
const sessionStatus: SessionStatusProps = {
  view: {
    kind: "ready",
    status: {
      context: { tokens: 84_000, window: 200_000, auto_compact: true, level: "normal" },
      usage: { input: 1_200_000, output: 48_000, cache_read: 840_000, cache_write: 120_000, cost: 0, cache_hit_rate_session: 87.5, cache_hit_rate_latest: 92.4 },
      branch: "feature/session-status",
      extensions: [],
    },
  },
  title: "Swipe Pi",
  deviceName: "Computer",
  cwd: "/notes",
};
const navigation: WorkspaceNavigationProps = {
  devices: [], endpoints: [], history: [], activeDeviceId: null, activeEndpointId: null, selectedHistoryId: null, snapshotReady: true, pairingPresence: {},
  onPair: () => {}, onSettings: () => {}, onSelectDevice: () => {}, onSelectEndpoint: () => {}, onSelectHistory: () => {}, onRename: () => {}, onRemove: () => {},
};
function Harness({ clicks, empty = false }: { clicks: () => void; empty?: boolean }) {
  const { route, openSettings, closeSettings } = useSettingsRoute();
  const [menuOpen, setMenuOpen] = useState(false);
  useLayoutEffect(() => {
    showMenu = setMenuOpen;
    enterSettings = () => openSettings({ kind: "workspace" });
  }, [openSettings]);
  return <PwaUiProvider><PwaAppShell runtimeNotice={null}><PwaWorkspaceLayout
    navigation={navigation} sessionStatus={sessionStatus} titleBar={{ title: "Swipe Pi", showTitle: true }}
    toast={null} settingsRoute={route} onOpenSettings={openSettings} onSettingsBack={closeSettings}
    renderSettings={({ titleRef }) => <><h1 ref={titleRef} id="pwa-settings-title" tabIndex={-1}>Settings</h1><button onClick={closeSettings}>Back</button></>}
    overlays={<Menu opened={menuOpen} onChange={setMenuOpen} withinPortal={false}><Menu.Target><button style={{ position: "absolute", right: 0, bottom: 0 }}>Command menu</button></Menu.Target><Menu.Dropdown><Menu.Item>New session</Menu.Item></Menu.Dropdown></Menu>}
    closeBackgroundOverlay={(close) => close()}
  >
    {empty ? <div className="pwa-workspace-state"><p data-testid="empty-copy">No messages</p></div> : <div className="pwa-message-list" data-testid="messages">
      <MarkdownContent text={markdown} />
      <button type="button" data-testid="tap-button" onClick={clicks}>Ordinary action</button>
      {Array.from({ length: 35 }, (_, index) => <MarkdownContent key={index} text={`Paragraph ${index} with reading content to make the message list scroll.`} />)}
    </div>}
    <div className="pwa-composer"><input aria-label="Draft" /><span data-testid="composer-copy">Composer controls</span></div>
    <span contentEditable suppressContentEditableWarning data-testid="editable">Editable</span>
    <span data-swipe-ignore data-testid="ignored">Ignored</span>
  </PwaWorkspaceLayout></PwaAppShell></PwaUiProvider>;
}
async function setup(synthetic = true, empty = false) {
  const clicks = vi.fn();
  const screen = await render(<Harness clicks={clicks} empty={empty} />);
  const main = document.querySelector<HTMLElement>(".pwa-main")!;
  if (synthetic) syntheticCapture(main);
  const child = document.querySelector(".pwa-message-list strong") ?? screen.getByTestId("empty-copy").element();
  return { screen, main, child, clicks };
}
const navigationOpen = () => document.querySelector(".pwa-session-trigger")?.getAttribute("aria-expanded") === "true";

function appendInlinePanel(main: HTMLElement, dismiss = false) {
  const panel = document.createElement("div");
  panel.setAttribute("role", "region");
  panel.setAttribute("aria-label", "Composer tools");
  panel.setAttribute("data-composer-inline-panel", "open");
  panel.setAttribute("data-composer-overlay-scope", "swipe-composer");
  panel.style.cssText = "position:absolute;right:0;top:400px;width:80px;height:44px";
  panel.textContent = "Tools";
  if (dismiss) panel.addEventListener(COMPOSER_INLINE_DISMISS_EVENT, () => panel.remove());
  main.closest(".pwa-root")!.append(panel);
  return panel;
}

beforeEach(async () => {
  window.history.replaceState(null, "", "/app");
  window.localStorage.removeItem("pi-deck-sidebar-collapsed");
  window.getSelection()?.removeAllRanges();
  await page.viewport(390, 844);
  await enableTouch();
});
afterEach(async () => {
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
  await resetTouch();
  window.history.replaceState(null, "", "/app");
  await page.viewport(1280, 900);
});

test("G1 from a body child opens navigation and closing returns focus to the visible trigger", async () => {
  const { screen, child } = await setup();
  syntheticSwipe(child);
  await expect.poll(navigationOpen).toBe(true);
  await screen.getByRole("button", { name: "Close navigation" }).click();
  await expect.poll(navigationOpen).toBe(false);
  await expect.element(screen.getByRole("button", { name: "Open navigation" })).toHaveFocus();
});

test.each([
  ["vertical", 10, 100, "touch", 390], ["wrong direction", -100, 0, "touch", 390],
  ["mouse", 100, 0, "mouse", 390], ["desktop boundary", 100, 0, "touch", 768],
] as const)("G1 rejects %s", async (_label, dx, dy, pointerType, width) => {
  await page.viewport(width, 844);
  const { child } = await setup();
  syntheticSwipe(child, dx, dy, { pointerType });
  expect(navigationOpen()).toBe(false);
});

test("G1 excludes inputs, composer descendants, contenteditable, opt-out and selected text", async () => {
  const { screen, child } = await setup();
  for (const target of [screen.getByRole("textbox", { name: "Draft" }).element(), ...["composer-copy", "editable", "ignored"].map((id) => screen.getByTestId(id).element())]) {
    syntheticSwipe(target);
    expect(navigationOpen()).toBe(false);
  }
  const range = document.createRange(); range.selectNodeContents(child);
  window.getSelection()!.addRange(range);
  syntheticSwipe(child);
  expect(navigationOpen()).toBe(false);
});

test("G1 excludes real overflowing Markdown code and table without changing their touch action", async () => {
  await setup();
  for (const selector of [".pwa-code-block pre", ".pwa-markdown-table"]) {
    const scroll = document.querySelector<HTMLElement>(selector)!;
    expect(scroll.scrollWidth, selector).toBeGreaterThan(scroll.clientWidth);
    expect(getComputedStyle(scroll).touchAction, selector).toBe("auto");
    syntheticSwipe(scroll.firstElementChild ?? scroll);
    expect(navigationOpen(), selector).toBe(false);
  }
});

test("G1 dynamically blocks actual command menu and session status drawer", async () => {
  const { screen, child } = await setup();
  flushSync(() => showMenu(true));
  await expect.element(screen.getByRole("menu")).toBeVisible();
  syntheticSwipe(child);
  expect(navigationOpen()).toBe(false);
  flushSync(() => showMenu(false));
  await expect.poll(() => document.querySelector('[role="menu"]')).toBeNull();
  await screen.getByRole("button", { name: "Session status" }).click();
  const statusDrawer = screen.getByRole("dialog", { name: "Session status" });
  await expect.element(statusDrawer).toBeVisible();
  syntheticSwipe(child);
  expect(navigationOpen()).toBe(false);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await expect.poll(() => document.querySelector(".pwa-session-status-drawer")).toBeNull();
  await expect.poll(() => document.activeElement?.classList.contains("pwa-session-status-trigger")).toBe(true);
});

test("G1 keeps the pointerdown overlay snapshot after synchronous inline dismissal", async () => {
  const { child, main } = await setup();
  const panel = appendInlinePanel(main, true);
  const down = new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "touch", isPrimary: true });
  child.dispatchEvent(down);
  expect(panel.isConnected).toBe(false);
  expect(pointerDownHadOverlay(down)).toBe(true);
  expect(swipeBlocked(main)).toBe(false);
  pointer(child, "pointermove", 50);
  pointer(main, "pointerup", 100);
  expect(navigationOpen()).toBe(false);
  syntheticSwipe(child);
  await expect.poll(navigationOpen).toBe(true);
});

test("G1 rechecks non-menu inline panels at commit and ignores their exiting markers", async () => {
  const { child, main } = await setup();
  pointer(child, "pointerdown");
  pointer(child, "pointermove", 50);
  const panel = appendInlinePanel(main);
  expect(swipeBlocked(main)).toBe(true);
  pointer(main, "pointerup", 100);
  expect(navigationOpen()).toBe(false);
  panel.inert = true;
  expect(swipeBlocked(main)).toBe(false);
  panel.inert = false;
  panel.setAttribute("aria-hidden", "true");
  expect(swipeBlocked(main)).toBe(false);
  panel.remove();
});

test.each(["\\", ",", "/"])("desktop global shortcut %s respects inline panels and the shared exclude parameter", async (key) => {
  await resetTouch();
  await page.viewport(1280, 900);
  const { main } = await setup(false);
  const root = main.closest<HTMLElement>(".pwa-root")!;
  const panel = appendInlinePanel(main);
  expect(hasKeyboardOverlay(root)).toBe(true);
  expect(hasKeyboardOverlay(root, panel)).toBe(false);
  const higher = document.createElement("div");
  higher.setAttribute("role", "dialog");
  higher.textContent = "Higher overlay";
  root.append(higher);
  expect(hasKeyboardOverlay(root, panel)).toBe(true);
  higher.remove();
  const dispatch = () => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...(isAppleKeyboard() ? { metaKey: true } : { ctrlKey: true }) });
    document.body.dispatchEvent(event);
    return event;
  };
  expect(dispatch().defaultPrevented).toBe(false);
  expect(root.hasAttribute("data-sidebar-collapsed")).toBe(false);
  expect(root.dataset.view).toBe("workspace");
  expect(document.querySelector(".pwa-keyboard-dialog")).toBeNull();
  panel.remove();
  expect(dispatch().defaultPrevented).toBe(true);
  if (key === "\\") await expect.poll(() => root.hasAttribute("data-sidebar-collapsed")).toBe(true);
  else if (key === ",") await expect.poll(() => root.dataset.view).toBe("settings");
  else await expect.poll(() => document.querySelector(".pwa-keyboard-dialog")).not.toBeNull();
});

test("G1 rechecks overlays at commit", async () => {
  const { child, main } = await setup();
  pointer(child, "pointerdown"); pointer(child, "pointermove", 50);
  flushSync(() => showMenu(true));
  pointer(main, "pointerup", 100);
  expect(navigationOpen()).toBe(false);
});

test("G1 blocks visible listboxes but ignores inert and aria-hidden exiting overlays", async () => {
  const { child, main, screen } = await setup();
  const overlay = document.createElement("div"); overlay.setAttribute("role", "listbox"); overlay.textContent = "Choices";
  overlay.style.cssText = "position:absolute;top:100px;width:80px;height:40px";
  main.closest(".pwa-root")!.append(overlay);
  syntheticSwipe(child); expect(navigationOpen()).toBe(false);
  overlay.inert = true;
  syntheticSwipe(child); await expect.poll(navigationOpen).toBe(true);
  await screen.getByRole("button", { name: "Close navigation" }).click();
  await expect.poll(navigationOpen).toBe(false);
  await expect.poll(() => document.querySelector(".pwa-session-sheet")).toBeNull();
  overlay.inert = false;
  overlay.setAttribute("aria-hidden", "true");
  syntheticSwipe(child); await expect.poll(navigationOpen).toBe(true);
  overlay.remove();
});

test.each(["child", "self"])("G1 distinguishes %s lost capture", async (target) => {
  const { child, main } = await setup();
  pointer(child, "pointerdown"); pointer(child, "pointermove", 50);
  pointer(target === "child" ? child : main, "lostpointercapture");
  pointer(main, "pointerup", 100);
  await expect.poll(navigationOpen).toBe(target === "child");
});

test("G1 cancels when settings opens and covers the existing scrollable empty state", async () => {
  const { child, main } = await setup();
  pointer(child, "pointerdown"); pointer(child, "pointermove", 50);
  flushSync(enterSettings);
  pointer(main, "pointerup", 100);
  expect(navigationOpen()).toBe(false);
  expect(getComputedStyle(main).touchAction).toBe("pan-y");
});

test("CDP a touch swipe that dismisses an inline panel never opens navigation", async () => {
  const { child, main } = await setup(false);
  const panel = appendInlinePanel(main, true);
  await touchDrag(touchOrigin(child), 110, 0);
  expect(panel.isConnected).toBe(false);
  expect(navigationOpen()).toBe(false);
  await touchDrag(touchOrigin(child), 110, 0);
  await expect.poll(navigationOpen).toBe(true);
});

test("CDP dismissing an inline panel still allows the same vertical drag to scroll messages", async () => {
  const { main, screen } = await setup(false);
  const panel = appendInlinePanel(main, true);
  const scroll = screen.getByTestId("messages").element() as HTMLElement;
  const before = scroll.scrollTop;
  await touchDrag(touchOrigin(scroll, 180, 300), 0, -160);
  expect(panel.isConnected).toBe(false);
  await expect.poll(() => Math.round(scroll.scrollTop)).toBeGreaterThan(Math.round(before));
  expect(navigationOpen()).toBe(false);
});

test("CDP G1 starts on a body child with implicit capture and commits after capture transfer", async () => {
  const { child } = await setup(false);
  await touchDrag(touchOrigin(child), 110, 0);
  await expect.poll(navigationOpen).toBe(true);
});

test("CDP existing scrollable empty-state body can open navigation", async () => {
  const { child } = await setup(false, true);
  expect(getComputedStyle(child.parentElement!).touchAction).toBe("pan-y");
  await touchDrag(touchOrigin(child, 8), 110, 0);
  await expect.poll(navigationOpen).toBe(true);
});

test("CDP vertical scrolling changes actual message scrollTop without opening navigation", async () => {
  const { screen } = await setup(false);
  const scroll = screen.getByTestId("messages").element() as HTMLElement;
  const before = scroll.scrollTop;
  await touchDrag(touchOrigin(scroll, 180, 350), 0, -160);
  await expect.poll(() => Math.round(scroll.scrollTop)).toBeGreaterThan(Math.round(before));
  expect(navigationOpen()).toBe(false);
});

test("CDP actual overflowing code scrolls horizontally without opening navigation", async () => {
  await setup(false);
  const code = document.querySelector<HTMLElement>(".pwa-code-block pre")!;
  expect(code.scrollWidth).toBeGreaterThan(code.clientWidth);
  const targets: string[] = [];
  document.addEventListener("pointerdown", (event) => targets.push((event.target as Element).outerHTML.slice(0, 160)), { once: true });
  await touchDrag(touchOrigin(code, 240), -130, 0);
  expect(targets.join(" "), JSON.stringify({ rect: code.getBoundingClientRect().toJSON(), frame: window.frameElement?.getBoundingClientRect().toJSON(), width: innerWidth })).toMatch(/<code/);
  await expect.poll(() => Math.round(code.scrollLeft)).toBeGreaterThan(0);
  expect(navigationOpen()).toBe(false);
});

test("CDP ordinary button tap clicks; swipe originating on that same button never clicks", async () => {
  const { screen, clicks } = await setup(false);
  const button = screen.getByTestId("tap-button").element();
  button.scrollIntoView({ block: "center" });
  const point = touchOrigin(button, 30);
  await touchTap(point);
  await expect.poll(() => clicks.mock.calls.length).toBe(1);
  clicks.mockClear();
  await touchDrag(point, 110, 0);
  await expect.poll(navigationOpen).toBe(true);
  expect(clicks).not.toHaveBeenCalled();
});

test.each(["inside", "outside"])("CDP second touch %s the surface cancels captured gesture", async (location) => {
  const { child, main } = await setup(false);
  const origin = touchOrigin(child);
  const first = { ...origin, x: origin.x + 50 };
  await touch("touchStart", [origin]);
  await touch("touchMove", [first]);
  // 外部触点实际命中主区之外的 Command menu 按钮，不只是另一 pointerId。
  const outside = document.querySelector(".pwa-root > button")!;
  const second = location === "inside" ? { ...origin, x: origin.x + 20, y: origin.y + 80, id: 2 } : { ...touchOrigin(outside), id: 2 };
  if (location === "outside") expect(main.contains(document.elementFromPoint(second.x, second.y))).toBe(false);
  await touch("touchStart", [first, second]);
  await touch("touchMove", [{ ...first, x: origin.x + 110 }, second]);
  await touch("touchEnd", []);
  // 取消后以离开时长回弹到关闭，时长不随剩余距离缩短。
  await expect.poll(navigationOpen).toBe(false);
});
