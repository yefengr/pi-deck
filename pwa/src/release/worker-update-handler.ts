import { isAppPath, LEGACY_WINDOW_MESSAGE, RELEASE_SHELL_MESSAGE } from "./resource-paths";
import {
  APP_WORKER_ACTIVATE, APP_WORKER_CAPABILITIES, APP_WORKER_PREPARE, APP_WORKER_RESPONSE_MS, APP_WORKER_TICKET_MS,
} from "./worker-update-protocol";

export function installWorkerUpdateHandler(scope: ServiceWorkerGlobalScope, releaseShell = false) {
  const isApp = (client: Client) => {
    if (client.type !== "window") return false;
    const url = new URL(client.url);
    return url.origin === scope.location.origin && isAppPath(url.pathname);
  };
  const alone = async (id: string) => {
    const windows = (await scope.clients.matchAll({ type: "window", includeUncontrolled: true })).filter(isApp);
    return windows.length === 1 && windows[0].id === id;
  };
  let ticket: { id: string; token: string; expires: number } | undefined;
  let activating = false;

  scope.addEventListener("message", (event) => {
    const type: unknown = event.data?.type;
    // Serwist 在构造时注册裸 SKIP_WAITING；本监听器必须先于它注册。
    if (type === "SKIP_WAITING") {
      event.stopImmediatePropagation();
      return;
    }
    const source = event.source;
    const port = event.ports[0];
    if (!port || event.ports.length !== 1 || !source || !("type" in source) || !isApp(source)) return;
    if (type === APP_WORKER_CAPABILITIES) {
      port.postMessage({ type: APP_WORKER_CAPABILITIES, media: 1 });
      return;
    }
    if (releaseShell && type === RELEASE_SHELL_MESSAGE) {
      port.postMessage(true);
      return;
    }
    if (releaseShell && type === LEGACY_WINDOW_MESSAGE) {
      event.waitUntil(alone(source.id).then(value => port.postMessage(value), () => port.postMessage(false)));
      return;
    }
    if (type !== APP_WORKER_PREPARE && type !== APP_WORKER_ACTIVATE) return;
    event.waitUntil((async () => {
      const waiting = () => scope.serviceWorker?.state === "installed" && scope.registration.waiting === scope.serviceWorker;
      if (activating || !waiting()) return false;
      if (type === APP_WORKER_PREPARE) {
        if (!await alone(source.id) || activating || !waiting()) return false;
        ticket = { id: source.id, token: crypto.randomUUID(), expires: Date.now() + APP_WORKER_TICKET_MS };
        return ticket.token;
      }
      const { token, deadline } = event.data;
      const current = ticket;
      const timely = () => typeof deadline === "number" && Number.isFinite(deadline) &&
        deadline > Date.now() && deadline <= Date.now() + APP_WORKER_RESPONSE_MS;
      if (!current || typeof token !== "string" || token !== current.token || current.id !== source.id ||
          !timely() || current.expires <= Date.now()) return false;
      ticket = undefined; // 绑定发起窗口的一次性握手，失败也须重新查询。
      activating = true;
      try {
        if (!await alone(source.id) || !waiting() || !timely() || current.expires <= Date.now()) return false;
        await scope.skipWaiting();
        return true;
      } finally { activating = false; }
    })().then(result => port.postMessage(result), () => port.postMessage(false)));
  });
}
