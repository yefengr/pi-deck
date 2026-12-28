import { expect, test, vi } from "vitest";
import { PROTOCOL_VERSION } from "@pi-air/protocol/outer";
import type { OwnerRoute } from "@pi-air/protocol/outer";
import { generateOwnerKeyPair } from "./crypto";
import * as crypto from "./crypto";
import { encodeBase64 } from "./encoding";
import { RELAY_CONNECTION_TIMEOUT_MS, ROUTE_ACK_TIMEOUT_MS, RelayClient, type WebSocketLike } from "./relay-client";

const deviceId = encodeBase64(new Uint8Array(32).fill(1), "standard");
const endpointId = "11111111-1111-4111-8111-111111111111";
const runtimeInstanceId = "22222222-2222-4222-8222-222222222222";

class FakeWebSocket implements WebSocketLike {
  readonly readyState = 1;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  throwOnSend = false;
  throwOnClose = false;
  private resolveAuthSent!: () => void;
  readonly authSent = new Promise<void>((resolve) => { this.resolveAuthSent = resolve; });

  send(data: string): void {
    if (this.throwOnSend) throw new Error("send failed");
    this.sent.push(data);
    if (JSON.parse(data).type === "auth") this.resolveAuthSent();
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.throwOnClose) throw new Error("close failed");
  }

  open(): void {
    this.onopen?.(new Event("open"));
  }

  message(data: string): void {
    this.onmessage?.(new MessageEvent("message", { data }));
  }

  error(): void {
    this.onerror?.(new Event("error"));
  }
}

async function createClient(socket: FakeWebSocket): Promise<RelayClient> {
  const identity = await generateOwnerKeyPair();
  return new RelayClient({
    relayUrl: "https://relay.example.test",
    identity,
    webSocketFactory: () => socket,
  });
}

function challenge(): string {
  return JSON.stringify({ type: "challenge", nonce: encodeBase64(new Uint8Array(32)) });
}

function relayInfo(version = "1.2.3", relayBuild = 0): string {
  return JSON.stringify({ type: "relay_info", version, relay_build: relayBuild });
}

async function confirmAuthentication(socket: FakeWebSocket, version?: string): Promise<void> {
  await socket.authSent;
  socket.message(relayInfo(version));
}

function ownerRoute(overrides: Partial<OwnerRoute> = {}): OwnerRoute {
  return {
    type: "route",
    purpose: "session",
    device_id: deviceId,
    target: { kind: "session", endpoint_id: endpointId, runtime_instance_id: runtimeInstanceId },
    route_id: "route-1",
    traffic_class: "normal",
    ct: "opaque",
    ...overrides,
  };
}

function downRoute(client: RelayClient, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...ownerRoute(), target_owner_id: client.ownerId, delivery_id: "delivery-1", ...overrides };
}

async function connectClient(client: RelayClient, socket: FakeWebSocket): Promise<void> {
  const connected = client.connect();
  socket.open();
  socket.message(challenge());
  await confirmAuthentication(socket);
  await connected;
}

function sentFrames(socket: FakeWebSocket): Array<Record<string, unknown>> {
  return socket.sent.map((frame) => JSON.parse(frame) as Record<string, unknown>);
}

test("hello is a strict Outer 4 Owner frame and authentication stays pending until relay_info", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  vi.useFakeTimers();
  try {
    let settled = false;
    const connection = client.connect();
    const rejected = connection.catch((error: unknown) => error);
    void connection.then(() => { settled = true; }, () => { settled = true; });
    vi.advanceTimersByTime(6_000);
    socket.open();
    expect(sentFrames(socket)[0]).toEqual({
      type: "hello",
      protocol_version: PROTOCOL_VERSION,
      role: "owner",
      pubkey: client.ownerId,
    });
    socket.message(challenge());
    await socket.authSent;
    await Promise.resolve();
    expect(client.state).toBe("authenticating");
    expect(settled).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    expect(client.sendControl({ type: "subscribe_devices", device_ids: [] })).toBe(false);
    expect(client.sendRoute(ownerRoute())).toBe(false);
    vi.advanceTimersByTime(3_999);
    expect(client.state).toBe("authenticating");
    vi.advanceTimersByTime(1);
    expect(await rejected).toEqual(expect.objectContaining({ message: "Relay connection timed out" }));
    expect(client.state).toBe("closed");
    expect(vi.getTimerCount()).toBe(0);
  } finally { client.close(); vi.useRealTimers(); }
});

