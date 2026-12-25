import { expect, test } from "vitest";
import {
  DecodeError,
  MAX_ARRAY_ITEMS,
  MAX_FRAGMENT_BYTES,
  MAX_FRAME_BYTES,
  MAX_HISTORY_CHUNK_BYTES,
  MAX_ID_CHARS,
  MAX_STRING_CHARS,
  MAX_WINDOW_BYTES,
  decodeClientFrameV2,
  decodeServerFrameV2,
  encodeClientFrameV2,
  encodeServerFrameV2,
  parseTimelineEventV2,
  validateFragmentSizeV2,
  validateHistoryChunkSizeV2,
} from "./protocol-v2";

const version = { protocol_version: 2 as const };
const channel = { channel_id: "C1", session_id: "S1", leaf_id: "G1" };
const session = { session_id: "S1", leaf_id: "G1" };
const direct = { target_channel_id: "C1" };

function userEvent(overrides: Record<string, unknown> = {}) {
  return {
    event_id: "M1", event_seq: 1, session_id: "S1", leaf_id: "G1", timestamp: 100,
    group_id: "GR1", kind: "user", message_id: "M1", blocks: [{ type: "text", text: "hello" }],
    origin: "pwa", sender_ref: "sender-1", delivery: "normal", status: "committed", ...overrides,
  };
}

function withoutEventSequence(event: Record<string, unknown>): Record<string, unknown> {
  const result = { ...event };
  delete result.event_seq;
  return result;
}

function assistantEvent(overrides: Record<string, unknown> = {}) {
  return {
    event_id: "A1", event_seq: 2, session_id: "S1", leaf_id: "G1", timestamp: 101,
    group_id: "GR1", kind: "assistant", blocks: [{ type: "text", text: "done" }], status: "complete", ...overrides,
  };
}

function toolEvent(status: "complete" | "error" | "interrupted" = "complete") {
  return {
    event_id: `T-${status}`, event_seq: 3, session_id: "S1", leaf_id: "G1", timestamp: 102,
    group_id: "GR1", kind: "tool", tool_call_id: "TC1", tool: "read", args: { path: "a" }, truncated: false,
    status,
    ...(status === "complete" ? { result: { ok: true } } : status === "error" ? { error: "failed" } : {}),
  };
}

function expectCode(action: () => unknown, code: DecodeError["code"]): void {
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(DecodeError);
  expect((thrown as DecodeError).code).toBe(code);
}

test("exports the frozen limits and validates scalar/event invariants", () => {
  expect(MAX_FRAME_BYTES).toBe(2 * 1024 * 1024);
  expect(MAX_HISTORY_CHUNK_BYTES).toBe(512 * 1024);
  expect(MAX_WINDOW_BYTES).toBe(32 * 1024 * 1024);
  expect(MAX_FRAGMENT_BYTES).toBe(50 * 1024);
  expect(MAX_ID_CHARS).toBe(256);
  expect(MAX_STRING_CHARS).toBe(1024 * 1024);
  expect(MAX_ARRAY_ITEMS).toBe(4096);

  expect(parseTimelineEventV2(userEvent())).toEqual(userEvent());
  const unsequencedUser = withoutEventSequence(userEvent());
  expect(parseTimelineEventV2(unsequencedUser)).toEqual(unsequencedUser);
  for (const event of [assistantEvent(), toolEvent("complete"), toolEvent("error"), toolEvent("interrupted")]) {
    expect(parseTimelineEventV2(event).event_id).toBe(event.event_id);
  }
  expect(parseTimelineEventV2({
    event_id: "SYS1", session_id: "S1", leaf_id: "G1", timestamp: 103,
    kind: "custom", payload: { ok: true }, truncated: false,
  })).toEqual({
    event_id: "SYS1", session_id: "S1", leaf_id: "G1", timestamp: 103,
    kind: "custom", payload: { ok: true }, truncated: false,
  });
  expectCode(() => parseTimelineEventV2(userEvent({ timestamp: -1 })), "schema");
  expectCode(() => parseTimelineEventV2(userEvent({ timestamp: Number.NaN })), "schema");
  expectCode(() => parseTimelineEventV2(userEvent({ event_seq: 0 })), "schema");
  expectCode(() => parseTimelineEventV2(userEvent({ event_seq: Number.MAX_SAFE_INTEGER + 1 })), "schema");
  expectCode(() => parseTimelineEventV2({ ...toolEvent("error"), error: "" }), "schema");
});

