import { useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { useSettingsRoute } from "@/lib/pwa/settings-route";
import { ENTER_SENDS_STORAGE_KEY, isAppleKeyboard } from "@/lib/pwa/keyboard-shortcuts";
import { APPEARANCE_STORAGE_KEY } from "@/lib/ui/appearance";
import type { PwaDeviceRecord } from "@/lib/pwa/db";
import type { UnifiedSession } from "@/lib/pwa/unified-sessions";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, resetTouch, touchDrag, touchOrigin, touchTap } from "@/test/browser/swipe";
import { NewSessionWorkspace, TargetSelectionTray, type NewSessionDevice, type NewSessionTarget } from "./new-session-workspace";
import { MessageComposer } from "./message-composer";
import { PwaUiProvider } from "./pwa-ui-provider";
import { PwaWorkspaceLayout } from "./pwa-workspace-layout";
import { SessionSheet } from "./session-sheet";
import { DesktopSidebar, type WorkspaceNavigationProps } from "./workspace-view";

const device: PwaDeviceRecord = { id: "local-office", deviceId: "office", nickname: "Office Mac", relayUrl: "https://relay.example.test", pairedAt: "2026-01-01T00:00:00Z" };
const travel: PwaDeviceRecord = { ...device, id: "local-travel", deviceId: "travel", nickname: "Travel Mac" };
const online: UnifiedSession = { key: "live", deviceId: device.deviceId, projectName: "Project A", title: "Live discussion", liveness: "online", liveReady: true, canResume: false, working: false, completedUnseen: false, hasLocalHistory: false };
const offline: UnifiedSession = { ...online, key: "saved", deviceId: travel.deviceId, title: "Saved discussion", liveness: "stopped", liveReady: false, canResume: true };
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
      computerFilter: { deviceId: null, onChange: noop },
      sessions: [online, offline, unknown], selectedKey: unknown.key, busy: false,
      paging: { more: false, loading: false, failed: false, load: () => onEvent("more"), retry: () => onEvent("retry"), setVisible: noop },
      onNew: () => onEvent("new"), onRefresh: () => onEvent("refresh"), onSelect: (row) => onEvent(`select:${row.key}`), onReselect: () => onEvent("reselect"),
      canRename: (row) => row.liveReady || row.canResume,
      onRename: (row, origin) => onEvent(`rename:${row.key}:${origin?.getAttribute("aria-label")}`),
    },
  };
}

afterEach(async () => { await page.viewport(1280, 900); });

test.each(["light", "dark"] as const)("distinguishes a static running dot from the selected row's unseen reply in %s mode", async (appearance) => {
  const saved = localStorage.getItem(APPEARANCE_STORAGE_KEY);
  localStorage.setItem(APPEARANCE_STORAGE_KEY, appearance);
  const props = navigation(noop);
  props.chat!.sessions = [{ ...online, working: true }, { ...online, key: "unseen", liveReady: false, completedUnseen: true }];
  props.chat!.selectedKey = "unseen";
  const screen = await renderPwa(<>
    <DesktopSidebar {...props} />
    <span data-testid="running-color" style={{ color: "var(--pwa-running)" }} />
  </>);
  try {
    await expect.poll(() => document.documentElement.dataset.mantineColorScheme).toBe(appearance);
    const dot = document.querySelector<HTMLElement>(".pwa-chat-session-row .pwa-running-indicator-dot")!;
    const reply = document.querySelector<HTMLElement>('.pwa-chat-session-row[data-current="true"] .pwa-notice-dot')!;
    const running = getComputedStyle(screen.getByTestId("running-color").element()).color;
    expect(getComputedStyle(dot).backgroundColor).toBe(running);
    expect(getComputedStyle(reply).backgroundColor).not.toBe(running);
    expect(dot.getAnimations()).toHaveLength(0);
    expect(centerX(dot)).toBeCloseTo(centerX(reply));
  } finally {
    await screen.unmount();
    if (saved === null) localStorage.removeItem(APPEARANCE_STORAGE_KEY);
    else localStorage.setItem(APPEARANCE_STORAGE_KEY, saved);
  }
});

test("worktree labels yield device space first, keep both ends and never take over the row click", async () => {
  const events: string[] = [];
  const props = navigation((event) => events.push(event));
  const name = "login-redirect-after-timeout-fix";
  const tree = (name: string) => ({ slot_id: "slot", session_id: "session", project_id: "project", state: "ready" as const,
    workspace: { kind: "worktree" as const, name, available: true } });
  props.devices = [{ ...device, nickname: "MacBookPro-Studio" }];
  props.chat!.sessions = [
    { ...online, projectName: "pi-air", slot: tree("login-fix") },
    { ...online, key: "long", title: "Long names", projectName: "pi-air-workspace", working: true, slot: tree(name) },
    { ...online, key: "same", title: "Same names", projectName: "项目名", slot: tree("项目名") },
  ];
  const screen = await renderPwa(<div data-stage style={{ width: "280px" }}><DesktopSidebar {...props} /></div>);
  try {
    const button = screen.getByRole("button", { name: online.title });
    const location = button.element().querySelector<HTMLElement>(".pwa-worktree-location")!;
    const computer = location.querySelector<HTMLElement>(".pwa-worktree-device .pwa-worktree-cut")!;
    const treeHead = location.querySelector<HTMLElement>(".pwa-worktree-name .pwa-worktree-cut")!;
    const deviceInRow = () => computer.getBoundingClientRect().top < location.getBoundingClientRect().bottom - 1;
    expect(button.element().getAttribute("aria-description")).toBe("MacBookPro-Studio · pi-air · Worktree login-fix");
    expect(deviceInRow()).toBe(true);
    expect(computer.scrollWidth).toBeGreaterThan(computer.clientWidth);
    expect(treeHead.clientWidth).toBe(treeHead.scrollWidth);
    document.querySelector<HTMLElement>("[data-stage]")!.style.width = "240px";
    expect(deviceInRow()).toBe(false);
    expect(treeHead.clientWidth).toBe(treeHead.scrollWidth);
    const long = screen.getByRole("button", { name: "Long names" }).element();
    const head = long.querySelector<HTMLElement>(".pwa-worktree-name .pwa-worktree-cut")!;
    const tail = long.querySelector<HTMLElement>(".pwa-worktree-tail")!;
    expect(head.scrollWidth).toBeGreaterThan(head.clientWidth);
    expect(tail.textContent).toBe("fix");
    expect(tail.clientWidth).toBe(tail.scrollWidth);
    expect(tail.getBoundingClientRect().right).toBeLessThan(long.querySelector(".pwa-running-indicator")!.getBoundingClientRect().left);
    expect(long.querySelector(".pwa-chat-session-copy > span")!.getAttribute("title")).toContain(name);
    const same = screen.getByRole("button", { name: "Same names" }).element();
    expect(same.getAttribute("aria-description")).toBe("MacBookPro-Studio · 项目名 · Worktree 项目名");
    const short = same.querySelector<HTMLElement>(".pwa-worktree-tail")!;
    expect(short.clientWidth).toBe(short.scrollWidth);
    expect(same.querySelector(".pwa-worktree-name svg")).not.toBeNull();
    await button.click();
    expect(events).toContain("select:live");
  } finally { await screen.unmount(); }
});

function centerX(element: Element) {
  const box = element.getBoundingClientRect();
  return box.left + box.width / 2;
}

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

