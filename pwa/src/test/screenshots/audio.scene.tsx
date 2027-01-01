import { useState } from "react";
import { expect } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { PublishedFileDescriptor } from "@pi-air/protocol/session";
import { PublishedFilesProvider, type PublishedFilesView, type PublishedFileViewState } from "@/components/pwa/published-files-context";
import { getMessages } from "@/lib/i18n";
import { hashFile } from "@/lib/pwa/file-storage";
import { colorStudy, landscapePair, mediaTurn, readyMediaFiles } from "./media-delivery-fixtures";
import { ReaderWorkspace, assistantText, publicationEvent, timelineItem } from "./readers-fixtures";
import { captureScene, prepareScene, renderScene, sceneTest } from "./scenes";

const AUDIO_ID = "silent-audio";
const AUDIO_NAME = "工作区导航验收－桌面分栏与移动端抽屉切换的静音样本－保留格式后缀和操作按钮.wav";
const SAMPLE_SECONDS = 12;
const SILENT_WAV_SHA256 = "ecce058691178795acf7f5b148d1478adc1d77a67048f2792e11907c5b792d5f";
const noop = () => {};

// 12 秒单声道 8 kHz、16 位 PCM。除 WAV 文件头外全零，不含录音、音乐或远程资源。
async function silentSample() {
  const rate = 8_000;
  const header = 44;
  const samples = new Uint8Array(rate * SAMPLE_SECONDS * 2 + header);
  const view = new DataView(samples.buffer);
  const tag = (offset: number, text: string) => samples.set(new TextEncoder().encode(text), offset);
  tag(0, "RIFF"); view.setUint32(4, samples.length - 8, true);
  tag(8, "WAVEfmt "); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  tag(36, "data"); view.setUint32(40, samples.length - header, true);
  const original = new Blob([samples], { type: "audio/wav" });
  const sha256 = await hashFile(original);
  expect(sha256).toBe(SILENT_WAV_SHA256);
  const file = {
    publication_id: AUDIO_ID, tool_call_id: "publish-silent-audio", file_name: AUDIO_NAME,
    mime_type: original.type, byte_length: original.size,
  } satisfies PublishedFileDescriptor;
  return { file, original, sha256, preview: { kind: "audio" } as const };
}

function AudioWorkspace({ sample, url, ready }: { sample: Awaited<ReturnType<typeof silentSample>>; url: string; ready: Promise<void> }) {
  const [token] = useState(() => ({}));
  const [state, setState] = useState<PublishedFileViewState>();
  const { file, sha256, preview } = sample;
  const [items] = useState(() => [assistantText("这是一段静音验收样本，可以在原卡片试听，也可以单独下载。"), timelineItem(publicationEvent(file))]);
  const view: PublishedFilesView = {
    scopeToken: token, active: false, canFetch: true, open: async () => {}, pin: noop, unpin: noop, cancel: noop,
    getState: id => id === AUDIO_ID ? state : undefined,
    listen: () => {
      const opening = { phase: "idle", intent: "view", receivedBytes: 0, stream: { audio: true, stage: "opening" } } as const;
      setState(opening);
      // 暂停在准备态便于取景；这之后的播放明确是已校验的整件缓存命中，不是 Range 流。
      void ready.then(() => setState(current => current === opening ? {
        phase: "ready", intent: "view", receivedBytes: file.byte_length, byteLength: file.byte_length,
        mimeType: file.mime_type, url, sha256, preview, stream: { audio: true, localUrl: url },
      } : current));
    },
    closePlayback: () => setState(current => current && { ...current, stream: undefined }),
  };
  return <PublishedFilesProvider value={view}><ReaderWorkspace items={items} /></PublishedFilesProvider>;
}