test("enforces image MIME/data/omitted and sender identity rules", () => {
  const image = { type: "image", mime_type: "image/png", data: "abc", byte_length: 3 };
  expect(parseTimelineEventV2(userEvent({ blocks: [image] }))).toEqual(userEvent({ blocks: [image] }));
  expect(parseTimelineEventV2(userEvent({ blocks: [{ type: "image", mime_type: "image/png", byte_length: 0, omitted: true }] }))).toEqual(userEvent({ blocks: [{ type: "image", mime_type: "image/png", byte_length: 0, omitted: true }] }));
  expectCode(() => parseTimelineEventV2(userEvent({ blocks: [{ ...image, mime_type: "image" }] })), "schema");
  expectCode(() => parseTimelineEventV2(userEvent({ blocks: [{ ...image, data: "" }] })), "schema");
  expectCode(() => parseTimelineEventV2(userEvent({ blocks: [{ ...image, data: "abc", omitted: true }] })), "schema");
  expectCode(() => parseTimelineEventV2(userEvent({ sender_ref: undefined })), "schema");
  expectCode(() => parseTimelineEventV2(userEvent({ origin: "extension", sender_ref: "forged" })), "schema");
  expect(parseTimelineEventV2(userEvent({ origin: "extension", sender_ref: undefined }))).toEqual(userEvent({ origin: "extension", sender_ref: undefined }));
});

test("accepts the closed client catalog, including queue and approval frames", () => {
  const frames = [
    { ...version, type: "session_hello", id: "H1", channel_id: "C1" },
    { ...version, type: "user_message", id: "U1", ...channel, client_request_id: "R1", text: "hello", images: [{ data: "abc", mime: "image/png" }] },
    { ...version, type: "user_message_observed", id: "O1", ...channel, client_request_id: "R1", message_id: "M1", status: "committed" },
    { ...version, type: "session_sync", id: "Y1", ...channel, before: null, limit: 5 },
    { ...version, type: "session_sync", id: "Y2", ...channel, before: 81, limit: 80 },
    { ...version, type: "ping", id: "Q1", ...channel },
    { ...version, type: "cancel", id: "X1", ...channel, group_id: "GR1" },
    { ...version, type: "session_compact", id: "N2", ...channel },
    { ...version, type: "model_set", id: "N3", ...channel, provider: "openai", model_id: "model" },
    { ...version, type: "thinking_set", id: "N4", ...channel, provider: "openai", model_id: "model", level: "high" },
    { ...version, type: "list_models", id: "N5", ...channel },
    { ...version, type: "queued_message_set", id: "N6", ...channel, text: "later", images: [{ data: "abc", mime: "image/png" }] },
    { ...version, type: "queued_message_clear", id: "N7", ...channel, target_id: "Q1" },
    { ...version, type: "queued_message_steer", id: "N8", ...channel, target_id: "Q1", group_id: "G1" },
    { ...version, type: "approve_tool", id: "N9", ...channel, tool_call_id: "TC1", decision: "allow" },
  ];
  for (const frame of frames) expect(decodeClientFrameV2(frame).protocol_version).toBe(2);

  expectCode(() => decodeClientFrameV2({ ...version, type: "session_new", id: "N1", ...channel }), "unsupported");
  expectCode(() => decodeClientFrameV2({ ...version, type: "extension_ui_response", id: "UI1", ...channel, value: "answer" }), "unsupported");
  expectCode(() => decodeClientFrameV2({ ...version, type: "pair_request", id: "P1", code: "K7MP4Q2D", device_name: "phone" }), "unsupported");
  expectCode(() => decodeClientFrameV2({ ...version, type: "user_message", id: "U2", ...channel, client_request_id: "R2", text: "", images: [{ data: "abc", mime: "image/png" }, { data: "def", mime: "image/jpeg" }] }), "schema");
  expectCode(() => decodeClientFrameV2({ ...version, type: "cancel", id: "X1", ...channel, target_id: "R1" }), "schema");
  expectCode(() => decodeClientFrameV2({ ...version, type: "queued_message_steer", id: "N10", ...channel }), "schema");
  expectCode(() => decodeClientFrameV2({ ...version, type: "session_sync", id: "Y3", ...channel, before: "NEXT", limit: 80 }), "schema");
  expectCode(() => decodeClientFrameV2({ ...version, type: "session_sync", id: "Y4", ...channel, before: 1, limit: 0 }), "schema");
  expectCode(() => decodeClientFrameV2({ ...version, type: "session_sync", id: "Y5", ...channel, before: 1, limit: 161 }), "schema");
});