test("a row keeps its focused rename entry through reclamation and restores focus to the row if authorization is lost", async () => {
  await page.viewport(1280, 900);
  const events: string[] = [];
  const props = navigation((event) => events.push(event));
  const view = (chat: NonNullable<WorkspaceNavigationProps["chat"]>) => <PwaUiProvider><div className="pwa-root"><DesktopSidebar {...props} chat={chat} /></div></PwaUiProvider>;
  const screen = await render(view(props.chat!));
  try {
    const row = screen.getByTestId("chat-session-row").filter({ hasText: online.title });
    const trigger = row.getByTestId("chat-session-menu");
    trigger.element().focus();
    const previous = row.element();
    const recovered = { ...online, liveness: "stopped" as const, liveReady: false, canResume: true };
    await screen.rerender(view({ ...props.chat!, sessions: [recovered, offline, unknown] }));
    expect(row.element()).toBe(previous);
    await expect.element(trigger).toHaveFocus();
    await screen.rerender(view({ ...props.chat!, sessions: [{ ...recovered, canResume: false }, offline, unknown] }));
    await expect.element(trigger).not.toBeInTheDocument();
    await expect.element(row.getByRole("button", { name: online.title })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(events).toEqual(["select:live"]);
  } finally { await screen.unmount(); }
});

test("desktop chat renders unified rows and routes only authorized actions", async () => {
  await page.viewport(1280, 900);
  const events: string[] = [];
  const screen = await renderPwa(<DesktopSidebar {...navigation((event) => events.push(event))} />);
  try {
    await expect.element(screen.getByRole("heading", { name: "Sessions", exact: true })).toBeVisible();
    expect(screen.getByRole("region", { name: "Sessions", exact: true }).getByTestId("chat-session-row").all()).toHaveLength(3);
    expect(window.matchMedia("(hover: hover) and (pointer: fine)").matches).toBe(true);
    expectNewButtonAlignment(screen.getByTestId("chat-new").element());
    const first = screen.getByTestId("chat-session-row").filter({ hasText: online.title });
    await expect.element(first).toHaveAttribute("data-liveness", "online");
    await expect.element(first.getByText("Office Mac · Project A")).toBeVisible();
    const trigger = first.getByRole("button", { name: "Session actions", exact: true });
    await expect.element(trigger).toHaveAttribute("title", "Session actions");
    expect(trigger.element().querySelector(".lucide-ellipsis")?.getAttribute("width")).toBe("20");
    expect(trigger.element().getAttribute("aria-haspopup")).toBe("menu");
    trigger.element().focus();
    await userEvent.keyboard("{Enter}");
    const menu = screen.getByRole("menu");
    await expect.element(menu).toBeVisible();
    expect(menu.getByRole("menuitem").all()).toHaveLength(1);
    expect(menu.element().closest(".pwa-root")).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.element(menu).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
    await trigger.click();
    await menu.getByRole("menuitem", { name: "Rename session" }).click();
    await expect.poll(() => events).toEqual(["rename:live:Session actions"]);
    const uncertain = screen.getByTestId("chat-session-row").filter({ hasText: unknown.title });
    await expect.element(uncertain.getByTestId("chat-session-menu")).not.toBeInTheDocument();
    const current = uncertain.getByRole("button", { name: unknown.title });
    await current.click();
    await expect.element(current).toHaveAttribute("aria-current", "true");
    await screen.getByTestId("chat-refresh").click();
    await expect.element(screen.getByTestId("chat-more-slots")).not.toBeInTheDocument();
    expect(events).toEqual(["rename:live:Session actions", "reselect", "refresh"]);
    expect(screen.getByTestId("chat-new").element().parentElement?.nextElementSibling).toBe(
      screen.getByRole("heading", { name: "Sessions", exact: true }).element().parentElement,
    );
  } finally { await screen.unmount(); }
});

test("pinned sessions are grouped first without changing the row order or paging", async () => {
  const props = navigation(noop);
  const another = { ...online, key: "another", title: "Another discussion" };
  props.chat!.sessions = [{ ...offline, pinnedAt: 20 }, { ...online, pinnedAt: 10 }, unknown, another];
  const screen = await renderPwa(<DesktopSidebar {...props} />);
  try {
    const pinned = screen.getByRole("region", { name: "Pinned", exact: true });
    const regular = screen.getByRole("region", { name: "Sessions", exact: true });
    expect(pinned.element().nextElementSibling).toBe(regular.element());
    expect(pinned.getByRole("heading", { name: "Pinned" }).element().querySelector(".lucide-pin")).not.toBeNull();
    const titles = (region: typeof pinned) => region.getByTestId("chat-session-row").all()
      .map((row) => row.element().querySelector(".pwa-chat-session-copy > strong")?.textContent);
    expect(titles(pinned)).toEqual([offline.title, online.title]);
    expect(titles(regular)).toEqual([unknown.title, another.title]);
    await expect.element(regular.getByRole("button", { name: unknown.title })).toHaveAttribute("aria-current", "true");
    await expect.element(screen.getByTestId("chat-more-slots")).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

test("pin sends before menu exit, blocks same-row repeats only, and returns focus to the moved row", async () => {
  const events: string[] = [];
  const props = navigation((event) => events.push(event));
  const chat = props.chat!;
  chat.canPin = (row) => row.key === online.key;
  chat.busy = true;
  chat.onSetPinned = (row, pinned) => {
    expect(document.querySelector("[role=menu]")).not.toBeNull();
    events.push(`pin:${row.key}:${pinned}`);
    return true;
  };
  const view = (chat: NonNullable<WorkspaceNavigationProps["chat"]>) => <PwaUiProvider><div className="pwa-root"><DesktopSidebar {...props} chat={chat} /></div></PwaUiProvider>;
  const screen = await render(view(chat));
  try {
    const row = screen.getByTestId("chat-session-row").filter({ hasText: online.title });
    const trigger = row.getByTestId("chat-session-menu");
    const menu = screen.getByRole("menu");
    trigger.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(menu).toBeVisible();
    expect(menu.getByRole("menuitem").all().map((item) => item.element().textContent)).toEqual(["Rename session", "Pin session"]);
    const panel = menu.element();
    const pin = menu.getByRole("menuitem", { name: "Pin session", exact: true }).element() as HTMLButtonElement;
    await expect.poll(() => getComputedStyle(panel).opacity).toBe("1");
    pin.focus();
    flushSync(() => pin.click());
    expect(panel.isConnected).toBe(true);
    expect(panel.hasAttribute("inert")).toBe(true);
    expect(events).toEqual(["pin:live:true"]);
    expect(row.element().closest("section")?.getAttribute("aria-labelledby")).toMatch(/chat-sessions$/);
    await screen.rerender(view({ ...chat, pinPendingKeys: new Set([online.key]) }));
    const pinned = screen.getByRole("region", { name: "Pinned", exact: true });
    await expect.element(pinned.getByRole("button", { name: online.title })).toBeVisible();
    await expect.element(trigger).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    const pending = menu.getByRole("menuitem", { name: "Unpin session", exact: true });
    await expect.element(pending).toHaveAttribute("aria-disabled", "true");
    await expect.element(menu.getByRole("menuitem", { name: "Rename session" })).not.toBeDisabled();
    flushSync(() => (pending.element() as HTMLButtonElement).click());
    await expect.element(menu).toBeVisible();
    expect(events).toEqual(["pin:live:true"]);
    await userEvent.keyboard("{Escape}");
    await expect.element(menu).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();

    await screen.rerender(view({ ...chat, sessions: [{ ...online, pinnedAt: 10 }, offline, unknown] }));
    await expect.element(pinned.getByRole("button", { name: online.title })).toBeVisible();
    await expect.element(trigger).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    const unpin = menu.getByRole("menuitem", { name: "Unpin session", exact: true });
    await expect.element(unpin).toBeVisible();
    await expect.poll(() => getComputedStyle(menu.element()).opacity).toBe("1");
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await expect.element(unpin).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => events).toEqual(["pin:live:true", "pin:live:false"]);
    await screen.rerender(view(chat));
    await expect.element(pinned).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
    await expect.element(screen.getByRole("button", { name: unknown.title })).toHaveAttribute("aria-current", "true");
  } finally { await screen.unmount(); }
});

test.each(["success", "failure", "reduced"] as const)("a fast pin (%s) keeps the menu anchor and only animates the resulting layout", async (mode) => {
  const props = navigation(noop);
  const chat = props.chat!;
  const calls = vi.spyOn(HTMLElement.prototype, "animate");
  const sessions = [online, offline, unknown];
  const view = (rows: readonly UnifiedSession[], deviceId: string | null = null, keys?: string[]) => <PwaUiProvider>
    <div className="pwa-root" ref={(node) => { if (node && mode === "reduced") node.style.setProperty("--pwa-motion-shift", "0"); }}>
      <DesktopSidebar {...props} chat={{ ...chat, sessions: rows, pinMotion: keys && { token: Symbol(), keys: new Set(keys) }, computerFilter: { deviceId, onChange: noop },
        canPin: ({ key }) => key === online.key,
        onSetPinned: () => true }} />
    </div>
  </PwaUiProvider>;
  const screen = await render(view(sessions));
  const pinned = screen.getByRole("region", { name: "Pinned", exact: true });
  const row = screen.getByTestId("chat-session-row").filter({ hasText: online.title });
  const trigger = row.getByTestId("chat-session-menu");
  const menu = screen.getByRole("menu");
  const layoutCalls = () => calls.mock.contexts.flatMap((node, index) => node instanceof HTMLElement &&
    (node.hasAttribute("data-flip-key") || node.hasAttribute("data-flip-ghost")) ? [{ node, frames: calls.mock.calls[index][0] as Keyframe[] }] : []);
  const choose = async (name: string) => {
    await trigger.click();
    await expect.poll(() => getComputedStyle(menu.element()).opacity).toBe("1");
    const menuPanel = menu.element();
    const item = menu.getByRole("menuitem", { name, exact: true }).element() as HTMLButtonElement;
    flushSync(() => item.click());
    return menuPanel;
  };
  try {
    expect(layoutCalls()).toHaveLength(0);
    const initialTop = trigger.element().getBoundingClientRect().top;
    const panel = await choose("Pin session");
    // 模拟写回包及外部更新先于退场结束。第二行必须一起冻结，否则也会拖动锚点。
    const confirmed = [{ ...offline, pinnedAt: 20 }, { ...online, pinnedAt: 10 }, unknown];
    await screen.rerender(view(mode === "failure" ? sessions : confirmed, null, mode === "failure" ? undefined : [offline.key]));
    expect(panel.isConnected).toBe(true);
    expect(trigger.element().getBoundingClientRect().top).toBe(initialTop);
    expect(layoutCalls()).toHaveLength(0);
    await expect.element(menu).not.toBeInTheDocument();
    if (mode === "failure") {
      await expect.element(pinned).not.toBeInTheDocument();
      expect(layoutCalls()).toHaveLength(0);
      return;
    }
    await expect.element(pinned.getByRole("button", { name: online.title })).toBeVisible();
    expect(layoutCalls().some(({ node, frames }) => node.id.endsWith("chat-pinned") && frames[0].opacity === 0)).toBe(true);
    expect(layoutCalls().some(({ node, frames }) => node.dataset.testid === "chat-session-row" && typeof frames[0].transform === "string")).toBe(mode !== "reduced");
    calls.mockClear();
    const newer = [{ ...online, pinnedAt: 30 }, confirmed[0], unknown];
    const select = row.getByRole("button", { name: online.title });
    select.element().focus();
    await screen.rerender(view(newer, null, [online.key]));
    expect(pinned.getByTestId("chat-session-row").first().element().textContent).toContain(online.title);
    await expect.element(select).toHaveFocus();
    expect(layoutCalls().some(({ frames }) => typeof frames[0].transform === "string")).toBe(mode !== "reduced");
    calls.mockClear();
    const paged = [...newer, { ...offline, key: "page", title: "Another page" }];
    await screen.rerender(view(paged));
    await screen.rerender(view(paged, device.deviceId));
    expect(layoutCalls()).toHaveLength(0);
    const exiting = await choose("Unpin session");
    await screen.rerender(view([online, offline, unknown], device.deviceId));
    expect(exiting.isConnected).toBe(true);
    await expect.element(pinned).not.toBeInTheDocument();
    expect(layoutCalls().some(({ node }) => node.hasAttribute("data-flip-ghost") && node.inert && node.getAttribute("aria-hidden") === "true")).toBe(true);
  } finally { calls.mockRestore(); await screen.unmount(); }
});

function SheetHarness({ onEvent, pinFirst = false }: { onEvent: (event: string) => void; pinFirst?: boolean }) {
  const [opened, setOpened] = useState(false);
  const [origin, setOrigin] = useState<HTMLButtonElement | null>(null);
  const props = navigation(onEvent);
  if (pinFirst) props.chat!.sessions = [{ ...online, pinnedAt: 10 }, offline, unknown];
  const [filterId, setFilterId] = useState<string | null>(null);
  props.chat!.computerFilter = { deviceId: filterId, onChange: setFilterId };
  if (filterId === travel.deviceId) props.chat!.paging = { ...props.chat!.paging!, more: true, load: () => onEvent(`more:${filterId}`) };
  return <>
    <button type="button" onClick={(event) => { setOrigin(event.currentTarget); setOpened(true); }}>Open chat navigation</button>
    <SessionSheet {...props} onClose={() => setOpened(false)} opened={opened} focusOrigin={origin} />
  </>;
}

test("reselecting the current session keeps the navigation drawer open", async () => {
  await page.viewport(390, 800);
  const events: string[] = [];
  const screen = await renderPwa(<SheetHarness onEvent={(event) => events.push(event)} />);
  try {
    await screen.getByRole("button", { name: "Open chat navigation" }).click();
    const current = screen.getByRole("button", { name: unknown.title });
    await current.click();
    await expect.element(current).toHaveAttribute("aria-current", "true");
    expect(events).toEqual(["reselect"]);
    await expect.element(screen.getByTestId("chat-new")).toBeVisible();
  } finally { await screen.unmount(); }
});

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

test("touch aligns running and new-reply dots across groups even when only one row has a visible menu", async () => {
  await page.viewport(390, 800);
  await enableTouch();
  const props = navigation(noop);
  const first = { ...online, title: "A long running session title that must still truncate at the status column", working: true, pinnedAt: 10 };
  props.chat!.sessions = [first, { ...online, key: "unseen", title: "New reply", completedUnseen: true }];
  props.chat!.canRename = (row) => row === first;
  props.chat!.onRename = noop;
  const screen = await renderPwa(<SessionSheet {...props} opened onClose={noop} />);
  try {
    await expect.element(screen.getByRole("button", { name: "Session actions", exact: true })).toBeVisible();
    const dot = document.querySelector(".pwa-chat-session-row .pwa-running-indicator-dot")!;
    const reply = document.querySelector(".pwa-chat-session-row .pwa-notice-dot")!;
    const title = document.querySelector(".pwa-chat-session-copy > strong")!;
    expect(title.scrollWidth).toBeGreaterThan(title.clientWidth);
    expect(centerX(dot)).toBeCloseTo(centerX(reply));
  } finally { await screen.unmount(); await resetTouch(); }
});

test("touch shows a recoverable offline row's rename menu before hover and passes its trigger", async () => {
  await page.viewport(390, 800);
  await enableTouch();
  const events: string[] = [];
  const screen = await renderPwa(<SheetHarness onEvent={(event) => events.push(event)} />);
  try {
    expect(window.matchMedia("(pointer: coarse)").matches).toBe(true);
    await touchTap(touchOrigin(screen.getByRole("button", { name: "Open chat navigation" }).element()));
    const row = screen.getByTestId("chat-session-row").filter({ hasText: offline.title });
    const trigger = row.getByRole("button", { name: "Session actions" });
    await expect.element(trigger).toBeVisible();
    const drawer = trigger.element().closest('[role="dialog"]')!;
    await expect.poll(() => new DOMMatrix(getComputedStyle(drawer).transform).m41).toBe(0);
    expect(getComputedStyle(trigger.element()).opacity).toBe("1");
    await touchTap(touchOrigin(trigger.element()));
    const menu = screen.getByRole("menu");
    const rename = menu.getByRole("menuitem", { name: "Rename session" });
    await expect.element(rename).toBeVisible();
    expect(menu.getByRole("menuitem").all()).toHaveLength(1);
    expect(rename.element().querySelector(".lucide-pencil")).not.toBeNull();
    await touchTap(touchOrigin(rename.element()));
    await expect.poll(() => events).toEqual(["rename:saved:Session actions"]);
  } finally {
    await screen.unmount();
    await resetTouch();
  }
});

test("mobile can pin without rename permission and leaves navigation open", async () => {
  await page.viewport(390, 800);
  const events: string[] = [];
  const props = navigation((event) => events.push(event));
  props.chat!.canRename = () => false;
  props.chat!.canPin = (row) => row.key === offline.key;
  props.chat!.onSetPinned = (row, pinned) => { events.push(`pin:${row.key}:${pinned}`); return true; };
  const screen = await renderPwa(<SessionSheet {...props} opened onClose={() => events.push("close")} />);
  try {
    const trigger = screen.getByTestId("chat-session-menu");
    const menu = screen.getByRole("menu");
    trigger.element().focus();
    await userEvent.keyboard("{Enter}");
    const pin = menu.getByRole("menuitem", { name: "Pin session", exact: true });
    await expect.element(pin).toBeVisible();
    expect(menu.getByRole("menuitem").all()).toHaveLength(1);
    await expect.poll(() => document.body.hasAttribute("data-scroll-locked")).toBe(true);
    await userEvent.keyboard("{Escape}");
    await expect.element(menu).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await pin.click();
    await expect.poll(() => events).toEqual(["pin:saved:true"]);
    await expect.element(screen.getByTestId("chat-new")).toBeVisible();
    await expect.element(trigger).toHaveFocus();
    expect(document.body.hasAttribute("data-scroll-locked")).toBe(true);
  } finally { await screen.unmount(); }
});

test("filtering a mobile session list keeps navigation open and limits both groups and paging to the chosen computer", async () => {
  await page.viewport(390, 800);
  const events: string[] = [];
  const screen = await renderPwa(<SheetHarness onEvent={(event) => events.push(event)} pinFirst />);
  try {
    await screen.getByRole("button", { name: "Open chat navigation" }).click();
    const panel = screen.getByRole("dialog", { name: "Filter by computer" });
    const all = screen.getByRole("button", { name: /^All computers 1\/2/ });
    const live = screen.getByRole("button", { name: online.title });
    const saved = screen.getByRole("button", { name: offline.title });
    const more = screen.getByTestId("chat-more-slots");
    await all.click();
    await panel.getByRole("button", { name: /^Office Mac/ }).click();
    const office = screen.getByRole("button", { name: /^Office Mac Online/ });
    await expect.element(office).toHaveFocus();
    const pinned = screen.getByRole("region", { name: "Pinned", exact: true });
    const regular = screen.getByRole("region", { name: "Sessions", exact: true });
    await expect.element(pinned.getByRole("button", { name: online.title })).toBeVisible();
    await expect.element(regular).not.toBeInTheDocument();
    await expect.element(screen.getByText("No sessions")).not.toBeInTheDocument();
    await expect.element(saved).not.toBeInTheDocument();
    await expect.element(more).not.toBeInTheDocument();
    await office.click();
    await expect.element(panel.getByRole("button", { name: /^Office Mac/ })).toHaveAttribute("aria-pressed", "true");
    await panel.getByRole("button", { name: /^Travel Mac/ }).click();
    const travelTrigger = screen.getByRole("button", { name: /^Travel Mac Offline/ });
    await expect.element(travelTrigger).toHaveFocus();
    await expect.element(regular.getByRole("button", { name: offline.title })).toBeVisible();
    await expect.element(pinned).not.toBeInTheDocument();
    await expect.element(live).not.toBeInTheDocument();
    await expect.element(more).not.toBeInTheDocument();
    await expect.poll(() => events).toEqual(["more:travel"]);
    await travelTrigger.click();
    await panel.getByRole("button", { name: "All computers", exact: true }).click();
    await expect.element(all).toHaveFocus();
    await expect.element(live).toBeVisible();
    await expect.element(saved).toBeVisible();
    expect(events).toEqual(["more:travel"]);
  } finally { await screen.unmount(); }
});

test("mobile management opens over navigation, restores its trigger, and selection uses drawer handoff", async () => {
  await page.viewport(390, 800);
  const events: string[] = [];
  const screen = await renderPwa(<SheetHarness onEvent={(event) => events.push(event)} />);
  try {
    const opener = screen.getByRole("button", { name: "Open chat navigation" });
    await opener.click();
    const management = screen.getByRole("button", { name: /All computers 1\/2 online/ });
    await management.click();
    const panel = screen.getByRole("dialog", { name: "Filter by computer" });
    await expect.element(panel.getByText("Travel Mac")).toBeVisible();
    await expect.element(panel.getByText("Offline", { exact: true })).toBeVisible();
    await expect.element(panel.getByRole("button", { name: /^Travel Mac/ })).toHaveAttribute("aria-pressed", "false");
    expect(panel.element().closest(".pwa-root")).not.toBeNull();
    const title = getComputedStyle(panel.getByText("Filter by computer", { exact: true }).element());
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

const targetDevices: readonly NewSessionDevice[] = [
  { device, online: true, projects: [{ project_id: "a", name: "Project A" }, { project_id: "b", name: "Project B" }], loading: false, more: true },
  { device: travel, online: false, projects: [{ project_id: "c", name: "Project C" }], loading: false, more: false },
];

function ComposerHarness({ onEvent, devices = targetDevices }: { onEvent: (event: string) => void; devices?: readonly NewSessionDevice[] }) {
  const [draft, setDraft] = useState("");
  const [target, setTarget] = useState<NewSessionTarget>({ deviceId: device.deviceId, projectId: devices[0]?.projects[0]?.project_id ?? null });
  const [newSession, setNewSession] = useState(true);
  const tray = <TargetSelectionTray target={target} devices={devices} onSelect={(next) => { setTarget(next); onEvent(`target:${next.deviceId}:${next.projectId}`); }} onMore={(id) => onEvent(`projects:${id}`)} />;
  return <div style={{ position: "fixed", inset: 0, display: "flex", flexDirection: "column" }}>
    <button type="button" hidden data-testid="enter-session" onClick={() => setNewSession(false)} />
    <button type="button" hidden data-testid="switch-target" onClick={() => setTarget({ deviceId: device.deviceId, projectId: "b" })} />
    {newSession ? <NewSessionWorkspace target={target} devices={devices} onSelect={setTarget} onMore={noop} /> : <div style={{ flex: 1 }} />}
    <footer className="pwa-chat-footer"><MessageComposer
      newSession={newSession} topTray={newSession ? tray : undefined}
      attachments={[]} canAttach={false} sendingAttachments={false} isOnline sendReady={Boolean(target.projectId)} isWorking={false} stopping={false}
      draft={draft} onDraftChange={setDraft} onSend={() => onEvent(`send:${draft}`)} onStop={noop} onAddFiles={noop} onRemoveAttachment={noop} onRetryAttachment={noop}
      commandModels={[]} commandCurrentModel={null} commandCurrentModelFallback={null} commandThinking="off" commandPendingAction={null}
      commandsEnabled={false} modelSettingsEnabled={false} hideBuiltins menuScopeKey={`${target.deviceId}:${target.projectId}`}
      onCompactSession={noop} onSetModel={noop} onSetThinking={noop} onCommandsOpen={noop}
    /></footer>
  </div>;
}

test("separate target menus support keyboard, offline status, paging and Escape; composer respects IME and Enter preference", async () => {
  await page.viewport(1280, 900);
  const original = localStorage.getItem(ENTER_SENDS_STORAGE_KEY);
  localStorage.setItem(ENTER_SENDS_STORAGE_KEY, "false");
  const events: string[] = [];
  const screen = await renderPwa(<ComposerHarness onEvent={(event) => events.push(event)} />);
  try {
    expect(document.querySelector(".pwa-chat-new-content")!.children).toHaveLength(2);
    const computer = screen.getByTestId("chat-target-computer");
    computer.element().focus();
    await userEvent.keyboard("{Enter}");
    const menu = screen.getByRole("menu");
    await expect.element(menu).toBeVisible();
    expect(menu.element().closest(".pwa-root")).not.toBeNull();
    const offlineItem = menu.getByRole("menuitem", { name: "Travel Mac" });
    await expect.element(offlineItem).toBeDisabled();
    await expect.element(offlineItem).toHaveTextContent("Offline");
    expect(menu.getByTestId("chat-computer").all()).toHaveLength(2);
    expect(menu.getByTestId("chat-project").all()).toHaveLength(0);
    await userEvent.keyboard("{Escape}");
    await expect.element(computer).toHaveFocus();
    const project = screen.getByTestId("chat-target-project");
    project.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(menu.getByRole("menuitem", { name: "Project A", exact: true })).toBeVisible();
    expect(menu.getByTestId("chat-project").all()).toHaveLength(2);
    expect(menu.getByTestId("chat-computer").all()).toHaveLength(0);
    await expect.poll(() => getComputedStyle(menu.element()).opacity).toBe("1");
    expect(Math.round(menu.getByTestId("chat-project").all()[0].element().getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(menu.getByRole("menuitem", { name: "Project A", exact: true })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await expect.element(project).toHaveTextContent("Project B");
    await project.click();
    await menu.getByTestId("chat-more-projects").click();
    expect(events).toEqual(["target:office:b", "projects:office"]);
    await expect.element(menu).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(project).toHaveFocus();
    const input = screen.getByTestId("chat-first-input");
    await input.fill("hello");
    await userEvent.keyboard("{Enter}");
    expect(events).toEqual(["target:office:b", "projects:office"]);
    const textarea = input.element();
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: !isAppleKeyboard(), metaKey: isAppleKeyboard(), bubbles: true, isComposing: true }));
    expect(events).toEqual(["target:office:b", "projects:office"]);
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await input.fill("hello");
    await screen.getByTestId("chat-first-send").click();
    expect(events).toEqual(["target:office:b", "projects:office", "send:hello"]);
  } finally {
    await screen.unmount();
    if (original === null) localStorage.removeItem(ENTER_SENDS_STORAGE_KEY);
    else localStorage.setItem(ENTER_SENDS_STORAGE_KEY, original);
  }
});

test("a short touch viewport scrolls the current computer's project menu upward without flipping", async () => {
  await page.viewport(390, 360);
  await enableTouch();
  const events: string[] = [];
  const projects = Array.from({ length: 12 }, (_, index) => ({ project_id: String(index), name: `Project ${index}` }));
  const screen = await renderPwa(<ComposerHarness devices={[{ ...targetDevices[0], projects }, targetDevices[1]]} onEvent={(event) => events.push(event)} />);
  try {
    const trigger = screen.getByTestId("chat-target-project");
    await expect.poll(() => Math.round(document.querySelector(".pwa-chat-target-tray-slot")!.getBoundingClientRect().height)).toBe(46);
    await touchTap(touchOrigin(trigger.element()));
    const menu = screen.getByRole("menu");
    await expect.element(menu).toBeVisible();
    const panel = menu.element() as HTMLElement;
    await expect.poll(() => getComputedStyle(panel).opacity).toBe("1");
    const box = panel.getBoundingClientRect();
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(Math.round(box.bottom)).toBeLessThanOrEqual(trigger.element().getBoundingClientRect().top);
    expect(panel.scrollHeight).toBeGreaterThan(panel.clientHeight);
    expect(menu.getByTestId("chat-computer").all()).toHaveLength(0);
    panel.scrollTop = panel.scrollHeight;
    await touchTap(touchOrigin(menu.getByTestId("chat-more-projects").element()));
    expect(events).toEqual(["projects:office"]);
    await expect.element(menu).toBeVisible();
  } finally {
    await screen.unmount();
    await resetTouch();
  }
});

test.each([390, 1280])("%ipx target tray truncates long names, preserves hit areas and stays behind the unchanged composer card", async (width) => {
  await page.viewport(width, 800);
  const longDevices = [{ ...targetDevices[0], device: { ...device, nickname: "Office computer with a very long display name" }, projects: [{ project_id: "a", name: "An extremely long project name that cannot fit in one narrow line" }] }];
  const screen = await renderPwa(<ComposerHarness devices={longDevices} onEvent={noop} />);
  try {
    const computer = screen.getByTestId("chat-target-computer").element() as HTMLButtonElement;
    const project = screen.getByTestId("chat-target-project").element() as HTMLButtonElement;
    const panel = document.querySelector<HTMLElement>(".pwa-chat-target-tray")!;
    const card = document.querySelector<HTMLElement>(".pwa-composer-card")!;
    await expect.poll(() => Math.round(panel.getBoundingClientRect().height - parseFloat(getComputedStyle(panel).paddingBottom))).toBe(46);
    const cardBox = card.getBoundingClientRect();
    const computerBox = computer.getBoundingClientRect();
    const projectBox = project.getBoundingClientRect();
    expect(computer.tagName).toBe("BUTTON");
    expect(project.tagName).toBe("BUTTON");
    expect(computerBox.height).toBeGreaterThanOrEqual(44);
    expect(projectBox.height).toBeGreaterThanOrEqual(44);
    expect(computerBox.top).toBe(projectBox.top);
    expect(computerBox.right).toBeLessThan(projectBox.left);
    expect(computerBox.width).toBeLessThanOrEqual(panel.clientWidth * 0.45);
    expect(panel.getBoundingClientRect().left - cardBox.left).toBeCloseTo(8);
    expect(cardBox.right - panel.getBoundingClientRect().right).toBeCloseTo(8);
    expect(getComputedStyle(panel).backgroundColor).not.toBe(getComputedStyle(card).backgroundColor);
    for (const trigger of [computer, project]) {
      const label = trigger.querySelector("span")!;
      expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
      expect(getComputedStyle(label).whiteSpace).toBe("nowrap");
      expect(trigger.title).toBe(label.textContent);
      expect(trigger.querySelector("svg")!.getBoundingClientRect().width).toBe(16);
      expect(trigger.querySelector(".pwa-chat-target-chevron")!.getBoundingClientRect().width).toBe(14);
      if (width === 390) expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
    }
    await screen.getByTestId("chat-first-input").click();
    expect(getComputedStyle(card).zIndex).toBe("1");
    await expect.poll(() => getComputedStyle(card).borderTopColor).not.toBe(getComputedStyle(panel).borderTopColor);
    const hit = document.elementFromPoint(cardBox.left + cardBox.width / 2, cardBox.top + 1);
    expect(hit === card || card.contains(hit)).toBe(true);
    (screen.getByTestId("enter-session").element() as HTMLButtonElement).click();
    await expect.element(screen.getByTestId("chat-target-computer")).not.toBeInTheDocument();
    await expect.poll(() => card.getBoundingClientRect().bottom).toBeCloseTo(cardBox.bottom);
    expect(card.getBoundingClientRect().height).toBeCloseTo(cardBox.height);
    expect(card.getBoundingClientRect().width).toBeCloseTo(cardBox.width);
  } finally { await screen.unmount(); }
});

test("a project scope change keeps the actual target tray and focused textarea mounted without replaying entry", async () => {
  const screen = await renderPwa(<ComposerHarness onEvent={noop} />);
  try {
    const tray = document.querySelector<HTMLElement>(".pwa-chat-target-tray-slot")!;
    await expect.poll(() => Math.round(tray.getBoundingClientRect().height)).toBe(46);
    await Promise.allSettled(tray.getAnimations().map(animation => animation.finished));
    const textarea = screen.getByTestId("chat-first-input").element();
    textarea.focus();
    flushSync(() => (screen.getByTestId("switch-target").element() as HTMLButtonElement).click());
    expect(document.querySelector(".pwa-chat-target-tray-slot")).toBe(tray);
    expect(screen.getByTestId("chat-first-input").element()).toBe(textarea);
    expect(document.activeElement).toBe(textarea);
    expect(tray.getBoundingClientRect().height).toBe(46);
    expect(tray.getAnimations()).toHaveLength(0);
    await expect.element(screen.getByTestId("chat-target-project")).toHaveTextContent("Project B");
  } finally { await screen.unmount(); }
});

test("switching to an online computer without projects emits a locked null project and preserves the draft", async () => {
  const events: string[] = [];
  const screen = await renderPwa(<ComposerHarness devices={[targetDevices[0], { ...targetDevices[1], online: true, projects: [] }]} onEvent={(event) => events.push(event)} />);
  try {
    await screen.getByTestId("chat-first-input").fill("Keep this draft");
    await screen.getByTestId("chat-target-computer").click();
    await screen.getByRole("menuitem", { name: "Travel Mac", exact: true }).click();
    expect(events).toEqual(["target:travel:null"]);
    await expect.element(screen.getByTestId("chat-target-computer")).toHaveTextContent("Travel Mac");
    await expect.element(screen.getByTestId("chat-target-project")).toHaveTextContent("No available projects");
    await expect.element(screen.getByTestId("chat-first-input")).toHaveValue("Keep this draft");
    await expect.element(screen.getByTestId("chat-first-send")).toBeDisabled();
    await screen.getByTestId("chat-target-project").click();
    const menu = screen.getByRole("menu");
    await expect.element(menu.getByText("No available projects", { exact: true })).toBeVisible();
    expect(menu.getByTestId("chat-project").all()).toHaveLength(0);
    await screen.getByTestId("chat-target-computer").click();
    await expect.element(menu.getByRole("menuitem", { name: "Office Mac", exact: true })).toBeVisible();
    expect(menu.getByTestId("chat-project").all()).toHaveLength(0);
    await menu.getByRole("menuitem", { name: "Office Mac", exact: true }).click();
    expect(events).toEqual(["target:travel:null", "target:office:a"]);
    await expect.element(screen.getByTestId("chat-first-input")).toHaveValue("Keep this draft");
  } finally { await screen.unmount(); }
});

test("the selected project stays visible while its project list is refreshing", async () => {
  const screen = await renderPwa(<ComposerHarness devices={[{ ...targetDevices[0], loading: true }]} onEvent={noop} />);
  try {
    const project = screen.getByTestId("chat-target-project");
    await expect.element(project).toHaveTextContent("Project A");
    await project.click();
    await expect.element(screen.getByRole("menu").getByText("Loading projects…", { exact: true })).toBeVisible();
    await expect.element(project).toHaveTextContent("Project A");
  } finally { await screen.unmount(); }
});

test.each([
  { loading: true, error: undefined, label: "Loading projects…" },
  { loading: false, error: "/private/host/path: raw failure", label: "Could not load projects." },
  { loading: false, error: undefined, label: "No available projects" },
])("project status stays in the tray: $label", async ({ loading, error, label }) => {
  const screen = await renderPwa(<ComposerHarness devices={[{ ...targetDevices[0], projects: [], more: false, loading, error }]} onEvent={noop} />);
  try {
    const project = screen.getByTestId("chat-target-project");
    await expect.element(project).toHaveTextContent(label);
    expect(document.querySelector(".pwa-chat-new-content")!.children).toHaveLength(2);
    await project.click();
    const menu = screen.getByRole("menu");
    await expect.element(menu.getByText(label, { exact: true })).toBeVisible();
    expect(menu.getByTestId("chat-project").all()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("/private/host/path");
    await userEvent.keyboard("{Escape}");
    await expect.element(project).toHaveFocus();
  } finally { await screen.unmount(); }
});

test.each([390, 1280])("new session distinguishes the accent mark from the offline icon at %ipx", async width => {
  await page.viewport(width, 844);
  const root = document.documentElement;
  const previous = root.dataset.mantineColorScheme;
  const content = (online: boolean) => <PwaUiProvider><div className="pwa-root">
    <NewSessionWorkspace target={null} devices={[{ ...targetDevices[0], online }]} onSelect={noop} onMore={noop} />
  </div></PwaUiProvider>;
  const screen = await render(content(true));
  try {
    const heading = screen.getByRole("heading", { name: "Start a new session", exact: true }).element();
    expect(getComputedStyle(heading).clipPath).toBe("inset(50%)");
    const mark = document.querySelector<SVGSVGElement>(".pwa-chat-new-mark")!;
    const size = width === 390 ? 64 : 72;
    expect(mark).toHaveAttribute("aria-hidden", "true");
    expect(mark.querySelectorAll("path")).toHaveLength(4);
    expect(mark.querySelector("g")).toHaveAttribute("transform", "translate(-12 -10) scale(1.27)");
    const box = mark.getBoundingClientRect();
    expect([box.width, box.height]).toEqual([size, size]);
    const shift = new DOMMatrix(getComputedStyle(mark).transform);
    expect(shift.e).toBeCloseTo(-size * 0.01);
    expect(shift.f).toBeCloseTo(-size * 0.0565);
    for (const [scheme, color] of [["light", "rgb(68, 99, 150)"], ["dark", "rgb(152, 184, 230)"]]) {
      root.dataset.mantineColorScheme = scheme;
      expect(getComputedStyle(mark).fill).toBe(color);
    }
    await screen.rerender(content(false));
    expect(document.querySelector(".pwa-brand-mark")).toBeNull();
    const offline = document.querySelector(".lucide-monitor-off")!;
    expect(offline.getBoundingClientRect().width).toBe(36);
    expect(getComputedStyle(offline).color).toBe("rgb(188, 188, 188)");
    root.dataset.mantineColorScheme = "light";
    expect(getComputedStyle(offline).color).toBe("rgb(96, 96, 96)");
  } finally {
    if (previous === undefined) delete root.dataset.mantineColorScheme;
    else root.dataset.mantineColorScheme = previous;
    await screen.unmount();
  }
});

test("the offline workspace retains its explanation and management action without a target capsule", async () => {
  const events: string[] = [];
  const screen = await renderPwa(<NewSessionWorkspace target={null} devices={[targetDevices[1]]} onSelect={noop} onMore={noop} onManage={() => events.push("manage")} />);
  try {
    await expect.element(screen.getByRole("heading", { name: "No computers online" })).toBeVisible();
    await expect.element(screen.getByText("Connect a paired computer to start a session.")).toBeVisible();
    await screen.getByRole("button", { name: "Manage paired computers" }).click();
    expect(events).toEqual(["manage"]);
    expect(document.querySelector(".pwa-chat-target-tray")).toBeNull();
  } finally { await screen.unmount(); }
});

function StatusHarness({ navigationProps = navigation(noop) }: { navigationProps?: WorkspaceNavigationProps }) {
  const { route, openSettings, closeSettings } = useSettingsRoute();
  return <PwaWorkspaceLayout navigation={navigationProps} titleBar={{ title: online.title, showTitle: true }} sessionStatus={{ title: online.title, view: { kind: "offline" }, saved: { model: "Recorded model" } }} toast={null} settingsRoute={route} onOpenSettings={openSettings} onSettingsBack={closeSettings} renderSettings={() => null} overlays={null} closeBackgroundOverlay={(close) => close()}>{null}</PwaWorkspaceLayout>;
}

const pageRows = Array.from({ length: 64 }, (_, index) => ({ ...online, key: `item-${index}`, title: `Session ${index}` }));
const scrollList = () => document.querySelector<HTMLElement>(".pwa-navigation-scroll")!;
const scrollWheel = (list: HTMLElement, deltaY: number) => list.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true }));
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));

test("a short frozen prefix requires user intent even when the list has no scroll range", async () => {
  await page.viewport(1440, 900);
  const events: string[] = [];
  const props = navigation(event => events.push(event));
  const chat = props.chat!;
  const screen = await render(<PwaUiProvider><StatusHarness navigationProps={{ ...props, chat: {
    ...chat, sessions: pageRows.slice(0, 1), paging: { ...chat.paging!, more: true, manualOnly: true },
  } }} /></PwaUiProvider>);
  try {
    await frame(); await frame();
    const list = scrollList();
    expect(list.scrollHeight).toBe(list.clientHeight);
    expect(events).toEqual([]);
    scrollWheel(list, 80);
    expect(events).toEqual(["more"]);
  } finally { await screen.unmount(); }
});

test("global paging follows forward focus and downward reading, keeps the tail stable and offers one fixed retry", async () => {
  await page.viewport(1440, 900);
  const events: string[] = [];
  const props = navigation(event => events.push(event));
  const chat = props.chat!;
  const visible = vi.fn();
  const view = (count: number, state?: "loading" | "failed") => <PwaUiProvider><StatusHarness navigationProps={{ ...props, chat: {
    ...chat, canRename: () => false, sessions: pageRows.slice(0, count), paging: { ...chat.paging!, more: true,
      loading: state === "loading", failed: state === "failed", setVisible: visible },
  } }} /></PwaUiProvider>;
  const screen = await render(view(32));
  try {
    const list = scrollList();
    expect(visible).toHaveBeenCalledWith(true);
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight * 1.5);
    list.scrollTop = list.scrollHeight;
    await frame();
    scrollWheel(list, -100);
    expect(events).toEqual([]);
    const previous = screen.getByRole("button", { name: "Session 30", exact: true });
    previous.element().focus({ preventScroll: true });
    await userEvent.keyboard("{Tab}");
    await expect.element(screen.getByRole("button", { name: "Session 31", exact: true })).toHaveFocus();
    expect(events).toEqual(["more"]);
    const top = list.scrollTop;
    const y = previous.element().getBoundingClientRect().top;
    await screen.rerender(view(32, "loading"));
    expect(list.parentElement?.textContent).not.toContain("Loading sessions…");
    scrollWheel(list, 80);
    await userEvent.keyboard("{End}");
    await expect.element(screen.getByText("Loading sessions…")).toBeVisible();
    expect(events).toEqual(["more"]);
    await screen.rerender(view(32, "failed"));
    const retry = screen.getByRole("button", { name: "Could not load sessions · Retry" });
    expect(retry.all()).toHaveLength(1);
    const box = retry.element().getBoundingClientRect();
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.top).toBeGreaterThanOrEqual(list.getBoundingClientRect().bottom);
    expect(box.bottom).toBeLessThanOrEqual(screen.getByRole("button", { name: /^All computers/ }).element().getBoundingClientRect().top);
    scrollWheel(list, 80);
    await retry.click();
    expect(events).toEqual(["more", "retry"]);
    await screen.rerender(view(64));
    expect(document.activeElement).toBe(list);
    expect(list.scrollTop).toBe(top);
    expect(previous.element().getBoundingClientRect().top).toBe(y);
    expect(screen.getByTestId("chat-session-row").all()).toHaveLength(64);
    await userEvent.keyboard("{End}");
    await expect.poll(() => events).toEqual(["more", "retry", "more"]);
    expect(visible.mock.calls).toEqual([[true]]);
  } finally { await screen.unmount(); }
  expect(visible.mock.calls).toEqual([[true], [false]]);
});

