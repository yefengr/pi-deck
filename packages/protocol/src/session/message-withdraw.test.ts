import { describe, expect, test } from "vitest";
import {
  ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_FILE_BYTES, MAX_FRAME_BYTES,
  SESSION_WITHDRAW_BUSY, SESSION_WITHDRAW_FAILED, SESSION_WITHDRAW_INVALID_TARGET,
  SESSION_WITHDRAW_QUEUE_NOT_EMPTY, clientFrameTypes, decodeClientFrameV2,
  decodeServerFrameV2, encodeClientFrameV2, encodeServerFrameV2,
} from "./index.js";

const request = {
  protocol_version: 2 as const, type: "session_message_withdraw" as const, id: "withdraw-1",
  channel_id: "channel-1", session_id: "session-1", leaf_id: "leaf-1", message_id: "user-marker-1",
};
const reply = {
  protocol_version: 2 as const, type: "action_ok" as const, action: "session_message_withdraw" as const,
  target_channel_id: request.channel_id, in_reply_to: request.id, session_id: request.session_id,
  message_id: request.message_id,
};
const attachment = {
  attachment_id: "attachment-1", file_name: "设计.png", mime_type: "image/png" as const,
  byte_length: 10, sha256: "a".repeat(64),
};
const draft = { attachments_unavailable: false };
const completed = { ...reply, phase: "completed" as const, draft };

function omit(value: Record<string, unknown>, field: string): Record<string, unknown> {
  const result = { ...value };
  delete result[field];
  return result;
}

describe("message withdrawal strict contract", () => {
  test("requires an explicit current-session user message target without adding compatibility fields", () => {
    expect(clientFrameTypes.has(request.type)).toBe(true);
    expect(decodeClientFrameV2(encodeClientFrameV2(request))).toEqual(request);
    expect(decodeClientFrameV2({ ...request, leaf_id: null })).toEqual({ ...request, leaf_id: null });
    for (const field of Object.keys(request)) {
      expect(() => decodeClientFrameV2(omit(request, field)), field).toThrow();
    }
    for (const field of ["id", "channel_id", "session_id", "leaf_id", "message_id"]) {
      expect(() => decodeClientFrameV2({ ...request, [field]: "" }), field).toThrow();
    }
    for (const extra of [{ target_id: "legacy" }, { summarize: true }, { text: "auto resend" },
      { author: "other-owner" }, { source_path: "/private/session" }, { extra: true }]) {
      expect(() => decodeClientFrameV2({ ...request, ...extra })).toThrow();
    }
    expect(() => decodeServerFrameV2(request)).toThrow();
  });

  test.each(["accepted", "cancelled"] as const)("keeps %s receipts closed and free of draft data", (phase) => {
    const frame = { ...reply, phase };
    expect(decodeServerFrameV2(encodeServerFrameV2(frame))).toEqual(frame);
    expect(() => decodeClientFrameV2(frame)).toThrow();
    expect(() => decodeServerFrameV2({ ...frame, draft })).toThrow();
    expect(() => decodeServerFrameV2({ ...frame, leaf_id: "new-leaf" })).toThrow();
  });

  test("requires an associated terminal receipt and an explicit safe draft", () => {
    expect(decodeServerFrameV2(encodeServerFrameV2(completed))).toEqual(completed);
    for (const field of Object.keys(completed)) {
      expect(() => decodeServerFrameV2(omit(completed, field)), field).toThrow();
    }
    for (const field of Object.keys(draft)) {
      expect(() => decodeServerFrameV2({ ...completed, draft: omit(draft, field) }), field).toThrow();
    }
    for (const extra of [{ text: "do not resend the loaded body" }, { editorText: "raw SDK content" }, { source_path: "/private/original" },
      { original_message: {} }, { extra: true }]) {
      expect(() => decodeServerFrameV2({ ...completed, ...extra })).toThrow();
      expect(() => decodeServerFrameV2({ ...completed, draft: { ...draft, ...extra } })).toThrow();
    }
    expect(() => decodeServerFrameV2({ ...completed, phase: "failed" })).toThrow();
    expect(() => decodeServerFrameV2({ ...completed, draft: { ...draft, attachments_unavailable: "yes" } })).toThrow();
  });

  test("can complete navigation even when all or some attachments need reselection", () => {
    for (const attachments_unavailable of [true, false]) {
      const fields = { ...draft, attachments_unavailable, attachments: { upload_scope: "current-scope", items: [attachment] } };
      expect(decodeServerFrameV2({ ...completed, draft: fields })).toEqual({ ...completed, draft: fields });
    }
    const missing = { ...completed, draft: { attachments_unavailable: true } };
    expect(decodeServerFrameV2(missing)).toEqual(missing);
    expect(() => decodeServerFrameV2({ ...completed, draft: { ...draft, attachments: [attachment] } })).toThrow();
    for (const attachments of [
      { items: [attachment] }, { upload_scope: "", items: [attachment] }, { upload_scope: "scope", items: [] },
      { upload_scope: "scope", items: [attachment, attachment] },
      { upload_scope: "scope", items: [{ ...attachment, source_path: "/private/original" }] },
      { upload_scope: "scope", items: [{ ...attachment, byte_length: -1 }] },
      { upload_scope: "scope", items: [{ ...attachment, preview: {} }] },
      { upload_scope: "scope", items: Array.from({ length: ATTACHMENT_MAX_COUNT + 1 }, (_, i) => ({ ...attachment, attachment_id: `a-${i}` })) },
      { upload_scope: "scope", items: Array.from({ length: 3 }, (_, i) => ({ ...attachment, attachment_id: `a-${i}`, byte_length: ATTACHMENT_MAX_FILE_BYTES })) },
    ]) {
      expect(() => decodeServerFrameV2({ ...completed, draft: { ...draft, attachments } })).toThrow();
    }
  });

  test("keeps completion receipts small without duplicating message bodies or previews", () => {
    const fields = { ...draft, attachments: { upload_scope: "scope", items: Array.from({ length: ATTACHMENT_MAX_COUNT },
      (_, index) => ({ ...attachment, attachment_id: `attachment-${index}`, file_name: "文".repeat(255) })) } };
    const frame = { ...completed, draft: fields };
    const bytes = encodeServerFrameV2(frame);
    expect(bytes.byteLength).toBeLessThan(32 * 1024);
    expect(decodeServerFrameV2(bytes)).toEqual(frame);
    const oversized = JSON.stringify({ ...completed, extra: "x".repeat(MAX_FRAME_BYTES) });
    expect(() => decodeServerFrameV2(oversized)).toThrow();
  });

  test.each([SESSION_WITHDRAW_BUSY, SESSION_WITHDRAW_QUEUE_NOT_EMPTY, SESSION_WITHDRAW_INVALID_TARGET, SESSION_WITHDRAW_FAILED])(
    "uses existing directed action errors for %s", (error) => {
      const { session_id: _session, message_id: _message, ...base } = reply;
      const frame = { ...base, type: "action_error" as const, error };
      expect(decodeServerFrameV2(encodeServerFrameV2(frame))).toEqual(frame);
      expect(() => decodeServerFrameV2({ ...frame, draft })).toThrow();
    },
  );
});