test("accepts server frames while rejecting old wrappers and direction drift", () => {
  const ready = { ...version, type: "session_ready", ...direct, in_reply_to: "H1", session_id: "S1", leaf_id: "G1", head_seq: 80, self_sender_ref: "sender-1" };
  const started = { ...version, type: "user_message_started", ...direct, in_reply_to: "R1", ...session, message: { id: "M1", group_id: "GR1", blocks: [{ type: "text", text: "hello" }], origin: "pwa", sender_ref: "sender-1", delivery: "normal" } };
  const statuses = [
    { ...version, type: "user_message_status", ...direct, in_reply_to: "R1", ...session, client_request_id: "R1", status: "received" },
    { ...version, type: "user_message_status", ...direct, in_reply_to: "R1", ...session, client_request_id: "R1", status: "accepted", message_id: "M1", group_id: "GR1" },
    { ...version, type: "user_message_status", ...direct, in_reply_to: "R1", ...session, client_request_id: "R1", status: "committed", message_id: "M1", group_id: "GR1" },
    { ...version, type: "user_message_status", ...direct, in_reply_to: "R1", ...session, client_request_id: "R1", status: "unknown_delivery" },
    { ...version, type: "user_message_status", ...direct, in_reply_to: "R1", ...session, client_request_id: "R1", status: "handled" },
  ];
  const frames = [
    ready,
    started,
    ...statuses,
    { ...version, type: "timeline_event", ...session, event: userEvent() },
    { ...version, type: "timeline_partial", ...session, group_id: "GR1", partial_id: "PA1", kind: "assistant", status: "running", delta: "hel" },
    { ...version, type: "timeline_event_fragment", ...session, event_id: "A1", index: 0, data_base64: "eA==", final: true },
    { ...version, type: "session_history_chunk", ...direct, in_reply_to: "Y1", ...session, leaf_id: "HEAD", chunk_index: 0, events: [userEvent()], fragments: [], final_chunk: true, eos: true },
    { ...version, type: "protocol_error", ...direct, code: "too_large", message: "too large" },
    { ...version, type: "protocol_error", code: "invalid_message", message: "invalid message" },
    { ...version, ...session, type: "queued_message_result", ...direct, in_reply_to: "STEER1", target_id: "Q1", status: "not_applied" },
    { ...version, type: "reset", ...direct, ...session, reason: "conflict" },
    { ...version, type: "pong", ...direct, in_reply_to: "Q1" },
    { ...version, type: "cancelled", ...direct, in_reply_to: "X1" },
    { ...version, type: "action_ok", ...direct, in_reply_to: "N1", action: "session_reload", session_id: "S1", phase: "completed" },
    { ...version, type: "action_error", ...direct, in_reply_to: "N2", action: "session_compact", error: "busy" },
    { ...version, type: "models_list", ...direct, in_reply_to: "N5", models: [], truncated: false, thinking_level: "off" },
    { ...version, type: "queued_message_state", ...session, snapshot_id: "1", chunk_index: 0, final: true, items: [{ id: "Q1", text: "queued image", sender_ref: "sender", attachment_count: 1, editable: true, insertable: false, created_at: 1 }] },
    { ...version, type: "bye", ...session, reason: "shutdown" },
  ];
  for (const frame of frames) expect(decodeServerFrameV2(frame).protocol_version).toBe(2);
  expectCode(() => decodeServerFrameV2({ ...version, type: "action_ok", ...direct, in_reply_to: "N1", action: "session_new", session_id: "S2" }), "schema");
  expectCode(() => decodeServerFrameV2({ ...version, type: "pair_ok", in_reply_to: "P1", session_name: "demo", session_started_at: 1, endpoint_id: "E" }), "unsupported");
  expectCode(() => decodeServerFrameV2({ ...version, type: "pair_error", in_reply_to: "P2", code: "token_expired", message: "expired" }), "unsupported");
  expectCode(() => decodeClientFrameV2({ ...version, type: "timeline_event", ...session, event: userEvent() }), "direction");
  expectCode(() => decodeServerFrameV2({ ...version, type: "ping", id: "Q1", ...channel }), "direction");
  expectCode(() => decodeServerFrameV2({ ...version, type: "extension_ui_request", ...direct, id: "UI1", method: "select", title: "Pick", options: ["one"] }), "unsupported");
  expectCode(() => decodeServerFrameV2({ ...version, type: "timeline_partial", ...session, group_id: "GR1", partial_id: "PA1", kind: "assistant", status: "running", partial: {} }), "schema");
  expectCode(() => decodeServerFrameV2({ ...version, type: "timeline_partial", ...session, group_id: "GR1", partial_id: "PA1", kind: "assistant", status: "running", event_id: "A1" }), "schema");
  const unsequencedUser = withoutEventSequence(userEvent());
  expectCode(() => decodeServerFrameV2({ ...version, type: "timeline_event", ...session, event: unsequencedUser }), "schema");
  expectCode(() => decodeServerFrameV2({
    ...version,
    type: "session_history_chunk",
    ...direct,
    in_reply_to: "Y1",
    ...session,
    leaf_id: "HEAD",
    chunk_index: 0,
    events: [unsequencedUser],
    fragments: [],
    final_chunk: true,
    eos: true,
  }), "schema");
  expectCode(() => decodeServerFrameV2({ ...ready, extra: true }), "schema");
  expectCode(() => decodeServerFrameV2({ ...version, type: "cancelled", ...direct, in_reply_to: "X1", target_id: "R1" }), "schema");
});

