import { expect, vi } from "vitest";
import { releaseFixture } from "./release-fixture";
import { page, userEvent } from "vitest/browser";
import { getMessages } from "@/lib/i18n";
import { TEXT_SIZE_STORAGE_KEY } from "@/lib/ui/text-size";
import { captureScene, prepareScene, sceneTest, type SceneLayout } from "./scenes";
import { renderStartApp } from "./startup-fixtures";
import { notificationSettingsScene } from "./settings-notifications-fixture";

notificationSettingsScene("desktop", () => captureScene("desktop-notification-settings"));
notificationSettingsScene("mobile", () => captureScene("mobile-notification-settings"));

async function openSettings(layout: SceneLayout, options: Parameters<typeof prepareScene>[1] = {}, offer?: "ios") {
  await prepareScene(layout, options);
  const screen = await renderStartApp({ offer });
  const { navigation } = getMessages();
  await expect.element(screen.getByRole("heading", { name: /^(?:还没有配对的电脑|添加到主屏幕)$/ })).toBeVisible();
  if (layout === "mobile") await screen.getByRole("button", { name: navigation.open, exact: true }).click();
  const sidebar = layout === "mobile" ? screen.getByRole("dialog") : screen.getByRole("complementary", { name: navigation.workspaceNavigation });
  await expect.element(sidebar.getByRole("button", { name: navigation.pairComputer, exact: true })).toBeVisible();
  await sidebar.getByRole("button", { name: navigation.openSettings, exact: true }).click();
  await expect.element(screen.getByRole("heading", { level: 1, name: "设置" })).toBeVisible();
  return screen;
}

async function scrollSettingsSection(layout: SceneLayout, heading: string) {
  const section = page.getByRole("region", { name: heading, exact: true });
  const target = await section.findElement();
  const view = target.closest<HTMLElement>(".pwa-settings-view")!;
  const header = view.querySelector(".pwa-settings-header")!;
  expect(header.getBoundingClientRect().height).toBe(layout === "desktop" ? 76 : 48);
  if (layout === "desktop") {
    const anchor = page.getByRole("navigation", { name: getMessages().settings.title, exact: true })
      .getByRole("button", { name: heading, exact: true });
    await anchor.click();
    await expect.element(anchor).toHaveAttribute("aria-current", "location");
  } else {
    view.scrollBy({ top: target.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 12, behavior: "instant" });
  }
  await expect.poll(() => {
    const { top, bottom } = target.getBoundingClientRect();
    const viewport = view.getBoundingClientRect();
    const bar = header.getBoundingClientRect();
    return Math.abs(bar.top - viewport.top) <= 1 && top >= bar.bottom - 1 && bottom <= viewport.bottom + 1;
  }).toBe(true);
}

for (const layout of ["desktop", "mobile"] as const) {
  sceneTest(layout, "版本与下载：尚未配对时查看当前和其他版本的 Mac 安装包", async () => {
    vi.stubGlobal("__PI_AIR_RELEASE__", releaseFixture());
    const original = window.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => input === "/relay/3/health" ? Promise.resolve(new Response("OK")) : original(input, init));
    try {
      const screen = await openSettings(layout);
      await expect.element(screen.getByRole("link", { name: "Apple 芯片 · pi-air-host-1.0.0-darwin-arm64.zip", exact: true })).toBeVisible();
      await expect.element(screen.getByRole("link", { name: "Intel 芯片 · pi-air-host-1.0.0-darwin-x64.zip", exact: true })).toBeVisible();
      await scrollSettingsSection(layout, "版本与下载");
      if (layout === "desktop") await captureScene("desktop-channel-release");
      else await captureScene("mobile-channel-release");
      await screen.getByRole("button", { name: "其他版本" }).click();
      await expect.element(screen.getByRole("button", { name: "回退至 1.0.0" })).toBeVisible();
      expect(screen.getByTestId("air-release").getByRole("link").elements()).toHaveLength(4);
      if (layout === "desktop") await captureScene("desktop-other-releases");
      else await captureScene("mobile-other-releases");
    } finally { vi.unstubAllGlobals(); }
  });
}

async function showAppearanceFocus() {
  const appearance = page.getByRole("region", { name: "外观", exact: true });
  const radio = await appearance.getByRole("radio").first().findElement() as HTMLInputElement;
  await userEvent.keyboard("{Tab}");
  radio.focus({ preventScroll: true });
  expect(radio.matches(":focus-visible")).toBe(true);
  const visual = getComputedStyle(radio.closest(".pwa-settings-choice")!, "::after");
  expect([visual.outlineStyle, visual.outlineWidth, visual.outlineOffset]).toEqual(["solid", "2px", "0px"]);
}

