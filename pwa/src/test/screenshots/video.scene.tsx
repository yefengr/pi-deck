import { expect } from "vitest";
import { page } from "vitest/browser";
import { ATTACHMENT_METADATA_TYPE } from "@pi-deck/protocol/session";
import { PublishedFilesProvider, type PublishedFilesView } from "@/components/pwa/published-files-context";
import { prepareAttachmentFile } from "@/lib/pwa/attachment-upload-prepare";
import portrait from "@/test/fixtures/180x320.mp4?url";
import landscape from "@/test/fixtures/320x180.mp4?url";
import { sentAttachmentItems } from "./shared/reader-assets";
import { ReaderWorkspace, assistantText, publicationEvent, timelineItem } from "./readers-fixtures";
import { captureScene, prepareScene, renderScene, sceneTest } from "./scenes";

async function sample(src: string, name: string) {
  const file = new File([await (await fetch(src)).blob()], name, { type: "video/mp4" });
  const { sha256, preview } = await prepareAttachmentFile(file);
  if (!preview) throw new Error("示例 MP4 未能提取首帧");
  return { file, sha256, preview, info: { file_name: name, mime_type: file.type, byte_length: file.size } };
}

for (const layout of ["desktop", "mobile"] as const) sceneTest(layout, `${layout}-video`, async () => {
  await prepareScene(layout);
  const original = await sample(portrait, "竖屏样本.mp4");
  const output = await sample(landscape, "横屏样本.mp4");
  const text = "对比一下两种画幅。";
  const items = sentAttachmentItems.map(item => {
    if (item.kind !== "event") return item;
    const { event } = item;
    if (event.kind === "user") return timelineItem({ ...event, blocks: [{ type: "text", text }] });
    if (event.kind !== "custom" || event.event_id !== "sent-meta") return item;
    return timelineItem({ ...event, payload: { custom_type: ATTACHMENT_METADATA_TYPE, data: {
      version: 1, client_request_id: "sent-request", sender_ref: "reader-owner", text,
      attachments: [{ attachment_id: "portrait", ...original.info, preview: original.preview, sha256: original.sha256 }],
    } } });
  });
  items.push(assistantText("这是同一测试图的横屏版本。"), timelineItem(publicationEvent({
    publication_id: "landscape", tool_call_id: "video", ...output.info, poster: output.preview,
  })));
  const url = URL.createObjectURL(output.file);
  const view: PublishedFilesView = {
    scopeToken: {}, active: false, canFetch: true, open: async () => {}, cancel() {}, pin() {}, unpin() {},
    getState: id => id === "landscape" ? { phase: "ready", receivedBytes: output.file.size, url, preview: { kind: "video" },
      mimeType: output.file.type, sha256: output.sha256 } : undefined,
  };
  const render = (value: PublishedFilesView) => renderScene(<PublishedFilesProvider value={value}><ReaderWorkspace items={items} /></PublishedFilesProvider>);
  const screen = await render(view);
  try {
    await expect.poll(() => [...document.querySelectorAll<HTMLImageElement>(".pwa-video-cover img")].map(img => img.naturalWidth)).toEqual([180, 320]);
    document.querySelector(".pwa-user-row")?.scrollIntoView({ block: "start" });
    if (layout === "mobile") await captureScene("mobile-video-cards");
    else await captureScene("desktop-video-cards");
    await page.elementLocator(document.querySelector("button.pwa-video-cover")!).click();
    await expect.poll(() => document.querySelector("video")?.videoWidth).toBe(320);
    const video = document.querySelector("video")!;
    // 从实际播放帧暂停，避免 seek 后 Chromium 的原生缓冲动画落入截图。
    await video.play();
    await expect.poll(() => video.currentTime, { timeout: 8000 }).toBeGreaterThanOrEqual(3);
    video.pause();
    // 原生控件淡入不受页面的减少动效设置影响。
    await new Promise(resolve => setTimeout(resolve, 500));
    if (layout === "mobile") await captureScene("mobile-video-reader");
    else await captureScene("desktop-video-reader");
  } finally { await screen.unmount(); URL.revokeObjectURL(url); }
  const loading = await render({ ...view, getState: id => id === "landscape" ? {
    phase: "reading", byteLength: output.file.size, receivedBytes: Math.floor(output.file.size / 2),
    mimeType: output.file.type, preview: { kind: "video" },
  } : undefined });
  try {
    await page.elementLocator(document.querySelector("button.pwa-video-cover")!).click();
    await expect.element(page.getByText(/\d+%/).filter({ hasText: /获取/ })).toBeVisible();
    if (layout === "mobile") await captureScene("mobile-video-loading");
    else await captureScene("desktop-video-loading");
  } finally { await loading.unmount(); }
});