test("keeps thinking capabilities on catalog entries and scoped replies, not ordinary models", () => {
  const model = { provider: "fixture", id: "atlas", name: "Atlas", context_window: 4096, reasoning: true, vision: false };
  const candidate = { ...model, available_thinking_levels: ["off", "high"] };
  const reply = { ...version, ...direct, in_reply_to: "model-request", thinking_level: "off" };
  const list = { ...reply, type: "models_list", models: [candidate], truncated: true, current: model, available_thinking_levels: ["off", "high"] };
  expect(decodeServerFrameV2(list)).toEqual(list);
  expectCode(() => decodeServerFrameV2({ ...list, truncated: undefined }), "schema");
  expectCode(() => decodeServerFrameV2({ ...list, models: [model] }), "schema");
  expectCode(() => decodeServerFrameV2({ ...list, models: [{ ...candidate, available_thinking_levels: ["high", "high"] }] }), "schema");
  expectCode(() => decodeServerFrameV2({ ...list, current: candidate }), "schema");

  const changed = { ...reply, type: "action_ok", action: "model_set", model, available_thinking_levels: ["off", "high"] };
  expect(decodeServerFrameV2(changed)).toEqual(changed);
  expectCode(() => decodeServerFrameV2({ ...changed, model: candidate }), "schema");
});