test("reading holds structural changes until idle, rechecks actions immediately and keeps the nearest retained anchor", async () => {
  await page.viewport(1440, 900);
  const props = navigation(noop);
  const chat = props.chat!;
  const select = vi.fn();
  const rows = pageRows.slice(0, 32);
  const view = (sessions: readonly UnifiedSession[], blocked = false) => <PwaUiProvider><StatusHarness navigationProps={{ ...props, chat: {
    ...chat, sessions, onSelect: select, canSelect: row => !blocked || row.key !== rows[10].key,
  } }} /></PwaUiProvider>;
  const screen = await render(view(rows));
  try {
    const list = scrollList();
    const button = screen.getByRole("button", { name: "Session 10", exact: true });
    const neighbor = screen.getByRole("button", { name: "Session 11", exact: true });
    list.scrollTop = button.element().closest<HTMLElement>(".pwa-chat-session-row")!.offsetTop + 5;
    await frame();
    const y = neighbor.element().getBoundingClientRect().top;
    const calls = vi.spyOn(list, "scrollTo");
    list.dispatchEvent(new TouchEvent("touchstart"));
    await screen.rerender(view(pageRows));
    expect(screen.getByTestId("chat-session-row").all()).toHaveLength(64);
    expect(calls).not.toHaveBeenCalled();
    await screen.rerender(view([{ ...unknown, title: "Earlier result" }, ...pageRows], true));
    const added = { ...offline, title: "Latest result", navigationWorkspace: { name: "old-tree", removed: true } };
    await screen.rerender(view([added, unknown, ...pageRows.filter(row => row.key !== rows[10].key)], true));
    await expect.element(button).toHaveAttribute("aria-disabled", "true");
    (button.element() as HTMLButtonElement).click();
    expect(select).not.toHaveBeenCalled();
    expect(button.element().closest(".pwa-chat-session-row")?.querySelector(".pwa-chat-row-menu")).toBeNull();
    expect(list.textContent).not.toContain("Latest result");
    expect(neighbor.element().getBoundingClientRect().top).toBe(y);
    list.dispatchEvent(new TouchEvent("touchend"));
    await frame();
    expect(list.textContent).not.toContain("Latest result");
    const latest = screen.getByRole("button", { name: "Latest result" });
    await expect.element(latest).toBeInTheDocument();
    expect(latest.element().querySelector(".lucide-folder-x")).not.toBeNull();
    expect(list.textContent).not.toContain("Earlier result");
    expect(Math.abs(neighbor.element().getBoundingClientRect().top - y)).toBeLessThanOrEqual(1);
    expect(calls).toHaveBeenCalledTimes(1);
    calls.mockRestore();
  } finally { await screen.unmount(); }
});

