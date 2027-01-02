import { useEffect } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { CONTROL_VERSION, decodePairRequest, encodePairOk, encodePairReply, type PairReply } from "@pi-air/protocol/control";
import type { OuterFrame, OwnerRoute, RouteToOwner } from "@pi-air/protocol/outer";
import type { RelayClient } from "@/lib/pi-air/relay-client";
import { renderPwa } from "@/test/browser/render";
import { pairDevice, useDevicePairing, type DevicePairingController } from "./use-device-pairing";

const deviceId = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const ownerId = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";
const controlId = "123e4567-e89b-42d3-a456-426614174001";
const attemptId = "123e4567-e89b-42d3-a456-426614174002";
const code = "K7MP4Q2D";
const relayUrl = "ws://127.0.0.1:3000";
function fakeRelay() {
  const listeners = new Map<string, Set<(frame: unknown) => void>>();
  const controls: OuterFrame<"ownerToRelay">[] = [];
  const routes: OwnerRoute[] = [];
  const relay = {
    state: "open", ownerId,
    on(event: string, callback: (frame: unknown) => void) {
      const set = listeners.get(event) ?? new Set(); set.add(callback); listeners.set(event, set);
      return () => set.delete(callback);
    },
    sendControl(frame: OuterFrame<"ownerToRelay">) { controls.push(frame); return true; },
    sendRoute(frame: OwnerRoute) { routes.push(frame); return true; },
  };
  const emit = (event: string, frame: unknown) => { for (const callback of listeners.get(event) ?? []) callback(frame); };
  const target = (controlVersion: number = CONTROL_VERSION, sessionVersion = 3) => {
    const request = controls[0];
    if (request.type !== "resolve_pairing_code") throw new Error("missing resolve");
    emit("control", { type: "pairing_target", in_reply_to: request.request_id, device_id: deviceId, control_runtime_id: controlId,
      pair_attempt_id: attemptId, control_version: controlVersion, session_version: sessionVersion });
  };
  const ok = (overrides: Partial<RouteToOwner> = {}) => {
    const route = routes[0]; const request = decodePairRequest(route.ct);
    emit("route", { ...route, target_owner_id: ownerId, delivery_id: "delivery", ct: encodePairOk({ type: "pair_ok", control_version: CONTROL_VERSION, in_reply_to: request.request_id, device_id: deviceId, hostname: "测试电脑" }), ...overrides });
  };
  const storageError = (routeFields: Partial<RouteToOwner> = {}, replyFields: Partial<Pick<PairReply, "in_reply_to" | "device_id">> = {}) => {
    const route = routes[0]; const request = decodePairRequest(route.ct);
    const ct = encodePairReply({ type: "pair_error", control_version: CONTROL_VERSION, code: "notification_storage",
      in_reply_to: request.request_id, device_id: deviceId, ...replyFields });
    emit("route", { ...route, target_owner_id: ownerId, delivery_id: "delivery", ct, ...routeFields });
  };
  return { client: relay as unknown as RelayClient, relay, controls, routes, emit, target, ok, storageError, listeners };
}
afterEach(() => vi.useRealTimers());

test("zero Worker pairing uses control v2 and returns only a device with hostname", async () => {
  const f = fakeRelay(); const promise = pairDevice(f.client, code, relayUrl, new AbortController().signal);
  f.target(); f.ok();
  const result = await promise;
  expect(result.device.hostname).toBe("测试电脑");
  expect(result).not.toHaveProperty("endpointId");
  expect(f.routes).toHaveLength(1);
  expect(f.routes[0]).toMatchObject({ purpose: "pairing", target: { kind: "control", control_runtime_id: controlId }, pair_attempt_id: attemptId });
  expect(decodePairRequest(f.routes[0].ct)).toMatchObject({ control_version: CONTROL_VERSION, code });
  expect([...f.listeners.values()].every((set) => set.size === 0)).toBe(true);
});

test.each([[2, 3], [CONTROL_VERSION, 2], [CONTROL_VERSION, 4]])("rejects a pairing target with Control %i and Session %i before sending or replaying pair_request", async (control, session) => {
  vi.useFakeTimers();
  const f = fakeRelay(); const promise = pairDevice(f.client, code, relayUrl, new AbortController().signal);
  const rejected = expect(promise).rejects.toThrow("protocol_mismatch");
  f.target(control, session); await rejected;
  await vi.advanceTimersByTimeAsync(15_000);
  expect(f.controls).toHaveLength(1);
  expect(f.routes).toHaveLength(0);
  expect([...f.listeners.values()].every((set) => set.size === 0)).toBe(true);
});

test("same-connection replay keeps code, request and pairing reservation stable", async () => {
  vi.useFakeTimers();
  const f = fakeRelay(); const promise = pairDevice(f.client, code, relayUrl, new AbortController().signal);
  f.target(); await vi.advanceTimersByTimeAsync(5_000);
  expect(f.routes).toHaveLength(2);
  expect(f.routes[0].route_id).not.toBe(f.routes[1].route_id);
  expect(f.routes[0].ct).toBe(f.routes[1].ct);
  expect(f.routes[0].pair_attempt_id).toBe(f.routes[1].pair_attempt_id);
  f.ok(); await promise;
});

