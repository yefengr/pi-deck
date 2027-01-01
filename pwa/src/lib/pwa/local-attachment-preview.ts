import { FILE_PREVIEW_MAX_BYTES, ATTACHMENT_PREVIEW_MAX_DIMENSION, type AttachmentPreview } from "@pi-air/protocol/session";
import { localVideoPoster, videoHint } from "./video-preview";

const VIDEO_TIMEOUT_MS = 3000;

/** 仅由草稿条目持有；MP4 的显示结果与上传共用，其他视频仅在本地取帧。 */
export type LocalPreview = { previewUrl?: string; poster?: AttachmentPreview; video?: boolean; dispose(): void };

export function localPreview(file: File, changed: () => void): LocalPreview | undefined {
  if (videoHint(file.name, file.type) && typeof document !== "undefined") {
    let disposed = false;
    const preview: LocalPreview = { video: true, dispose() { disposed = true; preview.poster = undefined; } };
    void localVideoPoster(file).then(poster => {
      if (disposed || !poster) return;
      preview.poster = poster;
      changed();
    });
    return preview;
  }
  if (file.size > FILE_PREVIEW_MAX_BYTES) return;
  const video = file.type.startsWith("video/");
  if (!video && !file.type.startsWith("image/")) return;
  if (video && typeof document === "undefined") return;
  let url: string;
  try { url = URL.createObjectURL(file); } catch { return; }
  if (!video) return { previewUrl: url, dispose: () => URL.revokeObjectURL(url) };

  const element = document.createElement("video");
  let pending = true;
  const timeout = window.setTimeout(release, VIDEO_TIMEOUT_MS);
  function release() {
    if (!pending) return;
    pending = false;
    window.clearTimeout(timeout);
    element.onloadeddata = element.onerror = null;
    element.removeAttribute("src");
    element.load();
    URL.revokeObjectURL(url);
  }
  const preview: LocalPreview = { video: true, dispose() {
    release();
    if (preview.previewUrl) URL.revokeObjectURL(preview.previewUrl);
    preview.previewUrl = undefined;
  } };
  element.muted = true;
  element.playsInline = true;
  element.preload = "auto";
  element.onerror = release;
  element.onloadeddata = () => {
    if (!pending) return;
    const { videoWidth: width, videoHeight: height } = element;
    if (!width || !height) { release(); return; }
    try {
      const canvas = document.createElement("canvas");
      const size = Math.min(width, height);
      canvas.width = canvas.height = Math.min(size, ATTACHMENT_PREVIEW_MAX_DIMENSION);
      const context = canvas.getContext("2d");
      if (!context) { release(); return; }
      context.drawImage(element, (width - size) / 2, (height - size) / 2, size, size, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(blob => {
        if (!pending) return;
        release();
        if (!blob) return;
        try { preview.previewUrl = URL.createObjectURL(blob); } catch { return; }
        changed();
      }, "image/jpeg");
    } catch { release(); }
  };
  element.src = url;
  return preview;
}
