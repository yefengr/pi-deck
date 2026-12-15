import { useState } from "react";
import { flushSync } from "react-dom";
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
import { LaunchComposer, NewSessionWorkspace, TargetSelectionTray, type NewSessionDevice, type NewSessionTarget } from "./new-session-workspace";
import { MessageComposer } from "./message-composer";
import { PwaUiProvider } from "./pwa-ui-provider";
import { PwaWorkspaceLayout } from "./pwa-workspace-layout";
import { SessionSheet } from "./session-sheet";
import { WorkspaceSessionMenu } from "./session-navigation";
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
      computerFilter: { deviceId: null, onChange: noop },
      online: [online], offline: [offline, unknown], selectedKey: unknown.key, busy: false,
      moreSlots: [travel.deviceId],
      onNew: () => onEvent("new"), onRefresh: () => onEvent("refresh"), onSelect: (row) => onEvent(`select:${row.key}`), onReselect: () => onEvent("reselect"),
      onStop: (row) => onEvent(`stop:${row.key}`), onResume: (row) => onEvent(`resume:${row.key}`),
      onMoreSlots: (id) => onEvent(`more:${id}`),
    },
  };
}

afterEach(async () => { await page.viewport(1280, 900); });

test.each(["light", "dark"] as const)("distinguishes a static running dot from a new reply in %s mode", async (appearance) => {
  const saved = localStorage.getItem(APPEARANCE_STORAGE_KEY);
  localStorage.setItem(APPEARANCE_STORAGE_KEY, appearance);
  const props = navigation(noop);
  props.chat!.online = [{ ...online, working: true }, { ...online, key: "unseen", canStop: false, completedUnseen: true }];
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
  props.chat!.online = [
    { ...online, projectName: "pi-deck", slot: tree("login-fix") },
    { ...online, key: "long", title: "Long names", projectName: "pi-deck-workspace", working: true, slot: tree(name) },
    { ...online, key: "same", title: "Same names", projectName: "项目名", slot: tree("项目名") },
  ];
  const screen = await renderPwa(<div data-stage style={{ width: "280px" }}><DesktopSidebar {...props} /></div>);
  try {
    const button = screen.getByRole("button", { name: online.title });
    const location = button.element().querySelector<HTMLElement>(".pwa-worktree-location")!;
    const computer = location.querySelector<HTMLElement>(".pwa-worktree-device .pwa-worktree-cut")!;
    const treeHead = location.querySelector<HTMLElement>(".pwa-worktree-name .pwa-worktree-cut")!;
    const deviceInRow = () => computer.getBoundingClientRect().top < location.getBoundingClientRect().bottom - 1;
    expect(button.element().getAttribute("aria-description")).toBe("MacBookPro-Studio · pi-deck · Worktree login-fix");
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

test("a focused stop row remains keyboard-openable after moving offline; resume stays disabled", async () => {
  await page.viewport(1280, 900);
  const events: string[] = [];
  const props = navigation((event) => events.push(event));
  const view = (chat: NonNullable<WorkspaceNavigationProps["chat"]>) => <PwaUiProvider><div className="pwa-root"><DesktopSidebar {...props} chat={chat} /></div></PwaUiProvider>;
  const screen = await render(view(props.chat!));
  try {
    const row = screen.getByTestId("chat-session-row").filter({ hasText: online.title });
    row.getByRole("button", { name: "Stop instance" }).element().focus();
    await screen.rerender(view({ ...props.chat!, online: [], offline: [{ ...online, liveness: "stopped", canStop: false, stopPending: true }] }));
    await expect.element(row.getByRole("button", { name: "Resume session" })).toBeDisabled();
    await expect.element(row.getByRole("button", { name: online.title })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(events).toContain("select:live");
    expect(events).not.toContain("resume:live");
  } finally { await screen.unmount(); }
});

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
    const stop = first.getByRole("button", { name: "Stop instance", exact: true });
    await expect.element(stop).toHaveAttribute("title", "Stop instance");
    expect(stop.element().querySelector(".lucide-power")?.getAttribute("width")).toBe("20");
    expect(stop.element().hasAttribute("aria-haspopup")).toBe(false);
    stop.element().focus();
    await expect.element(stop).toBeVisible();
    await userEvent.keyboard("{Enter}");
    expect(events).toEqual(["stop:live"]);
    await expect.element(screen.getByRole("menu")).not.toBeInTheDocument();
    const resume = screen.getByTestId("chat-session-row").filter({ hasText: offline.title }).getByRole("button", { name: "Resume session", exact: true });
    resume.element().focus();
    await userEvent.keyboard("{Enter}");
    expect(events).toEqual(["stop:live", "resume:saved"]);
    const uncertain = screen.getByTestId("chat-session-row").filter({ hasText: unknown.title });
    await expect.element(uncertain.getByTestId("chat-session-menu")).not.toBeInTheDocument();
    const current = uncertain.getByRole("button", { name: unknown.title });
    await current.click();
    await expect.element(current).toHaveAttribute("aria-current", "true");
    await screen.getByTestId("chat-refresh").click();
    await screen.getByTestId("chat-more-slots").click();
    expect(events).toEqual(["stop:live", "resume:saved", "reselect", "refresh", "more:travel"]);
    expect(screen.getByTestId("chat-new").element().parentElement?.nextElementSibling).toBe(
      screen.getByRole("heading", { name: "Online sessions" }).element().parentElement,
    );
  } finally { await screen.unmount(); }
});

test("multiple session actions keep the menu, Escape focus return and exit handoff", async () => {
  const events: string[] = [];
  const screen = await renderPwa(<WorkspaceSessionMenu className="" actions={[
    { kind: "stop", run: () => events.push("stop") }, { kind: "resume", run: () => events.push("resume") },
  ]} />);
  try {
    const trigger = screen.getByRole("button", { name: "Session actions" });
    await trigger.click();
    await expect.element(screen.getByRole("menuitem", { name: "Stop instance" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(trigger).toHaveFocus();
    await trigger.click();
    await screen.getByRole("menuitem", { name: "Resume session" }).click();
    await expect.poll(() => events).toEqual(["resume"]);
  } finally { await screen.unmount(); }
});

function SheetHarness({ onEvent, renameAvailable = false }: { onEvent: (event: string) => void; renameAvailable?: boolean }) {
  const [opened, setOpened] = useState(false);
  const [origin, setOrigin] = useState<HTMLButtonElement | null>(null);
  const props = navigation(onEvent);
  const [filterId, setFilterId] = useState<string | null>(null);
  props.chat!.computerFilter = { deviceId: filterId, onChange: setFilterId };
  if (renameAvailable) {
    props.chat!.canRename = (row) => row === online;
    props.chat!.onRename = (row, origin) => onEvent(`rename:${row.key}:${origin?.getAttribute("aria-label")}`);
  }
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

test("touch aligns running and new-reply dots even when only one row has a visible menu", async () => {
  await page.viewport(390, 800);
  await enableTouch();
  const props = navigation(noop);
  const first = { ...online, title: "A long running session title that must still truncate at the status column", working: true };
  props.chat!.online = [first, { ...online, key: "unseen", title: "New reply", completedUnseen: true }];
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

test("touch shows the online action menu before hover and routes rename with its trigger", async () => {
  await page.viewport(390, 800);
  await enableTouch();
  const events: string[] = [];
  const screen = await renderPwa(<SheetHarness renameAvailable onEvent={(event) => events.push(event)} />);
  try {
    expect(window.matchMedia("(pointer: coarse)").matches).toBe(true);
    await touchTap(touchOrigin(screen.getByRole("button", { name: "Open chat navigation" }).element()));
    const trigger = screen.getByRole("button", { name: "Session actions" });
    await expect.element(trigger).toBeVisible();
    const drawer = trigger.element().closest('[role="dialog"]')!;
    await expect.poll(() => new DOMMatrix(getComputedStyle(drawer).transform).m41).toBe(0);
    expect(getComputedStyle(trigger.element()).opacity).toBe("1");
    await touchTap(touchOrigin(trigger.element()));
    await expect.element(screen.getByRole("menuitem", { name: "Stop instance" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Stop instance" }).element().querySelector(".lucide-power")).not.toBeNull();
    const rename = screen.getByRole("menuitem", { name: "Rename session" });
    await expect.element(rename).toBeVisible();
    await touchTap(touchOrigin(rename.element()));
    await expect.poll(() => events).toEqual(["rename:live:Session actions"]);
  } finally {
    await screen.unmount();
    await resetTouch();
  }
});

test("filtering a mobile session list keeps navigation open and limits paging to the chosen computer", async () => {
  await page.viewport(390, 800);
  const events: string[] = [];
  const screen = await renderPwa(<SheetHarness onEvent={(event) => events.push(event)} />);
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
    await expect.element(live).toBeVisible();
    await expect.element(saved).not.toBeInTheDocument();
    await expect.element(more).not.toBeInTheDocument();
    await office.click();
    await expect.element(panel.getByRole("button", { name: /^Office Mac/ })).toHaveAttribute("aria-pressed", "true");
    await panel.getByRole("button", { name: /^Travel Mac/ }).click();
    const travelTrigger = screen.getByRole("button", { name: /^Travel Mac Offline/ });
    await expect.element(travelTrigger).toHaveFocus();
    await expect.element(saved).toBeVisible();
    await expect.element(live).not.toBeInTheDocument();
    await more.click();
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
      onNewSession={noop} onCompactSession={noop} onSetModel={noop} onSetThinking={noop} onCommandsOpen={noop}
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

function RecoveryComposerHarness({ onEvent }: { onEvent: (event: string) => void }) {
  const [draft, setDraft] = useState("");
  return <LaunchComposer draft={draft} onDraftChange={setDraft} onSend={() => onEvent(`send:${draft}`)} disabled={false} busy={false} onResume={() => onEvent("resume")} />;
}

test("the independent recovery composer retains resume and text-send behavior", async () => {
  const events: string[] = [];
  const screen = await renderPwa(<RecoveryComposerHarness onEvent={(event) => events.push(event)} />);
  try {
    await expect.element(screen.getByTestId("chat-first-send")).toBeDisabled();
    await screen.getByTestId("chat-resume").click();
    await screen.getByTestId("chat-first-input").fill("continue");
    await screen.getByTestId("chat-first-send").click();
    expect(events).toEqual(["resume", "send:continue"]);
    expect(document.querySelector(".pwa-chat-target-tray")).toBeNull();
  } finally { await screen.unmount(); }
});

function StatusHarness({ navigationProps = navigation(noop) }: { navigationProps?: WorkspaceNavigationProps }) {
  const { route, openSettings, closeSettings } = useSettingsRoute();
  return <PwaWorkspaceLayout navigation={navigationProps} titleBar={{ title: online.title, showTitle: true }} sessionStatus={{ title: online.title, view: { kind: "offline" } }} toast={null} settingsRoute={route} onOpenSettings={openSettings} onSettingsBack={closeSettings} renderSettings={() => null} overlays={null} closeBackgroundOverlay={(close) => close()}>{null}</PwaWorkspaceLayout>;
}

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
  const groups = [
    { name: "Online sessions", rows: [
      { row: { ...online, title: "  Project A  ", projectName: "\tProject A ", canStop: false }, detail: "Office Mac" },
      { row: { ...online, key: "case", title: "project a" }, detail: "Office Mac · Project A" },
    ] },
    { name: "Offline sessions", rows: [
      { row: { ...offline, title: "Project A follow-up" }, detail: "Travel Mac · Project A" },
      { row: { ...unknown, projectName: undefined }, detail: "Travel Mac" },
    ] },
  ];
  const props = navigation(noop);
  props.chat!.online = groups[0].rows.map(({ row }) => row);
  props.chat!.offline = groups[1].rows.map(({ row }) => row);
  const screen = await render(<PwaUiProvider><StatusHarness navigationProps={props} /></PwaUiProvider>);
  try {
    const panel = mobile ? screen.getByRole("dialog", { name: /Pi Deck.*Workspace/ }) : screen.getByRole("complementary", { name: "Workspace navigation" });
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

    for (const { name, rows } of groups) {
      const section = panel.getByRole("region", { name });
      const [first, second] = section.getByTestId("chat-session-row").all().map((row) => row.element().getBoundingClientRect());
      expect(first.top).toBeCloseTo(section.getByRole("heading").element().getBoundingClientRect().bottom);
      expect(second.top - first.bottom).toBeCloseTo(4);
      expect(second.bottom).toBeCloseTo(section.element().getBoundingClientRect().bottom);
      for (const { row, detail } of rows) {
        const button = section.getByRole("button", { name: row.title.trim(), exact: true }).element();
        const subtitle = button.querySelector(".pwa-chat-session-copy > span")!;
        expect(button.querySelector("strong")!.textContent).toBe(row.title);
        expect(button.getAttribute("title")).toBe(row.title);
        expect(button.getAttribute("aria-description")).toBe(detail);
        expect(subtitle.getAttribute("title")).toBe(detail);
        expect(subtitle.textContent).toBe(detail);
      }
    }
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
  const unpaired: WorkspaceNavigationProps = { ...base, devices: [], pairingPresence: {}, chat: { ...base.chat!, online: [], offline: [], selectedKey: null, moreSlots: [] } };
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
