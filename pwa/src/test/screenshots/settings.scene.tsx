import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { getMessages } from "@/lib/i18n";
import { captureScene, prepareScene, type SceneLayout } from "./scenes";
import { renderStartApp } from "./startup-fixtures";

async function openSettings(layout: SceneLayout, options: Parameters<typeof prepareScene>[1] = {}, offer?: "ios") {
  await prepareScene(layout, options);
  const screen = await renderStartApp({ offer });
  const { chat, navigation } = getMessages();
  await expect.element(screen.getByRole("heading", { name: /^(?:还没有配对的电脑|添加到主屏幕)$/ })).toBeVisible();
  if (layout === "mobile") await screen.getByRole("button", { name: navigation.open, exact: true }).click();
  const sidebar = layout === "mobile" ? screen.getByRole("dialog") : screen.getByRole("complementary", { name: navigation.workspaceNavigation });
  await expect.element(sidebar.getByRole("region", { name: chat.onlineSessions, exact: true })).toBeVisible();
  await sidebar.getByRole("button", { name: navigation.openSettings, exact: true }).click();
  await expect.element(screen.getByRole("heading", { level: 1, name: "设置" })).toBeVisible();
  return screen;
}

async function captureSettingsSection(layout: SceneLayout, heading: string, slug: string) {
  const section = page.getByRole("region", { name: heading, exact: true });
  const target = await section.findElement();
  const view = target.closest<HTMLElement>(".pwa-settings-view")!;
  const headerHeight = layout === "mobile" ? view.querySelector(".pwa-settings-header")!.getBoundingClientRect().height : 0;
  const inset = headerHeight + 12;
  view.scrollBy({ top: target.getBoundingClientRect().top - inset, behavior: "instant" });
  await expect.poll(() => {
    const { top, bottom } = target.getBoundingClientRect();
    return top >= headerHeight - 1 && bottom <= window.innerHeight + 1;
  }).toBe(true);
  await captureScene("settings", layout, slug);
}

test("桌面设置：从外观到关于，并查看键盘快捷键", async () => {
  const screen = await openSettings("desktop");
  await expect.element(screen.getByRole("region", { name: "外观" })).toBeVisible();
  await captureScene("settings", "desktop", "appearance-and-workspace");
  await captureSettingsSection("desktop", "语言", "language-keyboard-and-connection");
  await screen.getByRole("button", { name: "键盘快捷键", exact: true }).click();
  await expect.element(screen.getByRole("dialog", { name: "键盘快捷键" })).toBeVisible();
  await captureScene("settings", "desktop", "keyboard-shortcuts");
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("dialog", { name: "键盘快捷键" })).not.toBeInTheDocument();
  await captureSettingsSection("desktop", "关于", "data-diagnostics-and-about");
});

test("移动设置：深色首屏、键盘与 Relay、浏览器数据", async () => {
  const screen = await openSettings("mobile", { appearance: "dark" });
  await expect.element(screen.getByRole("region", { name: "字体大小" })).toBeVisible();
  await captureScene("settings", "mobile", "appearance-dark");
  await captureSettingsSection("mobile", "工作区", "workspace-language-and-keyboard");
  await screen.getByRole("button", { name: "键盘快捷键", exact: true }).click();
  await expect.element(screen.getByRole("dialog", { name: "键盘快捷键" })).toBeVisible();
  await captureScene("settings", "mobile", "keyboard-shortcuts");
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("dialog", { name: "键盘快捷键" })).not.toBeInTheDocument();
  await captureSettingsSection("mobile", "连接", "relay-and-browser-data");
  await captureSettingsSection("mobile", "关于", "diagnostics-and-about");
  await screen.getByRole("button", { name: "清除本地数据", exact: true }).click();
  await expect.element(screen.getByRole("dialog", { name: "清除此浏览器中的 Pi Deck 身份、配对和历史？" })).toBeVisible();
  await captureScene("settings", "mobile", "clear-browser-data-confirm");
});

test("桌面设置：恢复默认值确认、取消与保存 Relay", async () => {
  const screen = await openSettings("desktop");
  await screen.getByRole("button", { name: "恢复默认设置", exact: true }).click();
  await expect.element(screen.getByRole("dialog", { name: "恢复默认设置？" })).toBeVisible();
  await captureScene("settings", "desktop", "reset-defaults-confirm");
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("dialog", { name: "恢复默认设置？" })).not.toBeInTheDocument();
  await screen.getByRole("textbox", { name: "Relay 地址" }).fill("https://my-relay.example.test");
  await screen.getByRole("button", { name: "保存设置" }).click();
  await expect.element(page.getByText("设置已保存", { exact: true })).toBeVisible();
  await captureScene("settings", "desktop", "relay-saved");
});

test("桌面设置：切换成英文界面", async () => {
  const screen = await openSettings("desktop");
  await screen.getByRole("radio", { name: /English/ }).click();
  await expect.element(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await captureSettingsSection("desktop", "Language", "language-english");
});

test("移动设置：浏览器内的 iOS 安装说明", async () => {
  const screen = await openSettings("mobile", {}, "ios");
  const section = screen.getByRole("region", { name: "应用", exact: true });
  await expect.element(section.getByText("选择「添加到主屏幕」")).toBeVisible();
  await captureScene("settings", "mobile", "install-guide");
});
