import { expect, test } from "vitest";
import { canonicalBase64Bytes } from "@pi-deck/protocol/outer";
import type { OwnerRoute, RouteToOwner } from "@pi-deck/protocol/outer";
import { encodeBase64, encodeUtf8 } from "./encoding";
import { PeerChannel } from "./peer-channel";
import { decodeClientFrameV2 } from "./protocol-v2";
import type { RelayClient } from "./relay-client";

const endpoint = {
  deviceId: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
  endpointId: "11111111-1111-4111-8111-111111111111",
  runtimeInstanceId: "22222222-2222-4222-8222-222222222222",
};
const otherRuntimeId = "33333333-3333-4333-8333-333333333333";
const ownerId = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";

class RelayMock {
  readonly ownerId = ownerId;
  readonly sentRoutes: OwnerRoute[] = [];
  private listeners = new Set<(route: RouteToOwner) => void>();

  on(_event: "route", listener: (route: RouteToOwner) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  sendRoute(route: OwnerRoute): boolean { this.sentRoutes.push(route); return true; }
  emit(route: RouteToOwner): void { for (const listener of this.listeners) listener(route); }
}

function route(frame: unknown, overrides: Partial<RouteToOwner> = {}): RouteToOwner {
  return {
    type: "route",
    purpose: "session",
    device_id: endpoint.deviceId,
    target: { kind: "session", endpoint_id: endpoint.endpointId, runtime_instance_id: endpoint.runtimeInstanceId },
    route_id: "route-1",
    traffic_class: "normal",
    ct: encodeBase64(encodeUtf8(JSON.stringify(frame)), "standard"),
    target_owner_id: ownerId,
    delivery_id: "delivery-1",
    ...overrides,
  };
}

test("encodes large client frames without overflowing the call stack", () => {
  const relay = new RelayMock();
  const malformed: string[] = [];
  const channel = new PeerChannel({
    relay: relay as unknown as RelayClient,
    endpoint,
    channelId: "channel-1",
    onMalformed: (reason) => malformed.push(reason),
  });
  const imageData = "A".repeat(256 * 1024);

  expect(channel.send({
    protocol_version: 2,
    type: "user_message",
    id: "message-1",
    channel_id: "channel-1",
    session_id: "session-1",
    leaf_id: "generation-1",
    client_request_id: "request-1",
    text: "describe this image",
    images: [{ data: imageData, mime: "image/png" }],
  })).toBe(true);

  expect(malformed).toEqual([]);
  expect(relay.sentRoutes).toHaveLength(1);
  const sent = relay.sentRoutes[0]!;
  expect(sent).toMatchObject({
    type: "route",
    purpose: "session",
    device_id: endpoint.deviceId,
    target: { kind: "session", endpoint_id: endpoint.endpointId, runtime_instance_id: endpoint.runtimeInstanceId },
    traffic_class: "normal",
  });
  expect(sent.route_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const payload = canonicalBase64Bytes(sent.ct);
  expect(payload).not.toBeNull();
  const decoded = decodeClientFrameV2(payload!);
  expect(decoded.type).toBe("user_message");
  if (decoded.type !== "user_message") throw new Error("Expected a user_message frame");
  expect(decoded.images?.[0]?.data).toBe(imageData);
  channel.close();
});

test("supports an explicit bulk traffic class for session routes", () => {
  const relay = new RelayMock();
  const channel = new PeerChannel({ relay: relay as unknown as RelayClient, endpoint, channelId: "channel-1" });
  expect(channel.send({
    protocol_version: 2,
    type: "list_models",
    id: "models-1",
    channel_id: "channel-1",
    session_id: "session-1",
    leaf_id: "generation-1",
  }, "bulk")).toBe(true);
  expect(relay.sentRoutes[0]?.traffic_class).toBe("bulk");
  channel.close();
});

test("rejects pairing-purpose routes carrying session frames", () => {
  const relay = new RelayMock();
  const received: string[] = [];
  const channel = new PeerChannel({
    relay: relay as unknown as RelayClient,
    endpoint,
    channelId: "channel-1",
    onFrame: (frame) => received.push(frame.type),
  });
  const pong = {
    protocol_version: 2,
    type: "pong",
    target_channel_id: "channel-1",
    in_reply_to: "ping-1",
  };

  relay.emit(route(pong, { purpose: "pairing", target: { kind: "control", control_runtime_id: otherRuntimeId } }));
  expect(received).toEqual([]);
  relay.emit(route(pong));
  expect(received).toEqual(["pong"]);
  channel.close();
});

test("rejects corrupt UTF-8 server payloads while accepting valid Unicode text", () => {
  const relay = new RelayMock();
  const received: unknown[] = [];
  const malformed: string[] = [];
  const channel = new PeerChannel({
    relay: relay as unknown as RelayClient,
    endpoint,
    channelId: "channel-1",
    onFrame: (frame) => received.push(frame),
    onMalformed: (reason) => malformed.push(reason),
  });
  const frame = {
    protocol_version: 2, type: "protocol_error", target_channel_id: "channel-1",
    in_reply_to: "request", code: "protocol_upgrade_required", message: "X",
  };
  const payload = encodeUtf8(JSON.stringify(frame));
  payload[payload.indexOf(0x58)] = 0xff;
  relay.emit(route(frame, { ct: encodeBase64(payload, "standard") }));
  expect(received).toEqual([]);
  expect(malformed).toHaveLength(1);
  expect(malformed[0]).toContain("UTF-8");

  const valid = { ...frame, message: "中文�🙂" };
  relay.emit(route(valid));
  expect(received).toEqual([valid]);
  channel.close();
});

test("rejects non-canonical route ct before session decoding", () => {
  const relay = new RelayMock();
  const malformed: string[] = [];
  const channel = new PeerChannel({
    relay: relay as unknown as RelayClient,
    endpoint,
    channelId: "channel-1",
    onMalformed: (reason) => malformed.push(reason),
  });
  const pong = { protocol_version: 2, type: "pong", target_channel_id: "channel-1", in_reply_to: "ping-1" };
  relay.emit(route(pong, { ct: "not base64" }));
  expect(malformed).toEqual(["Route ct must be canonical standard Base64"]);
  channel.close();
});

test("only delivers extension version responses targeted at this channel", () => {
  const relay = new RelayMock();
  const received: unknown[] = [];
  const channel = new PeerChannel({ relay: relay as unknown as RelayClient, endpoint, channelId: "channel-1", onFrame: (frame) => received.push(frame) });
  const info = { protocol_version: 2, type: "extension_info", target_channel_id: "channel-1", in_reply_to: "info-1", version: "1.2.3" };
  relay.emit(route({ ...info, target_channel_id: "channel-other" }));
  expect(received).toEqual([]);
  relay.emit(route(info));
  expect(received).toEqual([info]);
  channel.close();
});

test("ignores foreign direct envelopes before decoding while strictly validating this channel", () => {
  const relay = new RelayMock();
  const malformed: string[] = [];
  const received: unknown[] = [];
  const channel = new PeerChannel({ relay: relay as unknown as RelayClient, endpoint, channelId: "channel-1", onFrame: (frame) => received.push(frame), onMalformed: (reason) => malformed.push(reason) });
  const invalid = { protocol_version: 2, type: "future_direct", target_channel_id: "channel-other", extra: true };
  relay.emit(route(invalid));
  expect(malformed).toEqual([]);
  relay.emit(route({ ...invalid, target_channel_id: "channel-1" }));
  relay.emit(route({ protocol_version: 2, type: "pong", target_channel_id: "channel-1", in_reply_to: "ping", extra: true }));
  expect(malformed).toHaveLength(2);
  expect(received).toEqual([]);
  channel.close();
});

test("strictly matches owner, device, endpoint, runtime and session target", () => {
  const relay = new RelayMock();
  const received: string[] = [];
  const malformed: string[] = [];
  const channel = new PeerChannel({
    relay: relay as unknown as RelayClient,
    endpoint,
    channelId: "channel-1",
    onFrame: (frame) => received.push(frame.type),
    onMalformed: (reason) => malformed.push(reason),
  });
  const pong = { protocol_version: 2, type: "pong", target_channel_id: "channel-1", in_reply_to: "ping-1" };
  relay.emit(route(pong, { target_owner_id: encodeBase64(new Uint8Array(32).fill(9), "standard") }));
  relay.emit(route(pong, { device_id: encodeBase64(new Uint8Array(32).fill(8), "standard") }));
  relay.emit(route(pong, { target: { kind: "session", endpoint_id: endpoint.endpointId, runtime_instance_id: otherRuntimeId } }));
  relay.emit(route(pong, { target: { kind: "session", endpoint_id: "44444444-4444-4444-8444-444444444444", runtime_instance_id: endpoint.runtimeInstanceId } }));
  relay.emit(route(pong, { purpose: "control", target: { kind: "control", control_runtime_id: otherRuntimeId } }));
  expect(received).toEqual([]);
  expect(malformed).toEqual([]);
  relay.emit(route(pong));
  expect(received).toEqual(["pong"]);
  channel.close();
});

test("isolates two tabs sharing one Owner connection", () => {
  const relay = new RelayMock();
  const first: unknown[] = [];
  const second: unknown[] = [];
  const firstChannel = new PeerChannel({ relay: relay as unknown as RelayClient, endpoint, channelId: "channel-1", onFrame: (frame) => first.push(frame) });
  const secondChannel = new PeerChannel({ relay: relay as unknown as RelayClient, endpoint, channelId: "channel-2", onFrame: (frame) => second.push(frame) });
  const direct = (channelId: string) => ({ protocol_version: 2, type: "pong", target_channel_id: channelId, in_reply_to: "ping-1" });

  relay.emit(route(direct("channel-2")));
  expect(first).toEqual([]);
  expect(second).toEqual([direct("channel-2")]);

  const broadcast = { protocol_version: 2, type: "compaction_activity", session_id: "session-1", leaf_id: "generation-1", status: "completed", reason: "manual" };
  relay.emit(route(broadcast));
  expect(first).toHaveLength(1);
  expect(second).toHaveLength(2);

  firstChannel.close();
  relay.emit(route(direct("channel-1")));
  expect(first).toHaveLength(1);
  expect(second).toHaveLength(2);
  secondChannel.close();
});

test("does not send or process routes after closing", () => {
  const relay = new RelayMock();
  const received: string[] = [];
  const channel = new PeerChannel({
    relay: relay as unknown as RelayClient,
    endpoint,
    channelId: "channel-1",
    onFrame: (frame) => received.push(frame.type),
  });
  const pong = {
    protocol_version: 2,
    type: "pong",
    target_channel_id: "channel-1",
    in_reply_to: "ping-1",
  };

  channel.close();
  channel.close();
  expect(channel.closed).toBe(true);
  expect(channel.send({ protocol_version: 2, type: "list_models", id: "models-1", channel_id: "channel-1", session_id: "session-1", leaf_id: "generation-1" })).toBe(false);
  relay.emit(route(pong));
  expect(relay.sentRoutes).toEqual([]);
  expect(received).toEqual([]);
});
