import { AIR_PUSH_SCRIPT } from "../../release/resource-paths";
import { readInstallGuideEnvironment, detectInstallGuide } from "./install-guide";
import { PUSH_MESSAGE_VERSION, pushScope, pushScript, pushSignal, scopeId } from "./push-message";

const WORKER_TIMEOUT_MS = 8_000;
const PROBE_TIMEOUT_MS = 1_500;
export const PUSH_CHANGE_CHANNEL = "pi-air-push-state";
const PUSH_LOCK = "pi-air-push-bindings";

export function pushSupported(): boolean {
  try {
    return typeof window !== "undefined" && window.isSecureContext && !!navigator.serviceWorker
      && typeof navigator.locks?.request === "function" && typeof indexedDB !== "undefined"
      && typeof PushManager !== "undefined" && typeof Notification?.requestPermission === "function"
      && detectInstallGuide(readInstallGuideEnvironment()) !== "ios";
  } catch { return false; }
}

export async function withPushLock<T>(task: () => Promise<T>): Promise<T> {
  return await navigator.locks.request(PUSH_LOCK, task);
}

export function bounded<T>(task: Promise<T>, ms = WORKER_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([task, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("push_timeout"), { code: "timeout" })), ms);
  })]).finally(() => clearTimeout(timer));
}

export function ownedPushRegistration(reg: ServiceWorkerRegistration): string | null {
  const origin = window.location.origin;
  const id = scopeId(reg.scope, origin);
  if (!id) return null;
  const workers = [reg.active, reg.installing, reg.waiting].filter(worker => worker !== null);
  return workers.length && workers.every(worker => worker.scriptURL === pushScript(origin)) ? id : null;
}

export async function ownedPushRegistrations(): Promise<Map<string, ServiceWorkerRegistration>> {
  if (typeof navigator === "undefined" || !navigator.serviceWorker) return new Map();
  const all = await bounded(navigator.serviceWorker.getRegistrations());
  return new Map(all.flatMap(reg => {
    const id = ownedPushRegistration(reg);
    return id ? [[id, reg]] : [];
  }));
}

async function activated(reg: ServiceWorkerRegistration, id: string): Promise<ServiceWorker> {
  const worker = reg.active ?? reg.installing ?? reg.waiting;
  if (!worker || ownedPushRegistration(reg) !== id) throw new Error("push_worker_mismatch");
  if (worker.state === "activated") return worker;
  let check = () => {};
  try {
    await bounded(new Promise<void>((resolve, reject) => {
      check = () => {
        if (reg.active?.state === "activated") resolve();
        else if (worker.state === "redundant") reject(new Error("push_worker_inactive"));
      };
      worker.addEventListener("statechange", check);
      check();
    }));
  } finally { worker.removeEventListener("statechange", check); }
  if (!reg.active || ownedPushRegistration(reg) !== id) throw new Error("push_worker_mismatch");
  return reg.active;
}

async function probe(worker: ServiceWorker, id: string): Promise<void> {
  const { port1, port2 } = new MessageChannel();
  try {
    const answer = new Promise<unknown>(resolve => { port1.onmessage = event => resolve(event.data); });
    worker.postMessage({ kind: "air-push:probe", v: PUSH_MESSAGE_VERSION, scopeId: id }, [port2]);
    const value = await bounded(answer, PROBE_TIMEOUT_MS);
    if (!pushSignal(value, "air-push:ready") || value.scopeId !== id) throw new Error("push_worker_mismatch");
  } finally { port1.close(); port2.close(); }
}

export async function preparePushRegistration(id: string, known?: ServiceWorkerRegistration): Promise<ServiceWorkerRegistration> {
  const reg = known ?? await bounded(navigator.serviceWorker.register(`/${AIR_PUSH_SCRIPT}`, {
    scope: pushScope(id), updateViaCache: "none",
  }));
  const worker = await activated(reg, id);
  try { await probe(worker, id); } catch (error) {
    // 原位请求更新；绝不能因版本不匹配或暂时离线而退订。
    void bounded(reg.update()).catch(() => {});
    throw error;
  }
  return reg;
}

export async function currentPushSource(source: MessageEventSource | null, id: string): Promise<boolean> {
  if (!source || !("scriptURL" in source) || source.scriptURL !== pushScript(window.location.origin)) return false;
  const reg = await bounded(navigator.serviceWorker.getRegistration(pushScope(id)), PROBE_TIMEOUT_MS);
  return !!reg && ownedPushRegistration(reg) === id && reg.active === source;
}

export async function unsubscribePush(reg: ServiceWorkerRegistration, remove = false): Promise<void> {
  if (!ownedPushRegistration(reg)) return;
  const sub = await bounded(reg.pushManager.getSubscription());
  if (sub) {
    if (!await bounded(sub.unsubscribe()) && await bounded(reg.pushManager.getSubscription())) throw new Error("push_unsubscribe_failed");
  }
  if (remove) await bounded(reg.unregister());
}
