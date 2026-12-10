import type { Page } from "playwright/test";
import { test, expect } from "./fixtures/pwa";

async function openSettings(page: Page, mobile: boolean) {
  if (mobile) {
    await page.getByRole("button", { name: "Open navigation" }).click();
  }
  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(page.getByRole("main", { name: "Settings" })).toBeVisible();
}

async function openNavigation(page: Page) {
  await page.getByRole("button", { name: "Open navigation" }).click();
  const navigation = page.getByRole("dialog");
  await expect(navigation).toBeVisible();
  return navigation;
}

test("shows saved history without treating a cached Pi as online", async ({ page, pwa }, testInfo) => {
  const mobile = testInfo.project.name === "mobile";
  const workspace = await pwa.seedWorkspace();
  const navigation = mobile
    ? await openNavigation(page)
    : page.getByRole("complementary", { name: "Workspace navigation" });

  await expect(navigation.getByText("Stale cached Pi", { exact: true })).toHaveCount(0);
  const history = navigation.getByRole("region", { name: "Offline sessions" });
  const savedSession = history.getByTestId("chat-session-row").filter({ hasText: workspace.historyFallbackTitle });
  await expect(savedSession).toHaveAttribute("data-liveness", "device_offline");
  await expect(savedSession.getByText("E2E Pi", { exact: true })).toBeVisible();
  await savedSession.getByRole("button", { name: workspace.historyFallbackTitle, exact: true }).click();

  const main = page.getByRole("main");
  if (mobile) {
    await expect(navigation).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Open navigation" })).toContainText(workspace.historyPreview);
  }
  // 桌面在标题区显示会话名，移动端在顶栏导航入口；输入区保留在线样式，但禁用并提示电脑离线。
  if (!mobile) await expect(main.getByRole("heading", { level: 1, name: workspace.historyPreview })).toBeVisible();
  await expect(main.locator(".pwa-message-list").getByText(workspace.historyPreview, { exact: true })).toBeVisible();
  await expect(main.getByRole("status").filter({ hasText: "Computer offline" })).toBeVisible();
  await expect(main.getByRole("textbox")).toBeDisabled();
  await expect(main.getByRole("button", { name: "Send message" })).toBeDisabled();
  await expect(main.getByRole("button", { name: "Pi commands" })).toBeDisabled();

  // 重新打开时即使网络不可用，也恢复上次阅读的本地会话，不尝试启动 Worker。
  await page.context().setOffline(true);
  try {
    await page.reload();
    await expect(main.locator(".pwa-message-list").getByText(workspace.historyPreview, { exact: true })).toBeVisible();
    await expect(main.getByRole("textbox")).toBeDisabled();
  } finally {
    await page.context().setOffline(false);
  }
});

test("cancels and confirms clear-local-data in an isolated seeded workspace", async ({ page, pwa }, testInfo) => {
  const mobile = testInfo.project.name === "mobile";
  const workspace = await pwa.seedWorkspace();

  await openSettings(page, mobile);
  await page.getByRole("button", { name: "Clear local data" }).click();
  const confirmation = page.getByRole("dialog", { name: "Clear this browser's Pi Deck identity, pairings, and history?" });
  await expect(confirmation).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(confirmation).toHaveCount(0);
  await page.getByRole("button", { name: mobile ? "Back to navigation" : "Back to workspace" }).click();
  await expect(page.getByRole("main", { name: "Settings" })).toHaveCount(0);

  // 从移动导航进入设置时，返回会恢复展开的导航。
  const navigation = mobile
    ? page.getByRole("dialog")
    : page.getByRole("complementary", { name: "Workspace navigation" });
  await expect(navigation.getByText("E2E Pi", { exact: true })).toBeVisible();
  const history = navigation.getByRole("region", { name: "Offline sessions" });
  await expect(history.getByRole("button", { name: workspace.historyFallbackTitle, exact: true })).toBeVisible();
  if (mobile) {
    await navigation.getByRole("button", { name: "Close navigation" }).click();
    await expect(navigation).toHaveCount(0);
  }

  await openSettings(page, mobile);
  await page.getByRole("button", { name: "Clear local data" }).click();
  const navigationEvent = page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame());
  await confirmation.getByRole("button", { name: "Clear local data" }).click();
  await navigationEvent;
  await expect(page.getByRole("heading", { name: "No computers paired yet" })).toBeVisible();
  await expect(page.getByText("E2E Pi", { exact: true })).toHaveCount(0);
  await expect(page.getByText(workspace.historyFallbackTitle, { exact: true })).toHaveCount(0);
  await expect(page.getByText(workspace.historyPreview, { exact: true })).toHaveCount(0);
});
