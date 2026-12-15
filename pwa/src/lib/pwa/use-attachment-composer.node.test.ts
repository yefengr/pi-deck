import { expect, test, vi } from "vitest";
import { getMessages } from "@/lib/i18n";
import { attachmentErrorText, pruneAttachmentPreviews } from "./use-attachment-composer";

test("preview pruning keeps every live target but drops removed and handed-off items", () => {
  const dispose = vi.fn();
  const previews = new Map(["current", "other-target", "removed", "submitted"].map(id => [id, { dispose }]));
  pruneAttachmentPreviews(previews, ["current", "other-target"]);
  expect([...previews.keys()]).toEqual(["current", "other-target"]);
  pruneAttachmentPreviews(previews, ["current", "other-target"]);
  expect(dispose).toHaveBeenCalledTimes(2);
  pruneAttachmentPreviews(previews, []);
  expect(dispose).toHaveBeenCalledTimes(4);
  expect(previews.size).toBe(0);
});

test("attachment errors use fixed bilingual-facing keys, never raw messages", () => {
  const t = getMessages().attachments;
  expect(attachmentErrorText("no_space", t)).toBe(t.noSpace);
  expect(attachmentErrorText("prepare_failed", t)).toBe(t.prepareFailed);
  expect(attachmentErrorText("integrity_mismatch", t)).toBe(t.integrityFailed);
  expect(attachmentErrorText("timeout", t)).toBe(t.timeout);
  expect(attachmentErrorText("not_found", t)).toBe(t.notFound);
  expect(attachmentErrorText("busy", t)).toBe(t.busy);
  expect(attachmentErrorText("unsupported", t)).toBe(t.upgrade);
  expect(attachmentErrorText("invalid_scope", t)).toBe(t.scopeChangedNotice);
  expect(attachmentErrorText("io_error /private/secret token=hidden", t)).toBe(t.writeFailed);
});
