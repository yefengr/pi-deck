import { LEGACY_WINDOW_MESSAGE, RELEASE_SHELL_MESSAGE } from "./resource-paths";
import { activateWaitingWorker, askWorker, waitForWorkerInstall, withinWorkerDeadline } from "./worker-update-client";

export const LEGACY_WINDOW_ERROR = "无法安全切换。请关闭其他 Pi Air 页面后重试，或等任务结束后重新打开应用。";
export const LEGACY_CONFIRMATION = "浏览器未启用离线服务，无法自动核对旧窗口。请先关闭其他 Pi Air 页面，再确认切换。";

type RegistrationResult = ServiceWorkerRegistration | "disabled" | "unknown";

export function initShell() {
  const container = navigator.serviceWorker;
  const registration: Promise<RegistrationResult> = container
    ? Promise.resolve().then(() => container.register("/sw.js", { scope: "/app" })).catch((error: unknown) =>
      error instanceof DOMException && ["NotAllowedError", "NotSupportedError", "SecurityError"].includes(error.name)
        ? "disabled" : "unknown")
    : Promise.resolve("disabled");

  return {
    offlineReady: async () => {
      const worker = container?.controller;
      // 旧标记只代表渠道离线入口，不代表 Worker 支持媒体接口。
      return Boolean(worker && await askWorker(worker, { type: RELEASE_SHELL_MESSAGE }) === true && container.controller === worker);
    },
    verifyLegacyWindow: async () => {
      const previous = container?.controller ?? null;
      const result = await withinWorkerDeadline(registration).catch(() => "unknown" as const);
      if (!container?.controller && result === "disabled") return window.confirm(LEGACY_CONFIRMATION);
      if (!container || typeof result === "string" || container.controller !== previous) throw new Error(LEGACY_WINDOW_ERROR);
      if (result.installing && !result.waiting) {
        await waitForWorkerInstall(result.installing).catch(() => { throw new Error(LEGACY_WINDOW_ERROR); });
      }
      const waiting = result.waiting;
      if (waiting) {
        // 这里仍是独立选择器，用户确认过迁移，产品尚未加载。
        if (await activateWaitingWorker(container, result, waiting, previous, () => true) !== "activated") {
          throw new Error(LEGACY_WINDOW_ERROR);
        }
      } else if (result.installing || container.controller !== previous) throw new Error(LEGACY_WINDOW_ERROR);
      const active = result.active;
      // 未受控窗口在首次安装/接管中不必收到 controllerchange，仍可向已激活的渠道壳核窗。
      if (!active || active.state !== "activated" || (waiting && active !== waiting) ||
          (container.controller && container.controller !== active)) throw new Error(LEGACY_WINDOW_ERROR);
      if (await askWorker(active, { type: LEGACY_WINDOW_MESSAGE }) !== true || result.active !== active ||
          (container.controller && container.controller !== active)) throw new Error(LEGACY_WINDOW_ERROR);
      return true;
    },
  };
}
