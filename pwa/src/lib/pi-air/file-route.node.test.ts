import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CONTROL_VERSION } from "@pi-air/protocol/control";
import { decodeFileFrame, encodeFileFrame, FILE_BLOCK_BYTES, FILE_FRAME_BYTES, WIRE_VERSIONS, type FileFrame } from "@pi-air/protocol/outer";
import { FileRoutes, type FileOutcome } from "./file-route";

const deviceId = btoa(String.fromCharCode(...new Uint8Array(32).fill(1)));
const runtimeId = "22333333-3333-4333-8333-333333333333";
const slotId = "33333333-3333-4333-8333-333333333333";
const high = 4 * FILE_FRAME_BYTES;
const low = 2 * FILE_FRAME_BYTES;

function frame(id: string, op: "read" | "upload" = "read"): FileFrame<"ownerToRelay"> {
  const route = { type: "route", route_id: id, device_id: deviceId, traffic_class: "bulk" } as const;
  const header = { id, channel_id: "file-channel", session_id: "session", offset: 0 };
  if (op === "upload") return {
    route: { ...route, op, purpose: "session", target: { kind: "session", endpoint_id: slotId, runtime_instance_id: runtimeId } },
    header: { ...header, type: op, protocol_version: WIRE_VERSIONS.session, upload_scope: "scope", upload_id: "upload", length: FILE_BLOCK_BYTES },
    bytes: new Uint8Array(FILE_BLOCK_BYTES),
  };
  return {
    route: { ...route, op, purpose: "control", target: { kind: "control", control_runtime_id: runtimeId } },
    header: { ...header, type: op, protocol_version: CONTROL_VERSION, slot_id: slotId, transfer_id: "transfer", length: 1 },
    bytes: new Uint8Array(),
  };
}

function fixture() {
  const sentIds: string[] = [];
  const socket = { bufferedAmount: 0, send(packet: Uint8Array<ArrayBuffer>) {
    sentIds.push(decodeFileFrame("ownerToRelay", packet).route.route_id);
  } };
  const routes = new FileRoutes(socket);
  const send = (packet: FileFrame<"ownerToRelay">) => {
    const abort = new AbortController();
    const sent = vi.fn();
    const admitted = vi.fn<(outcome: FileOutcome) => void>();
    const queued = routes.send(packet, { signal: abort.signal, sent, admitted }, () => true);
    return { abort, sent, admitted, queued };
  };
  const ack = (id: string, outcome: Exclude<FileOutcome, "timeout">) => routes.ack({ type: "route_ack", route_id: id, outcome });
  return { socket, sentIds, send, ack, routes };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "queueMicrotask"] }));
afterEach(() => vi.useRealTimers());

test.each(["busy", "denied", "stale", "closed"] as const)("only settles the matching written binary route on %s", outcome => {
  const h = fixture();
  const read = h.send(frame("read"));
  const upload = h.send(frame("upload", "upload"));
  vi.runAllTicks();
  expect(h.sentIds).toEqual(["read", "upload"]);
  expect(read.sent).toHaveBeenCalledOnce();
  expect(upload.sent).toHaveBeenCalledOnce();

  h.ack("unknown", outcome);
  h.ack("read", outcome);
  h.ack("read", "accepted");
  expect(read.admitted).toHaveBeenCalledExactlyOnceWith(outcome);
  expect(upload.admitted).not.toHaveBeenCalled();
  h.ack("upload", "accepted");
  expect(upload.admitted).toHaveBeenCalledExactlyOnceWith("accepted");
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(5_000);
  expect(h.sentIds).toEqual(["read", "upload"]);
});

test("starts the 5s ACK deadline at write, and a late ACK cannot settle a new route", () => {
  const h = fixture();
  h.socket.bufferedAmount = high;
  const first = h.send(frame("first"));
  vi.advanceTimersByTime(6_000);
  expect(first.sent).not.toHaveBeenCalled();
  expect(first.admitted).not.toHaveBeenCalled();

  h.socket.bufferedAmount = 0;
  vi.advanceTimersByTime(12);
  expect(first.sent).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(4_999);
  expect(first.admitted).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(first.admitted).toHaveBeenCalledExactlyOnceWith("timeout");
  const next = h.send(frame("next"));
  vi.runAllTicks();
  h.ack("first", "denied");
  expect(first.admitted).toHaveBeenCalledExactlyOnceWith("timeout");
  expect(next.admitted).not.toHaveBeenCalled();
  h.ack("next", "accepted");
  expect(next.admitted).toHaveBeenCalledExactlyOnceWith("accepted");
  expect(h.sentIds).toEqual(["first", "next"]);
});

