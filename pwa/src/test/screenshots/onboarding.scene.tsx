import { useEffect } from "react";
import { expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { useToast } from "@/components/pwa/pwa-operation-notifications";
import { describeStartupFailure, StartupErrorView, StartupLoading } from "@/components/pwa/pwa-startup";
import { ServiceWorkerNotice } from "@/components/pwa/service-worker-register";
import { getMessages } from "@/lib/i18n";
import { captureScene, prepareScene, renderScene } from "./scenes";
import { DEMO_PAIRED_HOST, DEMO_PAIRING_TARGET, pairingLaunchActions, renderStartApp, resolveScenePairing } from "./startup-fixtures";

const noop = () => {};
const DEMO_CAMERA_UA = "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/18.5 Mobile Safari/604.1";

for (const [layout, offer, slug, title] of [
  ["desktop", "prompt", "install-chromium", "安装 Pi Deck"],
  ["desktop", "mac-safari", "install-safari-dock", "添加到程序坞"],
  ["mobile", "ios", "install-ios-home-screen", "添加到主屏幕"],
] as const) {
  test(`${layout} ${offer}: 安装引导`, async () => {
    await prepareScene(layout);
    const screen = await renderStartApp({ offer });
    await expect.element(screen.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await captureScene("onboarding", layout, slug);
    if (offer === "ios") {
      await screen.getByRole("button", { name: "先在浏览器中使用" }).click();
      await expect.element(screen.getByText("第 2 步，共 2 步")).toBeVisible();
      await captureScene("onboarding", layout, "pairing-step");
    }
  });
}

test("桌面配对：未配对、输入、连接中和配对码过期", async () => {
  await prepareScene("desktop");
  const screen = await renderStartApp();
  await expect.element(screen.getByRole("heading", { name: "还没有配对的电脑" })).toBeVisible();
  await captureScene("onboarding", "desktop", "unpaired");
  await screen.getByRole("button", { name: "开始配对", exact: true }).click();
  await expect.element(screen.getByRole("dialog", { name: "配对电脑" })).toBeVisible();
  await captureScene("onboarding", "desktop", "pairing-code");
  // 仅在隔离浏览器内交给假 Relay；与界面的占位示例相同，非有效配对码。
  await screen.getByRole("textbox", { name: "配对码" }).fill("K7MP4Q2D");
  await expect.element(screen.getByText("正在连接电脑…", { exact: true })).toBeVisible();
  await captureScene("onboarding", "desktop", "pairing-connecting");
  resolveScenePairing(false);
  await expect.element(screen.getByText(/配对码已过期/)).toBeVisible();
  await captureScene("onboarding", "desktop", "pairing-expired");
});

test("配对成功后进入新会话，不启动 Worker", async () => {
  await prepareScene("desktop");
  const screen = await renderStartApp();
  await screen.getByRole("button", { name: "开始配对", exact: true }).click();
  await screen.getByRole("textbox", { name: "配对码" }).fill("K7MP4Q2D");
  await expect.element(screen.getByText("正在连接电脑…", { exact: true })).toBeVisible();
  resolveScenePairing(true);
  await expect.element(screen.getByRole("dialog", { name: "配对电脑" })).not.toBeInTheDocument();
  await expect.element(screen.getByText(`已与 ${DEMO_PAIRED_HOST} 配对`, { exact: true })).toBeVisible();
  const { chat, composer } = getMessages();
  const main = screen.getByRole("main");
  await expect.element(main.getByRole("heading", { level: 1, name: chat.startNew, exact: true })).toBeVisible();
  await expect.element(main.getByRole("button", { name: DEMO_PAIRING_TARGET, exact: true })).toBeVisible();
  await expect.element(main.getByPlaceholder(chat.firstMessage)).not.toHaveAttribute("readonly");
  await expect.element(main.getByRole("button", { name: composer.send, exact: true })).toBeDisabled();
  const online = screen.getByRole("region", { name: chat.onlineSessions, exact: true });
  await expect.element(online.getByText(chat.noOnlineSessions, { exact: true })).toBeVisible();
  expect(pairingLaunchActions()).toEqual([]);
  await captureScene("onboarding", "desktop", "pairing-success");
});

test.each(["scan", "camera-denied"] as const)("移动配对：%s", async (mode) => {
  await prepareScene("mobile");
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(DEMO_CAMERA_UA);
  const camera = vi.spyOn(navigator.mediaDevices, "getUserMedia");
  if (mode === "scan") camera.mockReturnValue(new Promise(() => {}));
  else camera.mockRejectedValue(new DOMException("Demo camera permission denied", "NotAllowedError"));
  const screen = await renderStartApp();
  await screen.getByRole("button", { name: "开始配对", exact: true }).click();
  if (mode === "scan") {
    await expect.element(screen.getByRole("region", { name: "扫描配对二维码" })).toBeVisible();
    await captureScene("onboarding", "mobile", "pairing-scan");
    await screen.getByRole("button", { name: "输入配对码" }).click();
    await expect.element(screen.getByRole("textbox", { name: "配对码" })).toBeVisible();
    await captureScene("onboarding", "mobile", "pairing-code");
  } else {
    await expect.element(screen.getByText("无法使用摄像头，请改为输入配对码。")).toBeVisible();
    await captureScene("onboarding", "mobile", "pairing-camera-denied");
  }
});

test("启动加载页", async () => {
  await prepareScene("mobile");
  const screen = await renderScene(<StartupLoading />);
  await expect.element(screen.getByText("正在打开本地工作区…")).toBeVisible();
  await captureScene("onboarding", "mobile", "startup-loading");
});

for (const [layout, slug, error, title] of [
  ["desktop", "startup-secure-context", new Error("secure_context_required"), "需要安全连接"],
  ["mobile", "startup-crypto", new Error("web_crypto_unavailable"), "浏览器加密不可用"],
  ["mobile", "startup-storage", new Error("indexeddb_unavailable"), "本地存储不可用"],
  ["desktop", "startup-workspace-busy", { code: "blocked" }, "本地工作区被占用"],
  ["desktop", "startup-workspace-changed", { code: "versionchange" }, "本地工作区已变更"],
  ["desktop", "startup-workspace-open-failed", { code: "open_failed" }, "无法打开本地工作区"],
  ["mobile", "startup-timeout", new Error("startup_timeout"), "打开本地工作区超时"],
] as const) {
  test(`启动失败：${title}`, async () => {
    await prepareScene(layout);
    const screen = await renderScene(<StartupErrorView error={describeStartupFailure(error)} onRetry={noop} />);
    await expect.element(screen.getByRole("heading", { name: title })).toBeVisible();
    await captureScene("onboarding", layout, slug);
  });
}

test("不支持离线应用模式的浏览器提示", async () => {
  await prepareScene("desktop");
  await renderStartApp({ notice: <ServiceWorkerNotice onDismiss={noop} /> });
  await expect.element(page.getByText("离线应用模式不可用")).toBeVisible();
  await captureScene("onboarding", "desktop", "offline-mode-unavailable");
});

function UpdateNotice() {
  const toast = useToast();
  useEffect(() => {
    const { updateTitle, refresh } = getMessages().pwaNotice;
    toast?.showUpdate(updateTitle, { label: refresh, onClick: noop }, noop);
  }, [toast]);
  return null;
}

test("检测到新版本的刷新提示", async () => {
  await prepareScene("mobile", { appearance: "dark" });
  const screen = await renderStartApp({ notice: <UpdateNotice /> });
  await expect.element(screen.getByRole("heading", { name: "还没有配对的电脑" })).toBeVisible();
  await expect.element(page.getByText("Pi Deck 有新版本")).toBeVisible();
  await captureScene("onboarding", "mobile", "update-ready");
});
