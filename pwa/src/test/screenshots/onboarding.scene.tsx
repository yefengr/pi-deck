import { useEffect } from "react";
import { expect, vi } from "vitest";
import { page } from "vitest/browser";
import { useToast } from "@/components/pwa/pwa-operation-notifications";
import { describeStartupFailure, StartupErrorView, StartupLoading } from "@/components/pwa/pwa-startup";
import { ServiceWorkerNotice } from "@/components/pwa/service-worker-register";
import { getMessages } from "@/lib/i18n";
import { captureScene, prepareScene, renderScene, sceneTest } from "./scenes";
import { DEMO_PAIRED_HOST, DEMO_PAIRING_TARGET, pairingLaunchActions, renderStartApp, resolveScenePairing } from "./startup-fixtures";

const noop = () => {};
const DEMO_CAMERA_UA = "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/18.5 Mobile Safari/604.1";

for (const layout of ["desktop", "mobile"] as const) {
  sceneTest(layout, "启动加载页", async () => {
    await prepareScene(layout, { appearance: layout === "desktop" ? "dark" : "light" });
    const screen = await renderScene(<StartupLoading />);
    const status = screen.getByRole("status");
    await expect.element(status).toHaveTextContent(getMessages().startup.opening);
    expect(status.element().querySelector(".pwa-loading-mark")).toBeVisible();
    if (layout === "desktop") await captureScene("desktop-startup-loading");
    else await captureScene("mobile-startup-loading");
  });
}

for (const [layout, offer, title, capture] of [
  ["desktop", "prompt", "安装 Pi Air", () => captureScene("desktop-install-chromium")],
  ["desktop", "mac-safari", "添加到程序坞", () => captureScene("desktop-install-safari-dock")],
  ["mobile", "ios", "添加到主屏幕", () => captureScene("mobile-install-ios-home-screen")],
] as const) {
  sceneTest(layout, `${layout} ${offer}: 安装引导`, async () => {
    await prepareScene(layout);
    const screen = await renderStartApp({ offer });
    await expect.element(screen.getByRole("heading", { name: title, exact: true })).toBeVisible();
    const icon = document.querySelector(".pwa-workspace-state-icon svg")!;
    expect(icon.getBoundingClientRect().width).toBe(64);
    expect(icon.querySelector("rect")).toHaveAttribute("rx", "22");
    await capture();
    if (offer === "ios") {
      await screen.getByRole("button", { name: "先在浏览器中使用" }).click();
      await expect.element(screen.getByText("第 2 步，共 2 步")).toBeVisible();
      await captureScene("mobile-pairing-step");
    }
  });
}

sceneTest("desktop", "桌面配对：未配对、输入、连接中和配对码过期", async () => {
  await prepareScene("desktop");
  const screen = await renderStartApp();
  await expect.element(screen.getByRole("heading", { name: "还没有配对的电脑" })).toBeVisible();
  await captureScene("desktop-unpaired");
  await screen.getByRole("button", { name: "开始配对", exact: true }).click();
  await expect.element(screen.getByRole("dialog", { name: "配对电脑" })).toBeVisible();
  await captureScene("desktop-pairing-code");
  // 仅在隔离浏览器内交给假 Relay；与界面的占位示例相同，非有效配对码。
  await screen.getByRole("textbox", { name: "配对码" }).fill("K7MP4Q2D");
  await expect.element(screen.getByText("正在连接电脑…", { exact: true })).toBeVisible();
  await captureScene("desktop-pairing-connecting");
  resolveScenePairing(false);
  await expect.element(screen.getByText(/配对码已过期/)).toBeVisible();
  await captureScene("desktop-pairing-expired");
});

