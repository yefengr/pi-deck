import { createHash } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import type { FileFrame, RouteToOwner } from "@pi-air/protocol/outer";
import type { FileCallbacks, FileReply, ReadHeader } from "../pi-air/file-route";
import { readFileWindow } from "../pwa/file-read-window";
import { ControlClient } from "./control-client";

const deviceId = btoa(String.fromCharCode(...new Uint8Array(32).fill(1)));
const ownerId = btoa(String.fromCharCode(...new Uint8Array(32).fill(2)));
const runtimeId = "22333333-3333-4333-8333-333333333333";
const slotId = "33333333-3333-4333-8333-333333333333";
const sessionId = "44444444-4444-4444-8444-444444444444";
const fileChannelId = "logical-file";
const data = new Uint8Array([1, 2, 3]);
const sha256 = createHash("sha256").update(data).digest("hex");
type Attempt = { header: ReadHeader; callbacks: FileCallbacks; valid: () => boolean };
type Invalid = { route: FileReply["route"]; in_reply_to: string };
const clients: ControlClient[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function setup() {
  const state = new Set<(value: string) => void>();
  const file = new Set<(reply: FileReply) => void>();
  const invalid = new Set<(reply: Invalid) => void>();
  const attempts: Attempt[] = [];
  type Events = { state: (value: string) => void; route: (value: RouteToOwner) => void;
    file: (value: FileReply) => void; fileInvalid: (value: Invalid) => void };
  const events: { [K in keyof Events]: Set<Events[K]> } = { state, route: new Set(), file, fileInvalid: invalid };
  const relay = {
    ownerId, state: "open",
    sendRoute: () => true,
    on<K extends keyof Events>(event: K, callback: Events[K]): () => void {
      const listeners = events[event];
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
    sendFile(frame: FileFrame<"ownerToRelay">, callbacks: FileCallbacks, valid: () => boolean) {
      if (frame.header.type !== "read") throw new Error("unexpected operation");
      expect(frame.route).toMatchObject({ device_id: deviceId, op: "read", purpose: "control", traffic_class: "bulk",
        target: { kind: "control", control_runtime_id: runtimeId } });
      expect(frame.bytes).toHaveLength(0);
      attempts.push({ header: frame.header, callbacks, valid });
      return true;
    },
  };
  const client = new ControlClient({ relay, deviceId, controlRuntimeId: runtimeId, fileChannelId });
  clients.push(client);
  const start = (signal = new AbortController().signal) => client.sendFile(slotId, sessionId, "transfer", 12, data.length, signal);
  function reply(attempt: Attempt): FileReply {
    expect(attempt.header).toMatchObject({ type: "read", protocol_version: 3, channel_id: fileChannelId,
      slot_id: slotId, session_id: sessionId, transfer_id: "transfer", offset: 12, length: data.length });
    return {
      route: { type: "route", op: "data", device_id: deviceId, purpose: "control", traffic_class: "bulk", route_id: "return",
        target: { kind: "control", control_runtime_id: runtimeId }, delivery_id: "credit", target_owner_id: ownerId },
      header: { type: "data", protocol_version: 3, in_reply_to: attempt.header.id, target_channel_id: fileChannelId, slot_id: slotId,
        session_id: sessionId, transfer_id: "transfer", offset: 12, length: data.length, sha256 },
      bytes: data,
    };
  }
  const emit = (frame: FileReply) => file.forEach(listener => listener(frame));
  const emitInvalid = (frame: Invalid) => invalid.forEach(listener => listener(frame));
  const setState = (value: string) => { relay.state = value; state.forEach(listener => listener(value)); };
  return { start, reply, emit, emitInvalid, attempts, setState, client };
}

test("accepts valid business data before ACK, never while locally queued or from another route", async () => {
  vi.useFakeTimers();
  const h = setup();
  const resolve = vi.fn();
  const result = h.start().then(resolve);
  const attempt = h.attempts[0];
  const reply = h.reply(attempt);
  h.emit(reply);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(resolve).not.toHaveBeenCalled();
  expect(attempt.valid()).toBe(true);
  attempt.callbacks.sent();
  for (const route of [{ ...reply.route, device_id: ownerId }, { ...reply.route, target_owner_id: deviceId },
    { ...reply.route, target: { kind: "control", control_runtime_id: sessionId } } as const]) h.emit({ ...reply, route });
  await vi.advanceTimersByTimeAsync(1);
  expect(resolve).not.toHaveBeenCalled();
  h.emit(reply);
  expect(attempt.callbacks.signal.aborted).toBe(true);
  attempt.callbacks.admitted("busy");
  await result;
  expect(resolve).toHaveBeenCalledExactlyOnceWith(data);
});

test.each(["target_channel_id", "slot_id", "session_id", "transfer_id", "offset", "length", "sha256", "bytes", "invalid"] as const)(
  "rejects a correlated invalid block instead of retrying: %s", async field => {
    const h = setup();
    const result = h.start();
    h.attempts[0].callbacks.sent();
    const reply = h.reply(h.attempts[0]);
    if (field === "invalid") {
      h.emitInvalid({ route: reply.route, in_reply_to: "wrong-id" });
      expect(h.attempts[0].callbacks.signal.aborted).toBe(false);
      h.emitInvalid({ route: reply.route, in_reply_to: reply.header.in_reply_to });
    } else if (field === "bytes") {
      h.emit({ ...reply, bytes: data.subarray(1) });
    } else {
      const header = { ...reply.header, [field]: field === "sha256" ? "a".repeat(64) : field === "offset" || field === "length" ? 1 : "wrong-id" };
      h.emit({ ...reply, header });
    }
    await expect(result).rejects.toMatchObject({ code: field === "sha256" ? "integrity_mismatch" : "invalid_message" });
  },
);

test.each(["denied", "stale", "closed"] as const)("maps a %s route rejection without retry", async outcome => {
  const h = setup();
  const result = h.start();
  h.attempts[0].callbacks.sent();
  h.attempts[0].callbacks.admitted(outcome);
  await expect(result).rejects.toMatchObject({ code: outcome === "denied" ? "permission_denied" : "disconnected" });
});

test("handles a matched business error and cancels a disconnected local queue", async () => {
  const h = setup();
  const result = h.start();
  h.attempts[0].callbacks.sent();
  const { route, header } = h.reply(h.attempts[0]);
  const { in_reply_to, protocol_version, target_channel_id, slot_id, session_id, transfer_id, offset } = header;
  h.emit({ route: { ...route, op: "read_error" }, bytes: new Uint8Array(), header: {
    type: "read_error", code: "permission_denied", in_reply_to, protocol_version, target_channel_id, slot_id, session_id, transfer_id, offset,
  } });
  await expect(result).rejects.toMatchObject({ code: "permission_denied" });
  const disconnected = h.start();
  h.setState("closed");
  expect(h.attempts[1].callbacks.signal.aborted).toBe(true);
  await expect(disconnected).rejects.toMatchObject({ code: "disconnected" });
});

test("retries only after ACK business timeout with a new ID and ignores old data", async () => {
  vi.useFakeTimers();
  const h = setup();
  const consume = vi.fn();
  const result = readFileWindow(h.client.sendFile.bind(h.client, slotId, sessionId), "transfer", 12, 15, new AbortController().signal, consume);
  await vi.advanceTimersByTimeAsync(0);
  const first = h.attempts[0];
  first.callbacks.sent();
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.attempts).toHaveLength(1);
  first.callbacks.admitted("accepted");
  await vi.advanceTimersByTimeAsync(4999);
  expect(first.callbacks.signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(51);
  expect(first.callbacks.signal.aborted).toBe(true);
  const second = h.attempts[1];
  expect(second.header).toMatchObject({ offset: first.header.offset, length: first.header.length });
  expect(second.header.id).not.toBe(first.header.id);
  second.callbacks.sent();
  h.emit(h.reply(first));
  await vi.advanceTimersByTimeAsync(0);
  expect(consume).not.toHaveBeenCalled();
  h.emit(h.reply(second));
  await result;
  expect(consume).toHaveBeenCalledExactlyOnceWith(12, data);
});

test("a reset during WebCrypto waits for the verifier and discards its stale result", async () => {
  const hash = Promise.withResolvers<ArrayBuffer>();
  const digest = vi.spyOn(crypto.subtle, "digest").mockReturnValue(hash.promise);
  const h = setup();
  const observed = vi.fn();
  const result = h.start().catch(observed);
  const first = h.attempts[0];
  first.callbacks.sent();
  h.emit(h.reply(first));
  await vi.waitFor(() => expect(digest).toHaveBeenCalledOnce());
  h.setState("closed");
  h.setState("open");
  await Promise.resolve();
  expect(observed).not.toHaveBeenCalled();
  hash.resolve(new Uint8Array(Buffer.from(sha256, "hex")).buffer);
  await result;
  expect(observed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "disconnected" }));
});