test("disconnect invalidates reservation without reconnect or automatic new pairing", async () => {
  vi.useFakeTimers();
  const f = fakeRelay(); const promise = pairDevice(f.client, code, relayUrl, new AbortController().signal);
  const rejected = expect(promise).rejects.toThrow("stale_target");
  f.target(); f.relay.state = "closed"; f.emit("state", "closed"); await rejected;
  f.relay.state = "open"; await vi.advanceTimersByTimeAsync(30_000);
  expect(f.controls).toHaveLength(1); expect(f.routes).toHaveLength(1);
});

test("missing or expired code asks for a new code; late unrelated replies never settle", async () => {
  const f = fakeRelay(); const promise = pairDevice(f.client, code, relayUrl, new AbortController().signal);
  const rejected = expect(promise).rejects.toThrow("expired_code");
  f.emit("control", { type: "pairing_target", in_reply_to: "other", found: false });
  const request = f.controls[0]; if (request.type !== "resolve_pairing_code") throw new Error("missing resolve");
  f.emit("control", { type: "pairing_target", in_reply_to: request.request_id, found: false }); await rejected;
});

test("wrong Owner, device, runtime, reservation, purpose and request replies are ignored", async () => {
  const f = fakeRelay(); const promise = pairDevice(f.client, code, relayUrl, new AbortController().signal); f.target();
  for (const mismatch of [
    { target_owner_id: deviceId }, { device_id: ownerId }, { target: { kind: "control" as const, control_runtime_id: attemptId } },
    { pair_attempt_id: controlId }, { purpose: "control" as const }, { ct: "bad" },
    { ct: encodePairOk({ type: "pair_ok", control_version: CONTROL_VERSION, in_reply_to: "other", device_id: deviceId }) },
  ]) f.ok(mismatch);
  const settled = vi.fn(); void promise.then(settled); await Promise.resolve(); expect(settled).not.toHaveBeenCalled();
  f.ok(); await promise;
});

test("pair_error requires the same reservation and request, then stops pairing and replay immediately", async () => {
  vi.useFakeTimers();
  const f = fakeRelay(); const promise = pairDevice(f.client, code, relayUrl, new AbortController().signal);
  const rejected = expect(promise).rejects.toThrow("notification_storage");
  const settled = vi.fn(); void promise.then(settled, settled);
  f.target();
  f.storageError({ target_owner_id: deviceId });
  f.storageError({ purpose: "control" });
  f.storageError({ device_id: ownerId });
  f.storageError({ target: { kind: "control", control_runtime_id: attemptId } });
  f.storageError({ pair_attempt_id: controlId });
  f.storageError({}, { in_reply_to: "other" });
  f.storageError({}, { device_id: ownerId });
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  f.storageError(); await rejected;
  expect([...f.listeners.values()].every((set) => set.size === 0)).toBe(true);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(f.routes).toHaveLength(1);
});

test("timeout and cancellation release all listeners", async () => {
  vi.useFakeTimers();
  const f = fakeRelay(); const promise = pairDevice(f.client, code, relayUrl, new AbortController().signal);
  const rejected = expect(promise).rejects.toThrow("timed_out");
  await vi.advanceTimersByTimeAsync(15_000); await rejected;
  expect([...f.listeners.values()].every((set) => set.size === 0)).toBe(true);
  const controller = new AbortController(); const next = pairDevice(f.client, code, relayUrl, controller.signal);
  const cancelled = expect(next).rejects.toThrow("failed"); controller.abort(); await cancelled;
});

function Harness({ relay, expose, paired, onError }: {
  relay: RelayClient;
  expose: (value: DevicePairingController) => void;
  paired: () => Promise<void>;
  onError?: Parameters<typeof useDevicePairing>[0]["onError"];
}) {
  const controller = useDevicePairing({ getOwnerRelay: () => relay, relayUrl, onPaired: paired, onError });
  useEffect(() => { expose(controller); }, [controller, expose]);
  return <output>{controller.state}</output>;
}
test("hook normalizes codes, prevents duplicate submissions and cancels on unmount", async () => {
  const f = fakeRelay(); const paired = vi.fn(async () => undefined); let controller: DevicePairingController | undefined;
  const view = await renderPwa(<Harness relay={f.client} expose={(value) => { controller = value; }} paired={paired} />);
  await vi.waitFor(() => expect(controller).toBeDefined());
  await controller!.pairFromCode("invalid"); expect(f.controls).toHaveLength(0);
  const promise = controller!.pairFromCode("k7mp-4q2d");
  await controller!.pairFromCode(code); expect(f.controls).toHaveLength(1);
  f.target(); await view.unmount(); f.ok(); await promise; expect(paired).not.toHaveBeenCalled();
});

test("hook reports a matching notification storage error without saving a pairing", async () => {
  const f = fakeRelay(); const paired = vi.fn(async () => undefined); const onError = vi.fn();
  let controller: DevicePairingController | undefined;
  const view = await renderPwa(<Harness relay={f.client} expose={(value) => { controller = value; }} paired={paired} onError={onError} />);
  try {
    await vi.waitFor(() => expect(controller).toBeDefined());
    const promise = controller!.pairFromCode(code);
    f.target(); f.storageError(); await promise;
    await vi.waitFor(() => expect(controller).toMatchObject({ state: "scanning", error: "notification_storage" }));
    expect(onError).toHaveBeenCalledExactlyOnceWith("notification_storage");
    expect(paired).not.toHaveBeenCalled();
  } finally { await view.unmount(); }
});
