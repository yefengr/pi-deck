import { createAppUpdateGuard, queryAppMediaController, refreshPwaApp } from "../src/lib/pwa/update-guard";
import { askWorker } from "../src/release/worker-update-client";
import {
  APP_WORKER_ACTIVATE, APP_WORKER_PREPARE, APP_WORKER_RESPONSE_MS,
} from "../src/release/worker-update-protocol";

const container = navigator.serviceWorker;
const guard = createAppUpdateGuard(window);
const handoffKey = "update-smoke:handoff";
let busy = false;
guard.register(() => !busy);

async function registration() {
  const result = await container.getRegistration("/app");
  if (!result) throw new Error("缺少应用 SW 注册");
  return result;
}

function watch(reg: ServiceWorkerRegistration, target: ServiceWorker) {
  const previous = container.controller;
  let controllerChanges = 0;
  const snapshot = () => ({
    waiting: reg.waiting === target,
    active: reg.active === target,
    state: target.state,
    controller: container.controller === target ? "target" : container.controller ? "other" : "none",
    controllerChanges,
  });
  const save = () => sessionStorage.setItem(handoffKey, JSON.stringify(snapshot()));
  container.addEventListener("controllerchange", () => { controllerChanges++; save(); });
  target.addEventListener("statechange", save);
  save();
  return { target, previous, snapshot };
}

let watched: ReturnType<typeof watch>;
let releasePrepareReply: (() => unknown) | undefined;

function delayNextPrepareReply() {
  const { target } = watched;
  const post = target.postMessage.bind(target);
  // 只在页面端扣住一次真实 SW 回执，不模拟 Worker、票据、生命周期或 controllerchange。
  Object.defineProperty(target, "postMessage", { configurable: true, value(message: { type: string }, transfer: Transferable[]) {
    if (message.type !== APP_WORKER_PREPARE) { post(message, transfer); return; }
    Reflect.deleteProperty(target, "postMessage");
    const relay = new MessageChannel();
    const original = transfer[0] as MessagePort;
    relay.port1.onmessage = ({ data }) => {
      relay.port1.close();
      releasePrepareReply = () => {
        original.postMessage(data);
        original.close();
        return data;
      };
    };
    post(message, [relay.port2]);
  } });
}

Object.assign(window, { updateSmoke: {
  install: () => container.register("/sw.js", { scope: "/app", updateViaCache: "none" }).then(() => undefined),
  async activeState() { return (await registration()).active?.state; },
  async waitingState() { return (await registration()).waiting?.state; },
  async controlledByActive() {
    const reg = await registration();
    return container.controller !== null && container.controller === reg.active;
  },
  async media() {
    const controller = await queryAppMediaController();
    return controller !== null && controller === container.controller;
  },
  async stage() { await (await registration()).update(); },
  async capture() {
    const reg = await registration();
    if (!reg.waiting) throw new Error("缺少 waiting Worker");
    watched = watch(reg, reg.waiting);
    return watched.snapshot();
  },
  snapshot: () => watched.snapshot(),
  lastHandoff: () => JSON.parse(sessionStorage.getItem(handoffKey) ?? "null"),
  setBusy(value: boolean) { busy = value; },
  refresh: (expected?: "waiting" | "stale") => refreshPwaApp({ guard,
    expectedWaiting: expected === "waiting" ? watched.target : expected === "stale" ? watched.previous ?? undefined : undefined,
  }),
  handingOff: guard.isHandingOff,
  bareSkip: () => watched.target.postMessage({ type: "SKIP_WAITING" }),
  prepare: () => askWorker(watched.target, { type: APP_WORKER_PREPARE }),
  activate: (token: string, expired = false) => askWorker(watched.target, {
    type: APP_WORKER_ACTIVATE, token, deadline: Date.now() + (expired ? -1 : APP_WORKER_RESPONSE_MS),
  }),
  delayNextPrepareReply,
  hasPrepareReply: () => !!releasePrepareReply,
  releasePrepareReply: () => {
    const deliver = releasePrepareReply;
    releasePrepareReply = undefined;
    return deliver?.();
  },
} });