test.each(["connecting", "authenticating", "confirmation"])("times out a stalled %s connection and permits a fresh socket", async (state) => {
  const identity = await generateOwnerKeyPair();
  const sockets: FakeWebSocket[] = [];
  const client = new RelayClient({ relayUrl: "https://relay.example.test", identity, webSocketFactory: () => {
    const socket = new FakeWebSocket();
    sockets.push(socket);
    return socket;
  } });
  vi.useFakeTimers();
  try {
    const first = client.connect();
    const rejected = first.catch((error: unknown) => error);
    if (state !== "connecting") {
      vi.advanceTimersByTime(6_000);
      sockets[0]!.open();
      if (state === "confirmation") {
        sockets[0]!.message(challenge());
        await sockets[0]!.authSent;
      }
    }
    vi.advanceTimersByTime(state !== "connecting" ? 3_999 : 9_999);
    expect(client.state).toBe(state === "confirmation" ? "authenticating" : state);
    vi.advanceTimersByTime(1);
    expect(client.state).toBe("closed");
    expect(await rejected).toEqual(expect.objectContaining({ message: "Relay connection timed out" }));
    expect(RELAY_CONNECTION_TIMEOUT_MS).toBe(10_000);
    expect(sockets[0]!.closeCalls).toHaveLength(1);
    const second = client.connect();
    expect(sockets).toHaveLength(2);
    sockets[0]!.open();
    sockets[0]!.error();
    sockets[0]!.onclose?.(new Event("close") as CloseEvent);
    sockets[1]!.open();
    sockets[1]!.message(challenge());
    sockets[0]!.message(relayInfo("stale"));
    expect(vi.getTimerCount()).toBe(1);
    await confirmAuthentication(sockets[1]!);
    await second;
    vi.advanceTimersByTime(20_000);
    expect(client.state).toBe("open");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    client.close();
    vi.useRealTimers();
  }
});

test("clears the pending deadline on close and merges concurrent connection requests", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  vi.useFakeTimers();
  try {
    const first = client.connect();
    const second = client.connect();
    const rejected = Promise.all([expect(first).rejects.toThrow(/closed by client/), expect(second).rejects.toThrow(/closed by client/)]);
    expect(vi.getTimerCount()).toBe(1);
    client.close();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    expect(socket.closeCalls).toHaveLength(1);
  } finally { client.close(); vi.useRealTimers(); }
});

test("cleans up when the WebSocket factory throws synchronously", async () => {
  const identity = await generateOwnerKeyPair();
  const client = new RelayClient({
    relayUrl: "https://relay.example.test",
    identity,
    webSocketFactory: () => { throw new Error("factory failed"); },
  });

  await expect(client.connect()).rejects.toThrow(/factory failed/);
  expect(client.state).toBe("closed");
  expect(client.sendControl({ type: "subscribe_devices", device_ids: [] })).toBe(false);
});

test("closes with an application code and a UTF-8 byte-limited reason on invalid challenge", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  const connection = client.connect();
  socket.open();
  socket.message(JSON.stringify({ type: "unexpected" }));
  await expect(connection).rejects.toThrow(/Expected Relay challenge/);
  expect(client.state).toBe("closed");
  expect(socket.closeCalls[0]?.code).toBe(4002);
  expect((socket.closeCalls[0]?.reason ? new TextEncoder().encode(socket.closeCalls[0].reason).length : 0) <= 123).toBe(true);
});

