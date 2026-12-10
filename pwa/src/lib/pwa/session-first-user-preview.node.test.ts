import { expect, test } from "vitest";
import {
  ATTACHMENT_MESSAGE_TYPE,
  ATTACHMENT_METADATA_TYPE,
  type AttachmentMetadata,
  type TimelineEvent,
} from "../pi-deck/protocol-v2/schema";
import { deriveFirstUserPreview } from "./session-first-user-preview";

function base(seq: number) {
  return { event_id: `event-${seq}`, event_seq: seq, session_id: "session", leaf_id: null, timestamp: seq };
}

function user(seq: number, text: string, sender_ref?: string): Extract<TimelineEvent, { kind: "user" }> {
  return { ...base(seq), kind: "user", group_id: "group", message_id: `message-${seq}`,
    blocks: [{ type: "text", text }], origin: sender_ref ? "pwa" : "extension", sender_ref, delivery: "normal", status: "committed" };
}

function metadata(seq: number, text: string): TimelineEvent {
  const data: AttachmentMetadata = { version: 1, client_request_id: "request", sender_ref: "owner", text,
    attachments: [{ attachment_id: "file", file_name: "report.pdf", mime_type: "application/pdf", byte_length: 4, sha256: "a".repeat(64) }] };
  return { ...base(seq), kind: "custom", truncated: false, payload: { custom_type: ATTACHMENT_METADATA_TYPE, data } };
}

function binding(seq: number, messageId: string, sender = "owner"): TimelineEvent {
  return { ...base(seq), kind: "custom", truncated: false, payload: { custom_type: ATTACHMENT_MESSAGE_TYPE,
    data: { version: 1, client_request_id: "request", sender_ref: sender, message_id: messageId } } };
}

const pick = (events: TimelineEvent[]) => deriveFirstUserPreview(events).firstUserPreview;

test("uses the first readable formal user body, on one line without truncating sentences", () => {
  const text = "First sentence. The second sentence is longer than an old sidebar limit. ".repeat(4).trim();
  const assistant: TimelineEvent = { ...base(1), kind: "assistant", group_id: "group", status: "complete", blocks: [{ type: "text", text: "assistant" }] };
  const imageOnly = { ...user(3, ""), blocks: [{ type: "image", mime_type: "image/png", data: "AAAA", byte_length: 3 }] } satisfies TimelineEvent;
  expect(pick([assistant, user(2, "#  \n  **"), imageOnly, user(4, `## **${text}**\nnext line`), user(5, "later")])).toBe(`${text} next line`);
  expect(pick([user(1, "Saved conversation")])).toBe("Saved conversation");
});

test("does not take a user message beyond a missing formal prefix", () => {
  expect(pick([user(2, "cached tail")])).toBeUndefined();
  expect(pick([user(1, " "), user(3, "later after a gap")])).toBeUndefined();
  expect(pick([user(1, "actual beginning"), user(3, "after a separate gap")])).toBe("actual beginning");
  expect(pick([{ ...user(1, "unsequenced"), event_seq: undefined }])).toBeUndefined();
});

test("waits for a valid attachment binding and uses only the sidecar body once bound", () => {
  const content = "Keep reference.md in the actual prompt";
  const sidecar = metadata(1, content);
  const projected = user(2, `${content}\nreport.pdf`, "owner");
  expect(pick([sidecar, projected])).toBeUndefined();
  expect(pick([sidecar, projected, binding(3, projected.message_id, "other-owner")])).toBeUndefined();
  expect(pick([sidecar, projected, binding(3, projected.message_id)])).toBe(content);
  expect(pick([sidecar, user(2, "I wrote report.pdf here", "owner")])).toBe("I wrote report.pdf here");
  expect(pick([sidecar, user(2, "report.pdf", "other-owner")])).toBe("report.pdf");
});

test("skips only the attached filename and keeps the same literal filename in genuine text", () => {
  const attached = user(2, "report.pdf", "owner");
  const next = user(3, "report.pdf", "owner");
  const sidecar = metadata(1, "");
  expect(pick([sidecar, attached])).toBeUndefined();
  expect(pick([sidecar, attached, next, binding(4, attached.message_id)])).toBe("report.pdf");
  expect(pick([sidecar, attached, user(3, "First real user text", "owner")])).toBe("First real user text");
});