test("business-first cancellation removes the transport deadline and ignores its later ACK", () => {
  const h = fixture();
  const first = h.send(frame("first"));
  const other = h.send(frame("other"));
  vi.runAllTicks();
  // 读响应或上传业务回执先到时，上层通过此信号解除逐跳等待。
  expect(first.sent).toHaveBeenCalledOnce();
  first.abort.abort();
  expect(vi.getTimerCount()).toBe(1);
  h.ack("first", "busy");
  h.ack("other", "accepted");
  vi.advanceTimersByTime(5_000);
  expect(first.admitted).not.toHaveBeenCalled();
  expect(other.admitted).toHaveBeenCalledExactlyOnceWith("accepted");
  expect(h.sentIds).toEqual(["first", "other"]);
});

test("charges the full binary frame at high water and uses only one 12ms wake until low water", () => {
  const h = fixture();
  const exact = frame("edge-1", "upload");
  const blocked = frame("edge-2", "upload");
  const packetBytes = encodeFileFrame("ownerToRelay", exact).byteLength;
  h.socket.bufferedAmount = high - packetBytes;
  h.send(exact);
  vi.runAllTicks();
  expect(h.sentIds).toEqual(["edge-1"]);
  h.ack("edge-1", "accepted");
  expect(vi.getTimerCount()).toBe(0);

  h.socket.bufferedAmount = high - packetBytes + 1;
  const first = h.send(blocked);
  vi.runAllTicks();
  const second = h.send(frame("edge-3", "upload"));
  vi.runAllTicks();
  expect(h.sentIds).toEqual(["edge-1"]);
  expect(vi.getTimerCount()).toBe(1);
  h.socket.bufferedAmount = low + 1;
  vi.advanceTimersByTime(12);
  expect(first.sent).not.toHaveBeenCalled();
  expect(second.sent).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(1);
  h.socket.bufferedAmount = low;
  vi.advanceTimersByTime(11);
  expect(h.sentIds).toEqual(["edge-1"]);
  vi.advanceTimersByTime(1);
  expect(h.sentIds).toEqual(["edge-1", "edge-2", "edge-3"]);
  expect(vi.getTimerCount()).toBe(2); // 仅剩两份逐跳 ACK 等待，不再轮询。
  h.routes.close();
});

test("cancelling the last blocked frame stops the wake without dropping a later route", () => {
  const h = fixture();
  h.socket.bufferedAmount = high;
  const blocked = h.send(frame("blocked"));
  vi.runAllTicks();
  expect(vi.getTimerCount()).toBe(1);
  blocked.abort.abort();
  expect(vi.getTimerCount()).toBe(0);
  h.socket.bufferedAmount = 0;
  const next = h.send(frame("next"));
  vi.runAllTicks();
  h.ack("next", "accepted");
  vi.advanceTimersByTime(5_000);
  expect(h.sentIds).toEqual(["next"]);
  expect(blocked.sent).not.toHaveBeenCalled();
  expect(blocked.admitted).not.toHaveBeenCalled();
  expect(next.admitted).toHaveBeenCalledExactlyOnceWith("accepted");
  expect(vi.getTimerCount()).toBe(0);
});

test("shares eight slots across unsent and written frames, and close clears both sets exactly once", () => {
  const h = fixture();
  const written = h.send(frame("written"));
  vi.runAllTicks();
  h.socket.bufferedAmount = high;
  const queued = Array.from({ length: 7 }, (_, i) => h.send(frame(`queued-${i}`)));
  vi.runAllTicks();
  expect(queued.every(item => item.queued)).toBe(true);
  const excess = h.send(frame("excess"));
  expect(excess.admitted).toHaveBeenCalledExactlyOnceWith("busy");
  expect(excess.sent).not.toHaveBeenCalled();

  const aborted = queued.shift()!;
  aborted.abort.abort();
  queued.push(h.send(frame("replacement")));
  expect(queued.at(-1)!.admitted).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(2); // 一份已写 ACK 等待和一个队列唤醒。
  h.routes.close();
  h.routes.close();
  h.ack("written", "busy");
  h.socket.bufferedAmount = 0;
  vi.advanceTimersByTime(5_000);
  expect(h.sentIds).toEqual(["written"]);
  expect(written.admitted).toHaveBeenCalledExactlyOnceWith("closed");
  for (const item of queued) {
    expect(item.admitted).toHaveBeenCalledExactlyOnceWith("closed");
    expect(item.sent).not.toHaveBeenCalled();
  }
  expect(aborted.admitted).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