test("cleans up when hello send fails", async () => {
  const socket = new FakeWebSocket();
  socket.throwOnSend = true;
  const client = await createClient(socket);
  const connection = client.connect();
  socket.open();
  await expect(connection).rejects.toThrow(/send failed/);
  expect(client.state).toBe("closed");
  expect(socket.closeCalls[0]?.code).toBe(4002);
  expect(client.sendControl({ type: "subscribe_devices", device_ids: [] })).toBe(false);
});

test("cleans up when an unauthenticated socket errors", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  const connection = client.connect();
  socket.error();
  await expect(connection).rejects.toThrow(/Relay WebSocket error/);
  expect(client.state).toBe("closed");
  expect(socket.closeCalls[0]?.code).toBe(4002);
});

test("does not mark authentication complete when auth send fails", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  const connection = client.connect();
  socket.open();
  socket.throwOnSend = true;
  socket.message(challenge());
  await expect(connection).rejects.toThrow(/send failed/);
  expect(client.state).toBe("closed");
  expect(socket.closeCalls[0]?.code).toBe(4002);
});

test("truncates a multibyte close reason without splitting UTF-8", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  client.connect().catch(() => {});
  client.close(1002, "界".repeat(100));
  const reason = socket.closeCalls[0]?.reason ?? "";
  expect(new TextEncoder().encode(reason).length <= 123).toBe(true);
  expect(() => new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(reason))).not.toThrow();
  expect(socket.closeCalls[0]?.code).not.toBe(1002);
});

test("ignores delayed callbacks from an old socket after a new connection starts", async () => {
  const first = new FakeWebSocket();
  const second = new FakeWebSocket();
  const identity = await generateOwnerKeyPair();
  const sockets = [first, second];
  const client = new RelayClient({
    relayUrl: "https://relay.example.test",
    identity,
    webSocketFactory: () => sockets.shift() ?? second,
  });
  const firstConnection = client.connect();
  first.open();
  first.message(challenge());
  await confirmAuthentication(first);
  await firstConnection;

  client.close();
  const secondConnection = client.connect();
  second.open();
  first.error();
  first.onclose?.(new Event("close") as CloseEvent);
  second.message(challenge());
  await confirmAuthentication(second);
  await secondConnection;

  expect(client.state).toBe("open");
  expect(client.sendControl({ type: "subscribe_devices", device_ids: [deviceId] })).toBe(true);
  expect(first.sent.filter((frame) => frame.includes("subscribe_devices"))).toHaveLength(0);
});

test("forwards only Relay versions from the current authenticated socket", async () => {
  const first = new FakeWebSocket();
  const second = new FakeWebSocket();
  const sockets = [first, second];
  const identity = await generateOwnerKeyPair();
  const client = new RelayClient({ relayUrl: "https://relay.example.test", identity, webSocketFactory: () => sockets.shift() ?? second });
  const versions: string[] = [];
  client.on("control", (frame) => { if (frame.type === "relay_info") versions.push(frame.version); });
  const connected = client.connect();
  first.open();
  first.message(challenge());
  await confirmAuthentication(first);
  await connected;
  first.message(relayInfo("1.2.4"));
  await Promise.resolve();

  client.close();
  const reconnected = client.connect();
  second.open();
  second.message(challenge());
  await confirmAuthentication(second, "2.3.4");
  await reconnected;
  first.message(relayInfo("old-socket"));
  await Promise.resolve();
  expect(versions).toEqual(["1.2.3", "1.2.4", "2.3.4"]);
  client.close();
});

