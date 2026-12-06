import { expect, test, vi } from "vitest";
import { ATTACHMENT_MAX_COUNT, ATTACHMENT_MAX_FILE_BYTES, ATTACHMENT_MAX_MESSAGE_BYTES } from "@pi-deck/protocol/session";
import { ColdAttachmentDraft, validateAttachmentFiles } from "./cold-attachment-draft";
const file = (name: string, type = "text/plain") => new File(["original"], name, { type });
test("cold files keep identity and order; rejected batches change nothing", () => {
  const draft = new ColdAttachmentDraft();
  const files = [file("one"), file("two")];
  expect(draft.addFiles(files)).toBeNull();
  expect(draft.getFiles()[0]).toBe(files[0]);
  expect(draft.getFiles()).toEqual(files);
  const version = draft.version;
  expect(draft.addFiles([file("three"), file("bad\nname")])).toBe("invalid_file");
  expect(draft.version).toBe(version);
  expect(draft.getFiles()).toEqual(files);
  draft.remove(draft.items()[0].id);
  expect(draft.getFiles()).toEqual([files[1]]);
});
test("protocol count, individual and total byte limits are enforced before adding", () => {
  const fake = (size: number) => ({ name: "file", size }) as File;
  expect(validateAttachmentFiles(Array.from({ length: ATTACHMENT_MAX_COUNT + 1 }, () => fake(0)))).toBe("too_many");
  expect(validateAttachmentFiles([fake(ATTACHMENT_MAX_FILE_BYTES + 1)])).toBe("too_large");
  expect(validateAttachmentFiles([fake(1)], [{ byteLength: ATTACHMENT_MAX_MESSAGE_BYTES }])).toBe("total_too_large");
});
test("image blob previews are created locally and revoked on remove or clear", () => {
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:one").mockReturnValueOnce("blob:two");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  try {
    const draft = new ColdAttachmentDraft();
    draft.addFiles([file("one.png", "image/png"), file("two.jpg", "image/jpeg"), file("text.txt")]);
    expect(create).toHaveBeenCalledTimes(2);
    expect(draft.items()[0].previewUrl).toBe("blob:one");
    draft.remove(draft.items()[0].id);
    expect(revoke.mock.calls).toEqual([["blob:one"]]);
    draft.clear(); draft.clear();
    expect(revoke.mock.calls).toEqual([["blob:one"], ["blob:two"]]);
    expect(draft.getFiles()).toEqual([]);
  } finally { vi.restoreAllMocks(); }
});
