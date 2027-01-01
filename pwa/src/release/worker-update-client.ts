import {
  APP_WORKER_ACTIVATE, APP_WORKER_ACTIVATION_MS, APP_WORKER_CAPABILITIES, APP_WORKER_PREPARE, APP_WORKER_RESPONSE_MS,
} from "./worker-update-protocol";

export async function withinWorkerDeadline<T>(operation: Promise<T>, timeout = APP_WORKER_ACTIVATION_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("worker_timeout")), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

export function askWorker(worker: ServiceWorker, message: { type: string; [key: string]: unknown }): Promise<unknown> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const finish = (value: unknown) => {
      clearTimeout(timer);
      port1.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), APP_WORKER_RESPONSE_MS);
    port1.onmessageerror = () => finish(undefined);
    port1.onmessage = ({ data }) => finish(data);
    try { worker.postMessage(message, [port2]); } catch { port2.close(); finish(undefined); }
  });
}

export async function queryAppMediaController(container = navigator.serviceWorker): Promise<ServiceWorker | null> {
  const worker = container?.controller;
  if (!worker) return null;
  const answer = await askWorker(worker, { type: APP_WORKER_CAPABILITIES });
  if (typeof answer !== "object" || !answer || !("type" in answer) || answer.type !== APP_WORKER_CAPABILITIES ||
      !("media" in answer) || answer.media !== 1 || container.controller !== worker) return null;
  return worker;
}

export type WorkerUpdateResult = "activated" | "blocked" | "retry";

function watchActivation(
  container: ServiceWorkerContainer, registration: ServiceWorkerRegistration, target: ServiceWorker,
  previous: ServiceWorker | null, activate: () => Promise<unknown>,
): Promise<WorkerUpdateResult> {
  return new Promise<WorkerUpdateResult>((resolve) => {
    let accepted = false;
    let targetControl = false;
    const finish = (result: WorkerUpdateResult) => {
      clearTimeout(timer);
      container.removeEventListener("controllerchange", onControl);
      target.removeEventListener("statechange", inspect);
      resolve(result);
    };
    const inspect = () => {
      const controller = container.controller;
      if ((controller !== previous && controller !== target) || target.state === "redundant") return finish("retry");
      if (accepted && target.state === "activated" && registration.active === target &&
          (previous === null || (targetControl && controller === target))) finish("activated");
    };
    const onControl = () => {
      if (container.controller !== target) return finish("retry");
      targetControl = true;
      inspect();
    };
    const timer = setTimeout(() => finish("retry"), APP_WORKER_ACTIVATION_MS);
    container.addEventListener("controllerchange", onControl);
    target.addEventListener("statechange", inspect);
    // 不把监听建立前已自行换代的 Worker 当成本次用户接管。
    if (!isWaitingWorker(container, registration, target, previous)) {
      return finish("retry");
    }
    void activate().then(value => {
      if (value !== true) return finish(value === "blocked" ? "blocked" : "retry");
      accepted = true;
      inspect();
    }, () => finish("retry"));
  });
}

function isWaitingWorker(
  container: ServiceWorkerContainer, registration: ServiceWorkerRegistration, target: ServiceWorker, previous: ServiceWorker | null,
) {
  return registration.waiting === target && target.state === "installed" && container.controller === previous &&
    (!previous || registration.active === previous);
}

export async function activateWaitingWorker(
  container: ServiceWorkerContainer, registration: ServiceWorkerRegistration, target: ServiceWorker,
  previous: ServiceWorker | null, isSafe: () => boolean,
): Promise<WorkerUpdateResult> {
  const stillWaiting = () => isWaitingWorker(container, registration, target, previous);
  if (!isSafe()) return "blocked";
  if (!stillWaiting()) return "retry";
  const token = await askWorker(target, { type: APP_WORKER_PREPARE });
  if (!isSafe()) return "blocked";
  if (typeof token !== "string" || !token || !stillWaiting()) return "retry";
  return watchActivation(container, registration, target, previous, () => isSafe()
    ? askWorker(target, { type: APP_WORKER_ACTIVATE, token, deadline: Date.now() + APP_WORKER_RESPONSE_MS })
    : Promise.resolve("blocked"));
}

export function waitForWorkerInstall(worker: ServiceWorker): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      worker.removeEventListener("statechange", inspect);
      if (ok) resolve();
      else reject(new Error("worker_install_failed"));
    };
    const inspect = () => {
      if (worker.state === "redundant") finish(false);
      else if (worker.state === "installed" || worker.state === "activating" || worker.state === "activated") finish(true);
    };
    const timer = setTimeout(() => finish(false), APP_WORKER_ACTIVATION_MS);
    worker.addEventListener("statechange", inspect);
    inspect();
  });
}