test("an active notification alone animates a pin across the page boundary, and silent calibration cancels ghosts", async () => {
  const props = navigation(noop);
  const rows = [online, offline, unknown];
  const incoming = { ...online, key: "incoming", title: "New pin", pinnedAt: 1 };
  const pinned = [incoming, online, offline];
  const motion = () => ({ token: Symbol(), keys: new Set([incoming.key]) });
  const view = (sessions: UnifiedSession[], pinMotion?: ReturnType<typeof motion>, navigationActive = true) => <PwaUiProvider>
    <div className="pwa-root"><DesktopSidebar {...props} navigationActive={navigationActive} chat={{ ...props.chat!, sessions, pinMotion }} /></div>
  </PwaUiProvider>;
  const screen = await render(view(rows));
  const calls = vi.spyOn(HTMLElement.prototype, "animate");
  const moves = () => calls.mock.contexts.filter(node => node instanceof HTMLElement && node.dataset.flipKey?.startsWith("row:"));
  try {
    await screen.rerender(view(pinned));
    await screen.rerender(view(rows));
    expect(moves()).toHaveLength(0);
    const pin = motion();
    await screen.rerender(view(pinned, pin));
    expect(moves().length).toBeGreaterThan(0);
    calls.mockClear();
    await screen.rerender(view(pinned, pin));
    expect(moves()).toHaveLength(0);
    await screen.rerender(view(rows, motion()));
    expect(moves().length).toBeGreaterThan(0);
    expect(document.querySelector("[data-flip-ghost]")).not.toBeNull();
    calls.mockClear();
    await screen.rerender(view(pinned));
    expect(document.querySelector("[data-flip-ghost]")).toBeNull();
    expect(moves()).toHaveLength(0);
    const hidden = motion();
    await screen.rerender(view(rows, hidden, false));
    await screen.rerender(view(rows, hidden));
    expect(moves()).toHaveLength(0);
  } finally { calls.mockRestore(); await screen.unmount(); }
});

