import { FILE_PREVIEW_MAX_BYTES } from "@pi-air/protocol/session";
import { expect, test } from "vitest";
import { canPreview, presentationMime } from "./file-destination";

const audio = { kind: "audio" } as const;
const opaqueMime = "application/octet-stream";

test.each(["audio/mpeg", "audio/wav", "audio/mp4"])("only presents eligible publication audio as %s", (mime) => {
  expect(presentationMime(audio, mime, true)).toBe(mime);
  expect(presentationMime(audio, mime)).toBe(opaqueMime);
  expect(presentationMime({ kind: "none" }, mime, true)).toBe(opaqueMime);
  expect(canPreview(audio, FILE_PREVIEW_MAX_BYTES + 1, mime, true)).toBe(true);
  expect(canPreview(audio, 1, mime)).toBe(false);
});

test.each(["audio/aac", "audio/x-wav", "Audio/mpeg", "audio/mp4; codecs=mp4a", "video/mp4"])("does not present audio with noncanonical MIME %s", (mime) => {
  expect(presentationMime(audio, mime, true)).toBe(opaqueMime);
  expect(canPreview(audio, 1, mime, true)).toBe(false);
});

test("keeps the ordinary size ceiling and the MP4 exception", () => {
  const text = { kind: "text" } as const;
  const video = { kind: "video" } as const;
  expect(canPreview(text, FILE_PREVIEW_MAX_BYTES)).toBe(true);
  expect(canPreview(text, FILE_PREVIEW_MAX_BYTES + 1)).toBe(false);
  expect(canPreview(video, FILE_PREVIEW_MAX_BYTES + 1)).toBe(true);
  expect(presentationMime(video, "video/mp4")).toBe("video/mp4");
  expect(presentationMime({ kind: "image", width: 1, height: 1 }, "image/png")).toBe("image/png");
});