sceneTest("desktop", "桌面设置：从外观到关于，并查看键盘快捷键", async () => {
  const screen = await openSettings("desktop");
  await expect.element(screen.getByRole("region", { name: "外观" })).toBeVisible();
  await showAppearanceFocus();
  await captureScene("desktop-appearance-and-workspace");
  await scrollSettingsSection("desktop", "语言");
  await captureScene("desktop-language-keyboard-and-connection");
  await screen.getByRole("button", { name: "键盘快捷键", exact: true }).click();
  await expect.element(screen.getByRole("dialog", { name: "键盘快捷键" })).toBeVisible();
  await captureScene("desktop-keyboard-shortcuts");
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("dialog", { name: "键盘快捷键" })).not.toBeInTheDocument();
  await scrollSettingsSection("desktop", "关于");
  await captureScene("desktop-data-diagnostics-and-about");
});

sceneTest("mobile", "移动设置：深色首屏、键盘与 Relay、浏览器数据", async () => {
  const screen = await openSettings("mobile", { appearance: "dark" });
  await expect.element(screen.getByRole("region", { name: "字体大小" })).toBeVisible();
  await showAppearanceFocus();
  await captureScene("mobile-appearance-dark");
  await scrollSettingsSection("mobile", "工作区");
  await captureScene("mobile-workspace-language-and-keyboard");
  await screen.getByRole("button", { name: "键盘快捷键", exact: true }).click();
  await expect.element(screen.getByRole("dialog", { name: "键盘快捷键" })).toBeVisible();
  await captureScene("mobile-keyboard-shortcuts");
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("dialog", { name: "键盘快捷键" })).not.toBeInTheDocument();
  await scrollSettingsSection("mobile", "连接");
  await captureScene("mobile-relay-and-browser-data");
  await scrollSettingsSection("mobile", "关于");
  await captureScene("mobile-diagnostics-and-about");
  await screen.getByRole("button", { name: "清除本地数据", exact: true }).click();
  await expect.element(screen.getByRole("dialog", { name: "清除此浏览器中的 Pi Air 身份、配对和历史？" })).toBeVisible();
  await captureScene("mobile-clear-browser-data-confirm");
});

sceneTest("mobile", "移动设置：应用大字号并完整显示字号分区", async () => {
  const screen = await openSettings("mobile");
  const { settings } = getMessages();
  const section = screen.getByRole("region", { name: settings.textSize, exact: true });
  const large = section.getByRole("radio", { name: new RegExp(`^${settings.textSizeLarge}`) });
  await large.click();
  await expect.element(large).toBeChecked();
  expect(localStorage.getItem(TEXT_SIZE_STORAGE_KEY)).toBe("large");
  expect(document.documentElement.dataset.pwaTextSize).toBe("large");
  const heading = section.getByRole("heading", { name: settings.textSize, exact: true });
  await expect.poll(() => getComputedStyle(heading.element()).fontSize).toBe("19px");
  await scrollSettingsSection("mobile", settings.textSize);
  await captureScene("mobile-text-size-large");
});

sceneTest("desktop", "桌面设置：恢复默认值确认、取消与保存 Relay", async () => {
  const screen = await openSettings("desktop");
  await screen.getByRole("button", { name: "恢复默认设置", exact: true }).click();
  await expect.element(screen.getByRole("dialog", { name: "恢复默认设置？" })).toBeVisible();
  await captureScene("desktop-reset-defaults-confirm");
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("dialog", { name: "恢复默认设置？" })).not.toBeInTheDocument();
  await screen.getByRole("textbox", { name: "Relay 地址" }).fill("https://my-relay.example.test");
  await screen.getByRole("button", { name: "保存设置" }).click();
  await expect.element(page.getByText("设置已保存", { exact: true })).toBeVisible();
  await captureScene("desktop-relay-saved");
});

sceneTest("desktop", "桌面设置：切换成英文界面", async () => {
  const screen = await openSettings("desktop");
  await screen.getByRole("radio", { name: /English/ }).click();
  await expect.element(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await scrollSettingsSection("desktop", "Language");
  await captureScene("desktop-language-english");
});

sceneTest("mobile", "移动设置：浏览器内的 iOS 安装说明", async () => {
  const screen = await openSettings("mobile", {}, "ios");
  const section = screen.getByRole("region", { name: "应用", exact: true });
  await expect.element(section.getByText("选择「添加到主屏幕」")).toBeVisible();
  await captureScene("mobile-install-guide");
});
