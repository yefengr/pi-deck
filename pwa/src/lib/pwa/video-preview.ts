import { isMp4Video, type AttachmentPreview } from "@pi-deck/protocol/session";
import { encodeAttachmentPreview } from "./attachment-preview";

const VIDEO_TIMEOUT_MS = 3000;
const inspections = new WeakMap<File, Promise<boolean>>();
const posters = new WeakMap<File, Promise<AttachmentPreview | undefined>>();

/** 仅用于卡片和进入动画，不能让未核验的原件进入播放器。 */
export function videoHint(name: string, mime: string) {
  return mime === "video/mp4" || (!mime || mime === "application/octet-stream") && /\.mp4$/i.test(name);
}

export function localMp4(file: File): Promise<boolean> {
  let pending = inspections.get(file);
  if (!pending) {
    pending = isMp4Video(file.size, async (offset, length) =>
      new Uint8Array(await file.slice(offset, offset + length).arrayBuffer())).catch(() => false);
    inspections.set(file, pending);
  }
  return pending;
}

export async function captureVideoPoster(video: HTMLVideoElement) {
  const duration = Math.round(video.duration * 1000);
  return encodeAttachmentPreview(video, video.videoWidth, video.videoHeight,
    Number.isSafeInteger(duration) && duration > 0 ? duration : undefined);
}

/** 草稿只持有显示用的 JPEG；移除草稿不使同一 File 正在交接的预览失效。 */
export function localVideoPoster(file: File): Promise<AttachmentPreview | undefined> {
  if (typeof document === "undefined") return Promise.resolve(undefined);
  let pending = posters.get(file);
  if (!pending) {
    pending = extract(file).catch(() => undefined);
    posters.set(file, pending);
  }
  return pending;
}

function extract(file: File) {
  return new Promise<AttachmentPreview | undefined>(resolve => {
    let video: HTMLVideoElement | undefined;
    let url: string | undefined;
    let done = false;
    const finish = (poster?: AttachmentPreview) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(poster);
      if (url) URL.revokeObjectURL(url);
      if (video) {
        video.onloadeddata = video.onerror = null;
        video.removeAttribute("src");
        video.load();
      }
    };
    const timer = setTimeout(finish, VIDEO_TIMEOUT_MS);
    void localMp4(file).then(valid => {
      if (done || !valid) return finish();
      video = document.createElement("video");
      video.muted = video.playsInline = true;
      video.preload = "auto";
      video.onerror = () => finish();
      video.onloadeddata = () => {
        if (video && !done) void captureVideoPoster(video).then(finish, () => finish());
      };
      url = URL.createObjectURL(file.slice(0, file.size, "video/mp4"));
      video.src = url;
    }).catch(() => finish());
  });
}
