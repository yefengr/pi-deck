import { useContext, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { cleanup, render } from "vitest-browser-react";
import { PwaAppShell } from "./pwa-app-shell";
import { PwaUiProvider } from "./pwa-ui-provider";
import { PwaWorkspaceLayout } from "./pwa-workspace-layout";
import { ReaderLayoutContext } from "./reader-layout";
import type { WorkspaceNavigationProps } from "./workspace-view";
import { APPEARANCE_STORAGE_KEY } from "@/lib/ui/appearance";
import { READER_WIDTH_KEY } from "@/lib/ui/reader-width";
import { SIDEBAR_WIDTH_KEY } from "@/lib/ui/sidebar-width";
import { useSettingsRoute } from "@/lib/pwa/settings-route";

const navigation: WorkspaceNavigationProps = {
  devices: [{ id: "computer", deviceId: "computer-key", nickname: "Test computer", relayUrl: "https://relay.example.test", pairedAt: "2026-01-01" }],
  chat: { computerFilter: { deviceId: null, onChange() {} }, online: [], offline: [], selectedKey: null, moreSlots: [], busy: false, onNew() {}, onRefresh() {}, onSelect() {}, onStop() {}, onResume() {}, onMoreSlots() {} },
  onPair() {}, onSettings() {}, onRename() {}, onRemove() {},
};

function ReadingProbe() {
  const [active, setActive] = useState(false);
  const { target, split, setActive: reportActive } = useContext(ReaderLayoutContext)!;
  useLayoutEffect(() => {
    reportActive(active);
    return () => reportActive(false);
  }, [active, reportActive]);
  return <>
    <button onClick={() => setActive((value) => !value)}>Toggle reader fixture</button>
    <textarea aria-label="Draft" />
    <output data-testid="reader-mode">{split ? "can split" : "cannot split"}</output>
    {target && active && split ? createPortal(<section aria-label="Reading fixture" style={{ width: "100%", height: "100%" }} />, target) : null}
  </>;
}

function Workspace() {
  const { route, openSettings, closeSettings } = useSettingsRoute();
  return <PwaWorkspaceLayout navigation={navigation} titleBar={{ title: "Session title with room to ellipsize", prefix: "Project name", showTitle: true, statusLabel: "Stopped" }} toast={null} settingsRoute={route} onOpenSettings={openSettings} onSettingsBack={closeSettings} renderSettings={() => null} overlays={null} closeBackgroundOverlay={(close) => close()}><ReadingProbe /></PwaWorkspaceLayout>;
}

const mount = () => render(<PwaUiProvider><PwaAppShell runtimeNotice={null}><Workspace /></PwaAppShell></PwaUiProvider>);
const node = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const width = (element: Element) => Math.round(element.getBoundingClientRect().width);
const centerY = (element: Element) => { const box = element.getBoundingClientRect(); return Math.round(box.top + box.height / 2); };
const collapseKey = "pi-deck-sidebar-collapsed";

beforeEach(async () => {
  for (const key of [READER_WIDTH_KEY, SIDEBAR_WIDTH_KEY, collapseKey, APPEARANCE_STORAGE_KEY]) localStorage.removeItem(key);
  await page.viewport(1440, 900);
});
afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
  for (const key of [READER_WIDTH_KEY, SIDEBAR_WIDTH_KEY, collapseKey, APPEARANCE_STORAGE_KEY]) localStorage.removeItem(key);
  for (const side of ["left", "right"]) document.documentElement.style.removeProperty(`--pwa-safe-${side}`);
  await page.viewport(1280, 900);
});

