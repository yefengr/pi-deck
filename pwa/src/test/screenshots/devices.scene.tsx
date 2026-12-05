import { expect, onTestFinished, test, vi } from "vitest";
import { page } from "vitest/browser";
import { PwaApp } from "@/components/pwa/pwa-app";
import { messagesFor } from "@/lib/i18n";
import { finishCssTransitions } from "@/test/browser/motion";
import {
  DEMO_MAC, DEMO_PROJECT, DeviceSceneRelay, OFFLINE_REPLY, OFFLINE_TITLE, RUNNING, seedDeviceScene,
  STOPPED, STUDIO_MAC, STUDIO_PROJECT_NAME, STUDIO_READY, TRAVEL_MAC, type RelaySceneOptions,
} from "./devices-fixtures";
import { captureScene, prepareScene, renderScene, type SceneLayout } from "./scenes";

vi.mock("@/lib/pi-deck/relay-client", async () => ({ RelayClient: (await import("./devices-fixtures")).DeviceSceneRelay }));

const copy = messagesFor("zh-CN");
const demoTarget = `${DEMO_MAC.nickname} · ${DEMO_PROJECT}`;
const studioTarget = `${STUDIO_MAC.nickname} · ${STUDIO_PROJECT_NAME}`;
const noStartOrResume = (relay: DeviceSceneRelay) => expect(relay.requests.filter(({ type }) => type === "start_slot" || type === "resume_slot")).toHaveLength(0);

async function mountApp(layout: SceneLayout, options: RelaySceneOptions = {}, withOfflineHistory = false) {
  await prepareScene(layout);
  DeviceSceneRelay.current = null;
  DeviceSceneRelay.options = options;
  const removeMeta = await seedDeviceScene(withOfflineHistory);
  const view = await renderScene(<PwaApp />);
  onTestFinished(async () => { await view.unmount(); removeMeta(); });
  await expect.poll(() => DeviceSceneRelay.current?.subscribed).toBe(true);
  return DeviceSceneRelay.current!;
}

async function openMobileNavigation() {
  await page.getByRole("button", { name: copy.navigation.open, exact: true }).click();
  const drawer = page.getByRole("dialog", { name: /Pi Deck.*工作区/ });
  await expect.element(drawer).toBeVisible();
  return drawer;
}

async function captureSettledOverlay(layout: SceneLayout, name: string, selector: string) {
  // 减少动态效果仍保留淡入过程，等浮层完全可见再截取整屏。
  await expect.poll(() => {
    const surface = document.querySelector(selector);
    return surface && Number(getComputedStyle(surface).opacity);
  }).toBe(1);
  await finishCssTransitions();
  await captureScene("devices", layout, name);
}

test("新会话显示按电脑分组的授权项目，切换目标不启动 Worker", async () => {
  const relay = await mountApp("desktop");
  relay.publishDiscovery();
  const main = page.getByRole("main");
  await expect.element(main.getByRole("heading", { level: 1, name: copy.chat.startNew })).toBeVisible();
  await expect.element(page.getByTestId("chat-first-input")).toBeVisible();
  await expect.element(page.getByTestId("chat-first-send")).toBeDisabled();
  const target = page.getByTestId("chat-target");
  await target.click();
  const menu = page.getByRole("menu");
  await expect.element(menu.getByRole("menuitem", { name: demoTarget, exact: true })).toHaveAttribute("data-testid", "chat-project");
  await menu.getByRole("menuitem", { name: studioTarget, exact: true }).click();
  await expect.element(target).toHaveTextContent(studioTarget);
  noStartOrResume(relay);
  await target.click();
  await expect.element(menu.getByText(TRAVEL_MAC.nickname!, { exact: true })).toBeVisible();
  await expect.element(menu.getByText(copy.devices.status.offline, { exact: true })).toBeVisible();
  await captureSettledOverlay("desktop", "new-session-target", ".pwa-chat-target-panel");
});

test("移动导航在同一个列表汇总两台电脑的在线会话与已停止会话", async () => {
  const relay = await mountApp("mobile", { slots: [RUNNING, STOPPED], studioSlots: [STUDIO_READY] });
  const firstDrawer = await openMobileNavigation();
  await firstDrawer.getByTestId("chat-new").click();
  await expect.element(firstDrawer).not.toBeInTheDocument();
  relay.publishDiscovery();
  const drawer = await openMobileNavigation();
  const online = drawer.getByRole("region", { name: copy.chat.onlineSessions });
  const offline = drawer.getByRole("region", { name: copy.chat.offlineSessions });
  const demoRow = online.getByTestId("chat-session-row").filter({ hasText: demoTarget });
  const studioRow = online.getByTestId("chat-session-row").filter({ hasText: studioTarget });
  await expect.element(demoRow).toHaveAttribute("data-liveness", "online");
  await expect.element(studioRow).toHaveAttribute("data-liveness", "online");
  await expect.element(offline.getByTestId("chat-session-row")).toHaveAttribute("data-liveness", "stopped");
  await captureSettledOverlay("mobile", "cross-device-navigation", ".pwa-session-sheet");
});

test("移动端从导航底部打开已配对电脑管理", async () => {
  const relay = await mountApp("mobile");
  relay.publishDiscovery();
  const drawer = await openMobileNavigation();
  const entry = drawer.getByRole("button").filter({ hasText: copy.chat.pairedComputers });
  await expect.element(entry).toHaveTextContent(copy.chat.computersOnline(2, 3));
  await entry.click();
  const panel = page.getByRole("dialog", { name: copy.chat.manageComputers, exact: true });
  await expect.element(panel.getByText(TRAVEL_MAC.nickname!, { exact: true })).toBeVisible();
  await expect.element(panel.getByText(copy.devices.status.offline, { exact: true })).toBeVisible();
  await expect.element(panel.getByRole("button", { name: copy.devices.actionsFor(TRAVEL_MAC.nickname!), exact: true })).toBeVisible();
  await captureSettledOverlay("mobile", "computer-management", ".pwa-device-drawer");
});

test("电脑离线时仍可阅读本地正文，且不能恢复该会话", async () => {
  const relay = await mountApp("desktop", {}, true);
  relay.publishDiscovery();
  const row = page.getByTestId("chat-session-row").filter({ hasText: OFFLINE_TITLE });
  await expect.element(row).toHaveAttribute("data-liveness", "device_offline");
  await row.getByRole("button", { name: OFFLINE_TITLE, exact: true }).click();
  const main = page.getByRole("main");
  await expect.element(main.getByText(OFFLINE_REPLY, { exact: true })).toBeVisible();
  await expect.element(main.getByPlaceholder(copy.composer.readOnlyPlaceholder)).toBeDisabled();
  await expect.element(row.getByTestId("chat-session-menu")).not.toBeInTheDocument();
  noStartOrResume(relay);
  await captureScene("devices", "desktop", "offline-session-reading");
});
