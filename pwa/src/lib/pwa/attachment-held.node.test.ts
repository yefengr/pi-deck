import { expect, test, vi } from "vitest";
import type { AttachmentDescriptor } from "@pi-deck/protocol/session";
import {
  createAttachmentBatch, discardIsolatedAttachments, isolateAttachmentBatch, restorableAttachments, restoreIsolatedAttachments,
} from "./attachment-held";
import type { DraftEntry, TargetDraft } from "./attachment-composer-target";

const scope = { deviceId: "computer", endpointId: "endpoint", runtimeInstanceId: "runtime", sessionId: "session",
  selfSenderRef: "owner", channelId: "channel", leafId: null };
const remote: AttachmentDescriptor = { attachment_id: "remote", file_name: "remote.txt", byte_length: 8,
  mime_type: "text/plain", sha256: "a".repeat(64) };
const context = { draftKey: "draft", draftVersion: 1, clientRequestId: "request" };

function fixture() {
  const file = new File(["original"], "local.txt");
  const client = { connect: vi.fn(), disconnect: vi.fn(), receive: vi.fn(), upload: vi.fn(), cancel: vi.fn(async () => undefined),
    cancelAttachment: vi.fn(async () => undefined), release: vi.fn(), dispose: vi.fn() };
  const items = new Map<string, DraftEntry>([
    ["local", { id: "local", file, fileName: file.name, byteLength: file.size, receivedBytes: 0, revision: 0, status: "draft" }],
    ["remote", { id: "remote", fileName: remote.file_name, byteLength: remote.byte_length, receivedBytes: remote.byte_length,
      revision: 0, status: "draft", uploadScope: "original-lease", attachment: remote }],
  ]);
  const draft: TargetDraft = { address: scope, capability: { status: "supported", uploadScope: "original-lease" }, items,
    revision: 0, connection: { key: "target", scope, client, mode: "foreground" } };
  return { draft, items, client, file };
}

test("isolation moves the original collection, and a stale descriptor prevents partial restore", () => {
  const { draft, items, client, file } = fixture();
  expect(createAttachmentBatch(draft, "previous", context, true)).toBe(true);
  const revision = draft.revision;
  expect(isolateAttachmentBatch(draft, "another")).toBeUndefined();
  expect(isolateAttachmentBatch(draft, context.clientRequestId)?.configuration).toEqual({ uploadScope: "original-lease", waiting: true });
  expect(client.upload).not.toHaveBeenCalled();
  expect(client.cancelAttachment).not.toHaveBeenCalled();
  expect(draft.revision).toBe(revision);
  expect(draft.items.size).toBe(0);
  draft.capability = { status: "supported", uploadScope: "another-lease" };
  expect(restorableAttachments(draft, context.clientRequestId)).toBeUndefined();
  expect(restoreIsolatedAttachments(draft, context.clientRequestId)).toBe(false);
  expect(draft.items.size).toBe(0);
  draft.capability = { status: "checking", uploadScope: "original-lease" };
  expect(restoreIsolatedAttachments(draft, context.clientRequestId)).toBe(false);
  draft.capability = { status: "supported", uploadScope: "original-lease" };
  expect(restorableAttachments(draft, context.clientRequestId)).toBe(items);
  expect(restoreIsolatedAttachments(draft, context.clientRequestId)).toBe(true);
  expect(draft.revision).toBe(revision + 1);
  expect(draft.items).toBe(items);
  expect(draft.items.get("local")?.file).toBe(file);
  expect(draft.items.get("remote")?.attachment).toBe(remote);
});

test("discard only releases descriptors no other current or isolated message still references", () => {
  const { draft, items, client } = fixture();
  expect(createAttachmentBatch(draft, "previous", context, true)).toBe(true);
  isolateAttachmentBatch(draft, context.clientRequestId);
  draft.items.set("local edit", { ...items.get("local")!, id: "local edit" });
  draft.items.set("also-remote", { ...items.get("remote")!, id: "also-remote" });
  expect(createAttachmentBatch(draft, "second", { ...context, clientRequestId: "second" }, true)).toBe(true);
  isolateAttachmentBatch(draft, "second");
  draft.items.set("M2", { ...items.get("local")!, id: "M2" });
  expect(discardIsolatedAttachments(draft, context.clientRequestId)).toBe(true);
  expect(discardIsolatedAttachments(draft, context.clientRequestId)).toBe(false);
  expect(client.cancelAttachment).not.toHaveBeenCalled();
  expect(discardIsolatedAttachments(draft, "second")).toBe(true);
  expect(client.cancelAttachment).toHaveBeenCalledExactlyOnceWith("remote", "original-lease");
  expect([...draft.items.keys()]).toEqual(["M2"]);
});