test("requires the selected model identity on thinking writes and rejects removed probes", () => {
  const request = { ...version, ...channel, id: "model-request" };
  const thinking = { ...request, type: "thinking_set", provider: "fixture", model_id: "atlas", level: "high" };
  expect(decodeClientFrameV2(thinking)).toEqual(thinking);
  expectCode(() => decodeClientFrameV2({ ...thinking, provider: undefined }), "schema");
  expectCode(() => decodeClientFrameV2({ ...thinking, model_id: undefined }), "schema");
  for (const fields of [{ type: "ping" }, { type: "list_models" }, { type: "model_set", provider: "fixture", model_id: "atlas" }]) {
    expectCode(() => decodeClientFrameV2({ ...request, ...fields, model_thinking_levels: 1 }), "schema");
  }
  expectCode(() => decodeServerFrameV2({ ...version, ...direct, in_reply_to: request.id, type: "pong", model_thinking_levels: 1 }), "schema");
});

test("validates fragments and history chunk overlap/final rules", () => {
  const fragment = { ...version, type: "timeline_event_fragment", ...session, event_id: "A1", index: 0, data_base64: "eA==", final: true };
  expect(validateFragmentSizeV2(fragment)).toBe(1);
  const base = { ...version, type: "session_history_chunk", ...direct, in_reply_to: "Y1", ...session, leaf_id: "HEAD", chunk_index: 0, events: [], fragments: [] };
  expect(decodeServerFrameV2({ ...base, final_chunk: true, eos: true }).type).toBe("session_history_chunk");
  expect(decodeServerFrameV2({ ...base, final_chunk: true, eos: false, next_before: 1 }).type).toBe("session_history_chunk");
  expect(validateHistoryChunkSizeV2({ ...base, final_chunk: true, eos: true })).toBe(getUtf8Size({ ...base, final_chunk: true, eos: true }));
  expectCode(() => decodeServerFrameV2({ ...base, final_chunk: false, eos: true }), "schema");
  expectCode(() => decodeServerFrameV2({ ...base, final_chunk: true }), "schema");
  expectCode(() => decodeServerFrameV2({ ...base, final_chunk: true, eos: false }), "schema");
  expectCode(() => decodeServerFrameV2({ ...base, final_chunk: true, eos: true, next_before: 1 }), "schema");
  expectCode(() => decodeServerFrameV2({ ...base, final_chunk: true, eos: true, fragments: [fragment, fragment] }), "schema");
  expectCode(() => decodeServerFrameV2({ ...base, final_chunk: true, eos: true, events: [userEvent({ event_id: "A1", message_id: "A1" })], fragments: [{ event_id: "A1", index: 0, data_base64: "eA==", final: true }] }), "schema");

  const oversizedFragment = { ...fragment, data_base64: Buffer.alloc(MAX_FRAGMENT_BYTES + 1).toString("base64") };
  expectCode(() => validateFragmentSizeV2(oversizedFragment), "size");
  expectCode(() => decodeServerFrameV2(oversizedFragment), "size");
});

test("enforces the 2 MiB boundary for raw decode and both encoders", () => {
  const oversized = { ...version, type: "user_message", id: "U1", ...channel, client_request_id: "R1", text: "x".repeat(MAX_FRAME_BYTES) };
  expectCode(() => decodeClientFrameV2(oversized), "size");
  expectCode(() => encodeClientFrameV2(oversized as never), "size");
  expectCode(() => encodeServerFrameV2({ ...version, type: "protocol_error", code: "too_large", message: "x".repeat(MAX_FRAME_BYTES) } as never), "size");
  const padded = `${" ".repeat(MAX_FRAME_BYTES)}{"protocol_version":2,"type":"ping","id":"Q1","channel_id":"C1","leaf_id":"G1"}`;
  expectCode(() => decodeClientFrameV2(padded), "size");
});

function getUtf8Size(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}
