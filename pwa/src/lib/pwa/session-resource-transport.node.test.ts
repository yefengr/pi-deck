import { createHash } from "node:crypto";
import { expect, test, vi } from "vitest";
import { CONTROL_VERSION, RESOURCE_CHUNK_BYTES, type SessionResourceEvent, type SessionResourceFrame, type SessionResourceRequest } from "@pi-deck/protocol/control";
import { ControlClientError, ControlResponseError } from "../control/control-client";
import { FileTransferController } from "./file-transfer";
import { SessionResourceTransport } from "./session-resource-transport";

const sessionId = "session";
const endpointId = "slot";
const channelId = "control";
const direct = { protocol_version: 2, target_channel_id: channelId } as const;
type Exchange = { slot: string; session: string; request: SessionResourceRequest } & ReturnType<typeof Promise.withResolvers<SessionResourceFrame | undefined>>;

function harness() {
  const exchanges: Exchange[] = [];
  const listeners: Array<(event: SessionResourceEvent) => void> = [];
  const remove = vi.fn();
  const invalidate = vi.fn();
  const receive = vi.fn();
  const transport = new SessionResourceTransport({
    channelId,
    onSessionResource: listener => { listeners.push(listener); return remove; },
    sessionResource: (slot, session, request) => {
      const exchange = { slot, session, request, ...Promise.withResolvers<SessionResourceFrame | undefined>() };
      exchanges.push(exchange);
      return exchange.promise;
    },
  }, endpointId, sessionId);
  expect(transport.connect(receive, invalidate)).toBe(true);
  return { transport, exchanges, listeners, remove, invalidate, receive };
}

const fileOpen = { protocol_version: 2, type: "file_open", id: "open", session_id: sessionId, channel_id: channelId, publication_id: "file" } as const;
const opened = { ...direct, in_reply_to: fileOpen.id, session_id: sessionId, type: "file_opened", publication_id: "file", transfer_id: "transfer", file_name: "original.txt", mime_type: "text/plain", byte_length: 123, preview: { kind: "text" } } as const;
const toolOpen = { protocol_version: 2, type: "tool_details_open", id: "tool-open", channel_id: channelId, session_id: sessionId, leaf_id: "leaf", group_id: "group", tool_ref: { call_entry_id: "entry", tool_call_id: "call" } } as const;
const toolEvent = { control_version: CONTROL_VERSION, type: "session_resource_event", target_channel_id: channelId, slot_id: endpointId, session_id: sessionId,
  frame: { ...direct, type: "tool_details_error", in_reply_to: toolOpen.id, session_id: sessionId, leaf_id: "leaf", group_id: "group", tool_ref: toolOpen.tool_ref,
    revision: 1, terminal: false, code: "unavailable", retryable: true } } as const satisfies SessionResourceEvent;

test("concurrent exchanges require an exact nested reply, and events match the control target", async () => {
  const h = harness();
  const file = h.transport.sendFile(fileOpen);
  const tool = h.transport.sendTool(toolOpen);
  expect(h.exchanges).toHaveLength(2);
  expect(h.exchanges[0]).toMatchObject({ slot: endpointId, session: sessionId, request: fileOpen });
  for (const event of [{ ...toolEvent, slot_id: "other" }, { ...toolEvent, session_id: "other" },
    { ...toolEvent, target_channel_id: "other" }, { ...toolEvent, frame: { ...toolEvent.frame, session_id: "other" } },
    { ...toolEvent, frame: { ...toolEvent.frame, target_channel_id: "other" } }]) h.listeners[0](event);
  expect(h.receive).not.toHaveBeenCalled();
  h.listeners[0](toolEvent);
  expect(h.receive).toHaveBeenCalledExactlyOnceWith(toolEvent.frame);
  h.exchanges[1].resolve(undefined);
  await expect(tool).resolves.toBeUndefined();
  h.exchanges[0].resolve({ ...opened, in_reply_to: toolOpen.id });
  await expect(file).rejects.toMatchObject({ code: "invalid_message" });
  await expect(h.transport.sendFile({ ...fileOpen, channel_id: "worker" })).rejects.toMatchObject({ code: "invalid" });
  expect(h.exchanges).toHaveLength(2);
});

