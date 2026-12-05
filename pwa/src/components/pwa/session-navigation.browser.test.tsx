import { useState } from "react";
import { afterEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { useSettingsRoute } from "@/lib/pwa/settings-route";
import { ENTER_SENDS_STORAGE_KEY, isAppleKeyboard } from "@/lib/pwa/keyboard-shortcuts";
import { APPEARANCE_STORAGE_KEY } from "@/lib/ui/appearance";
import type { PwaDeviceRecord } from "@/lib/pwa/db";
import type { UnifiedSession } from "@/lib/pwa/unified-sessions";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, resetTouch, touchOrigin, touchTap } from "@/test/browser/swipe";
import { LaunchComposer, NewSessionWorkspace, type NewSessionTarget } from "./new-session-workspace";
import { PwaUiProvider } from "./pwa-ui-provider";
import { PwaWorkspaceLayout } from "./pwa-workspace-layout";
import { SessionSheet } from "./session-sheet";
import { DesktopSidebar, type WorkspaceNavigationProps } from "./workspace-view";

const device: PwaDeviceRecord = { id: "local-office", deviceId: "office", nickname: "Office Mac", relayUrl: "https://relay.example.test", pairedAt: "2026-01-01T00:00:00Z" };
const travel: PwaDeviceRecord = { ...device, id: "local-travel", deviceId: "travel", nickname: "Travel Mac" };
const online: UnifiedSession = { key: "live", deviceId: device.deviceId, projectName: "Project A", title: "Live discussion", liveness: "online", canStop: true, canResume: false, working: false, completedUnseen: false, hasLocalHistory: false };
const offline: UnifiedSession = { ...online, key: "saved", deviceId: travel.deviceId, title: "Saved discussion", liveness: "stopped", canStop: false, canResume: true };
const unknown: UnifiedSession = { ...offline, key: "unknown", title: "Unknown discussion", liveness: "unknown", canResume: false };
const noop = () => {};

function navigation(onEvent: (name: string) => void): WorkspaceNavigationProps {
  return {
    devices: [device, travel],
    pairingPresence: {
      [device.id]: { status: "online", onlineEndpoints: 0, totalEndpoints: 0 },
      [travel.id]: { status: "offline", onlineEndpoints: 0, totalEndpoints: 0 },
    },
    onPair: () => onEvent("pair"), onSettings: noop, onRename: noop, onRemove: noop,
    onSwitchIntent: (target) => { if (target.kind === "chat") onEvent(`intend:${target.key ?? "new"}`); },
    chat: {
      online: [online], offline: [offline, unknown], selectedKey: unknown.key, busy: false,
      pending: [{ deviceId: device.deviceId, operation: "start_slot", requestId: "pending-operation" }],
      queryableDevices: new Set([device.deviceId]), moreSlots: [travel.deviceId],
      onNew: () => onEvent("new"), onRefresh: () => onEvent("refresh"), onSelect: (row) => onEvent(`select:${row.key}`),
      onStop: (row) => onEvent(`stop:${row.key}`), onResume: (row) => onEvent(`resume:${row.key}`),
      onQuery: (entry) => onEvent(`query:${entry.requestId}`), onMoreSlots: (id) => onEvent(`more:${id}`),
    },
  };
}

afterEach(async () => { await page.viewport(1280, 900); });

test.each(["light", "dark"] as const)("distinguishes a static running dot from a new reply in %s mode", async (appearance) => {
  const saved = localStorage.getItem(APPEARANCE_STORAGE_KEY);
  localStorage.setItem(APPEARANCE_STORAGE_KEY, appearance);
  const props = navigation(noop);
  props.chat!.online = [{ ...online, working: true }, { ...online, key: "unseen", completedUnseen: true }];
  const screen = await renderPwa(<>
    <DesktopSidebar {...props} />
    <span data-testid="running-color" style={{ color: "var(--pwa-running)" }} />
  </>);
  try {
    await expect.poll(() => document.documentElement.dataset.mantineColorScheme).toBe(appearance);
    const dot = document.querySelector<HTMLElement>(".pwa-chat-session-row .pwa-running-indicator-dot")!;
    const reply = document.querySelector<HTMLElement>(".pwa-chat-session-row .pwa-notice-dot")!;
    const running = getComputedStyle(screen.getByTestId("running-color").element()).color;
    expect(getComputedStyle(dot).backgroundColor).toBe(running);
    expect(getComputedStyle(reply).backgroundColor).not.toBe(running);
    expect(dot.getAnimations()).toHaveLength(0);
  } finally {
    await screen.unmount();
    if (saved === null) localStorage.removeItem(APPEARANCE_STORAGE_KEY);
    else localStorage.setItem(APPEARANCE_STORAGE_KEY, saved);
  }
});

