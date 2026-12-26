import { useState } from "react";
import { afterEach, expect, test } from "vitest";
import { page } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { useScrollIndicator } from "@/lib/ui/scroll-indicator";
import { SettingsPage } from "./settings-page";
import { PwaInstallContext, type InstallOffer } from "./pwa-install";
import { WorktreeManagement } from "./worktree-management";
import { setLanguagePreference } from "@/lib/i18n";
import { resetTextSizeStateForTest, TEXT_SIZE_STORAGE_KEY } from "@/lib/ui/text-size";

function Settings({ diagnostics = false }: { diagnostics?: boolean }) {
  const [offer, setOffer] = useState<InstallOffer | null>("prompt");
  const [worktreesOpen, setWorktreesOpen] = useState(false);
  useScrollIndicator();
  return <PwaInstallContext.Provider value={{ offer, deferred: false, setDeferred: () => {}, install: async () => { setOffer(null); } }}>
    <div className="pwa-root" data-view="settings">
      <div className="pwa-settings-view">
        <SettingsPage viewportDiagnostics={diagnostics} worktreesOpen={worktreesOpen}
          onOpenWorktrees={() => setWorktreesOpen(true)}
          relayUrl="https://relay.example.test" defaultRelayUrl="https://relay.example.test" relayVersion={null} relayStatus="offline"
          extensionVersion={null} extensionStatus="offline" extensionTarget={null} onSave={async () => {}}
          onBack={() => {}} backLabel="Back to workspace" onClearData={() => {}} onShowShortcuts={() => {}} />
        {worktreesOpen ? <WorktreeManagement devices={[]} deviceId="" onDeviceChange={() => {}} client={null} onBack={() => setWorktreesOpen(false)} onRemoved={() => {}} /> : null}
      </div>
      <div className="pwa-operation-notifications" data-position="top-center"><div className="pwa-operation-notification">Saved</div></div>
    </div>
  </PwaInstallContext.Provider>;
}

let mounted: Awaited<ReturnType<typeof renderPwa>> | undefined;
async function renderSettings(diagnostics = false) {
  mounted = await renderPwa(<Settings diagnostics={diagnostics} />);
  return mounted;
}

afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  document.documentElement.style.removeProperty("--pwa-safe-top");
  document.documentElement.style.removeProperty("--pwa-motion-shift");
  window.localStorage.removeItem(TEXT_SIZE_STORAGE_KEY);
  resetTextSizeStateForTest();
  setLanguagePreference("system");
  await page.viewport(1280, 900);
});

test.each([1080, 1440, 1920])("centers the 640px cards and symmetric anchor grid at %ipx", async width => {
  setLanguagePreference("en");
  await page.viewport(width, 900);
  const screen = await renderSettings();
  const nav = screen.getByRole("navigation", { name: "Settings" });
  await expect.element(nav).toBeVisible();
  const group = document.querySelector(".pwa-settings-group")!.getBoundingClientRect();
  expect(group.width).toBeLessThanOrEqual(640);
  expect(group.width).toBeGreaterThanOrEqual(600);
  expect((group.left + group.right) / 2).toBeCloseTo(width / 2, 0);
  const range = document.createRange();
  range.selectNodeContents(screen.getByRole("heading", { level: 1, name: "Settings" }).element());
  expect(range.getBoundingClientRect().left).toBe(group.left + 16);
  const view = document.querySelector<HTMLElement>(".pwa-settings-view")!;
  expect(view.scrollWidth).toBe(view.clientWidth);
  expect(getComputedStyle(document.querySelector(".pwa-settings-inner")!).overflowY).toBe("visible");
  await page.screenshot({ path: `../../../.vitest/screenshots/settings-anchors-${width}.png` });
});

