import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppUpdateGuard, queryAppMediaController, refreshPwaApp } from "./update-guard";
import {
  APP_WORKER_ACTIVATE, APP_WORKER_ACTIVATION_MS, APP_WORKER_CAPABILITIES, APP_WORKER_PREPARE, APP_WORKER_RESPONSE_MS,
} from "../../release/worker-update-protocol";

function worker(state: ServiceWorkerState) {
  return Object.assign(new EventTarget(), {
    state, scriptURL: "http://127.0.0.1/sw.js",
    postMessage: vi.fn<(message: { type: string; token?: string }, ports: MessagePort[]) => void>(),
  });
}

function harness({ controlled = true }: { controlled?: boolean } = {}) {
  const previous = worker("activated");
  const target = worker("installed");
  const app = Object.assign(new EventTarget(), { controller: controlled ? previous : null });
  const registration = { active: previous, waiting: target as typeof target | null, installing: null, update: vi.fn(async () => registration) };
  const inputTarget = new EventTarget();
  const guard = createAppUpdateGuard(inputTarget);
  const safe = vi.fn(() => true);
  guard.register(safe);
  const container = app as unknown as ServiceWorkerContainer;
  const dependencies = {
    serviceWorker: () => container,
    getRegistration: vi.fn(async () => registration as unknown as ServiceWorkerRegistration),
    checkForUpdate: vi.fn(() => false),
    reload: vi.fn(),
  };
  const transition = (next = target, control = controlled) => {
    registration.active = next;
    registration.waiting = null;
    next.state = "activated";
    if (control) {
      app.controller = next;
      app.dispatchEvent(new Event("controllerchange"));
    }
    next.dispatchEvent(new Event("statechange"));
  };
  const activated = Promise.withResolvers<void>();
  const onActivate = vi.fn(() => transition());
  target.postMessage.mockImplementation(({ type, token }, [port]) => {
    if (type === APP_WORKER_PREPARE) port.postMessage("ticket");
    if (type === APP_WORKER_ACTIVATE && token === "ticket") {
      onActivate();
      port.postMessage(true);
      activated.resolve();
    }
    port.close();
  });
  return {
    app, target, previous, registration, guard, inputTarget, safe, dependencies, activated: activated.promise, onActivate, transition,
    refresh: (withExpectedWorker = false) => refreshPwaApp({ guard,
      expectedWaiting: withExpectedWorker ? target as unknown as ServiceWorker : undefined,
    }, dependencies),
    container,
  };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("PWA update safety", () => {
  it("treats unmounted or throwing status queries as unsafe and serializes handoff", () => {
    const guard = createAppUpdateGuard();
    const changed = vi.fn();
    guard.subscribe(changed);
    expect(guard.begin()).toBeNull();
    guard.register(() => { throw new Error("unknown"); });
    expect(guard.isSafe()).toBe(false);
    const dispose = guard.register(() => true);
    const release = guard.begin();
    expect(guard.isHandingOff()).toBe(true);
    expect(guard.begin()).toBeNull();
    dispose();
    expect(guard.isSafe()).toBe(false);
    release?.();
    expect(guard.isHandingOff()).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("captures conflict input before notifying subscribers and removes the capture on release", () => {
    const target = new EventTarget();
    const subscribeInput = vi.spyOn(target, "addEventListener");
    const guard = createAppUpdateGuard(target);
    guard.register(() => true);
    const inputTypes = ["pointerdown", "click", "keydown", "keyup", "paste", "beforeinput", "input", "submit", "dragover", "drop"];
    const handled = vi.fn();
    const attempts = inputTypes.map(type => new Event(type, { bubbles: true, cancelable: true }));
    guard.subscribe(() => {
      if (guard.isHandingOff()) {
        for (const type of inputTypes) target.addEventListener(type, handled);
        for (const attempt of attempts) expect(target.dispatchEvent(attempt)).toBe(false);
      }
    });
    expect(target.dispatchEvent(new Event("click", { cancelable: true }))).toBe(true);
    const end = guard.begin();
    for (const type of inputTypes) expect(subscribeInput).toHaveBeenCalledWith(type, expect.any(Function), { capture: true, passive: false });
    expect(handled).not.toHaveBeenCalled();
    expect(guard.isSafe()).toBe(true);
    end?.();
    for (const type of inputTypes) expect(target.dispatchEvent(new Event(type, { cancelable: true }))).toBe(true);
    expect(handled).toHaveBeenCalledTimes(inputTypes.length);
  });

  it("discards files returned by a picker already open during handoff and denies drag navigation", () => {
    const target = new EventTarget();
    const guard = createAppUpdateGuard(target);
    guard.register(() => true);
    class FileInput { type = "file"; value = "picked.txt"; }
    vi.stubGlobal("HTMLInputElement", FileInput);
    const file = new FileInput();
    const selection = new Event("change", { bubbles: true });
    Object.defineProperty(selection, "target", { value: file });
    const dragover = Object.assign(new Event("dragover", { cancelable: true }), { dataTransfer: { dropEffect: "copy" } });
    const end = guard.begin();
    const handleSelection = vi.fn();
    target.addEventListener("change", handleSelection);
    target.dispatchEvent(selection);
    expect(handleSelection).not.toHaveBeenCalled();
    expect(file.value).toBe("");
    expect(target.dispatchEvent(dragover)).toBe(false);
    expect(dragover.dataTransfer.dropEffect).toBe("none");
    end?.();
    target.dispatchEvent(new Event("change"));
    expect(handleSelection).toHaveBeenCalledOnce();
  });

  it("refuses busy local work without asking registration, even for an ordinary refresh", async () => {
    const h = harness();
    h.safe.mockReturnValue(false);
    h.registration.waiting = null;
    expect(await h.refresh()).toBe("blocked");
    expect(h.dependencies.getRegistration).not.toHaveBeenCalled();
    expect(h.dependencies.reload).not.toHaveBeenCalled();
  });

  it("rechecks safety after waiting for the worker's single-window proof", async () => {
    const h = harness();
    h.target.postMessage.mockImplementation((_message, [port]) => {
      h.safe.mockReturnValue(false);
      port.postMessage("ticket");
      port.close();
    });
    expect(await h.refresh()).toBe("blocked");
    expect(h.target.postMessage.mock.calls.map(([msg]) => msg.type)).toEqual([APP_WORKER_PREPARE]);
    expect(h.dependencies.reload).not.toHaveBeenCalled();
    expect(h.guard.isHandingOff()).toBe(false);
  });

  it("allows interaction during registration lookup and rechecks before beginning handoff", async () => {
    const h = harness();
    const registration = Promise.withResolvers<ServiceWorkerRegistration>();
    h.dependencies.getRegistration.mockReturnValueOnce(registration.promise);
    const refresh = h.refresh();
    expect(h.guard.isHandingOff()).toBe(false);
    expect(h.inputTarget.dispatchEvent(new Event("paste", { cancelable: true }))).toBe(true);
    h.safe.mockReturnValue(false);
    registration.resolve(h.registration as unknown as ServiceWorkerRegistration);
    expect(await refresh).toBe("blocked");
    expect(h.target.postMessage).not.toHaveBeenCalled();
    expect(h.dependencies.reload).not.toHaveBeenCalled();
  });

  it("does not let another programmatic refresh overtake the activation handshake", async () => {
    const h = harness();
    const prepared = Promise.withResolvers<MessagePort>();
    h.target.postMessage.mockImplementation((_message, [port]) => prepared.resolve(port));
    const refresh = h.refresh();
    const port = await prepared.promise;
    try {
      expect(h.guard.isHandingOff()).toBe(true);
      expect(h.inputTarget.dispatchEvent(new Event("submit", { cancelable: true }))).toBe(false);
      expect(await h.refresh()).toBe("blocked");
      expect(h.dependencies.getRegistration).toHaveBeenCalledOnce();
      expect(h.dependencies.reload).not.toHaveBeenCalled();
    } finally { port.postMessage(false); port.close(); }
    expect(await refresh).toBe("retry");
    expect(h.inputTarget.dispatchEvent(new Event("submit", { cancelable: true }))).toBe(true);
  });

  it("reloads once after a safe manual refresh with no waiting worker", async () => {
    const h = harness();
    h.registration.waiting = null;
    expect(await h.refresh()).toBe("reload_requested");
    expect(h.target.postMessage).not.toHaveBeenCalled();
    expect(h.dependencies.reload).toHaveBeenCalledOnce();
  });

  it.each([true, false])("reloads once after a verified handoff (initially controlled: %s)", async (controlled) => {
    const h = harness({ controlled });
    expect(await h.refresh(true)).toBe("reload_requested");
    h.app.dispatchEvent(new Event("controllerchange"));
    h.target.dispatchEvent(new Event("statechange"));
    expect(h.dependencies.reload).toHaveBeenCalledOnce();
    expect(h.guard.isHandingOff()).toBe(true);
    expect(h.inputTarget.dispatchEvent(new Event("click", { cancelable: true }))).toBe(false);
  });

  it("checks for a new channel shell even without an existing waiting worker", async () => {
    const h = harness();
    h.registration.waiting = null;
    h.dependencies.checkForUpdate.mockReturnValue(true);
    h.registration.update.mockImplementation(async () => { h.registration.waiting = h.target; return h.registration; });
    expect(await h.refresh()).toBe("reload_requested");
    expect(h.registration.update).toHaveBeenCalledOnce();
    expect(h.onActivate).toHaveBeenCalledOnce();
  });

  it.each([false, true])("allows a new explicit click when that exact update is already active (controlled=%s)", async controlled => {
    const h = harness({ controlled });
    h.transition();
    expect(h.dependencies.reload).not.toHaveBeenCalled();
    h.safe.mockReturnValue(false);
    await expect(h.refresh(true)).resolves.toBe("blocked");
    h.safe.mockReturnValue(true);
    await expect(h.refresh(true)).resolves.toBe("reload_requested");
    expect(h.dependencies.reload).toHaveBeenCalledOnce();
    expect(h.target.postMessage).not.toHaveBeenCalled();
  });

  it("never redirects an old toast to another waiting worker or follows activation across the lookup", async () => {
    const newer = harness();
    newer.transition();
    newer.registration.waiting = worker("installed");
    await expect(newer.refresh(true)).resolves.toBe("retry");
    expect(newer.registration.waiting.postMessage).not.toHaveBeenCalled();
    expect(newer.dependencies.reload).not.toHaveBeenCalled();
    const late = harness({ controlled: false });
    late.dependencies.getRegistration.mockImplementationOnce(async () => {
      late.transition();
      return late.registration as unknown as ServiceWorkerRegistration;
    });
    await expect(late.refresh(true)).resolves.toBe("retry");
    expect(late.dependencies.reload).not.toHaveBeenCalled();
  });

  it("fails closed on registration failure or if the update toast no longer names the waiting worker", async () => {
    const noRegistration = harness();
    noRegistration.dependencies.getRegistration.mockRejectedValueOnce(new Error("denied"));
    expect(await noRegistration.refresh()).toBe("retry");
    expect(noRegistration.dependencies.reload).not.toHaveBeenCalled();
    const replaced = harness();
    replaced.registration.waiting = worker("installed");
    expect(await replaced.refresh(true)).toBe("retry");
    expect(replaced.dependencies.reload).not.toHaveBeenCalled();
  });

  it("does not activate if the registration's active worker changes during preparation", async () => {
    const h = harness();
    h.target.postMessage.mockImplementation((_message, [port]) => {
      h.registration.active = worker("activating");
      port.postMessage("ticket");
      port.close();
    });
    expect(await h.refresh()).toBe("retry");
    expect(h.target.postMessage.mock.calls.map(([message]) => message.type)).toEqual([APP_WORKER_PREPARE]);
    expect(h.dependencies.reload).not.toHaveBeenCalled();
  });

  it("does not reload after refusal, or after a different instance with the same script URL takes control", async () => {
    const denied = harness();
    denied.target.postMessage.mockImplementation((_message, [port]) => { port.postMessage(false); port.close(); });
    expect(await denied.refresh()).toBe("retry");
    expect(denied.target.postMessage).toHaveBeenCalledOnce();
    expect(denied.dependencies.reload).not.toHaveBeenCalled();
    const wrong = harness();
    wrong.onActivate.mockImplementation(() => wrong.transition(worker("activated")));
    expect(await wrong.refresh()).toBe("retry");
    expect(wrong.dependencies.reload).not.toHaveBeenCalled();
  });

  it("does not refresh or send activation when an older waiting shell ignores the handshake", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = harness();
    h.target.postMessage.mockImplementation((_message, [port]) => { port.close(); });
    const refresh = h.refresh();
    await vi.advanceTimersByTimeAsync(APP_WORKER_RESPONSE_MS);
    expect(await refresh).toBe("retry");
    expect(h.target.postMessage.mock.calls.map(([msg]) => msg.type)).toEqual([APP_WORKER_PREPARE]);
    expect(h.dependencies.reload).not.toHaveBeenCalled();
  });

  it("rechecks local work before reloading even after a successful handoff", async () => {
    const h = harness();
    h.onActivate.mockImplementation(() => { h.safe.mockReturnValue(false); h.transition(); });
    expect(await h.refresh()).toBe("blocked");
    expect(h.dependencies.reload).not.toHaveBeenCalled();
    expect(h.guard.isHandingOff()).toBe(false);
  });

  it("ends on timeout; late state changes do not reload", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = harness();
    h.onActivate.mockImplementation(() => {});
    const refresh = h.refresh();
    await h.activated;
    // Allow the activation acknowledgement on MessageChannel to settle before moving the deadline.
    await vi.advanceTimersByTimeAsync(APP_WORKER_ACTIVATION_MS);
    expect(await refresh).toBe("retry");
    h.transition();
    expect(h.dependencies.reload).not.toHaveBeenCalled();
    expect(h.guard.isHandingOff()).toBe(false);
  });

  it("requires a versioned media capability from the current controller, not the release marker", async () => {
    const h = harness();
    h.previous.postMessage.mockImplementation((_message, [port]) => { port.postMessage(true); port.close(); });
    expect(await queryAppMediaController(h.container)).toBeNull();
    h.previous.postMessage.mockImplementation(({ type }, [port]) => { port.postMessage({ type, media: 1 }); port.close(); });
    expect(await queryAppMediaController(h.container)).toBe(h.previous);
    expect(h.previous.postMessage.mock.lastCall?.[0].type).toBe(APP_WORKER_CAPABILITIES);
    h.previous.postMessage.mockImplementation(({ type }, [port]) => {
      h.app.controller = h.target;
      port.postMessage({ type, media: 1 });
      port.close();
    });
    expect(await queryAppMediaController(h.container)).toBeNull();
  });
});
