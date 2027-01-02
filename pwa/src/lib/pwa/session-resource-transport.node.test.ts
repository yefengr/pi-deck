import { expect, test, vi } from "vitest";
import { CONTROL_VERSION, type SessionResourceEvent, type SessionResourceFrame, type SessionResourceRequest } from "@pi-air/protocol/control";
import { ControlClientError, ControlResponseError, type ControlClient } from "../control/control-client";
import { SessionResourceTransport } from "./session-resource-transport";

const sessionId = "session";
const endpointId = "slot";
const channelId = "control";
const fileChannelId = "files";
const direct = { protocol_version: 3, target_channel_id: channelId } as const;
type Exchange = { slot: string; session: string; request: SessionResourceRequest } & ReturnType<typeof Promise.withResolvers<SessionResourceFrame | undefined>>;

function harness() {
  const exchanges: Exchange[] = [];
  const listeners: Array<(event: SessionResourceEvent) => void> = [];
  const remove = vi.fn();
  const invalidate = vi.fn();
  const receive = vi.fn();
  const sendFile = vi.fn<ControlClient["sendFile"]>();
  const transport = new SessionResourceTransport({
    channelId, fileChannelId, sendFile,
    onSessionResource: listener => { listeners.push(listener); return remove; },
    sessionResource: (slot, session, request) => {
      const exchange = { slot, session, request, ...Promise.withResolvers<SessionResourceFrame | undefined>() };
      exchanges.push(exchange);
      return exchange.promise;
    },
  }, endpointId, sessionId);
  expect(transport.connect(receive, invalidate)).toBe(true);
  return { transport, exchanges, listeners, remove, invalidate, receive, sendFile };
}

const fileOpen = { protocol_version: 3, type: "file_open", id: "open", session_id: sessionId, channel_id: fileChannelId, publication_id: "file" } as const;
const opened = { ...direct, target_channel_id: fileChannelId, in_reply_to: fileOpen.id, session_id: sessionId, type: "file_opened", publication_id: "file", transfer_id: "transfer", file_name: "original.txt", mime_type: "text/plain", byte_length: 123, preview: { kind: "text" },
  file_version: "a".repeat(64), resume_anchor: "01234567-abcd-4123-8123-0123456789ab" } as const;
const toolOpen = { protocol_version: 3, type: "tool_details_open", id: "tool-open", channel_id: channelId, session_id: sessionId, leaf_id: "leaf", group_id: "group", tool_ref: { call_entry_id: "entry", tool_call_id: "call" } } as const;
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

test("file digest and resumed opens are independently matched on the file channel", async () => {
  const h = harness();
  expect(h.transport.fileChannelId).toBe(fileChannelId);
  const digest = { type: "file_digest", protocol_version: 3, id: "digest", channel_id: fileChannelId, session_id: sessionId, transfer_id: opened.transfer_id } as const;
  const pending = h.transport.sendFile(digest);
  const receipt = { type: "file_digest_result", protocol_version: 3, in_reply_to: digest.id, target_channel_id: fileChannelId,
    session_id: sessionId, transfer_id: opened.transfer_id, file_version: opened.file_version, byte_length: opened.byte_length, sha256: "b".repeat(64) } as const;
  h.exchanges[0].resolve(receipt);
  await expect(pending).resolves.toEqual(receipt);
  const wrongAnchor = h.transport.sendFile({ ...fileOpen, resume_anchor: opened.resume_anchor });
  h.exchanges[1].resolve({ ...opened, resume_anchor: "11234567-abcd-4123-8123-0123456789ab" });
  await expect(wrongAnchor).rejects.toMatchObject({ code: "invalid_message" });
});

test.each(["disconnected", "permission_denied"])("binding invalidation fences bytes already in flight: %s", async (code) => {
  const h = harness();
  const block = Promise.withResolvers<Uint8Array>();
  h.sendFile.mockReturnValue(block.promise);
  const pending = h.transport.readBlock("transfer", 12, 3, new AbortController().signal);
  expect(h.sendFile).toHaveBeenCalledExactlyOnceWith(endpointId, sessionId, "transfer", 12, 3, expect.any(AbortSignal));
  const signal = h.sendFile.mock.calls[0][5];
  if (code === "disconnected") h.transport.disconnect();
  else {
    const denied = h.transport.sendFile(fileOpen);
    h.exchanges[0].reject(new ControlResponseError("unauthorized", "denied"));
    await expect(denied).rejects.toMatchObject({ code: "unauthorized" });
  }
  expect(signal.reason).toMatchObject({ code });
  block.resolve(new Uint8Array(3));
  await expect(pending).rejects.toMatchObject({ code });
  await expect(h.transport.readBlock("transfer", 12, 3, new AbortController().signal)).rejects.toMatchObject({ code });
});
