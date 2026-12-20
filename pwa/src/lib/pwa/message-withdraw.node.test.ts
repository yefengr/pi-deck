import { expect, test } from "vitest";
import { canRestoreWithdrawDraft, captureWithdrawText, matchesMessageWithdrawReply, withWithdrawPreviews } from "./message-withdraw";

const request = { messageId: "original", sessionId: "session", text: "Original text", channelId: "channel", connectionGeneration: 3, draftKey: "draft" };
const reply = { protocol_version: 2, type: "action_ok", action: "session_message_withdraw", phase: "completed", target_channel_id: "channel",
  session_id: "session", message_id: "original", in_reply_to: "withdraw", draft: { attachments_unavailable: false } } as const;

test("captures displayed metadata, including explicit empty text, ahead of formal text blocks", () => {
  const blocks = [{ type: "text", text: "native attachment note" }] as const;
  expect(captureWithdrawText(blocks, "  shown text\n")).toBe("  shown text\n");
  expect(captureWithdrawText(blocks, "")).toBe("");
});

test("captures only text blocks, in display order, byte-for-byte except for block separation", () => {
  const line = `  ${"字".repeat(140_000)} \t`;
  const actual = captureWithdrawText([
    { type: "text", text: line }, { type: "image", mime_type: "image/png", data: "YWJj", byte_length: 3 }, { type: "text", text: "  second block \n" },
  ]);
  const expected = `${line}\n  second block \n`;
  expect(actual.length).toBe(expected.length);
  expect(actual === expected).toBe(true);
});

test("only matching reusable attachments recover their displayed previews, even with duplicate names and missing files", () => {
  const file = { attachment_id: "first", file_name: "image.png", mime_type: "image/png", byte_length: 4, sha256: "a".repeat(64) };
  const preview = { mime_type: "image/jpeg", data: "YWJj", byte_length: 3, width: 1, height: 1 } as const;
  const other = { ...file, attachment_id: "other" };
  const displayed = [{ ...other, preview }, { ...file, preview: { ...preview, data: "ZGVm" } }];
  expect(withWithdrawPreviews([file], displayed)).toEqual([displayed[1]]);
  const changed = { ...file, sha256: "b".repeat(64) };
  const missing = { ...file, attachment_id: "missing" };
  expect(withWithdrawPreviews([changed, missing], displayed)).toEqual([changed, missing]);
  expect(withWithdrawPreviews([], displayed)).toEqual([]);
  expect(file).not.toHaveProperty("preview");
});

test("withdraw results only match the original operation, target and connection generation", () => {
  const matches = (frame = reply, scope = request) => matchesMessageWithdrawReply(request, "withdraw", frame, scope);
  expect(matches()).toBe(true);
  expect(matches(reply, { ...request, connectionGeneration: 4 })).toBe(false);
  expect(matches(reply, { ...request, channelId: "other" })).toBe(false);
  expect(matches(reply, { ...request, sessionId: "other" })).toBe(false);
  expect(matchesMessageWithdrawReply({ ...request, completed: true }, "withdraw", reply, request)).toBe(false);
  for (const changes of [{ in_reply_to: "old" }, { target_channel_id: "other" }, { session_id: "other" }, { message_id: "other" }]) {
    expect(matchesMessageWithdrawReply(request, "withdraw", { ...reply, ...changes }, request)).toBe(false);
  }
});

test("withdraw errors are associated with the captured request, including connection and reply channel", () => {
  const error = { protocol_version: 2, type: "action_error", action: "session_message_withdraw", target_channel_id: "channel", in_reply_to: "withdraw", error: "session_withdraw_queue_not_empty" } as const;
  expect(matchesMessageWithdrawReply(request, "withdraw", error, request)).toBe(true);
  expect(matchesMessageWithdrawReply(request, "withdraw", { ...error, action: "session_reload" }, request)).toBe(false);
  expect(matchesMessageWithdrawReply(request, "withdraw", { ...error, in_reply_to: "old" }, request)).toBe(false);
  expect(matchesMessageWithdrawReply(request, "withdraw", error, { ...request, connectionGeneration: 4 })).toBe(false);
});

test("restore requires whitespace-only text and no items or in-flight send at completion", () => {
  const empty = { items: [], active: false, committing: false };
  expect(canRestoreWithdrawDraft(" \n\t ", empty)).toBe(true);
  expect(canRestoreWithdrawDraft("typed while waiting", empty)).toBe(false);
  expect(canRestoreWithdrawDraft("", { ...empty, items: ["local attachment"] })).toBe(false);
  expect(canRestoreWithdrawDraft("", { ...empty, active: true })).toBe(false);
  expect(canRestoreWithdrawDraft("", { ...empty, committing: true })).toBe(false);
});