test.each(["light", "dark"] as const)("opens three flat, aligned lanes in %s with synchronized intermediate frames", async (scheme) => {
  localStorage.setItem(APPEARANCE_STORAGE_KEY, scheme);
  const screen = await mount();
  await expect.element(screen.getByTestId("reader-mode")).toHaveTextContent("can split");
  const dock = node(".pwa-reader-dock");
  const root = node(".pwa-root");
  const layout = node(".pwa-layout");
  const sidebar = node(".pwa-desktop-navigation");
  const main = node(".pwa-main");
  expect(dock.parentElement).toBe(main.parentElement);
  expect(dock.hidden).toBe(true);
  expect(root.hasAttribute("data-reader-split")).toBe(false);
  expect(width(main)).toBe(1160);
  root.style.setProperty("--pwa-sidebar-motion", "1s");
  const toggle = screen.getByRole("button", { name: "Toggle reader fixture" });
  await toggle.click();
  await expect.element(screen.getByRole("region", { name: "Reading fixture" })).toBeVisible();
  const motion = layout.getAnimations().find(animation => animation instanceof CSSTransition && animation.transitionProperty === "grid-template-columns")!;
  motion.pause();
  motion.currentTime = 500;
  expect(width(sidebar)).toBe(280);
  expect(width(main)).toBeGreaterThan(480);
  expect(width(main)).toBeLessThan(1160);
  expect(main.getBoundingClientRect().right).toBeCloseTo(dock.getBoundingClientRect().left, 0);
  motion.finish();
  expect(node(".pwa-reader-dock")).toBe(dock);
  expect([width(sidebar), width(main), width(dock)]).toEqual([280, 480, 680]);
  const navBox = sidebar.getBoundingClientRect();
  expect([navBox.left, navBox.top, navBox.bottom]).toEqual([0, 0, 900]);
  expect(getComputedStyle(sidebar).backgroundColor).toBe(scheme === "light" ? "rgb(247, 247, 247)" : "rgb(40, 40, 40)");
  expect(getComputedStyle(sidebar).borderRadius).toBe("0px");
  expect(getComputedStyle(sidebar).boxShadow).toBe("none");
  expect(getComputedStyle(main).backgroundColor).toBe(getComputedStyle(dock).backgroundColor);
  expect(getComputedStyle(dock, "::before").borderLeftWidth).toBe(getComputedStyle(sidebar).borderRightWidth);
  expect(Math.round(node(".pwa-title-bar").getBoundingClientRect().bottom)).toBe(76);
  expect([".pwa-sidebar-brand", ".pwa-title-bar-name", ".pwa-sidebar-toggle"].map(selector => centerY(node(selector)))).toEqual([44, 44, 44]);
  await toggle.click();
  await expect.poll(() => width(main)).toBe(1160);
  expect(dock.hidden).toBe(true);
  expect(node(".pwa-reader-dock")).toBe(dock);
});

