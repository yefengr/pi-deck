import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initShell } from "./legacy";
import { LEGACY_WINDOW_MESSAGE, RELEASE_SHELL_MESSAGE } from "./resource-paths";
import {
  APP_WORKER_ACTIVATE, APP_WORKER_CAPABILITIES, APP_WORKER_PREPARE, APP_WORKER_RESPONSE_MS,
} from "./worker-update-protocol";

const origin = "http://127.0.0.1:4173";
const page = { id: "page", type: "window", url: `${origin}/app/settings` };
const other = { ...page, id: "other", url: `${origin}/app` };
type Message = { type: string; token?: unknown; deadline?: number };

async function harness(shell: "ordinary" | "channel") {
  const scope = new EventTarget();
  const matchAll = vi.fn().mockResolvedValue([page]);
  const dispatch = (data: Message, ports: Pick<MessagePort, "postMessage">[], source = page) => {
    let task: Promise<unknown> | undefined;
    scope.dispatchEvent(Object.assign(new Event("message"), {
      data, source, ports, waitUntil: (operation: Promise<unknown>) => { task = operation; },
    }));
    return task;
  };
  const target = Object.assign(new EventTarget(), {
    state: "installed",
    postMessage: vi.fn((message: Message, ports: MessagePort[]) => { void dispatch(message, ports); }),
  });
  const registration = { waiting: target as typeof target | null, active: null as typeof target | null, scope: `${origin}/app` };
  const skipWaiting = vi.fn(async () => {
    registration.waiting = null;
    registration.active = target;
    target.state = "activated";
    target.dispatchEvent(new Event("statechange"));
  });
  vi.stubGlobal("self", Object.assign(scope, {
    location: new URL("/sw.js", origin), serviceWorker: target, registration, skipWaiting, clients: { matchAll },
  }));
  if (shell === "ordinary") await import("../app/sw");
  else await import("./shell-worker");
  const send = async (data: Message, source = page) => {
    const postMessage = vi.fn();
    await dispatch(data, [{ postMessage }], source);
    return postMessage.mock.lastCall?.[0];
  };
  return { dispatch, matchAll, registration, send, skipWaiting, target };
}

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe.each(["ordinary", "channel"] as const)("%s SW update entrypoint", shell => {
  it("advertises the media protocol and rejects bare activation, including Serwist's built-in listener", async () => {
    const h = await harness(shell);
    expect(await h.send({ type: APP_WORKER_CAPABILITIES })).toEqual({ type: APP_WORKER_CAPABILITIES, media: 1 });
    expect(await h.send({ type: RELEASE_SHELL_MESSAGE })).toBe(shell === "channel" ? true : undefined);
    await h.dispatch({ type: "SKIP_WAITING" }, []);
    expect(h.skipWaiting).not.toHaveBeenCalled();
  });

  it("revalidates the sole app window and the exact waiting instance before activation", async () => {
    const h = await harness(shell);
    const prepare = () => h.send({ type: APP_WORKER_PREPARE });
    const activate = (token: unknown, source = page) => h.send({
      type: APP_WORKER_ACTIVATE, token, deadline: Date.now() + APP_WORKER_RESPONSE_MS,
    }, source);
    h.matchAll.mockResolvedValueOnce([page, other]);
    expect(await prepare()).toBe(false);
    const token = await prepare();
    expect(typeof token).toBe("string");
    expect(await activate(token, other)).toBe(false);
    h.matchAll.mockResolvedValueOnce([page, other]);
    expect(await activate(token)).toBe(false);
    expect(await activate(token)).toBe(false);
    const stale = await prepare();
    h.matchAll.mockImplementationOnce(async () => { h.registration.waiting = null; return [page]; });
    expect(await activate(stale)).toBe(false);
    expect(h.skipWaiting).not.toHaveBeenCalled();
    h.registration.waiting = h.target;
    expect(await activate(await prepare())).toBe(true);
    expect(h.matchAll).toHaveBeenCalledWith({ type: "window", includeUncontrolled: true });
    expect(h.skipWaiting).toHaveBeenCalledOnce();
  });
});

it("verifies legacy migration against the real channel worker without awaiting controllerchange on an uncontrolled page", async () => {
  const h = await harness("channel");
  const container = Object.assign(new EventTarget(), { controller: null, register: vi.fn(async () => h.registration) });
  vi.stubGlobal("navigator", { serviceWorker: container });
  await expect(initShell().verifyLegacyWindow()).resolves.toBe(true);
  expect(container.controller).toBeNull();
  expect(h.registration.active).toBe(h.target);
  expect(h.target.postMessage.mock.calls.map(([message]) => message.type)).toEqual([
    APP_WORKER_PREPARE, APP_WORKER_ACTIVATE, LEGACY_WINDOW_MESSAGE,
  ]);
  expect(h.skipWaiting).toHaveBeenCalledOnce();
});