test("mobile paging ignores preview, restoration, drag and inert; downward touch at the edge requests just one page", async () => {
  await page.viewport(390, 844);
  await enableTouch();
  const events: string[] = [];
  const props = navigation(event => events.push(event));
  const visible = vi.fn();
  const chat = { ...props.chat!, sessions: pageRows.slice(0, 32), paging: { ...props.chat!.paging!, more: true, setVisible: visible },
    canSelect: () => false };
  const view = (preview: boolean) => <PwaUiProvider><div className="pwa-root">
    <SessionSheet {...props} chat={chat} preview={preview} opened instant onClose={noop} restoreScrollTop={10000} />
  </div></PwaUiProvider>;
  const screen = await render(view(true));
  try {
    const panel = screen.getByRole("dialog");
    await expect.element(panel).toBeVisible();
    const list = scrollList();
    expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight);
    scrollWheel(list, 100);
    expect(visible).not.toHaveBeenCalledWith(true);
    await screen.rerender(view(false));
    await expect.poll(() => visible.mock.calls.at(-1)).toEqual([true]);
    const drawer = panel.element();
    for (const attribute of ["data-pwa-dragging", "inert"]) {
      drawer.setAttribute(attribute, "");
      scrollWheel(list, 100);
      await expect.poll(() => visible.mock.calls.at(-1)).toEqual([false]);
      drawer.removeAttribute(attribute);
      await expect.poll(() => visible.mock.calls.at(-1)).toEqual([true]);
    }
    (screen.getByRole("button", { name: "Session 31", exact: true }).element() as HTMLButtonElement).click();
    expect(events).toEqual([]);
    await touchDrag(touchOrigin(list), 0, -80);
    await expect.poll(() => events).toEqual(["more"]);
  } finally { await screen.unmount(); await resetTouch(); }
});