test.each(["1.2.3", "development build"])("confirms registration with version %s and forwards the first info exactly once", async (version) => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  const authenticated = vi.fn();
  const control = vi.fn();
  const routed = vi.fn();
  client.on("authenticated", authenticated);
  client.on("control", control);
  client.on("route", routed);
  vi.useFakeTimers();
  try {
    const first = client.connect();
    const second = client.connect();
    socket.open();
    socket.message(challenge());
    await socket.authSent;
    expect(authenticated).not.toHaveBeenCalled();
    await confirmAuthentication(socket, version);
    await Promise.all([first, second]);
    expect(client.state).toBe("open");
    expect(authenticated).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledExactlyOnceWith({ type: "relay_info", version, relay_build: 0 });
    expect(vi.getTimerCount()).toBe(0);
    expect(client.sendControl({ type: "subscribe_devices", device_ids: [deviceId] })).toBe(true);
    const route = downRoute(client);
    socket.message(JSON.stringify(route));
    socket.message(relayInfo(version));
    await Promise.resolve();
    await Promise.resolve();
    expect(routed).toHaveBeenCalledExactlyOnceWith(route);
    expect(control).toHaveBeenCalledTimes(2);
    expect(authenticated).toHaveBeenCalledTimes(1);
    expect(sentFrames(socket).filter((frame) => frame.type === "route_credit")).toEqual([
      { type: "route_credit", delivery_id: "delivery-1" },
    ]);
  } finally { client.close(); vi.useRealTimers(); }
});

test.each([
  "not json",
  relayInfo(""),
  relayInfo("v".repeat(257)),
  relayInfo("1.2.3", -1),
  JSON.stringify({ type: "relay_info", version: 123, relay_build: 0 }),
  JSON.stringify({ type: "relay_info", version: "valid" }),
  JSON.stringify({ type: "relay_info", version: "valid", relay_build: 0, extra: true }),
  JSON.stringify({ type: "subscribe_devices", device_ids: [] }),
  JSON.stringify({ type: "route_credit", delivery_id: "delivery-1" }),
  challenge(),
])("fails closed on an invalid registration confirmation (%#)", async (message) => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  const authenticated = vi.fn();
  const control = vi.fn();
  client.on("authenticated", authenticated);
  client.on("control", control);
  vi.useFakeTimers();
  try {
    const connection = client.connect();
    const rejected = expect(connection).rejects.toThrow(/Expected Relay registration confirmation/);
    socket.open();
    socket.message(challenge());
    await socket.authSent;
    socket.message(message);
    await rejected;
    socket.message(relayInfo());
    await Promise.resolve();
    expect(client.state).toBe("closed");
    expect(vi.getTimerCount()).toBe(0);
    expect(authenticated).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    expect(socket.sent.filter((frame) => JSON.parse(frame).type === "auth")).toHaveLength(1);
  } finally { client.close(); vi.useRealTimers(); }
});

test.each([0, 12, 13])("managed Relay only opens for its advertised build (received %i)", async (receivedBuild) => {
  vi.stubGlobal("location", { origin: "https://air.example.test" });
  const socket = new FakeWebSocket();
  const factory = vi.fn(() => socket);
  const identity = await generateOwnerKeyPair();
  const client = new RelayClient({ relayUrl: "wss://air.example.test/relay/12/", expectedRelayBuild: 12, identity, webSocketFactory: factory });
  const authenticated = vi.fn();
  client.on("authenticated", authenticated);
  try {
    const connection = client.connect();
    const result = receivedBuild === 12 ? connection : expect(connection).rejects.toThrow("Unexpected Relay build");
    expect(factory).toHaveBeenCalledExactlyOnceWith("wss://air.example.test/relay/12/");
    socket.open(); socket.message(challenge()); await socket.authSent;
    socket.message(relayInfo("irrelevant-version", receivedBuild));
    await result;
    expect(client.state).toBe(receivedBuild === 12 ? "open" : "closed");
    expect(authenticated).toHaveBeenCalledTimes(receivedBuild === 12 ? 1 : 0);
    expect(client.subscribeDevices([deviceId])).toBe(receivedBuild === 12);
    if (receivedBuild === 12) {
      socket.message(relayInfo("still-irrelevant", 13));
      await Promise.resolve();
      expect(client.state).toBe("closed");
    }
  } finally { client.close(); vi.unstubAllGlobals(); }
});

