import { LEGACY_WINDOW_MESSAGE, RELEASE_SHELL_MESSAGE } from "./resource-paths";

const WORKER_RESPONSE_MS = 750;
const WORKER_ACTIVATION_MS = 5000;

export const LEGACY_WINDOW_ERROR = "请关闭其他 Pi Air 页面，再重试切换。";
export const LEGACY_CONFIRMATION = "浏览器未启用离线服务，无法自动核对旧窗口。请先关闭其他 Pi Air 页面，再确认切换。";

function ask(worker: ServiceWorker, type: string): Promise<boolean> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const finish = (ok: boolean) => {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(ok);
    };
    const timeout = window.setTimeout(() => finish(false), WORKER_RESPONSE_MS);
    channel.port1.onmessage = ({ data }) => finish(data === true);
    try {
      worker.postMessage({ type }, [channel.port2]);
    } catch {
      channel.port2.close();
      finish(false);
    }
  });
}

function within<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(fallback), WORKER_ACTIVATION_MS);
    void promise.then(resolve, () => resolve(fallback)).finally(() => window.clearTimeout(timer));
  });
}

function waitForControl(container: ServiceWorkerContainer, previous: ServiceWorker | null, activate?: () => void) {
  return new Promise<ServiceWorker | null>((resolve) => {
    const onChange = () => finish(container.controller);
    const finish = (result: ServiceWorker | null) => {
      window.clearTimeout(timer);
      container.removeEventListener("controllerchange", onChange);
      resolve(result);
    };
    const timer = window.setTimeout(() => finish(null), WORKER_ACTIVATION_MS);
    container.addEventListener("controllerchange", onChange);
    if (container.controller && container.controller !== previous) onChange();
    else {
      try { activate?.(); } catch { finish(null); }
    }
  });
}

type RegistrationResult = ServiceWorkerRegistration | "disabled" | "unknown";

export function initShell() {
  const container = navigator.serviceWorker;
  const registration: Promise<RegistrationResult> = container
    ? Promise.resolve().then(() => container.register("/sw.js", { scope: "/app" })).catch((error: unknown) =>
      error instanceof DOMException && ["NotAllowedError", "NotSupportedError", "SecurityError"].includes(error.name)
        ? "disabled" : "unknown")
    : Promise.resolve("disabled");

  async function controller(allowHandoff: boolean): Promise<ServiceWorker | null> {
    if (!container) return null;
    const previous = container.controller;
    if (previous && await ask(previous, RELEASE_SHELL_MESSAGE) && container.controller === previous) return previous;
    const result = await within(registration, "unknown");
    if (typeof result === "string") return null;
    const current = container.controller;
    if (current && current !== previous && await ask(current, RELEASE_SHELL_MESSAGE) && container.controller === current) return current;
    const waiting = result.waiting;
    const activate = allowHandoff && waiting ? () => waiting.postMessage({ type: "SKIP_WAITING" }) : undefined;
    if (!activate && (waiting || (previous && result.active === previous))) return null;
    const next = await waitForControl(container, current, activate);
    return next && await ask(next, RELEASE_SHELL_MESSAGE) && container.controller === next ? next : null;
  }

  return {
    offlineReady: async () => Boolean(await controller(false)),
    verifyLegacyWindow: async () => {
      const active = await controller(true);
      if (active && await ask(active, LEGACY_WINDOW_MESSAGE) && container.controller === active) return true;
      // 有旧控制器或不能确认新 SW 的状态，一律不把它当成浏览器禁用了 SW。
      if (!container?.controller && await within(registration, "unknown") === "disabled") {
        return window.confirm(LEGACY_CONFIRMATION);
      }
      throw new Error(LEGACY_WINDOW_ERROR);
    },
  };
}
