import { useState } from "react";
import { afterEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { useSettingsRoute } from "@/lib/pwa/settings-route";
import { ENTER_SENDS_STORAGE_KEY, isAppleKeyboard } from "@/lib/pwa/keyboard-shortcuts";
import type { PwaDeviceRecord } from "@/lib/pwa/db";
import type { UnifiedSession } from "@/lib/pwa/unified-sessions";
import { renderPwa } from "@/test/browser/render";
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

test("desktop chat renders unified rows and routes only authorized actions", async () => {
  await page.viewport(1280, 900);
  const events: string[] = [];
  const screen = await renderPwa(<DesktopSidebar {...navigation((event) => events.push(event))} />);
  try {
    await expect.element(screen.getByRole("heading", { name: "Online sessions" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Offline sessions" })).toBeVisible();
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
    await screen.getByTestId("chat-pending").click();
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
    await userEvent.keyboard("{Escape}");
    await expect.element(panel).not.toBeInTheDocument();
    await expect.element(management).toHaveFocus();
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
    target.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByRole("menuitem", { name: "Travel Mac · Project C" })).toBeDisabled();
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
