import { afterEach, expect, test, vi } from "vitest";
import { ColdAttachmentDraft } from "./cold-attachment-draft";
import { localPreview } from "./local-attachment-preview";
import { prepareAttachmentFile } from "./attachment-upload-prepare";
import sample from "@/test/fixtures/180x320.mp4?url";

// ffmpeg 测试色块（32×16、两帧、VP8），无需系统媒体权限或外部视频源。
const red = "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHLTbuMU6uEElTDZ1OsggEY7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmpSrXsYMPQkBNgIxMYXZmNjMuMS4xMDFXQYxMYXZmNjMuMS4xMDEWVK5ryK4BAAAAAAAAP9eBAXPFiLjmtbGstTdLnIEAIrWcg3VuZIiBAIaFVl9WUDiDgQEj44OEAmJaAOCQsIEguoEQmoECVbCEVbmBARJUw2fWc3OfY8CAZ8iZRaOHRU5DT0RFUkSHjExhdmY2My4xLjEwMXNzsWPAi2PFiLjmtbGstTdLZ8igRaOHRU5DT0RFUkSHk0xhdmM2My4xLjEwMSBsaWJ2cHgfQ7Z12eeBAKO9gQAAgPACAJ0BKiAAEAAARwiFhYiFhIgCAgJ1qgP4A/oCCgIdwP79bvP/45k3MMT/jm3/8WE8DijI//FRAKOVgQAoALEBAAUQrAAYABhYL/QACEAA";
const movie = new File([Uint8Array.from(atob(red), c => c.charCodeAt(0))], "clip.webm", { type: "video/webm" });

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

test("a real video frame becomes a static local image without playback or changing the draft version", async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play");
  const changed = vi.fn();
  const draft = new ColdAttachmentDraft(changed);
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  try {
    draft.addFiles([movie]);
    const version = draft.version;
    expect(draft.items()[0].previewUrl).toBeUndefined();
    await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce(), { timeout: 3500 });
    expect(draft.version).toBe(version);
    expect(draft.getFiles()[0]).toBe(movie);
    expect(play).not.toHaveBeenCalled();
    const tile = draft.items()[0];
    expect(tile.video).toBe(true);
    const img = new Image();
    img.src = tile.previewUrl!;
    await img.decode();
    expect([img.naturalWidth, img.naturalHeight]).toEqual([16, 16]);
    const context = document.createElement("canvas").getContext("2d")!;
    context.drawImage(img, 0, 0);
    expect(context.getImageData(0, 0, 1, 1).data[0]).toBeGreaterThan(230);
    expect(revoke).toHaveBeenCalledTimes(1);
    draft.remove(tile.id);
    expect(revoke).toHaveBeenCalledWith(img.src);
  } finally { draft.clear(); }
});

test("empty MIME MP4 keeps a portrait frame through draft disposal and upload retries", async () => {
  const file = new File([await (await fetch(sample)).blob()], "clip.MP4");
  const encode = vi.spyOn(HTMLCanvasElement.prototype, "toBlob");
  const changed = vi.fn();
  const draft = localPreview(file, changed)!;
  expect(draft.video).toBe(true);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce(), { timeout: 3500 });
  const frame = draft.poster;
  draft.dispose();
  const prepared = await prepareAttachmentFile(file);
  expect(prepared.preview).toMatchObject({ width: 180, height: 320, duration_ms: 12000 });
  expect(frame).toBe(prepared.preview);
  expect((await prepareAttachmentFile(file)).preview).toEqual(prepared.preview);
  expect(encode).toHaveBeenCalledOnce();
});

test("undecodable video releases the source and leaves an ordinary file", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const changed = vi.fn();
  const preview = localPreview(new File(["bad"], "invalid.webm", { type: "video/webm" }), changed)!;
  await vi.waitFor(() => expect(revoke).toHaveBeenCalledOnce());
  preview.dispose();
  expect(revoke).toHaveBeenCalledOnce();
  expect(preview.previewUrl).toBeUndefined();
  expect(changed).not.toHaveBeenCalled();
});

test.each(["dispose", "timeout"])("late canvas completion after %s cannot create a stale cover", async mode => {
  const changed = vi.fn();
  const create = vi.spyOn(URL, "createObjectURL");
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const encode = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const preview = localPreview(movie, changed)!;
  try {
    await vi.waitFor(() => expect(encode).toHaveBeenCalledOnce());
    if (mode === "dispose") preview.dispose();
    else vi.advanceTimersByTime(3000);
    expect(revoke).toHaveBeenCalledOnce();
    encode.mock.calls[0]![0](new Blob(["late"]));
    expect(create).toHaveBeenCalledOnce();
    expect(changed).not.toHaveBeenCalled();
  } finally { preview.dispose(); }
});