test("invalid managed and empty Relay URLs do not open sockets", async () => {
  vi.stubGlobal("location", { origin: "https://air.example.test" });
  try {
    const identity = await generateOwnerKeyPair();
    const factory = vi.fn(() => new FakeWebSocket());
    for (const options of [{ relayUrl: "" }, { relayUrl: "wss://other.example.test/relay/12/", expectedRelayBuild: 12 }]) {
      const client = new RelayClient({ ...options, identity, webSocketFactory: factory });
      await expect(client.connect()).rejects.toThrow();
      expect(client.state).toBe("closed");
    }
    expect(factory).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

test("rejects relay_info before any challenge", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  const connection = client.connect();
  socket.open();
  socket.message(relayInfo());
  await expect(connection).rejects.toThrow(/Expected Relay challenge/);
  expect(client.state).toBe("closed");
  expect(socket.sent).toHaveLength(1);
});

test.each(["client close", "socket close", "socket error"])("cleans up %s while awaiting registration confirmation", async (action) => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  const authenticated = vi.fn();
  client.on("authenticated", authenticated);
  vi.useFakeTimers();
  try {
    const connection = client.connect();
    const rejected = expect(connection).rejects.toThrow(/closed|WebSocket error/);
    socket.open();
    socket.message(challenge());
    await socket.authSent;
    if (action === "client close") client.close();
    else if (action === "socket close") socket.onclose?.(new Event("close") as CloseEvent);
    else socket.error();
    await rejected;
    socket.message(relayInfo());
    await Promise.resolve();
    expect(client.state).toBe("closed");
    expect(authenticated).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(client.sendControl({ type: "subscribe_devices", device_ids: [] })).toBe(false);
  } finally { client.close(); vi.useRealTimers(); }
});

test.each(["duplicate challenge", "early relay_info"])("rejects %s during signing and ignores the late signature after reconnect", async (message) => {
  const first = new FakeWebSocket();
  const second = new FakeWebSocket();
  const sockets = [first, second];
  const identity = await generateOwnerKeyPair();
  const client = new RelayClient({ relayUrl: "https://relay.example.test", identity, webSocketFactory: () => sockets.shift() ?? second });
  let finishSigning!: (signature: string) => void;
  let startedSigning!: () => void;
  const signing = new Promise<string>((resolve) => { finishSigning = resolve; });
  const started = new Promise<void>((resolve) => { startedSigning = resolve; });
  const sign = vi.spyOn(crypto, "signChallenge").mockImplementationOnce(() => { startedSigning(); return signing; });
  vi.useFakeTimers();
  try {
    const connection = client.connect();
    const rejected = expect(connection).rejects.toThrow(/Unexpected Relay authentication message/);
    first.open();
    first.message(challenge());
    await started;
    first.message(message === "duplicate challenge" ? challenge() : relayInfo());
    await rejected;
    expect(sign).toHaveBeenCalledTimes(1);
    const reconnected = client.connect();
    second.open();
    finishSigning("late signature");
    first.message(relayInfo("old socket"));
    await Promise.resolve();
    await Promise.resolve();
    expect(first.sent).toHaveLength(1);
    expect(second.sent).toHaveLength(1);
    expect(client.state).toBe("authenticating");
    expect(vi.getTimerCount()).toBe(1);
    second.message(challenge());
    await confirmAuthentication(second);
    await reconnected;
    expect(client.state).toBe("open");
    expect(vi.getTimerCount()).toBe(0);
  } finally { client.close(); vi.useRealTimers(); sign.mockRestore(); }
});

test("emits downlink routes and returns credit exactly once, even without listeners or with a throwing listener", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  const routed = vi.fn();
  const errors: Error[] = [];
  client.on("route", routed);
  client.on("error", (error) => errors.push(error));
  try {
    await connectClient(client, socket);
    const route = downRoute(client);
    socket.message(JSON.stringify(route));
    await Promise.resolve();
    await Promise.resolve();
    expect(routed).toHaveBeenCalledExactlyOnceWith(route);
    expect(sentFrames(socket).filter((frame) => frame.type === "route_credit")).toEqual([
      { type: "route_credit", delivery_id: "delivery-1" },
    ]);
    expect(client.pendingRouteCount).toBe(0);

    client.on("route", () => { throw new Error("listener failed"); });
    socket.message(JSON.stringify(downRoute(client, { delivery_id: "delivery-2" })));
    await Promise.resolve();
    await Promise.resolve();
    expect(errors.map((error) => error.message)).toContain("listener failed");
    expect(sentFrames(socket).filter((frame) => frame.type === "route_credit").map((frame) => frame.delivery_id)).toEqual([
      "delivery-1",
      "delivery-2",
    ]);

    const noListenerSocket = new FakeWebSocket();
    const noListenerClient = await createClient(noListenerSocket);
    try {
      await connectClient(noListenerClient, noListenerSocket);
      noListenerSocket.message(JSON.stringify(downRoute(noListenerClient, { delivery_id: "delivery-3" })));
      await Promise.resolve();
      await Promise.resolve();
      expect(sentFrames(noListenerSocket).filter((frame) => frame.type === "route_credit")).toEqual([
        { type: "route_credit", delivery_id: "delivery-3" },
      ]);
    } finally { noListenerClient.close(); }
  } finally { client.close(); }
});

