import { act as reactAct, useCallback, useLayoutEffect, useState } from "react";
import { render } from "vitest-browser-react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ConnectionViewState } from "@/components/pwa/workspace-view";
import type { ControlFrame, OwnerKeyPair, RelayClientState } from "@/lib/pi-air/types";
import type { ConnectionIssueKind } from "./connection-hint";
import type { PwaDeviceRecord } from "./db";
import { reconnectDelayMs } from "./reconnect-state";
import { useEndpointRegistry, type EndpointRegistry } from "./use-endpoint-registry";
import { RELAY_PROBE_TIMEOUT_MS, useRelayConnection } from "./use-relay-connection";

const fake = vi.hoisted(() => {
  type Events = { state: RelayClientState; control: ControlFrame; route: undefined };
  const clients: FakeRelay[] = [];
  const order: string[] = [];
  const disconnects: boolean[] = [];
  class FakeRelay {
    state: RelayClientState = "idle";
    private listeners = new Map<string, Set<(value: never) => void>>();
    private handshake?: { resolve: () => void; reject: (reason: Error) => void };
    subscriptions: string[][] = [];
    connects = 0;
    constructor(readonly options: { relayUrl: string; expectedRelayBuild?: number }) { clients.push(this); }
    on<K extends keyof Events>(event: K, listener: (value: Events[K]) => void) {
      const listeners = this.listeners.get(event) ?? new Set();
      this.listeners.set(event, listeners);
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
    emit<K extends keyof Events>(event: K, value: Events[K]) {
      this.listeners.get(event)?.forEach((listener) => listener(value as never));
    }
    connect() {
      this.connects += 1;
      this.state = "connecting";
      return new Promise<void>((resolve, reject) => { this.handshake = { resolve, reject }; });
    }
    open() {
      this.state = "open";
      const handshake = this.handshake;
      this.handshake = undefined;
      handshake?.resolve();
    }
    close() {
      if (this.state === "closed") return;
      this.state = "closed";
      const handshake = this.handshake;
      this.handshake = undefined;
      this.emit("state", "closed");
      handshake?.reject(new Error("Test connection closed"));
    }
    subscribeDevices(ids: string[]) {
      order.push("subscribe");
      this.subscriptions.push(ids);
      return true;
    }
  }
  return { FakeRelay, clients, order, disconnects };
});
vi.mock("@/lib/pi-air/relay-client", () => ({ RelayClient: fake.FakeRelay }));

const relayUrl = "ws://127.0.0.1:3000";
const identity: OwnerKeyPair = { privateKey: new Uint8Array(32), publicKey: new Uint8Array(32) };
const a: PwaDeviceRecord = { id: "a", deviceId: "a", pairedAt: "2026-12-01", relayUrl };
const b: PwaDeviceRecord = { ...a, id: "b", deviceId: "b" };
const onlineB: ControlFrame = { type: "device_state", device_id: b.deviceId, online: true, control_runtime_id: "123e4567-e89b-42d3-a456-426614174003",
  control_version: 1, session_version: 2, host_build: 0, endpoints: [] };
const offlineA: ControlFrame = { type: "device_state", device_id: a.deviceId, online: false };
const offlineB: ControlFrame = { ...offlineA, device_id: b.deviceId };
const noop = () => undefined;

type HarnessState = { connection: ReturnType<typeof useRelayConnection>; registry: EndpointRegistry };
type Route = { url: string; build?: number };
function Harness({ devices, route, expose }: { devices: readonly PwaDeviceRecord[]; route?: Route; expose: (state: HarnessState) => void }) {
  const registry = useEndpointRegistry({ devices, activeDevice: null, onError: noop });
  const { beginRecovery } = registry;
  const [, setConnection] = useState<ConnectionViewState>("connecting");
  const [, setConnectionFeedback] = useState<ConnectionIssueKind | null>(null);
  const onRecovery = useCallback(() => { fake.order.push("recovery"); beginRecovery(); }, [beginRecovery]);
  const onSessionDisconnect = useCallback((retainSnapshot: boolean) => { fake.disconnects.push(retainSnapshot); }, []);
  const connection = useRelayConnection({
    identity, ready: true, relayUrl: route?.url ?? relayUrl, expectedRelayBuild: route?.build, devices, pendingDeviceIds: registry.pendingDeviceIds, onRecovery,
    onControl: registry.applyControl, onAllEndpointsOffline: registry.markAllOffline, onSessionDisconnect,
    onRetryFinished: noop, setConnection, setConnectionFeedback,
  });
  useLayoutEffect(() => { expose({ connection, registry }); }, [connection, expose, registry]);
  return null;
}

async function act(change: () => Promise<void>) {
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  try { await reactAct(change); }
  finally { env.IS_REACT_ACT_ENVIRONMENT = previous; }
}
let visibility: DocumentVisibilityState;
async function show(state: DocumentVisibilityState) {
  await act(async () => { visibility = state; document.dispatchEvent(new Event("visibilitychange")); });
}
async function setup() {
  let current: HarnessState;
  const expose = (state: HarnessState) => { current = state; };
  const devices = [a, b];
  const view = await render(<Harness devices={devices} expose={expose} />);
  const transport = fake.clients[0];
  return { view, transport, state: () => current, update: (next: readonly PwaDeviceRecord[]) => view.rerender(<Harness devices={next} expose={expose} />),
    useRoute: (route: Route) => view.rerender(<Harness devices={devices} route={route} expose={expose} />) };
}

beforeEach(() => {
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  fake.clients.length = 0;
  fake.order.length = 0;
  fake.disconnects.length = 0;
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

test("a changed Relay route discards the old online state; a blank route remains disconnected", async () => {
  const { view, transport, state, useRoute } = await setup();
  try {
    await act(async () => {
      transport.open();
      transport.emit("control", { type: "relay_info", version: "custom-version", relay_build: 0 });
    });
    await act(async () => { transport.emit("control", onlineB); });
    expect(state().connection).toMatchObject({ relayVersion: "custom-version", generation: 1 });
    expect(state().registry.onlineDevices.has(b.deviceId)).toBe(true);
    await useRoute({ url: "" });
    expect(fake.clients).toHaveLength(1);
    expect(state().connection).toMatchObject({ relay: null, relayStatus: "offline", relayVersion: null });
    expect(state().connection.relayRef.current).toBeNull();
    expect(state().registry.onlineDevices.size).toBe(0);
    expect(fake.disconnects).toEqual([false]);

    const route = { url: "ws://127.0.0.1:3000/relay/42/", build: 42 };
    await useRoute(route);
    const current = fake.clients[1];
    expect(current.options).toMatchObject({ relayUrl: route.url, expectedRelayBuild: route.build });
    await act(async () => {
      transport.emit("control", onlineB);
      transport.emit("control", { type: "relay_info", version: "old-version", relay_build: 0 });
    });
    expect(state().registry.onlineDevices.size).toBe(0);
    expect(state().connection.relayVersion).toBeNull();
    await act(async () => { current.open(); current.emit("control", { type: "relay_info", version: "ignored-version", relay_build: 42 }); });
    expect(state().connection).toMatchObject({ relayVersion: "#42", relayStatus: "online", generation: 2 });
    expect(current.subscriptions).toEqual([[a.deviceId, b.deviceId]]);
  } finally { await view.unmount(); }
});

test("foreground events share the current discovery round even after route traffic cancels the probe", async () => {
  const { view, state, transport } = await setup();
  try {
    await act(async () => { transport.open(); });
    expect(transport.subscriptions).toEqual([[a.deviceId, b.deviceId]]);
    await act(async () => { transport.emit("control", offlineA); transport.emit("control", offlineB); });
    expect(state().registry.pendingDeviceIds).toEqual([]);
    await show("hidden");
    await act(async () => {
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      transport.emit("route", undefined);
      window.dispatchEvent(new Event("pageshow"));
      window.dispatchEvent(new Event("online"));
    });
    expect(fake.order).toEqual(["subscribe", "recovery", "subscribe"]);
    expect(state().registry.pendingDeviceIds).toEqual([a.deviceId, b.deviceId]);
    await act(async () => { transport.emit("control", offlineA); window.dispatchEvent(new Event("pageshow")); });
    expect(state().registry.pendingDeviceIds).toEqual([b.deviceId]);
    await act(async () => { window.dispatchEvent(new Event("online")); });
    expect(transport.subscriptions).toHaveLength(2);
    await act(async () => { transport.emit("control", onlineB); });
    expect(state().registry.pendingDeviceIds).toEqual([]);
    expect(state().registry.onlineDevices.has(b.deviceId)).toBe(true);
    expect(state().connection.generation).toBe(1);
    await show("hidden");
    await show("visible");
    expect(transport.subscriptions).toHaveLength(3);
    expect(state().registry.pendingDeviceIds).toEqual([a.deviceId, b.deviceId]);
    expect(state().registry.onlineDevices.has(b.deviceId)).toBe(true);
  } finally { await view.unmount(); }
});

test("manual discovery retry probes a half-open connection, and outage survives zeroed backoff during handshake", async () => {
  const { view, state, transport } = await setup();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect(state().connection.relayStatus).toBe("connecting");
    expect(state().connection.relayUnavailable).toBe(false);
    await act(async () => { transport.open(); });
    await act(async () => { transport.emit("control", offlineA); });
    expect(state().registry.pendingDeviceIds).toEqual([b.deviceId]);
    await act(async () => { state().connection.retryDiscovery(); state().connection.retryDiscovery(); });
    expect(transport.subscriptions).toHaveLength(2);
    expect(state().registry.pendingDeviceIds).toEqual([b.deviceId]);
    expect(fake.order).not.toContain("recovery");
    await act(async () => { await vi.advanceTimersByTimeAsync(RELAY_PROBE_TIMEOUT_MS - 1); });
    expect(transport.connects).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(state().connection).toMatchObject({ relayStatus: "connecting", relayUnavailable: true, retryAttempt: 0, relay: null });
    expect(state().registry.pendingDeviceIds).toEqual([a.deviceId, b.deviceId]);
    expect(state().registry.snapshotDeviceIds).toEqual([]);
    await act(async () => { window.dispatchEvent(new Event("pageshow")); window.dispatchEvent(new Event("online")); });
    expect(transport.connects).toBe(2);
    await act(async () => { transport.open(); });
    expect(state().connection).toMatchObject({ relayStatus: "online", relayUnavailable: false, generation: 2 });
    expect(transport.subscriptions).toHaveLength(3);
    await act(async () => { window.dispatchEvent(new Event("pageshow")); });
    expect(transport.subscriptions).toHaveLength(3);
    await act(async () => { transport.close(); });
    expect(state().connection).toMatchObject({ relayStatus: "retrying", relayUnavailable: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(reconnectDelayMs(1)); });
    expect(state().connection).toMatchObject({ relayStatus: "connecting", relayUnavailable: true });
    await act(async () => { transport.open(); });
    expect(transport.subscriptions).toHaveLength(4);
    await act(async () => { window.dispatchEvent(new Event("pageshow")); });
    expect(transport.subscriptions).toHaveLength(4);
    await act(async () => { window.dispatchEvent(new Event("offline")); });
    expect(state().connection).toMatchObject({ relayStatus: "no_network", relayUnavailable: true });
  } finally { vi.useRealTimers(); await view.unmount(); }
});

test("only pairing identity changes update the existing subscription; same-ID re-pairing requests a fresh snapshot", async () => {
  const { view, state, transport, update } = await setup();
  try {
    await act(async () => { transport.open(); });
    await act(async () => { transport.emit("control", offlineA); transport.emit("control", onlineB); });
    expect(state().registry.pendingDeviceIds).toEqual([]);
    await update([{ ...a, nickname: "updated" }, b]);
    expect(transport.subscriptions).toEqual([[a.deviceId, b.deviceId]]);
    const rePaired = { ...b, pairedAt: "2026-12-21" };
    await update([a, rePaired]);
    expect(transport.subscriptions).toEqual([[a.deviceId, b.deviceId], [a.deviceId, b.deviceId]]);
    expect(state().registry.pendingDeviceIds).toEqual([b.deviceId]);
    expect(state().registry.onlineDevices.has(b.deviceId)).toBe(false);
    await act(async () => { transport.emit("control", onlineB); });
    expect(state().registry.pendingDeviceIds).toEqual([]);
    expect(state().registry.onlineDevices.has(b.deviceId)).toBe(true);
    await update([rePaired]);
    expect(transport.subscriptions.at(-1)).toEqual([b.deviceId]);
    expect(fake.order).not.toContain("recovery");
    expect(state().connection.generation).toBe(1);
  } finally { await view.unmount(); }
});
