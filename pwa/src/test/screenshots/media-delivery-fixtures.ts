import type { AttachmentPreview, PublishedFileDescriptor } from "@pi-air/protocol/session";
import type { PublishedFilesView, PublishedFileViewState } from "@/components/pwa/published-files-context";
import type { TimelineEvent } from "@/lib/pi-air/protocol-v2/schema";
import portrait from "@/test/fixtures/180x320.mp4?url";
import landscape from "@/test/fixtures/320x180.mp4?url";
import { publicationEvent, readerEventBase, timelineItem } from "./readers-fixtures";
import { videoSample } from "./shared/video-sample";

type VideoSample = Awaited<ReturnType<typeof videoSample>>;
type MediaAsset = {
  file: PublishedFileDescriptor;
  original: Blob;
  preview: NonNullable<PublishedFileViewState["preview"]>;
  sha256?: string;
};

function image(id: string, name: string, original: Blob, width: number, height: number): MediaAsset {
  return {
    file: { publication_id: id, tool_call_id: `publish-${id}`, file_name: name, mime_type: original.type, byte_length: original.size },
    original, preview: { kind: "image", width, height },
  };
}

/** 静帧直接使用视频封面的相同字节，比例、图案与颜色均可对照。 */
function still(id: string, name: string, { data, mime_type, width, height }: AttachmentPreview): MediaAsset {
  return image(id, name, new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: mime_type }), width, height);
}

function clip(id: string, { file, info, preview, sha256 }: VideoSample): MediaAsset {
  return { file: { publication_id: id, tool_call_id: `publish-${id}`, ...info, poster: preview }, original: file, preview: { kind: "video" }, sha256 };
}

export async function portraitPair() {
  const name = "界面动效验收－窄屏开场高亮与导航切换";
  const sample = await videoSample(portrait, `${name}.mp4`);
  return [still("portrait-still", `${name}.jpg`, sample.preview), clip("portrait-clip", sample)] as const;
}

export async function landscapePair() {
  const sample = await videoSample(landscape, "横屏切换演示.mp4");
  return [still("landscape-still", "横屏开场静帧.jpg", sample.preview), clip("landscape-clip", sample)] as const;
}

/** 为折叠组生成不同的实际图像字节，避免复用一张原件冒充 12 件。 */
export async function colorStudy(index: number): Promise<MediaAsset> {
  const width = 320;
  const height = 180;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  const hue = (180 + index * 31) % 360;
  const sky = ctx.createLinearGradient(0, 0, width, height);
  sky.addColorStop(0, `hsl(${hue}, 64%, 25%)`);
  sky.addColorStop(1, `hsl(${hue + 45}, 78%, 72%)`);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#fff4d6";
  ctx.beginPath();
  ctx.arc(50 + index * 17, 48, 17, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = `hsl(${hue + 24}, 54%, 20%)`;
  ctx.beginPath();
  ctx.moveTo(0, 123);
  ctx.lineTo(75 + index * 4, 83);
  ctx.lineTo(158, 122);
  ctx.lineTo(253 - index * 3, 74);
  ctx.lineTo(width, 119);
  ctx.lineTo(width, height);
  ctx.lineTo(0, height);
  ctx.fill();
  const original = await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(new Error("示例色稿未能编码"));
  }, "image/png"));
  const number = String(index).padStart(2, "0");
  return image(`color-study-${number}`, `动效色稿 ${number}.png`, original, width, height);
}

/** 一次独立会话：正式用户、逐件发布、最终正文，再收到 run_end。 */
export function mediaTurn(assets: readonly MediaAsset[], question: string, answer: string) {
  const group = readerEventBase.group_id;
  const events: TimelineEvent[] = [
    { ...readerEventBase, group_id: `${group}-user`, kind: "user", event_id: "media-question", message_id: "media-question",
      origin: "pwa", sender_ref: "reader-owner", delivery: "normal", status: "committed", blocks: [{ type: "text", text: question }] },
    ...assets.map(asset => publicationEvent(asset.file)),
    { ...readerEventBase, kind: "assistant", event_id: "media-answer", status: "complete", blocks: [{ type: "text", text: answer }] },
    { ...readerEventBase, kind: "run_end", event_id: "media-end", status: "complete" },
  ];
  return events.map((event, index) => timelineItem({ ...event, event_seq: index + 1, timestamp: event.timestamp + index * 1000 }));
}

/** 模拟同一会话已在内存中的原件，文件大小、格式和 URL 都来自实际 Blob。 */
export function readyMediaFiles(assets: readonly MediaAsset[]) {
  const states = new Map(assets.map(({ file, original, preview, sha256 }) => [file.publication_id, {
    phase: "ready", receivedBytes: original.size, byteLength: original.size, mimeType: original.type,
    url: URL.createObjectURL(original), preview, sha256,
  } satisfies PublishedFileViewState]));
  const view: PublishedFilesView = {
    scopeToken: {}, active: false, canFetch: true, open: async () => {}, cancel() {}, pin() {}, unpin() {},
    getState: id => states.get(id),
  };
  return { view, dispose: () => states.forEach(state => URL.revokeObjectURL(state.url)) };
}
