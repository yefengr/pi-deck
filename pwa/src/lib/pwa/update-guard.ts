import { createContext, useContext } from "react";
import { activateWaitingWorker, waitForWorkerInstall, withinWorkerDeadline } from "../../release/worker-update-client";
import type { AppUpdateSafety } from "../../release/worker-update-protocol";

export { queryAppMediaController } from "../../release/worker-update-client";

export type AppUpdateGuard = AppUpdateSafety & {
  register: (query: () => boolean) => () => void;
  subscribe: (listener: () => void) => () => void;
};

const HANDOFF_INPUTS = [
  "pointerdown", "mousedown", "touchstart", "click", "auxclick", "dblclick", "contextmenu",
  "keydown", "keypress", "keyup", "beforeinput", "input", "change", "submit", "paste", "cut",
  "dragstart", "dragenter", "dragover", "drop",
] as const;

function blockHandoffInput(event: Event) {
  event.preventDefault();
  event.stopImmediatePropagation();
  if (event.type === "dragover") {
    const data = (event as DragEvent).dataTransfer;
    if (data) data.dropEffect = "none";
  }
  // 已经打开的原生选择器可能在交接中返回。丢弃该次选择，失败释放后仍可重选同一个文件。
  if (event.type === "change" && typeof HTMLInputElement !== "undefined" &&
      event.target instanceof HTMLInputElement && event.target.type === "file") event.target.value = "";
}

export function createAppUpdateGuard(inputTarget?: EventTarget, requireReopen = () => {}): AppUpdateGuard {
  let query: (() => boolean) | undefined;
  let handingOff = false;
  const listeners = new Set<() => void>();
  const isSafe = () => {
    try { return query?.() === true; } catch { return false; }
  };
  const emit = () => { for (const listener of listeners) listener(); };
  return {
    register: (check) => {
      query = check;
      return () => { if (query === check) query = undefined; };
    },
    isSafe,
    begin: () => {
      if (handingOff || !isSafe()) return null;
      handingOff = true;
      // 在 React 或其他订阅者更新之前同步生效；窗口捕获同时覆盖根内控件和 Portal。
      const block = (event: Event) => blockHandoffInput(event);
      for (const type of HANDOFF_INPUTS) inputTarget?.addEventListener(type, block, { capture: true, passive: false });
      emit();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        for (const type of HANDOFF_INPUTS) inputTarget?.removeEventListener(type, block, { capture: true });
        handingOff = false;
        emit();
      };
    },
    isHandingOff: () => handingOff,
    requireReopen,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

const noGuard = { ...createAppUpdateGuard(), register: () => () => {} };
export const AppUpdateGuardContext = createContext<AppUpdateGuard>(noGuard);
export const useAppUpdateGuard = () => useContext(AppUpdateGuardContext);

export type AppRefreshResult = "reload_requested" | "blocked" | "retry";

export interface AppRefreshOptions {
  guard: AppUpdateSafety;
  expectedWaiting?: ServiceWorker;
}

type RefreshDependencies = {
  serviceWorker: () => ServiceWorkerContainer | undefined;
  getRegistration: (container: ServiceWorkerContainer) => Promise<ServiceWorkerRegistration | undefined>;
  checkForUpdate: () => boolean;
  reload: () => void;
};

const browserDependencies: RefreshDependencies = {
  serviceWorker: () => navigator.serviceWorker,
  getRegistration: async (container) => {
    const registration = await container.getRegistration("/app");
    if (registration && registration.scope !== new URL("/app", window.location.origin).href) throw new Error("unexpected_worker_scope");
    return registration;
  },
  // 渠道页不挂独立注册组件，设置页的显式刷新也可以查找新的壳。
  checkForUpdate: () => Boolean(window.__PI_AIR_RELEASE__),
  reload: () => window.location.reload(),
};

export async function refreshPwaApp(
  { guard, expectedWaiting }: AppRefreshOptions,
  dependencies: RefreshDependencies = browserDependencies,
): Promise<AppRefreshResult> {
  if (guard.isHandingOff() || !guard.isSafe()) return "blocked";
  let end: (() => void) | null = null;
  let reloading = false;
  try {
    const container = dependencies.serviceWorker();
    const previous = container?.controller ?? null;
    // 最后一个受控窗口关闭后，浏览器可能已自行激活 Toast 对应的 Worker。
    // 只接受点击前已激活的同一实例；查询期间的换代仍由用户重新确认。
    const alreadyActive = expectedWaiting?.state === "activated";
    const registration = container && await withinWorkerDeadline(dependencies.getRegistration(container));
    const matchesTarget = () => !expectedWaiting || (alreadyActive
      ? registration?.active === expectedWaiting && expectedWaiting.state === "activated" && !registration.waiting && !registration.installing
      : registration?.waiting === expectedWaiting);
    if ((container && container.controller !== previous) || (previous && registration?.active !== previous) || !matchesTarget()) return "retry";
    if (registration && !registration.waiting && !alreadyActive && dependencies.checkForUpdate()) {
      await withinWorkerDeadline(registration.update());
    }
    if (registration?.installing && !registration.waiting) await waitForWorkerInstall(registration.installing);
    if (!guard.isSafe()) return "blocked";
    if ((container && container.controller !== previous) || (previous && registration?.active !== previous) ||
        registration?.installing || !matchesTarget()) return "retry";
    const target = registration?.waiting;
    if (!target && registration?.active && registration.active.state !== "activated") return "retry";
    // 查注册、下载和安装期间允许继续使用应用；实际交接之前才关闭新操作入口。
    end = guard.begin();
    if (!end) return "blocked";
    if (target && registration && container) {
      const result = await activateWaitingWorker(container, registration, target, previous, guard.isSafe);
      if (result !== "activated") return result;
      const controller = container.controller;
      if (registration.active !== target || target.state !== "activated" ||
          (previous ? controller !== target : !!controller && controller !== target)) return "retry";
    }
    if (!guard.isSafe()) return "blocked";
    dependencies.reload();
    reloading = true;
    return "reload_requested";
  } catch {
    return "retry";
  } finally { if (!reloading) end?.(); }
}
