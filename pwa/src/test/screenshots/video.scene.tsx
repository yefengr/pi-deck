import { expect } from "vitest";
import { page } from "vitest/browser";
import { ATTACHMENT_METADATA_TYPE } from "@pi-air/protocol/session";
import { PublishedFilesProvider, type PublishedFilesView } from "@/components/pwa/published-files-context";
import { getMessages } from "@/lib/i18n";
import portrait from "@/test/fixtures/180x320.mp4?url";
import landscape from "@/test/fixtures/320x180.mp4?url";
import { sentAttachmentItems } from "./shared/reader-assets";
import { videoSample } from "./shared/video-sample";
import { ReaderWorkspace, assistantText, publicationEvent, timelineItem } from "./readers-fixtures";
import { captureScene, prepareScene, renderScene, sceneTest } from "./scenes";

for (const layout of ["desktop", "mobile"] as const) sceneTest(layout, `${layout}-video`, async () => {
  await prepareScene(layout);
  const original = await videoSample(portrait, "竖屏样本.mp4");
  const output = await videoSample(landscape, "横屏样本.mp4");
  const { files } = getMessages();
  const play = page.getByRole("button", { name: `${files.playVideo} ${output.info.file_name}`, exact: true });
  const reader = page.getByRole(layout === "desktop" ? "region" : "dialog", { name: output.info.file_name, exact: true });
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
    await play.click();
    await expect.element(reader).toBeVisible();
    await expect.poll(() => reader.element().querySelector("video")?.videoWidth).toBe(320);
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
    phase: "reading", byteLength: output.file.size, receivedBytes: Math.ceil(output.file.size / 2),
    mimeType: output.file.type, preview: { kind: "video" },
  } : undefined });
  try {
    await play.click();
    await expect.element(reader.getByRole("status").filter({ hasText: "50%" })).toBeVisible();
    if (layout === "mobile") await captureScene("mobile-video-loading");
    else await captureScene("desktop-video-loading");
  } finally { await loading.unmount(); }
});