test.each([768, 900, 1079])("keeps a compact single-line desktop header at extra large English text (%ipx)", async width => {
  setLanguagePreference("en");
  await page.viewport(width, 900);
  const screen = await renderSettings();
  await screen.getByRole("radio", { name: /^Extra large/ }).click();
  const view = document.querySelector<HTMLElement>(".pwa-settings-view")!;
  view.scrollTop = 0;
  const header = document.querySelector(".pwa-settings-header")!;
  const back = screen.getByRole("button", { name: "Back to workspace" }).element().getBoundingClientRect();
  const title = screen.getByRole("heading", { level: 1, name: "Settings" }).element().getBoundingClientRect();
  expect(header.getBoundingClientRect().height).toBe(76);
  expect(title.left).toBeGreaterThanOrEqual(back.right);
  expect(Math.abs((title.top + title.bottom) / 2 - (back.top + back.bottom) / 2)).toBeLessThan(1);
  expect(view.scrollWidth).toBe(view.clientWidth);
  expect(getComputedStyle(document.querySelector(".pwa-settings-sections")!).display).toBe("none");
  await page.screenshot({ path: `../../../.vitest/screenshots/settings-compact-${width}.png` });
});

test("anchors follow mounted sections, scroll under the sticky header, and leave URL/history untouched", async () => {
  setLanguagePreference("en");
  await page.viewport(1280, 700);
  document.documentElement.style.setProperty("--pwa-safe-top", "24px");
  const screen = await renderSettings(true);
  const nav = screen.getByRole("navigation", { name: "Settings" });
  const titles = () => [...document.querySelectorAll(".pwa-settings-inner .pwa-settings-section[aria-labelledby]")].map(section => section.querySelector("h2")!.textContent);
  const links = () => [...nav.element().querySelectorAll("button")].map(button => button.textContent);
  await expect.poll(links).toEqual(titles());
  const href = window.location.href;
  const state = JSON.stringify(window.history.state);
  const length = window.history.length;
  await screen.getByRole("button", { name: "Install app", exact: true }).click();
  await expect.poll(links).toEqual(titles());
  expect(links()).not.toContain("App");
  const view = document.querySelector<HTMLElement>(".pwa-settings-view")!;
  const positions: number[] = [];
  const sample = () => { positions.push(view.scrollTop); };
  view.addEventListener("scroll", sample);
  try {
    await nav.getByRole("button", { name: "Connection", exact: true }).click();
    await expect.poll(() => nav.element().querySelector('[aria-current="location"]')?.textContent).toBe("Connection");
    await expect.poll(() => Math.round(document.querySelector('[aria-labelledby="pwa-connection-heading"]')!.getBoundingClientRect().top)).toBe(100);
    expect(new Set(positions).size).toBeGreaterThan(2);
    expect(document.querySelector(".pwa-settings-header")!.getBoundingClientRect().top).toBe(0);
    expect(document.querySelector(".pwa-operation-notifications")!.getBoundingClientRect().top).toBe(108);
    document.documentElement.style.setProperty("--pwa-motion-shift", "0");
    await nav.getByRole("button", { name: "Appearance", exact: true }).click();
    await expect.poll(() => Math.round(document.querySelector('[aria-labelledby="pwa-appearance-heading"]')!.getBoundingClientRect().top)).toBe(100);
    expect(window.location.href).toBe(href);
    expect(JSON.stringify(window.history.state)).toBe(state);
    expect(window.history.length).toBe(length);
  } finally { view.removeEventListener("scroll", sample); }
});

test.each([1280, 390])("hides the settings home without overriding native hidden when worktrees opens (%ipx)", async width => {
  setLanguagePreference("en");
  await page.viewport(width, 900);
  const screen = await renderSettings();
  await screen.getByTestId("settings-worktrees").click();
  const home = document.querySelector<HTMLElement>(".pwa-settings-home")!;
  expect(home.hidden).toBe(true);
  expect(getComputedStyle(home).display).toBe("none");
  await expect.element(screen.getByRole("heading", { name: "Worktree management", exact: true })).toBeVisible();
  const back = screen.getByRole("button", { name: "Back to settings", exact: true });
  if (width === 1280) expect(getComputedStyle(back.element()).marginLeft).toBe("-8px");
  await back.click();
  await expect.element(screen.getByRole("heading", { level: 1, name: "Settings", exact: true })).toBeVisible();
});
