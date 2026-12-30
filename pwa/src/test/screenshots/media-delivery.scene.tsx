import { expect } from "vitest";
import { page } from "vitest/browser";
import { PublishedFilesProvider } from "@/components/pwa/published-files-context";
import { getMessages } from "@/lib/i18n";
import { colorStudy, landscapePair, mediaTurn, portraitPair, readyMediaFiles } from "./media-delivery-fixtures";
import { ReaderWorkspace } from "./readers-fixtures";
import { captureScene, prepareScene, renderScene, sceneTest } from "./scenes";

const GROUP = ".pwa-media-group";
const TILES = `${GROUP} [data-media-key]`;
const FOLDED_COUNT = 8;
const BATCH_SIZE = 12;
const PUBLICATION = (id: string) => `[data-publication-id="${id}"]`;

type Assets = Parameters<typeof mediaTurn>[0];

async function withMedia(assets: Assets, question: string, answer: string, inspect: () => Promise<void>) {
  const { view, dispose } = readyMediaFiles(assets);
  try {
    const screen = await renderScene(<PublishedFilesProvider value={view}>
      <ReaderWorkspace items={mediaTurn(assets, question, answer)} />
    </PublishedFilesProvider>);
    try { await inspect(); }
    finally { await screen.unmount(); }
  } finally { dispose(); }
}

async function waitForFrames(tiles: string, count: number) {
  await expect.poll(() => [...document.querySelectorAll<HTMLImageElement>(`${tiles} img`)]
    .filter(img => img.naturalWidth > 0).length).toBe(count);
}

for (const layout of ["desktop", "mobile"] as const) {
  sceneTest(layout, `${layout}-media-single`, async () => {
    await prepareScene(layout);
    const pair = await portraitPair();
    const sizes: Array<{ width: number; height: number }> = [];
    for (const [index, asset] of pair.entries()) {
      await withMedia([asset], "交付窄屏开场的素材。", "这里是窄屏开场的竖屏素材。", async () => {
        const selector = PUBLICATION(asset.file.publication_id);
        await waitForFrames(selector, 1);
        const card = document.querySelector(selector)!;
        const frame = card.querySelector(".pwa-media-card-frame")!;
        const { width, height } = frame.getBoundingClientRect();
        sizes.push({ width, height });
        expect(height).toBe(420);
        expect(width / height).toBeCloseTo(9 / 16);
        await expect.element(page.elementLocator(card).getByRole("link", { name: getMessages().files.download, exact: true })).toBeVisible();
        if (index === 0) {
          if (layout === "mobile") await captureScene("mobile-media-single-image");
          else await captureScene("desktop-media-single-image");
        } else if (layout === "mobile") await captureScene("mobile-media-single-video");
        else await captureScene("desktop-media-single-video");
      });
    }
    expect(sizes[0]).toEqual(sizes[1]);
  });

  sceneTest(layout, `${layout}-media-mixed`, async () => {
    await prepareScene(layout, { appearance: layout === "mobile" ? "dark" : "light" });
    const [portrait] = await portraitPair();
    const [landscape, video] = await landscapePair();
    const assets = [portrait, video, landscape];
    await withMedia(assets, "把三份开场素材发到对话里。", "已交付两张静帧和一个横屏短片。", async () => {
      await waitForFrames(TILES, assets.length);
      expect([...document.querySelectorAll<HTMLElement>(TILES)].map(tile => tile.dataset.publicationId))
        .toEqual(assets.map(asset => asset.file.publication_id));
      await expect.element(page.getByText(getMessages().files.mediaCount(2, 1), { exact: true })).toBeVisible();
      if (layout === "mobile") await captureScene("mobile-media-mixed");
      else await captureScene("desktop-media-mixed");
    });
  });

  sceneTest(layout, `${layout}-media-batch`, async () => {
    await prepareScene(layout, { appearance: layout === "mobile" ? "dark" : "light" });
    const [still, video] = await landscapePair();
    const studies = await Promise.all(Array.from({ length: BATCH_SIZE - 2 }, (_, index) => colorStudy(index + 1)));
    const assets = [still, video, ...studies];
    await withMedia(assets, "把这批动效素材一起交付。", "本轮交付 12 份素材，可按原顺序逐项对照。", async () => {
      const { common, files } = getMessages();
      await waitForFrames(TILES, FOLDED_COUNT);
      const group = page.elementLocator(document.querySelector(GROUP)!);
      const expand = group.getByRole("button", { name: files.expandMedia(BATCH_SIZE - FOLDED_COUNT), exact: true });
      await expect.element(expand).toHaveTextContent("+4");
      await expect.element(group.getByText(files.mediaCount(BATCH_SIZE - 1, 1), { exact: true })).toBeVisible();
      if (layout === "mobile") await captureScene("mobile-media-folded");
      else await captureScene("desktop-media-folded");

      await group.getByRole("button", { name: files.fileList, exact: true }).click();
      const list = page.getByRole("dialog", { name: files.fileList, exact: true });
      await expect.element(list).toBeVisible();
      expect([...list.element().querySelectorAll<HTMLElement>("[data-list-file]")].map(row => row.dataset.listFile))
        .toEqual(assets.map(asset => asset.file.publication_id));
      const last = assets.at(-1)!.file;
      const download = list.getByRole("link", { name: `${files.download} ${last.file_name}`, exact: true });
      await expect.element(download).toHaveAttribute("download", last.file_name);
      download.element().scrollIntoView({ block: "nearest" });
      if (layout === "mobile") await captureScene("mobile-media-list");
      else await captureScene("desktop-media-list");

      await list.getByRole("button", { name: common.close, exact: true }).click();
      await expect.element(list).not.toBeInTheDocument();
      await expect.element(expand).toBeVisible();
      await expand.click();
      await waitForFrames(TILES, BATCH_SIZE);
      await page.getByRole("button", { name: files.collapseMedia, exact: true }).click();
      await waitForFrames(TILES, FOLDED_COUNT);

      const first = `${GROUP} ${PUBLICATION(still.file.publication_id)} button`;
      await page.elementLocator(document.querySelector(first)!).click();
      const role = layout === "desktop" ? "region" : "dialog";
      const reader = page.getByRole(role, { name: still.file.file_name, exact: true });
      await expect.element(reader.getByText(files.mediaPosition(1, BATCH_SIZE), { exact: true })).toBeVisible();
      await reader.getByRole("button", { name: files.nextMedia, exact: true }).click();
      const next = page.getByRole(role, { name: video.file.file_name, exact: true });
      await expect.element(next.getByText(files.mediaPosition(2, BATCH_SIZE), { exact: true })).toBeVisible();
      const play = next.getByRole("button", { name: `${files.playVideo} ${video.file.file_name}`, exact: true });
      await expect.element(play).toBeVisible();
      await expect.poll(() => play.element().querySelector("img")?.naturalWidth ?? 0).toBeGreaterThan(0);
      expect(document.querySelector("video")).toBeNull();
      if (layout === "mobile") await captureScene("mobile-media-group-reader");
      else await captureScene("desktop-media-group-reader");
    });
  });
}