sceneTest("desktop", "配对成功后进入新会话，不启动 Worker", async () => {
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
  await expect.element(main.getByRole("heading", { level: 1, name: chat.startNew, exact: true })).toBeInTheDocument();
  expect(main.element().querySelector(".pwa-chat-new-mark")).toBeVisible();
  await expect.element(main.getByTestId("chat-target-computer")).toHaveTextContent(DEMO_PAIRED_HOST);
  await expect.element(main.getByTestId("chat-target-project")).toBeVisible();
  await expect.element(main.getByTestId("chat-target-worktree")).toHaveTextContent("主工作区");
  expect([main.getByTestId("chat-target-computer").element().textContent, main.getByTestId("chat-target-project").element().textContent].join(" · ")).toBe(DEMO_PAIRING_TARGET);
  await expect.element(main.getByPlaceholder(chat.firstMessage)).not.toHaveAttribute("readonly");
  await expect.element(main.getByRole("button", { name: composer.send, exact: true })).toBeDisabled();
  const sessions = screen.getByRole("region", { name: chat.sessions, exact: true });
  await expect.element(sessions.getByText(chat.noSessions, { exact: true })).toBeVisible();
  expect(pairingLaunchActions()).toEqual([]);
  await captureScene("desktop-pairing-success");
});

for (const mode of ["scan", "camera-denied"] as const) {
  sceneTest("mobile", `移动配对：${mode}`, async () => {
    await prepareScene("mobile");
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(DEMO_CAMERA_UA);
    const camera = vi.spyOn(navigator.mediaDevices, "getUserMedia");
    if (mode === "scan") camera.mockReturnValue(new Promise(() => {}));
    else camera.mockRejectedValue(new DOMException("Demo camera permission denied", "NotAllowedError"));
    const screen = await renderStartApp();
    await screen.getByRole("button", { name: "开始配对", exact: true }).click();
    if (mode === "scan") {
      await expect.element(screen.getByRole("region", { name: "扫描配对二维码" })).toBeVisible();
      await captureScene("mobile-pairing-scan");
      await screen.getByRole("button", { name: "输入配对码" }).click();
      await expect.element(screen.getByRole("textbox", { name: "配对码" })).toBeVisible();
      await captureScene("mobile-pairing-code");
    } else {
      await expect.element(screen.getByText("无法使用摄像头，请改为输入配对码。")).toBeVisible();
      await captureScene("mobile-pairing-camera-denied");
    }
  });
}

for (const [layout, error, title, capture] of [
  ["desktop", new Error("secure_context_required"), "需要安全连接", () => captureScene("desktop-startup-secure-context")],
  ["mobile", new Error("indexeddb_unavailable"), "本地存储不可用", () => captureScene("mobile-startup-storage")],
  ["desktop", { code: "blocked" }, "本地工作区被占用", () => captureScene("desktop-startup-workspace-busy")],
  ["mobile", new Error("startup_timeout"), "打开本地工作区超时", () => captureScene("mobile-startup-timeout")],
] as const) {
  sceneTest(layout, `启动失败：${title}`, async () => {
    await prepareScene(layout);
    const screen = await renderScene(<StartupErrorView error={describeStartupFailure(error)} onRetry={noop} />);
    await expect.element(screen.getByRole("heading", { name: title })).toBeVisible();
    await capture();
  });
}

sceneTest("desktop", "不支持离线应用模式的浏览器提示", async () => {
  await prepareScene("desktop");
  await renderStartApp({ notice: <ServiceWorkerNotice onDismiss={noop} /> });
  await expect.element(page.getByText("离线应用模式不可用")).toBeVisible();
  await captureScene("desktop-offline-mode-unavailable");
});

function UpdateNotice() {
  const toast = useToast();
  useEffect(() => {
    const { updateTitle, refresh } = getMessages().pwaNotice;
    toast?.showUpdate(updateTitle, { label: refresh, onClick: noop }, noop);
  }, [toast]);
  return null;
}

sceneTest("mobile", "检测到新版本的刷新提示", async () => {
  await prepareScene("mobile", { appearance: "dark" });
  const screen = await renderStartApp({ notice: <UpdateNotice /> });
  await expect.element(screen.getByRole("heading", { name: "还没有配对的电脑" })).toBeVisible();
  await expect.element(page.getByText("Pi Air 有新版本")).toBeVisible();
  await captureScene("mobile-update-ready");
});