test.each([[2, 2], [1, 3]])("blocks business routes and endpoint updates for Control %i / Session %i mismatch while still returning credit", async (control, session) => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  const routed = vi.fn();
  const discovery = vi.fn();
  client.on("route", routed);
  client.on("control", discovery);
  const oldRuntime = "33333333-3333-4333-8333-333333333333";
  const currentRuntime = "44444444-4444-4444-8444-444444444444";
  const online = { type: "device_state", device_id: deviceId, online: true, control_version: 1, session_version: 2, host_build: 0, endpoints: [] };
  const update = { type: "endpoint_upserted", device_id: deviceId, control_runtime_id: currentRuntime,
    endpoint: { endpoint_id: endpointId, runtime_instance_id: runtimeInstanceId, metadata: { name: "ignored" } } };
  const deliver = (frame: Record<string, unknown>) => socket.message(JSON.stringify(frame));
  try {
    await connectClient(client, socket);
    expect(client.subscribeDevices([deviceId])).toBe(true);
    deliver({ ...online, control_runtime_id: oldRuntime });
    await Promise.resolve();
    expect(client.sendRoute(ownerRoute())).toBe(true);
    deliver({ ...online, control_runtime_id: currentRuntime, control_version: control, session_version: session });
    deliver({ ...online, control_runtime_id: oldRuntime });
    deliver(update);
    deliver(downRoute(client));
    await Promise.resolve();
    expect(client.sendRoute(ownerRoute())).toBe(false);
    expect(sentFrames(socket).filter(({ type }) => type === "route")).toHaveLength(1);
    expect(discovery).not.toHaveBeenCalledWith(update);
    expect(routed).not.toHaveBeenCalled();
    expect(sentFrames(socket).filter(({ type }) => type === "route_credit")).toEqual([{ type: "route_credit", delivery_id: "delivery-1" }]);
    deliver({ ...online, control_runtime_id: currentRuntime });
    const route = downRoute(client, { delivery_id: "delivery-2" });
    deliver(route);
    await Promise.resolve();
    expect(client.sendRoute(ownerRoute())).toBe(true);
    expect(routed).toHaveBeenCalledExactlyOnceWith(route);
  } finally { client.close(); }
});

test("returns credit for a route addressed to another Owner", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  try {
    await connectClient(client, socket);
    const foreignOwner = encodeBase64(new Uint8Array(32).fill(9), "standard");
    socket.message(JSON.stringify(downRoute(client, { target_owner_id: foreignOwner })));
    await Promise.resolve();
    await Promise.resolve();
    expect(sentFrames(socket).filter((frame) => frame.type === "route_credit")).toEqual([
      { type: "route_credit", delivery_id: "delivery-1" },
    ]);
  } finally { client.close(); }
});

