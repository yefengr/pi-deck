import { useState, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { SettingsPage } from "./settings-page";
import { setLanguagePreference } from "@/lib/i18n";
import { SESSION_STATUS_CARD_STORAGE_KEY } from "@/lib/pwa/session-status-card-preference";
import { resetTextSizeStateForTest, setSystemBodyProbeForTest, TEXT_SIZE_STORAGE_KEY } from "@/lib/ui/text-size";
import { minimumControlHeight } from "@/test/browser/button-height";

const { refreshPwaApp } = vi.hoisted(() => ({ refreshPwaApp: vi.fn(async () => "reload_requested") }));
vi.mock("@/lib/pwa/update-guard", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/pwa/update-guard")>(), refreshPwaApp }));

const relayUrl = "https://relay.example.test";
const defaultRelayUrl = "https://relay.default.test";

type HarnessProps = {
  events?: string[];
  onSave?: (value: string) => Promise<void>;
  backLabel?: string;
  pushNotifications?: ComponentProps<typeof SettingsPage>["pushNotifications"];
  versions?: Partial<Pick<ComponentProps<typeof SettingsPage>, "relayVersion" | "relayStatus" | "extensionVersion" | "extensionStatus" | "extensionTarget">>;
};

function SettingsHarness({ events = [], onSave = async () => {}, backLabel = "Back to workspace", pushNotifications, versions = {} }: HarnessProps) {
  return <div className="pwa-root"><div className="pwa-settings-view"><SettingsPage
    pushNotifications={pushNotifications}
    relayUrl={relayUrl}
    defaultRelayUrl={defaultRelayUrl}
    relayVersion={null}
    relayStatus="offline"
    extensionVersion={null}
    extensionStatus="offline"
    extensionTarget={null}
    {...versions}
    onSave={onSave}
    onBack={() => events.push("back")}
    backLabel={backLabel}
    onClearData={() => events.push("clear")}
    onResetSettings={() => events.push("reset")}
    onShowShortcuts={() => events.push("shortcuts")}
  /></div></div>;
}

beforeEach(() => {
  refreshPwaApp.mockClear();
  window.localStorage.removeItem(TEXT_SIZE_STORAGE_KEY);
  window.localStorage.removeItem(SESSION_STATUS_CARD_STORAGE_KEY);
  resetTextSizeStateForTest();
});

afterEach(async () => {
  vi.restoreAllMocks();
  window.localStorage.removeItem("pi-air-enter-sends");
  window.localStorage.removeItem(SESSION_STATUS_CARD_STORAGE_KEY);
  window.localStorage.removeItem(TEXT_SIZE_STORAGE_KEY);
  setSystemBodyProbeForTest(null);
  resetTextSizeStateForTest();
  await page.viewport(1280, 900);
});

test("forwards the raw relay value and prevents duplicate saves until its deferred callback settles", async () => {
  const savedValues: string[] = [];
  let settled = false;
  let resolveSave!: () => void;
  const pendingSave = new Promise<void>((resolve) => { resolveSave = resolve; });
  const screen = await renderPwa(<SettingsHarness onSave={(value) => {
    savedValues.push(value);
    return pendingSave.then(() => { settled = true; });
  }} />);
  const input = screen.getByRole("textbox", { name: "Relay URL" });
  const rawValue = "  https://relay.changed.test/path/  ";

  await expect.element(input).toHaveValue(relayUrl);
  await expect.element(input).toHaveAttribute("placeholder", defaultRelayUrl);
  await input.fill(rawValue);
  const saveButton = screen.getByRole("button", { name: "Save settings" }).element();
  saveButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  saveButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  const attemptsBeforeSettling = savedValues.length;

  resolveSave();
  await expect.poll(() => settled).toBe(true);
  await expect.poll(() => (saveButton as HTMLButtonElement).disabled).toBe(false);
  saveButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

  expect(attemptsBeforeSettling).toBe(1);
  await expect.poll(() => savedValues).toEqual([rawValue, rawValue]);
});

test.each([1280, 390])("draws settings focus outside the visual surface without clipping or doubling at %ipx", async width => {
  await page.viewport(width, 844);
  const screen = await renderPwa(<SettingsHarness />);
  screen.getByRole("textbox", { name: "Relay URL", exact: true }).element().focus();
  await userEvent.tab();
  const save = screen.getByRole("button", { name: "Save settings", exact: true });
  await expect.element(save).toHaveFocus();
  expect(save.element().matches(":focus-visible")).toBe(true);
  const style = getComputedStyle(save.element());
  expect([style.outlineStyle, style.outlineWidth, style.outlineOffset]).toEqual(["solid", "2px", "0px"]);

  const radio = document.querySelector<HTMLInputElement>(".pwa-settings-choice input[type=radio]")!;
  radio.focus();
  expect(document.activeElement).toBe(radio);
  expect(radio.matches(":focus-visible")).toBe(true);
  expect(getComputedStyle(radio).outlineStyle).toBe("none");
  const shortcuts = screen.getByRole("button", { name: "Keyboard shortcuts" }).element() as HTMLButtonElement;
  for (const [target, row] of [[radio, radio.closest(".pwa-settings-choice")!], [shortcuts, shortcuts]] as const) {
    target.focus();
    expect(target.matches(":focus-visible")).toBe(true);
    expect(getComputedStyle(row).outlineStyle).toBe("none");
    const visual = getComputedStyle(row, "::after");
    expect([visual.outlineStyle, visual.outlineWidth, visual.outlineOffset]).toEqual(["solid", "2px", "0px"]);
    expect([visual.top, visual.right, visual.bottom, visual.left]).toEqual(["4px", "4px", "4px", "4px"]);
    expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    expect(getComputedStyle(row.closest(".pwa-settings-group")!).overflow).toBe("hidden");
  }
  const toggle = document.querySelector<HTMLInputElement>(".pwa-settings-switch input")!;
  toggle.focus();
  const track = getComputedStyle(toggle.nextElementSibling!);
  expect([track.outlineStyle, track.outlineWidth, track.outlineOffset]).toEqual(["solid", "2px", "0px"]);
});

test("routes back, reset and clear to the parent while staying on the page", async () => {
  const events: string[] = [];
  const screen = await renderPwa(<SettingsHarness events={events} backLabel="Back to navigation" />);
  await screen.getByRole("button", { name: "Back to navigation" }).click();
  await screen.getByRole("button", { name: "Reset settings" }).click();
  await screen.getByRole("button", { name: "Clear local data" }).click();
  expect(events).toEqual(["back", "reset", "clear"]);
  await expect.element(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
});

test("delegates the notification switch and explicit continuation without requesting permission on mount", async () => {
  const continueSetup = vi.fn(() => navigator.userActivation.isActive);
  const changeEnabled = vi.fn<(enabled: boolean) => void>();
  function NotificationHarness() {
    const [enabled, setEnabled] = useState(false);
    return <SettingsHarness pushNotifications={{
      supported: true, enabled, busy: false, permission: "default",
      active: 0, pending: 0, failed: 0, needsGesture: enabled, unconfigured: 0,
      setEnabled: (next) => { changeEnabled(next); setEnabled(next); }, continueSetup,
    }} />;
  }

  const screen = await renderPwa(<NotificationHarness />);
  const section = screen.getByRole("region", { name: "Notifications" });
  const toggle = section.getByRole("switch", { name: "Receive system notifications" });
  const continuation = section.getByRole("button", { name: "Continue setup" });
  await expect.element(toggle).not.toBeChecked();
  await expect.element(continuation).not.toBeInTheDocument();
  expect(changeEnabled).not.toHaveBeenCalled();
  expect(continueSetup).not.toHaveBeenCalled();
  await toggle.click();
  await expect.element(toggle).toBeChecked();
  expect(changeEnabled).toHaveBeenCalledExactlyOnceWith(true);
  expect(continueSetup).not.toHaveBeenCalled();
  await continuation.click();
  expect(continueSetup).toHaveBeenCalledExactlyOnceWith();
  expect(continueSetup).toHaveReturnedWith(true);
  await toggle.click();
  await expect.element(toggle).not.toBeChecked();
  await expect.element(continuation).not.toBeInTheDocument();
  expect(changeEnabled.mock.calls).toEqual([[true], [false]]);
});

test("320px keeps a long Preview version and About actions clear of branding", async () => {
  await page.viewport(320, 700);
  const version = "12.34.56-rc.1234";
  window.__PI_AIR_RELEASE__ = {
    selection: { channel: "preview", version, pwa: 1, host: 1, cache: 1, generation: 1, cacheName: "demo", indexSha256: "a".repeat(64) },
    catalog: null, offline: true, check: vi.fn().mockRejectedValue(new Error("offline")), select: vi.fn(),
  };
  try {
    const screen = await renderPwa(<SettingsHarness />);
    const release = screen.getByTestId("air-release");
    const label = release.getByText(`Preview ${version}`, { exact: true }).element();
    label.scrollIntoView({ block: "center" });
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(label.getBoundingClientRect().right).toBeLessThan(release.getByRole("button", { name: "Check now" }).element().getBoundingClientRect().left);
    expect(label.parentElement!.querySelector("svg, img")).toBeNull();
    await page.screenshot({ path: "../../../.vitest/screenshots/settings-preview-320.png" });
    const about = screen.getByRole("region", { name: "About", exact: true });
    expect(about.element().querySelector('.pwa-brand-mark, img, svg[viewBox="0 0 100 100"]')).toBeNull();
    for (const name of ["Copy version information", "Refresh app"]) {
      const button = about.getByRole("button", { name });
      button.element().scrollIntoView({ block: "nearest" });
      await expect.element(button).toBeEnabled();
    }
    const view = document.querySelector(".pwa-settings-view")!;
    expect(view.scrollWidth).toBeLessThanOrEqual(view.clientWidth);
    await page.screenshot({ path: "../../../.vitest/screenshots/settings-about-320.png" });
  } finally { delete window.__PI_AIR_RELEASE__; }
});

test("one click on Refresh app in About delegates to the existing app refresh helper", async () => {
  const screen = await renderPwa(<SettingsHarness />);
  const about = screen.getByRole("region", { name: "About", exact: true });
  expect(refreshPwaApp).not.toHaveBeenCalled();
  const refresh = about.getByRole("button", { name: "Refresh app", exact: true });
  await refresh.click();
  expect(refreshPwaApp).toHaveBeenCalledExactlyOnceWith({ guard: expect.objectContaining({ isSafe: expect.any(Function) }) });
  await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
});

test.each([1280, 390])("lays out sections, back entry and reachable actions without horizontal overflow at %ipx", async (width) => {
  await page.viewport(width, 844);
  const screen = await renderPwa(<SettingsHarness />);
  const inner = document.querySelector<HTMLElement>(".pwa-settings-inner")!;
  const view = document.querySelector<HTMLElement>(".pwa-settings-view")!;
  expect(inner.getBoundingClientRect().width).toBeLessThanOrEqual(640);
  expect(view.scrollWidth).toBeLessThanOrEqual(view.clientWidth);
  const sections = [...document.querySelectorAll<HTMLElement>(".pwa-settings-section")];
  expect(sections.map((section) => section.querySelector("h2")!.textContent)).toEqual(["Appearance", "Text size", "Workspace", "Language", "Keyboard", "Connection", "Browser data", "About"]);
  expect(sections[1]!.getBoundingClientRect().top - sections[0]!.getBoundingClientRect().bottom).toBeCloseTo(32, 0);
  // 分组列表：标题到分组 8，分组到说明 6，行高不低于 44（DESIGN「设置页」）。
  const appearance = sections[0]!;
  const group = appearance.querySelector<HTMLElement>(".pwa-settings-group")!;
  expect(Math.round(group.getBoundingClientRect().top - appearance.querySelector("h2")!.getBoundingClientRect().bottom)).toBe(8);
  const footnote = appearance.querySelector(".pwa-settings-footnote")!;
  expect(getComputedStyle(footnote).textWrapStyle).toBe("balance");
  expect(Math.round(footnote.getBoundingClientRect().top - group.getBoundingClientRect().bottom)).toBe(6);
  expect(getComputedStyle(group).borderRadius).toBe("16px");
  // 分组是公共的嵌入式卡片：不描边，底色为 grouped-bg 上的 surface（DESIGN「卡片」）。
  for (const card of document.querySelectorAll<HTMLElement>(".pwa-settings-group")) {
    const style = getComputedStyle(card);
    expect(card.classList.contains("pwa-card")).toBe(true);
    expect([style.borderTopWidth, style.boxShadow, style.borderRadius]).toEqual(["0px", "none", "16px"]);
    const probe = document.createElement("span");
    probe.style.backgroundColor = "var(--pwa-surface)";
    card.append(probe);
    expect(style.backgroundColor).toBe(getComputedStyle(probe).backgroundColor);
    probe.remove();
  }
  for (const row of document.querySelectorAll<HTMLElement>(".pwa-settings-row")) expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  const back = screen.getByRole("button", { name: "Back to workspace" }).element();
  const title = screen.getByRole("heading", { level: 1, name: "Settings" }).element();
  if (width < 768) {
    // 移动端返回箭头与标题同一行，无文字。
    expect(Math.abs(back.getBoundingClientRect().top + back.getBoundingClientRect().height / 2 - (title.getBoundingClientRect().top + title.getBoundingClientRect().height / 2))).toBeLessThan(2);
    expect(back.getBoundingClientRect().width).toBe(44);
    expect(getComputedStyle(back.querySelector(".pwa-settings-back-label")!).display).toBe("none");
    expect(getComputedStyle(title).fontSize).toBe("18px");
  } else {
    expect(Math.abs(back.getBoundingClientRect().top + back.getBoundingClientRect().height / 2 - (title.getBoundingClientRect().top + title.getBoundingClientRect().height / 2))).toBeLessThan(2);
    expect(getComputedStyle(title).fontSize).toBe("18px");
    await expect.element(screen.getByText("Back to workspace", { exact: true })).toBeVisible();
  }
  await page.screenshot({ path: `../../../.vitest/screenshots/settings-page-top-${width}.png` });
  for (const name of ["Save settings", "Reset settings", "Clear local data", "Copy version information", "Refresh app"]) {
    const action = screen.getByRole("button", { name });
    action.element().scrollIntoView({ block: "nearest" });
    await expect.element(action).toBeVisible();
    expect(action.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(minimumControlHeight(action.element()));
  }
  const about = document.querySelector<HTMLElement>('[aria-labelledby="pwa-about-heading"]')!;
  about.scrollIntoView({ block: "end" });
  for (const row of about.querySelectorAll("dd")) await expect.element(page.elementLocator(row)).toBeVisible();
  expect(view.scrollWidth).toBeLessThanOrEqual(view.clientWidth);
  await page.screenshot({ path: `../../../.vitest/screenshots/settings-page-${width}.png` });
});

test("switches the interface language immediately and remembers a manual choice", async () => {
  const screen = await renderPwa(<SettingsHarness />);
  try {
    const chinese = screen.getByRole("radio", { name: /中文/ });
    await chinese.click();
    await expect.element(screen.getByRole("heading", { level: 1, name: "设置" })).toBeVisible();
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(window.localStorage.getItem("pi-air-language")).toBe("zh");
    await expect.element(screen.getByRole("heading", { name: "关于" })).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "复制版本信息" })).toBeInTheDocument();
    await expect.element(screen.getByRole("region", { name: "关于", exact: true }).getByRole("button", { name: "刷新应用", exact: true })).toBeInTheDocument();
    await expect.element(chinese).toBeChecked();
    await expect.element(chinese).toHaveFocus();

    const english = screen.getByRole("radio", { name: /English/ });
    await english.click();
    await expect.element(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    expect(document.documentElement.lang).toBe("en");
    expect(window.localStorage.getItem("pi-air-language")).toBe("en");

    await screen.getByRole("radio", { name: /Follow browser/ }).click();
    expect(window.localStorage.getItem("pi-air-language")).toBeNull();
    expect(document.documentElement.lang).toBe(navigator.languages.some((language) => language.toLowerCase().startsWith("zh")) ? "zh-CN" : "en");
  } finally {
    setLanguagePreference("system");
  }
});

test.each([
  { status: "offline" as const, expected: "Not connected" },
  { status: "connecting" as const, expected: "Getting version…" },
  { status: "retrying" as const, expected: "Getting version…" },
  { status: "online" as const, expected: "Version unavailable" },
])("shows the current connection state without presenting retained versions as live ($status)", async ({ status, expected }) => {
  await renderPwa(<SettingsHarness versions={{ relayStatus: status, relayVersion: status === "online" ? null : "old-relay", extensionStatus: status, extensionVersion: status === "online" ? null : "old-extension", extensionTarget: "Computer · Pi" }} />);
  for (const key of ["relay", "extension"]) {
    const row = document.querySelector(`[data-version="${key}"]`)!;
    expect(row.textContent).toBe(expected);
    expect(getComputedStyle(row).fontFamily).toBe(getComputedStyle(row.previousElementSibling!).fontFamily);
  }
});

test("copies only versions and statuses, excluding the current Pi identity and Relay URL", async () => {
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const target = "private-computer · private-session /private/workspace";
  const screen = await renderPwa(<SettingsHarness versions={{ relayStatus: "online", relayVersion: "2.3.4", extensionStatus: "online", extensionVersion: "3.4.5", extensionTarget: target }} />);
  const pwaVersion = document.querySelector('[data-version="pwa"]')?.textContent;
  expect(pwaVersion).toMatch(/^\d+\.\d+\.\d+/);
  expect(document.querySelector('[data-version="relay"]')?.textContent).toBe("2.3.4");
  expect(document.querySelector('[data-version="extension"]')?.textContent).toBe("3.4.5");
  for (const row of document.querySelectorAll("[data-version]")) expect(getComputedStyle(row).fontFamily).toContain("monospace");
  await expect.element(screen.getByText(`Current Pi: ${target}`)).toBeInTheDocument();
  await screen.getByRole("button", { name: "Copy version information" }).click();
  expect(writeText).toHaveBeenCalledWith(`PWA: ${pwaVersion}\nRelay: 2.3.4\nExtension: 3.4.5`);
  expect(writeText.mock.calls[0]?.[0]).not.toContain("private-");
  expect(writeText.mock.calls[0]?.[0]).not.toContain(relayUrl);
  await expect.element(screen.getByRole("button", { name: "Copy version information", exact: true })).toBeInTheDocument();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Copied");
  expect(document.querySelector(".pwa-settings-about-heading .pwa-copy-icons[data-copied]")).not.toBeNull();
});

test("the desktop settings header clears a translucent status bar", async () => {
  const safeTop = 24;
  await page.viewport(1024, 768);
  document.documentElement.style.setProperty("--pwa-safe-top", `${safeTop}px`);
  try {
    const screen = await renderPwa(<SettingsHarness />);
    const back = screen.getByRole("button", { name: "Back to workspace" });
    await expect.element(back).toBeVisible();
    const header = document.querySelector(".pwa-settings-header")!;
    expect(Math.round(header.getBoundingClientRect().top)).toBe(0);
    expect(Math.round(header.getBoundingClientRect().height)).toBe(safeTop + 76);
    expect(getComputedStyle(header).position).toBe("sticky");
    expect(back.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(safeTop + 12);
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-top");
  }
});

test("the mobile settings top bar stays fixed below a translucent status bar", async () => {
  const safeTop = 24;
  await page.viewport(390, 480);
  document.documentElement.style.setProperty("--pwa-safe-top", `${safeTop}px`);
  try {
    const screen = await renderPwa(<SettingsHarness />);
    const back = screen.getByRole("button", { name: "Back to workspace" });
    await expect.element(back).toBeVisible();
    const header = document.querySelector<HTMLElement>(".pwa-settings-header")!;
    const view = document.querySelector<HTMLElement>(".pwa-settings-view")!;
    expect(view.scrollHeight).toBeGreaterThan(view.clientHeight);
    view.scrollTop = 200;
    await expect.poll(() => view.scrollTop).toBe(200);
    // 与会话标题区同一规格：安全区之下 48px 首行、铺满屏宽，返回按钮距左缘 4px 并垂直居中。
    const box = header.getBoundingClientRect();
    expect(Math.round(box.top)).toBe(0);
    expect(Math.round(box.height)).toBe(48 + safeTop);
    expect(Math.round(box.left)).toBe(0);
    expect(Math.round(box.width)).toBe(390);
    const backBox = back.element().getBoundingClientRect();
    expect(Math.round(backBox.left)).toBe(4);
    // 只剩箭头时与其他图标按钮同为 secondary，而不是强调色。
    const secondary = document.createElement("span");
    secondary.style.color = "var(--pwa-secondary)";
    header.append(secondary);
    expect(getComputedStyle(back.element()).color).toBe(getComputedStyle(secondary).color);
    secondary.remove();
    expect(Math.abs(backBox.top + backBox.height / 2 - (safeTop + 24))).toBeLessThanOrEqual(1);
    // 状态栏区域内命中的是顶栏，而不是滚上来的设置内容。
    expect(document.elementFromPoint(195, safeTop / 2)).toBe(header);
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-top");
  }
});

test("scrolled desktop settings content stays below a translucent status bar", async () => {
  const safeTop = 24;
  await page.viewport(1024, 480);
  document.documentElement.style.setProperty("--pwa-safe-top", `${safeTop}px`);
  try {
    const screen = await renderPwa(<SettingsHarness />);
    await expect.element(screen.getByRole("button", { name: "Back to workspace" })).toBeVisible();
    // 完整顶栏在同一滚动宿主内占位；正文从顶栏下方 32px 开始。
    expect(Math.round(document.querySelector(".pwa-settings-inner")!.getBoundingClientRect().top)).toBe(safeTop + 76 + 32);
    const view = document.querySelector<HTMLElement>(".pwa-settings-view")!;
    expect(view.scrollHeight).toBeGreaterThan(view.clientHeight);
    view.scrollTop = 200;
    await expect.poll(() => view.scrollTop).toBe(200);
    const header = document.querySelector(".pwa-settings-header")!;
    expect(Math.round(header.getBoundingClientRect().top)).toBe(0);
    expect(Math.round(header.getBoundingClientRect().height)).toBe(safeTop + 76);
    // 状态栏区域内命中的是完整顶栏，而不是滚上来的设置内容。
    expect(document.elementFromPoint(512, safeTop / 2)).toBe(header);
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-top");
  }
});

test("the settings layer insets side safe areas once around the 640px column", async () => {
  await page.viewport(600, 800);
  document.documentElement.style.setProperty("--pwa-safe-left", "47px");
  document.documentElement.style.setProperty("--pwa-safe-right", "47px");
  try {
    const screen = await renderPwa(<SettingsHarness />);
    await expect.element(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    const inner = document.querySelector<HTMLElement>(".pwa-settings-inner")!.getBoundingClientRect();
    expect(Math.round(inner.left)).toBe(47 + 16);
    expect(Math.round(inner.right)).toBe(600 - 47 - 16);
    const group = document.querySelector(".pwa-settings-group")!.getBoundingClientRect();
    expect(Math.round(group.left)).toBe(47 + 16);
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-left");
    document.documentElement.style.removeProperty("--pwa-safe-right");
  }
});

test("keyboard settings save the Enter preference immediately and expose the help action", async () => {
  const events: string[] = [];
  let screen = await renderPwa(<SettingsHarness events={events} />);
  const setting = screen.getByRole("switch", { name: "Enter sends messages" });
  await expect.element(setting).toBeChecked();
  await setting.click();
  await expect.element(setting).not.toBeChecked();
  expect(window.localStorage.getItem("pi-air-enter-sends")).toBe("false");
  await screen.getByRole("button", { name: "Keyboard shortcuts" }).click();
  expect(events).toEqual(["shortcuts"]);
  await screen.unmount();
  screen = await renderPwa(<SettingsHarness />);
  await expect.element(screen.getByRole("switch", { name: "Enter sends messages" })).not.toBeChecked();
});

test("desktop session status defaults on, saves its switch, and restores across remounts", async () => {
  let screen = await renderPwa(<SettingsHarness />);
  const setting = screen.getByRole("switch", { name: "Show session status on desktop" });
  await expect.element(setting).toBeChecked();
  await setting.click();
  await expect.element(setting).not.toBeChecked();
  expect(window.localStorage.getItem(SESSION_STATUS_CARD_STORAGE_KEY)).toBe("false");
  await screen.unmount();
  screen = await renderPwa(<SettingsHarness />);
  await expect.element(screen.getByRole("switch", { name: "Show session status on desktop" })).not.toBeChecked();
  await screen.unmount();
});

test("invalid stored keyboard preferences fall back to Enter sending", async () => {
  window.localStorage.setItem("pi-air-enter-sends", "invalid");
  const screen = await renderPwa(<SettingsHarness />);
  await expect.element(screen.getByRole("switch", { name: "Enter sends messages" })).toBeChecked();
});

test("applies and remembers a text size tier immediately", async () => {
  const screen = await renderPwa(<SettingsHarness />);
  await expect.element(screen.getByRole("radio", { name: /^Standard/ })).toBeChecked();
  expect(document.documentElement.dataset.pwaTextSize).toBe("standard");

  await screen.getByRole("radio", { name: /^Large/ }).click();
  expect(document.documentElement.dataset.pwaTextSize).toBe("large");
  expect(window.localStorage.getItem(TEXT_SIZE_STORAGE_KEY)).toBe("large");
  expect(getComputedStyle(document.documentElement).getPropertyValue("--pwa-text-body").trim()).toBe("18px");

  await screen.getByRole("radio", { name: /^Extra large/ }).click();
  expect(document.documentElement.dataset.pwaTextSize).toBe("xlarge");
  expect(window.localStorage.getItem(TEXT_SIZE_STORAGE_KEY)).toBe("xlarge");
  expect(getComputedStyle(document.documentElement).getPropertyValue("--pwa-text-body").trim()).toBe("20px");
  await screen.unmount();
});

test("marks the text size tiers with the same letter in increasing sizes", async () => {
  const screen = await renderPwa(<SettingsHarness />);
  await expect.element(screen.getByRole("radio", { name: /^Standard/ })).toBeVisible();
  const glyphs = ["standard", "large", "xlarge"].map((size) => document.querySelector<HTMLElement>(`.pwa-settings-choice-glyph[data-text-size="${size}"]`)!);
  // 与语言选项同为文字标记：同一个 A 逐级增大，对读屏隐藏，不再混用三个无关的字号图标。
  expect(glyphs.map((glyph) => glyph.textContent)).toEqual(["A", "A", "A"]);
  expect(glyphs.every((glyph) => glyph.getAttribute("aria-hidden") === "true")).toBe(true);
  const sizes = glyphs.map((glyph) => parseFloat(getComputedStyle(glyph).fontSize));
  expect(sizes[0]).toBeLessThan(sizes[1]);
  expect(sizes[1]).toBeLessThan(sizes[2]);
  await screen.unmount();
});

test("offers following the system text size only where the browser can read it", async () => {
  let screen = await renderPwa(<SettingsHarness />);
  // 读不到系统字号的浏览器不显示该选项，默认偏好按标准档显示。
  expect(document.querySelector('[aria-labelledby="pwa-text-size-heading"] input[value="system"]')).toBeNull();
  await expect.element(screen.getByRole("radio", { name: /^Standard/ })).toBeChecked();
  await screen.unmount();

  setSystemBodyProbeForTest(() => 21);
  screen = await renderPwa(<SettingsHarness />);
  const system = document.querySelector<HTMLInputElement>('[aria-labelledby="pwa-text-size-heading"] input[value="system"]')!;
  expect(system.checked).toBe(true);
  expect(document.documentElement.dataset.pwaTextSize).toBe("xlarge");

  await screen.getByRole("radio", { name: /^Large/ }).click();
  expect(document.documentElement.dataset.pwaTextSize).toBe("large");
  expect(system.checked).toBe(false);
  await screen.unmount();
});

test("invalid stored text size falls back to standard", async () => {
  window.localStorage.setItem(TEXT_SIZE_STORAGE_KEY, "small");
  resetTextSizeStateForTest();
  const screen = await renderPwa(<SettingsHarness />);
  await expect.element(screen.getByRole("radio", { name: /^Standard/ })).toBeChecked();
  expect(document.documentElement.dataset.pwaTextSize).toBe("standard");
  await screen.unmount();
});

test("the relay form keeps 8px from label to input and 16px before the primary action", async () => {
  const screen = await renderPwa(<SettingsHarness />);
  const input = screen.getByRole("textbox").element().getBoundingClientRect();
  const label = document.querySelector(".pwa-settings-form label")!.getBoundingClientRect();
  const submit = document.querySelector(".pwa-settings-form button[type=submit]")!.getBoundingClientRect();
  expect(Math.round(input.top - label.bottom)).toBe(8);
  // 输入框下方的说明属于输入项本身，主操作从说明下方起算 16。
  const field = document.querySelector(".pwa-settings-form .pwa-field")!.getBoundingClientRect();
  expect(Math.round(submit.top - field.bottom)).toBe(16);
});

test("single-choice rows lead with the icon, mark the selection with a trailing check and keep radio semantics", async () => {
  const screen = await renderPwa(<SettingsHarness />);
  const standard = screen.getByRole("radio", { name: /Standard/ });
  const large = screen.getByRole("radio", { name: /Large/ }).first();
  await expect.element(standard).toBeChecked();
  const rows = [...document.querySelectorAll<HTMLElement>('[aria-labelledby="pwa-text-size-heading"] .pwa-settings-choice')];
  // 原生 radio 透明铺满整行（点哪里都选中）：行首就是图标，文字在 16 + 20 + 10 之后。
  expect(getComputedStyle(large.element().parentElement!).opacity).toBe("0");
  expect(Math.round(large.element().getBoundingClientRect().width)).toBe(Math.round(rows[1]!.getBoundingClientRect().width));
  const row = rows[1]!.getBoundingClientRect();
  // 字号选项行首为文字标记 A（与语言选项同为 20 宽的槽），取行首第一个元素。
  const icon = rows[1]!.querySelector(".pwa-settings-choice-copy > :first-child")!.getBoundingClientRect();
  expect(Math.round(icon.left - row.left)).toBe(16);
  const text = rows[1]!.querySelector(".pwa-settings-choice-text")!.getBoundingClientRect();
  expect(Math.round(text.left - row.left)).toBe(46);
  // 只有选中行显示行尾对勾，贴右侧内边距。
  const checks = rows.map((choice) => choice.querySelector<SVGElement>(".pwa-settings-choice-check")!);
  expect(checks.map((check) => getComputedStyle(check).visibility)).toEqual(["visible", "hidden", "hidden"]);
  expect(Math.round(row.right - checks[1]!.getBoundingClientRect().right)).toBe(16);
  await userEvent.click(rows[1]!);
  await expect.element(large).toBeChecked();
  expect(checks.map((check) => getComputedStyle(check).visibility)).toEqual(["hidden", "visible", "hidden"]);
  large.element().focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(screen.getByRole("radio", { name: /Extra large/ })).toBeChecked();
});

test("language rows lead with distinct marks that take the icon slot", async () => {
  await renderPwa(<SettingsHarness />);
  const rows = [...document.querySelectorAll<HTMLElement>('[aria-labelledby="pwa-language-heading"] .pwa-settings-choice')];
  const marks = rows.map((row) => row.querySelector<HTMLElement>(".pwa-settings-choice-copy > :first-child")!);
  expect(marks.map((mark) => mark.textContent)).toEqual(["", "中", "En"]);
  for (const [index, mark] of marks.entries()) {
    const box = mark.getBoundingClientRect();
    expect([Math.round(box.width), Math.round(box.height), Math.round(box.left - rows[index]!.getBoundingClientRect().left)]).toEqual([20, 20, 16]);
    expect(mark.getAttribute("aria-hidden")).toBe("true");
  }
});

test("row hairlines start at the row text and stay inset 16 from the group's right edge", async () => {
  await renderPwa(<SettingsHarness />);
  const hairline = getComputedStyle(document.documentElement).getPropertyValue("--pwa-hairline").trim();
  const choiceRows = [...document.querySelectorAll<HTMLElement>('[aria-labelledby="pwa-appearance-heading"] .pwa-settings-row')];
  const versionRows = [...document.querySelectorAll<HTMLElement>(".pwa-settings-versions > .pwa-settings-row")];
  // 带行首图标的单选行从文字起（16＋20＋10），没有图标的行从内边距 16 起。
  for (const [rows, left] of [[choiceRows, 46], [versionRows, 16]] as const) {
    expect(getComputedStyle(rows[0]!, "::before").content).toBe("none");
    const divider = getComputedStyle(rows[1]!, "::before");
    expect([divider.left, divider.right, divider.borderTopWidth]).toEqual([`${left}px`, "16px", hairline]);
  }
  const text = choiceRows[1]!.querySelector(".pwa-settings-choice-text")!;
  expect(Math.round(text.getBoundingClientRect().left - choiceRows[1]!.getBoundingClientRect().left)).toBe(46);
});

test.each([1280, 390])("section titles, row text and footnotes share one left edge at %ipx", async (width) => {
  await page.viewport(width, 844);
  await renderPwa(<SettingsHarness />);
  for (const section of document.querySelectorAll<HTMLElement>(".pwa-settings-section")) {
    const group = section.querySelector<HTMLElement>(".pwa-settings-group")!;
    const title = section.querySelector<HTMLElement>(".pwa-settings-section-title")!;
    const range = document.createRange();
    range.selectNodeContents(title);
    expect(Math.round(range.getBoundingClientRect().left - group.getBoundingClientRect().left), title.textContent!).toBe(16);
    const footnote = section.querySelector<HTMLElement>(".pwa-settings-footnote");
    if (footnote) expect(Math.round(footnote.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(footnote).paddingLeft) - group.getBoundingClientRect().left)).toBe(16);
  }
  // 「关于」右侧复制图标的右缘与版本号右缘对齐。
  const copyIcon = document.querySelector(".pwa-settings-about-heading svg")!;
  const version = document.querySelector('[data-version="pwa"]')!;
  expect(Math.round(copyIcon.getBoundingClientRect().right)).toBe(Math.round(version.getBoundingClientRect().right));
});

test.each([[390, true], [1280, false]])("group buttons stretch to the group width only on mobile (%ipx)", async (width, stretched) => {
  await page.viewport(width, 844);
  await renderPwa(<SettingsHarness />);
  const groups = document.querySelectorAll<HTMLElement>(".pwa-settings-group-actions");
  expect(groups).toHaveLength(2);
  for (const group of groups) {
    const inner = group.getBoundingClientRect().width - 32;
    for (const button of group.querySelectorAll<HTMLElement>(".pwa-button")) {
      const buttonWidth = Math.round(button.getBoundingClientRect().width);
      if (stretched) expect(buttonWidth).toBe(Math.round(inner));
      else expect(buttonWidth).toBeLessThan(Math.round(inner));
    }
  }
});