test("detaching fences asynchronous replies and old listeners even on a reused transport", async () => {
  const h = harness();
  const old = h.transport.sendFile(fileOpen);
  h.transport.disconnect();
  const next = vi.fn();
  expect(h.transport.connect(next, h.invalidate)).toBe(true);
  h.listeners[0](toolEvent);
  h.exchanges[0].resolve(opened);
  await expect(old).rejects.toMatchObject({ code: "stale" });
  expect(h.remove).toHaveBeenCalledOnce();
  expect(h.receive).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
  h.listeners[1](toolEvent);
  expect(next).toHaveBeenCalledOnce();
});

test("only a confirmed authorization response revokes the resource binding", async () => {
  const h = harness();
  const disconnected = h.transport.sendFile(fileOpen);
  h.exchanges[0].reject(new ControlClientError("stale", "relay closed"));
  await expect(disconnected).rejects.toMatchObject({ code: "stale" });
  expect(h.invalidate).not.toHaveBeenCalled();
  const denied = h.transport.sendFile(fileOpen);
  h.exchanges[1].reject(new ControlResponseError("unauthorized", "denied"));
  await expect(denied).rejects.toMatchObject({ code: "unauthorized" });
  expect(h.invalidate).toHaveBeenCalledOnce();
  h.listeners[0](toolEvent);
  expect(h.receive).not.toHaveBeenCalled();
  expect(h.transport.connect(h.receive, h.invalidate)).toBe(false);
});

test("the controller advances by actual small chunks; close rejection cannot escape", async () => {
  const h = harness();
  const file = { publication_id: "file", file_name: "file.txt", mime_type: "text/plain", byte_length: RESOURCE_CHUNK_BYTES + 1, tool_call_id: "publish" };
  const content = Buffer.alloc(file.byte_length, 65);
  const controller = new FileTransferController();
  controller.connect({ deviceId: "device", endpointId, sessionId, selfSenderRef: "owner", channelId }, h.transport.sendFile);
  const transfer = controller.open(file, "download");
  const get = async (index: number) => { await vi.waitFor(() => expect(h.exchanges[index]).toBeDefined()); return h.exchanges[index]; };
  try {
    const open = await get(0);
    open.resolve({ ...opened, in_reply_to: open.request.id, byte_length: file.byte_length });
    const first = await get(1);
    expect(first.request).toMatchObject({ type: "file_read", offset: 0 });
    first.resolve({ ...direct, session_id: sessionId, in_reply_to: first.request.id, type: "file_chunk", transfer_id: "transfer",
      offset: 0, data_base64: content.subarray(0, RESOURCE_CHUNK_BYTES).toString("base64"), final: false });
    const second = await get(2);
    expect(second.request).toMatchObject({ type: "file_read", offset: RESOURCE_CHUNK_BYTES });
    second.resolve({ ...direct, session_id: sessionId, in_reply_to: second.request.id, type: "file_chunk", transfer_id: "transfer",
      offset: RESOURCE_CHUNK_BYTES, data_base64: content.subarray(RESOURCE_CHUNK_BYTES).toString("base64"), final: true,
      total_bytes: content.byteLength, sha256: createHash("sha256").update(content).digest("hex") });
    const close = await get(3);
    expect(close.request).toMatchObject({ type: "file_close", transfer_id: "transfer" });
    close.reject(new ControlClientError("offline", "close refused"));
    await expect(transfer).resolves.toBeUndefined();
    expect(controller.snapshot().files.get("file")).toMatchObject({ phase: "ready", receivedBytes: file.byte_length });
  } finally { controller.dispose(); }
});

test("an in-flight file settles locally immediately on Control disconnect, without retry", async () => {
  const h = harness();
  const controller = new FileTransferController();
  controller.connect({ deviceId: "device", endpointId, sessionId, selfSenderRef: "owner", channelId }, h.transport.sendFile);
  const pending = controller.open({ publication_id: "file", tool_call_id: "publish", file_name: "original.txt", mime_type: "text/plain", byte_length: 123 }, "download");
  await vi.waitFor(() => expect(h.exchanges).toHaveLength(1));
  h.exchanges[0].reject(new ControlClientError("stale", "relay disconnected"));
  await expect(pending).resolves.toBeUndefined();
  expect(controller.snapshot().files.get("file")).toMatchObject({ phase: "error", error: "disconnected" });
  expect(h.exchanges).toHaveLength(1);
  controller.dispose();
});