test("tracks route admission acks without treating accepted as business completion or resending", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  const acked = vi.fn();
  const control = vi.fn();
  client.on("routeAck", acked);
  client.on("control", control);
  vi.useFakeTimers();
  try {
    await connectClient(client, socket);
    const route = ownerRoute({ route_id: "route-ack-1" });
    expect(client.sendRoute(route)).toBe(true);
    expect(client.pendingRouteCount).toBe(1);
    const ack = { type: "route_ack", route_id: "route-ack-1", outcome: "accepted" };
    socket.message(JSON.stringify(ack));
    await Promise.resolve();
    await Promise.resolve();
    expect(client.pendingRouteCount).toBe(0);
    expect(acked).toHaveBeenCalledExactlyOnceWith(ack);
    expect(control).toHaveBeenCalledWith(ack);
    socket.message(JSON.stringify({ type: "route_ack", route_id: "route-ack-1", outcome: "busy" }));
    await Promise.resolve();
    await Promise.resolve();
    expect(sentFrames(socket).filter((frame) => frame.type === "route")).toHaveLength(1);
    expect(acked).toHaveBeenCalledTimes(2);
  } finally { client.close(); vi.useRealTimers(); }
});

test("expires and clears pending route acks on timeout and disconnect without retransmission", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  vi.useFakeTimers();
  try {
    await connectClient(client, socket);
    expect(client.sendRoute(ownerRoute({ route_id: "route-timeout" }))).toBe(true);
    expect(client.pendingRouteCount).toBe(1);
    expect(ROUTE_ACK_TIMEOUT_MS).toBe(15_000);
    vi.advanceTimersByTime(ROUTE_ACK_TIMEOUT_MS);
    expect(client.pendingRouteCount).toBe(0);
    expect(sentFrames(socket).filter((frame) => frame.type === "route")).toHaveLength(1);
    socket.message(JSON.stringify({ type: "route_ack", route_id: "route-timeout", outcome: "stale" }));
    expect(client.pendingRouteCount).toBe(0);

    expect(client.sendRoute(ownerRoute({ route_id: "route-close-1" }))).toBe(true);
    expect(client.sendRoute(ownerRoute({ route_id: "route-close-2" }))).toBe(true);
    expect(client.pendingRouteCount).toBe(2);
    client.close();
    expect(client.pendingRouteCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { client.close(); vi.useRealTimers(); }
});

test("bounds pending route acknowledgements", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  vi.useFakeTimers();
  try {
    await connectClient(client, socket);
    for (let index = 0; index < 300; index += 1) {
      expect(client.sendRoute(ownerRoute({ route_id: `route-bounded-${index}` }))).toBe(true);
    }
    expect(client.pendingRouteCount).toBe(256);
  } finally { client.close(); vi.useRealTimers(); }
});

test("rejects route frames carrying relay-only fields", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  try {
    await connectClient(client, socket);
    const leaked = { ...ownerRoute(), target_owner_id: client.ownerId } as unknown as OwnerRoute;
    expect(client.sendRoute(leaked)).toBe(false);
    expect(sentFrames(socket).filter((frame) => frame.type === "route")).toHaveLength(0);
  } finally { client.close(); }
});

test("fails closed on a wrong-direction frame after authentication", async () => {
  const socket = new FakeWebSocket();
  const client = await createClient(socket);
  const errors: Error[] = [];
  client.on("error", (error) => errors.push(error));
  try {
    await connectClient(client, socket);
    socket.message(JSON.stringify({ type: "subscribe_devices", device_ids: [] }));
    await Promise.resolve();
    await Promise.resolve();
    expect(client.state).toBe("closed");
    expect(errors.length).toBeGreaterThan(0);
    expect(socket.closeCalls[0]?.code).toBe(4002);
  } finally { client.close(); }
});