test("uses the live safe area and sidebar at 719, 720 and 721 usable pixels without auto-collapsing", async () => {
  document.documentElement.style.setProperty("--pwa-safe-left", "24px");
  document.documentElement.style.setProperty("--pwa-safe-right", "32px");
  await page.viewport(1055, 900);
  const screen = await mount();
  const mode = screen.getByTestId("reader-mode");
  await expect.element(mode).toHaveTextContent("cannot split");
  await screen.getByRole("button", { name: "Toggle reader fixture" }).click();
  expect(node(".pwa-reader-dock").hidden).toBe(true);
  await page.viewport(1056, 900);
  await expect.element(mode).toHaveTextContent("can split");
  const separator = screen.getByRole("separator", { name: "Resize reader" });
  await expect.element(separator).toHaveAttribute("aria-valuemax", "360");
  await expect.element(separator).toHaveAttribute("tabindex", "-1");
  expect(getComputedStyle(separator.element()).cursor).not.toBe("col-resize");
  expect(getComputedStyle(separator.element()).pointerEvents).toBe("none");
  await expect.poll(() => [width(node(".pwa-desktop-navigation")), width(node(".pwa-main")), width(node(".pwa-reader-dock")), width(screen.getByRole("region", { name: "Reading fixture" }).element())]).toEqual([304, 360, 392, 360]);
  document.documentElement.style.setProperty("--pwa-safe-right", "31px");
  await expect.element(separator).toHaveAttribute("aria-valuemax", "361");
  await expect.element(separator).toHaveAttribute("tabindex", "0");
  expect(getComputedStyle(separator.element()).cursor).toBe("col-resize");
  const leftSeparator = screen.getByRole("separator", { name: "Resize sidebar" });
  leftSeparator.element().focus();
  await userEvent.keyboard("{End}");
  await expect.element(mode).toHaveTextContent("cannot split");
  expect(node(".pwa-root").hasAttribute("data-sidebar-collapsed")).toBe(false);
  expect(localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe("360");
  expect(localStorage.getItem(collapseKey)).not.toBe("true");
  await screen.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect.element(mode).toHaveTextContent("can split");
  expect(localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe("360");
  await expect.poll(() => {
    const title = node(".pwa-title-bar-heading").getBoundingClientRect();
    const action = node(".pwa-chat-collapsed-new").getBoundingClientRect();
    return action.right <= title.left && centerY(node(".pwa-chat-collapsed-new")) === centerY(node(".pwa-title-bar-name"));
  }).toBe(true);
  await page.viewport(767, 900);
  await expect.element(mode).toHaveTextContent("cannot split");
  await expect.element(screen.getByRole("button", { name: "Open navigation" })).toBeVisible();
  expect(node(".pwa-reader-dock").hidden).toBe(true);
});

test("a sudden resize preserves the chat minimum and keeps the reader controls in the viewport", async () => {
  await page.viewport(1920, 900);
  localStorage.setItem(READER_WIDTH_KEY, "1280");
  const screen = await mount();
  await screen.getByRole("button", { name: "Toggle reader fixture" }).click();
  const main = node(".pwa-main");
  const layout = node(".pwa-layout");
  const dock = node(".pwa-reader-dock");
  await expect.poll(() => width(dock)).toBe(1280);
  node(".pwa-root").style.setProperty("--pwa-sidebar-motion", "1s");
  await page.viewport(1000, 900);
  await expect.element(screen.getByRole("separator", { name: "Resize reader" })).toHaveAttribute("aria-valuenow", "360");
  for (const motion of layout.getAnimations()) {
    motion.pause();
    motion.currentTime = 80;
  }
  expect(width(main)).toBeGreaterThanOrEqual(360);
  expect(dock.getBoundingClientRect().right).toBeLessThanOrEqual(layout.getBoundingClientRect().right);
  await page.viewport(999, 900);
  await expect.element(screen.getByTestId("reader-mode")).toHaveTextContent("cannot split");
  expect(dock.hidden).toBe(true);
  expect(localStorage.getItem(READER_WIDTH_KEY)).toBe("1280");
});

test("right separator follows the pointer and arrows, cancels Escape, and only saves explicit adjustments", async () => {
  await page.viewport(1920, 900);
  const screen = await mount();
  const draft = screen.getByRole("textbox", { name: "Draft" });
  await draft.fill("Unsent text");
  const draftNode = draft.element();
  await screen.getByRole("button", { name: "Toggle reader fixture" }).click();
  const separator = screen.getByRole("separator", { name: "Resize reader" });
  const slider = separator.element();
  await expect.element(separator).toHaveAttribute("aria-valuenow", "984");
  slider.focus();
  await userEvent.keyboard("{ArrowLeft}{ArrowRight}{End}");
  await expect.element(separator).toHaveAttribute("aria-valuenow", "1280");
  expect(localStorage.getItem(READER_WIDTH_KEY)).toBe("1280");
  await page.viewport(1180, 900);
  await expect.element(separator).toHaveAttribute("aria-valuenow", "540");
  await userEvent.keyboard("{ArrowLeft}{End}");
  expect(localStorage.getItem(READER_WIDTH_KEY)).toBe("1280");
  await page.viewport(1920, 900);
  await expect.element(separator).toHaveAttribute("aria-valuenow", "1280");
  slider.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  await expect.element(separator).toHaveAttribute("aria-valuenow", "984");
  expect(localStorage.getItem(READER_WIDTH_KEY)).toBeNull();
  const left = screen.getByRole("separator", { name: "Resize sidebar" }).element();
  left.focus();
  await userEvent.keyboard("{End}");
  left.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  await expect.element(separator).toHaveAttribute("aria-valuenow", "984");
  expect(localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe("280");
  vi.spyOn(slider, "setPointerCapture").mockImplementation(() => {});
  const send = (type: string, x: number) => slider.dispatchEvent(new PointerEvent(type, { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, clientX: x, bubbles: true, cancelable: true }));
  send("pointerdown", 940);
  send("pointermove", 900);
  await expect.element(separator).toHaveAttribute("aria-valuenow", "1024");
  expect(width(node(".pwa-reader-dock"))).toBe(1024);
  expect(node(".pwa-layout").getAnimations()).toHaveLength(0);
  expect(localStorage.getItem(READER_WIDTH_KEY)).toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.element(separator).toHaveAttribute("aria-valuenow", "984");
  expect(node(".pwa-root").hasAttribute("data-reader-split")).toBe(true);
  expect(document.body.style.cursor).toBe("");
  send("pointerdown", 940);
  send("pointermove", 900);
  send("pointerup", 900);
  expect(localStorage.getItem(READER_WIDTH_KEY)).toBe("1024");
  expect(draft.element()).toBe(draftNode);
  await expect.element(draft).toHaveValue("Unsent text");
});