function expectNavigationFocusFits(button: Element) {
  const scroll = button.closest<HTMLElement>(".pwa-navigation-scroll")!;
  const clip = scroll.getBoundingClientRect();
  const box = button.getBoundingClientRect();
  const style = getComputedStyle(button);
  const outline = parseFloat(style.outlineWidth);
  expect(style.outlineStyle).toBe("solid");
  expect(outline).toBe(2);
  expect(style.outlineOffset).toBe("0px");
  expect(box.left - outline).toBeGreaterThanOrEqual(clip.left);
  expect(box.right + outline).toBeLessThanOrEqual(clip.right - (scroll.offsetWidth - scroll.clientWidth));
}

test.each([1440, 390])("%ipx chat navigation keeps full focus rings, row spacing and distinct project labels", async (width) => {
  const mobile = width === 390;
  await page.viewport(width, 800);
  if (mobile) await enableTouch();
  const rows = [
    { row: { ...online, title: "  Project A  ", projectName: "\tProject A ", liveReady: false }, detail: "Office Mac" },
    { row: { ...offline, title: "Project A follow-up" }, detail: "Travel Mac · Project A" },
    { row: { ...online, key: "case", title: "project a" }, detail: "Office Mac · Project A" },
    { row: { ...unknown, projectName: undefined }, detail: "Travel Mac" },
  ];
  const props = navigation(noop);
  props.chat!.sessions = rows.map(({ row }) => row);
  const screen = await render(<PwaUiProvider><StatusHarness navigationProps={props} /></PwaUiProvider>);
  try {
    const panel = mobile ? screen.getByRole("dialog", { name: /Pi Air.*Workspace/ }) : screen.getByRole("complementary", { name: "Workspace navigation" });
    if (mobile) {
      expect(window.matchMedia("(pointer: coarse)").matches).toBe(true);
      await touchTap(touchOrigin(screen.getByRole("button", { name: "Open navigation" }).element()));
      await expect.element(panel).toBeVisible();
      await expect.poll(() => new DOMMatrix(getComputedStyle(panel.element()).transform).m41).toBe(0);
    }
    const newButton = panel.getByTestId("chat-new");
    const refresh = panel.getByTestId("chat-refresh");
    const firstRow = panel.getByRole("button", { name: "Project A", exact: true });
    refresh.element().focus();
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await expect.element(newButton).toHaveFocus();
    expectNavigationFocusFits(newButton.element());
    await userEvent.keyboard("{Tab}{Tab}");
    await expect.element(firstRow).toHaveFocus();
    expectNavigationFocusFits(firstRow.element());

    const panelBox = panel.element().getBoundingClientRect();
    expect(newButton.element().getBoundingClientRect().left - panelBox.left).toBeCloseTo(8);
    const firstBox = firstRow.element().getBoundingClientRect();
    expect(firstBox.left - panelBox.left).toBeCloseTo(8);
    expect(panelBox.right - firstBox.right).toBeCloseTo(8);
    expect(firstBox.height).toBeGreaterThanOrEqual(44);

    const section = panel.getByRole("region", { name: "Sessions", exact: true });
    const rendered = section.getByTestId("chat-session-row").all();
    expect(rendered).toHaveLength(rows.length);
    let bottom = section.getByRole("heading").element().getBoundingClientRect().bottom;
    for (const [index, { row, detail }] of rows.entries()) {
      const item = rendered[index];
      const box = item.element().getBoundingClientRect();
      expect(box.top - bottom).toBeCloseTo(index ? 4 : 0);
      bottom = box.bottom;
      const button = item.getByRole("button", { name: row.title.trim(), exact: true }).element();
      const subtitle = button.querySelector(".pwa-chat-session-copy > span")!;
      expect(button.querySelector("strong")!.textContent).toBe(row.title);
      expect(button.getAttribute("title")).toBe(row.title);
      expect(button.getAttribute("aria-description")).toBe(detail);
      expect(subtitle.getAttribute("title")).toBe(detail);
      expect(subtitle.textContent).toBe(detail);
    }
    expect(bottom).toBeCloseTo(section.element().getBoundingClientRect().bottom);
  } finally {
    await screen.unmount();
    if (mobile) await resetTouch();
  }
});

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
  const unpaired: WorkspaceNavigationProps = { ...base, devices: [], pairingPresence: {}, chat: { ...base.chat!, sessions: [], selectedKey: null } };
  return <PwaWorkspaceLayout navigation={unpaired} titleBar={{ title: "Pi Air", showTitle: false }} toast={null} settingsRoute={route} onOpenSettings={openSettings} onSettingsBack={closeSettings} renderSettings={() => null} overlays={null} closeBackgroundOverlay={(close) => close()}>{null}</PwaWorkspaceLayout>;
}

test("unpaired chat navigation hides empty session groups, keeps direct pairing in desktop and mobile footers, and omits collapsed new-session", async () => {
  await page.viewport(1280, 900);
  const events: string[] = [];
  const screen = await render(<PwaUiProvider><UnpairedChatHarness onEvent={(event) => events.push(event)} /></PwaUiProvider>);
  try {
    await expect.element(screen.getByTestId("chat-new")).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("chat-refresh")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("heading", { name: "Sessions" })).not.toBeInTheDocument();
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
    await expect.element(drawer.getByRole("heading", { name: "Sessions" })).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});