for (const layout of ["desktop", "mobile"] as const) {
  sceneTest(layout, `${layout}-published-audio`, async () => {
    await prepareScene(layout);
    const sample = await silentSample();
    const url = URL.createObjectURL(sample.original);
    const ready = Promise.withResolvers<void>();
    const screen = await renderScene(<AudioWorkspace sample={sample} url={url} ready={ready.promise} />);
    try {
      const { common, files } = getMessages();
      const card = page.getByRole("article", { name: AUDIO_NAME, exact: true });
      const listen = card.getByRole("button", { name: `${files.listen} ${AUDIO_NAME}`, exact: true });
      const audio = () => card.element().querySelector("audio");
      await expect.element(listen).toBeVisible();
      const downloadButton = card.getByRole("button", { name: files.download, exact: true });
      await expect.element(downloadButton).toBeEnabled();
      for (const button of [listen, downloadButton]) {
        const { width, height } = button.element().getBoundingClientRect();
        expect(Math.min(width, height)).toBeGreaterThanOrEqual(44);
      }
      const name = card.element().querySelector(".pwa-published-name")!;
      expect(name.getAttribute("title")).toBe(AUDIO_NAME);
      expect(name.querySelector(".pwa-published-extension")?.textContent).toBe(".wav");
      if (layout === "mobile") {
        const stem = name.querySelector(".pwa-published-slot")!;
        expect(stem.scrollWidth).toBeGreaterThan(stem.clientWidth);
      }
      expect(audio()).toBeNull();
      if (layout === "mobile") await captureScene("mobile-published-audio-card");
      else await captureScene("desktop-published-audio-card");

      if (layout === "desktop") {
        (listen.element() as HTMLButtonElement).focus();
        await userEvent.keyboard("{Enter}");
      } else await listen.click();
      await expect.element(card.getByRole("status").filter({ hasText: files.preparingMedia })).toBeVisible();
      await expect.element(card.getByRole("button", { name: `${common.cancel} ${AUDIO_NAME}`, exact: true })).toBeEnabled();
      expect(audio()).toBeNull();
      if (layout === "mobile") await captureScene("mobile-published-audio-opening");
      else await captureScene("desktop-published-audio-opening");

      ready.resolve();
      await expect.poll(() => audio()?.duration).toBe(SAMPLE_SECONDS);
      const player = audio()!;
      expect(player.controls).toBe(true);
      expect(player.getAttribute("aria-label")).toBe(AUDIO_NAME);
      await player.play();
      await expect.poll(() => player.currentTime).toBeGreaterThan(0);
      player.pause();
      player.currentTime = 4;
      await expect.poll(() => !player.seeking && player.currentTime).toBe(4);
      const download = card.getByRole("link", { name: files.download, exact: true });
      await expect.element(download).toHaveAttribute("download", AUDIO_NAME);
      const controls = card.element().querySelector(".pwa-published-controls")!.getBoundingClientRect();
      const cardRect = card.element().getBoundingClientRect();
      const playerRect = player.getBoundingClientRect();
      expect(playerRect.top).toBeGreaterThanOrEqual(controls.bottom);
      expect(playerRect.left).toBeGreaterThanOrEqual(cardRect.left);
      expect(playerRect.right).toBeLessThanOrEqual(cardRect.right);
      expect(document.querySelector(".pwa-file-reader")).toBeNull();
      if (layout === "mobile") await captureScene("mobile-published-audio-expanded");
      else await captureScene("desktop-published-audio-expanded");

      await card.getByRole("button", { name: `${files.collapseAudio} ${AUDIO_NAME}`, exact: true }).click();
      await expect.element(listen).toBeVisible();
      expect(audio()).toBeNull();
      expect(player.getAttribute("src")).toBeNull();
      expect(document.querySelector(".pwa-file-reader")).toBeNull();
      await expect.element(download).toBeVisible();
    } finally { await screen.unmount(); URL.revokeObjectURL(url); }
  });

  sceneTest(layout, `${layout}-media-audio-separates`, async () => {
    await prepareScene(layout);
    const [still, video] = await landscapePair();
    const [audio, next, last] = await Promise.all([silentSample(), colorStudy(1), colorStudy(2)]);
    const { view, dispose } = readyMediaFiles([still, video, next, last]);
    const screen = await renderScene(<PublishedFilesProvider value={{ ...view, listen: noop }}>
      <ReaderWorkspace items={mediaTurn([still, video, audio, next, last], "交付完整素材。", "静音试听卡分隔两组图像和视频素材。")} />
    </PublishedFilesProvider>);
    try {
      const rows = () => Array.from(document.querySelectorAll(`.pwa-media-group, [data-publication-id="${AUDIO_ID}"]`), row =>
        row.classList.contains("pwa-media-group") ? Array.from(row.querySelectorAll<HTMLElement>("[data-media-key]"), tile => tile.dataset.publicationId) : [AUDIO_ID]);
      await expect.poll(rows).toEqual([[still.file.publication_id, video.file.publication_id], [AUDIO_ID], [next.file.publication_id, last.file.publication_id]]);
      expect(document.querySelector("audio, video")).toBeNull();
    } finally { await screen.unmount(); dispose(); }
  });
}