function expectNewButtonAlignment(button: Element) {
  const buttonBox = button.getBoundingClientRect();
  const iconBox = button.querySelector("svg")!.getBoundingClientRect();
  const labelBox = button.querySelector(".mantine-Button-label")!.getBoundingClientRect();
  const { borderLeftWidth, paddingLeft } = getComputedStyle(button);
  expect(button.getAttribute("data-variant")).toBe("default");
  expect(Math.round(buttonBox.height)).toBeGreaterThanOrEqual(44);
  expect(Math.abs(iconBox.left - buttonBox.left - parseFloat(borderLeftWidth) - parseFloat(paddingLeft))).toBeLessThanOrEqual(1);
  expect(iconBox.right).toBeLessThan(labelBox.left);
  expect(buttonBox.right - labelBox.right).toBeGreaterThan(labelBox.left - buttonBox.left);
}

test("desktop chat renders unified rows and routes only authorized actions", async () => {
  await page.viewport(1280, 900);
  const events: string[] = [];
  const screen = await renderPwa(<DesktopSidebar {...navigation((event) => events.push(event))} />);
  try {
    await expect.element(screen.getByRole("heading", { name: "Online sessions" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Offline sessions" })).toBeVisible();
    expect(window.matchMedia("(hover: hover) and (pointer: fine)").matches).toBe(true);
    expectNewButtonAlignment(screen.getByTestId("chat-new").element());
    const first = screen.getByTestId("chat-session-row").filter({ hasText: online.title });
    await expect.element(first).toHaveAttribute("data-liveness", "online");
    await expect.element(first.getByText("Office Mac · Project A")).toBeVisible();
    first.getByTestId("chat-session-menu").element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByRole("menuitem", { name: "Stop instance" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(first.getByTestId("chat-session-menu")).toHaveFocus();
    await first.getByTestId("chat-session-menu").click();
    await screen.getByRole("menuitem", { name: "Stop instance" }).click();
    await expect.poll(() => events).toEqual(["stop:live"]);
    const uncertain = screen.getByTestId("chat-session-row").filter({ hasText: unknown.title });
    await expect.element(uncertain.getByTestId("chat-session-menu")).not.toBeInTheDocument();
    await expect.element(uncertain.getByRole("button", { name: unknown.title })).toHaveAttribute("aria-current", "true");
    await screen.getByTestId("chat-refresh").click();
    await screen.getByTestId("chat-more-slots").click();
    const summary = screen.getByTestId("chat-pending");
    await summary.click();
    const card = summary.element().parentElement!;
    const note = screen.getByText("Check the result without sending the same request again.", { exact: true }).element();
    const row = card.querySelector("li")!;
    const cardBox = card.getBoundingClientRect();
    const title = document.createRange();
    title.selectNodeContents(summary.element().firstChild!);
    const inset = title.getBoundingClientRect().left - cardBox.left;
    expect(Math.round(inset)).toBe(parseFloat(getComputedStyle(card).getPropertyValue("--pwa-space-sm")));
    expect(Math.abs(row.getBoundingClientRect().left - cardBox.left - inset)).toBeLessThanOrEqual(1);
    expect(parseFloat(getComputedStyle(note).paddingLeft)).toBeCloseTo(inset);
    expect(row.getBoundingClientRect().top).toBeGreaterThan(note.getBoundingClientRect().bottom);
    expect(Math.abs(cardBox.bottom - row.getBoundingClientRect().bottom - inset)).toBeLessThanOrEqual(1);
    await screen.getByTestId("chat-query").click();
    expect(events).toEqual(["stop:live", "refresh", "more:travel", "query:pending-operation"]);
  } finally { await screen.unmount(); }
});

function SheetHarness({ onEvent }: { onEvent: (event: string) => void }) {
  const [opened, setOpened] = useState(false);
  const [origin, setOrigin] = useState<HTMLButtonElement | null>(null);
  return <>
    <button type="button" onClick={(event) => { setOrigin(event.currentTarget); setOpened(true); }}>Open chat navigation</button>
    <SessionSheet {...navigation(onEvent)} onClose={() => setOpened(false)} opened={opened} focusOrigin={origin} />
  </>;
}

test("touch navigation keeps the new-session icon and label left-aligned", async () => {
  await page.viewport(390, 800);
  await enableTouch();
  const events: string[] = [];
  const screen = await renderPwa(<SheetHarness onEvent={(event) => events.push(event)} />);
  try {
    expect(window.matchMedia("(pointer: coarse)").matches).toBe(true);
    await touchTap(touchOrigin(screen.getByRole("button", { name: "Open chat navigation" }).element()));
    const button = screen.getByTestId("chat-new");
    await expect.element(button).toBeVisible();
    expectNewButtonAlignment(button.element());
    const drawer = button.element().closest('[role="dialog"]')!;
    await expect.poll(() => new DOMMatrix(getComputedStyle(drawer).transform).m41).toBe(0);
    await touchTap(touchOrigin(button.element()));
    await expect.poll(() => events).toEqual(["intend:new", "new"]);
  } finally {
    await screen.unmount();
    await resetTouch();
  }
});

test("mobile management opens over navigation, restores its trigger, and selection uses drawer handoff", async () => {
  await page.viewport(390, 800);
  const events: string[] = [];
  const screen = await renderPwa(<SheetHarness onEvent={(event) => events.push(event)} />);
  try {
    const opener = screen.getByRole("button", { name: "Open chat navigation" });
    await opener.click();
    const management = screen.getByRole("button", { name: /Paired computers 1\/2 online/ });
    await management.click();
    const panel = screen.getByRole("dialog", { name: "Manage paired computers" });
    await expect.element(panel.getByText("Travel Mac")).toBeVisible();
    await expect.element(panel.getByText("Offline", { exact: true })).toBeVisible();
    await expect.element(panel.getByRole("button", { name: "Travel Mac", exact: true })).not.toBeInTheDocument();
    expect(panel.element().closest(".pwa-root")).not.toBeNull();
    const title = getComputedStyle(panel.getByText("Manage paired computers", { exact: true }).element());
    expect(title.fontSize).toBe(title.getPropertyValue("--pwa-text-title").trim());
    expect(title.fontWeight).toBe(title.getPropertyValue("--pwa-weight-strong").trim());
    await expect.poll(() => document.body.hasAttribute("data-scroll-locked")).toBe(true);
    await userEvent.keyboard("{Escape}");
    await expect.element(panel).not.toBeInTheDocument();
    await expect.element(management).toHaveFocus();
    expect(document.body.hasAttribute("data-scroll-locked")).toBe(true);
    expect(events).toEqual([]);
    await screen.getByRole("button", { name: offline.title }).click();
    await expect.poll(() => events).toEqual(["intend:saved", "select:saved"]);
    await expect.element(opener).toHaveFocus();
    await opener.click();
    await screen.getByTestId("chat-new").click();
    await expect.poll(() => events).toEqual(["intend:saved", "select:saved", "intend:new", "new"]);
  } finally { await screen.unmount(); }
});

function ComposerHarness({ onEvent }: { onEvent: (event: string) => void }) {
  const [draft, setDraft] = useState("");
  const [target, setTarget] = useState<NewSessionTarget>({ deviceId: device.deviceId, projectId: "a" });
  return <>
    <NewSessionWorkspace target={target} devices={[
      { device, online: true, projects: [{ project_id: "a", name: "Project A" }, { project_id: "b", name: "Project B" }], loading: false, more: true },
      { device: travel, online: false, projects: [{ project_id: "c", name: "Project C" }], loading: false, more: false },
    ]} onSelect={setTarget} onMore={(id) => onEvent(`projects:${id}`)} />
    <LaunchComposer newSession draft={draft} onDraftChange={setDraft} onSend={() => onEvent(`send:${draft}`)} disabled={false} busy={false} />
  </>;
}

test("target menu supports keyboard and paging; composer respects IME and the Enter preference", async () => {
  await page.viewport(1280, 900);
  const original = localStorage.getItem(ENTER_SENDS_STORAGE_KEY);
  localStorage.setItem(ENTER_SENDS_STORAGE_KEY, "false");
  const events: string[] = [];
  const screen = await renderPwa(<ComposerHarness onEvent={(event) => events.push(event)} />);
  try {
    const target = screen.getByTestId("chat-target");
    const targetStyle = getComputedStyle(target.element());
    expect(targetStyle.borderTopLeftRadius).toBe(targetStyle.getPropertyValue("--pwa-radius-pill").trim());
    expect(getComputedStyle(document.querySelector(".pwa-chat-new-mark")!).color).toBe(targetStyle.color);
    target.element().focus();
    await userEvent.keyboard("{Enter}");
    const menu = screen.getByRole("menu");
    await expect.element(menu).toBeVisible();
    expect(menu.element().closest(".pwa-root")).not.toBeNull();
    await expect.poll(() => getComputedStyle(menu.element()).opacity).toBe("1");
    const firstProject = menu.getByRole("menuitem", { name: "Office Mac · Project A" }).element();
    const offlineItem = menu.getByRole("menuitem", { name: "Travel Mac · Project C" });
    const officeName = menu.getByText("Office Mac", { exact: true }).element().getBoundingClientRect();
    const travelHeading = menu.getByText("Travel Mac", { exact: true }).element();
    const travelName = travelHeading.getBoundingClientRect();
    const groupStyle = getComputedStyle(travelHeading.closest(".pwa-chat-projects")!);
    const compactGap = groupStyle.getPropertyValue("--pwa-space-2xs").trim();
    expect(groupStyle.marginTop).toBe(compactGap);
    expect(groupStyle.paddingTop).toBe(compactGap);
    expect(groupStyle.borderTopStyle).toBe("solid");
    const projectLabel = firstProject.querySelector(".mantine-Menu-itemLabel")!.getBoundingClientRect();
    const more = menu.getByTestId("chat-more-projects").element().getBoundingClientRect();
    expect(Math.abs(projectLabel.left - officeName.left)).toBeLessThanOrEqual(1);
    expect(travelName.top - more.bottom).toBeGreaterThan(projectLabel.top - officeName.bottom);
    expect(Math.round(firstProject.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    await expect.element(offlineItem).toBeDisabled();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(screen.getByRole("menuitem", { name: "Office Mac · Project A" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await expect.element(target).toHaveTextContent("Office Mac · Project B");
    await target.click();
    await screen.getByTestId("chat-more-projects").click();
    expect(events).toEqual(["projects:office"]);
    await userEvent.keyboard("{Escape}");
    await expect.element(target).toHaveFocus();
    const input = screen.getByTestId("chat-first-input");
    await input.fill("hello");
    await userEvent.keyboard("{Enter}");
    expect(events).toEqual(["projects:office"]);
    const textarea = input.element();
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: !isAppleKeyboard(), metaKey: isAppleKeyboard(), bubbles: true, isComposing: true }));
    expect(events).toEqual(["projects:office"]);
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await input.fill("hello");
    await screen.getByTestId("chat-first-send").click();
    expect(events).toEqual(["projects:office", "send:hello"]);
  } finally {
    await screen.unmount();
    if (original === null) localStorage.removeItem(ENTER_SENDS_STORAGE_KEY);
    else localStorage.setItem(ENTER_SENDS_STORAGE_KEY, original);
  }
});

test("a short touch viewport keeps the grouped project menu within the available height", async () => {
  await page.viewport(320, 360);
  await enableTouch();
  const events: string[] = [];
  const projects = Array.from({ length: 12 }, (_, index) => ({ project_id: String(index), name: `Project ${index}` }));
  const screen = await renderPwa(<NewSessionWorkspace target={null} devices={[
    { device, online: true, projects, loading: false, more: true },
    { device: travel, online: false, projects: [{ project_id: "saved", name: "Saved project" }], loading: false, more: false },
  ]} onSelect={(target) => events.push(target.projectId)} onMore={(id) => events.push(`more:${id}`)} />);
  try {
    await touchTap(touchOrigin(screen.getByTestId("chat-target").element()));
    const menu = screen.getByRole("menu");
    await expect.element(menu).toBeVisible();
    const panel = menu.element() as HTMLElement;
    await expect.poll(() => getComputedStyle(panel).opacity).toBe("1");
    const box = panel.getBoundingClientRect();
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(Math.round(box.bottom)).toBeLessThanOrEqual(window.innerHeight);
    expect(panel.scrollHeight).toBeGreaterThan(panel.clientHeight);
    panel.scrollTop = panel.scrollHeight;
    const offlineProject = menu.getByRole("menuitem", { name: "Travel Mac · Saved project" });
    await expect.element(offlineProject).toBeDisabled();
    expect(offlineProject.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(box.bottom);
    await touchTap(touchOrigin(menu.getByTestId("chat-more-projects").element()));
    expect(events).toEqual(["more:office"]);
    await expect.element(menu).toBeVisible();
  } finally {
    await screen.unmount();
    await resetTouch();
  }
});

function StatusHarness() {
  const { route, openSettings, closeSettings } = useSettingsRoute();
  return <PwaWorkspaceLayout navigation={navigation(noop)} titleBar={{ title: online.title, showTitle: true }} sessionStatus={{ title: online.title, view: { kind: "offline" } }} toast={null} settingsRoute={route} onOpenSettings={openSettings} onSettingsBack={closeSettings} renderSettings={() => null} overlays={null} closeBackgroundOverlay={(close) => close()}>{null}</PwaWorkspaceLayout>;
}

test("chat status drawer and card are complementary across 1280px, and the collapsed sidebar keeps new session", async () => {
  await page.viewport(1280, 900);
  const screen = await render(<PwaUiProvider><StatusHarness /></PwaUiProvider>);
  try {
    const trigger = screen.getByRole("button", { name: "Session status" });
    const card = screen.getByRole("complementary", { name: "Session status" });
    await expect.element(trigger).toBeVisible();
    await expect.element(card).not.toBeInTheDocument();
    await trigger.click();
    const drawer = screen.getByRole("dialog", { name: "Session status" });
    await expect.element(drawer).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(drawer).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
    await page.viewport(1281, 900);
    await expect.element(trigger).not.toBeInTheDocument();
    await expect.element(card).toBeVisible();
    await screen.getByRole("button", { name: "Collapse sidebar" }).click();
    await expect.element(screen.getByTestId("chat-new")).toBeVisible();
    await screen.getByRole("button", { name: "Expand sidebar" }).click();
  } finally { await screen.unmount(); }
});

function UnpairedChatHarness({ onEvent }: { onEvent: (name: string) => void }) {
  const { route, openSettings, closeSettings } = useSettingsRoute();
  const base = navigation(onEvent);
  const unpaired: WorkspaceNavigationProps = { ...base, devices: [], pairingPresence: {}, chat: { ...base.chat!, online: [], offline: [], selectedKey: null, pending: [], moreSlots: [] } };
  return <PwaWorkspaceLayout navigation={unpaired} titleBar={{ title: "Pi Deck", showTitle: false }} toast={null} settingsRoute={route} onOpenSettings={openSettings} onSettingsBack={closeSettings} renderSettings={() => null} overlays={null} closeBackgroundOverlay={(close) => close()}>{null}</PwaWorkspaceLayout>;
}

test("unpaired chat navigation hides empty session groups, keeps direct pairing in desktop and mobile footers, and omits collapsed new-session", async () => {
  await page.viewport(1280, 900);
  const events: string[] = [];
  const screen = await render(<PwaUiProvider><UnpairedChatHarness onEvent={(event) => events.push(event)} /></PwaUiProvider>);
  try {
    await expect.element(screen.getByTestId("chat-new")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("chat-refresh")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("heading", { name: "Online sessions" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("heading", { name: "Offline sessions" })).not.toBeInTheDocument();
    expect(document.querySelector(".pwa-manage-computers")).toBeNull();
    await screen.getByRole("button", { name: "Pair a computer" }).click();
    expect(events).toEqual(["pair"]);
    await screen.getByRole("button", { name: "Collapse sidebar" }).click();
    await expect.element(screen.getByTestId("chat-new")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Expand sidebar" }).click();

    await page.viewport(390, 844);
    await screen.getByRole("button", { name: "Open navigation" }).click();
    const drawer = screen.getByRole("dialog");
    await expect.element(drawer.getByRole("button", { name: "Pair a computer" })).toBeVisible();
    await expect.element(drawer.getByTestId("chat-new")).not.toBeInTheDocument();
    await expect.element(drawer.getByRole("heading", { name: "Online sessions" })).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});
