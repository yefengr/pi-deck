import { afterEach, expect, it, vi } from "vitest";
import { initShell, LEGACY_WINDOW_ERROR } from "./legacy";
import { LEGACY_WINDOW_MESSAGE } from "./resource-paths";
import { APP_WORKER_ACTIVATE, APP_WORKER_PREPARE } from "./worker-update-protocol";

function harness(alone: boolean) {
  const previous = Object.assign(new EventTarget(), { state: "activated", postMessage: vi.fn() });
  const postMessage = vi.fn<(message: { type: string }, ports: MessagePort[]) => void>();
  const next = Object.assign(new EventTarget(), { state: "installed", postMessage });
  const registration = { active: previous, waiting: next as typeof next | null, installing: null };
  const container = Object.assign(new EventTarget(), { controller: previous, register: vi.fn(async () => registration) });
  vi.stubGlobal("navigator", { serviceWorker: container });
  postMessage.mockImplementation(({ type }, [port]) => {
    if (type === APP_WORKER_PREPARE) port.postMessage(alone ? "ticket" : false);
    else if (type === APP_WORKER_ACTIVATE) {
      registration.waiting = null;
      registration.active = next;
      next.state = "activated";
      container.controller = next;
      container.dispatchEvent(new Event("controllerchange"));
      next.dispatchEvent(new Event("statechange"));
      port.postMessage(true);
    } else if (type === LEGACY_WINDOW_MESSAGE) port.postMessage(true);
    port.close();
  });
  return { previous, postMessage, shell: initShell() };
}

afterEach(() => vi.unstubAllGlobals());

it("checks the waiting shell's window proof before activation and verifies the active shell afterwards", async () => {
  const h = harness(true);
  await expect(h.shell.verifyLegacyWindow()).resolves.toBe(true);
  expect(h.previous.postMessage).not.toHaveBeenCalled();
  expect(h.postMessage.mock.calls.map(([message]) => message.type)).toEqual([
    APP_WORKER_PREPARE, APP_WORKER_ACTIVATE, LEGACY_WINDOW_MESSAGE,
  ]);
});

it("refuses to take over when another app window is open", async () => {
  const h = harness(false);
  await expect(h.shell.verifyLegacyWindow()).rejects.toThrow(LEGACY_WINDOW_ERROR);
  expect(h.previous.postMessage).not.toHaveBeenCalled();
  expect(h.postMessage.mock.calls.map(([message]) => message.type)).toEqual([APP_WORKER_PREPARE]);
});
