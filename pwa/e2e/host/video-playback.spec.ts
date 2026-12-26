import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "playwright/test";
import {
  composer, desktopNavigation, inner, observeWire, pairPage, prepareContext, reply,
  resourceFrame, selectSession, sendMessage, sessionRows, startWorld, submitFirstMessage, type World,
} from "./fixture";

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const DURATION_SECONDS = 12;
const READ_REQUESTS = new Set(["file_open", "file_attachment_open", "file_reference_open", "file_read"]);
const HORIZONTAL = { width: 320, height: 180 };
const VERTICAL = { width: 180, height: 320 };
type Dimensions = typeof HORIZONTAL;
const videoBytes = ({ width, height }: Dimensions) => readFileSync(`src/test/fixtures/${width}x${height}.mp4`);
const reader = (page: Page) => page.locator(".pwa-file-reader");
const desktopReader = (page: Page) => reader(page).and(page.getByRole("region"));
const overlayReader = (page: Page) => reader(page).and(page.getByRole("dialog"));
const player = (scope: Page | Locator) => scope.locator("video[controls]");
const attachment = (page: Page, name: string) => page.locator(".pwa-user-row:not(.pwa-pending) button.pwa-attachment-card").and(page.getByRole("button", { name: `播放视频 ${name}`, exact: true }));

async function devices(browser: Browser, world: World) {
  const contexts: BrowserContext[] = [];
  try {
    await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    for (let i = 0; i < 2; i++) {
      contexts.push(await browser.newContext({ acceptDownloads: true, serviceWorkers: "block", viewport: DESKTOP, reducedMotion: "no-preference" }));
    }
    const tabs = [];
    for (const context of contexts) {
      await prepareContext(context, world);
      const page = await context.newPage();
      const wire = await observeWire(page, world);
      await pairPage(page, world, wire);
      const sent = () => wire.sent.map(frame => resourceFrame(frame) ?? inner(frame));
      tabs.push({ page, wire, sent, reads: () => sent().filter(frame => READ_REQUESTS.has(String(frame?.type))) });
    }
    expect(await world.cli("owners")).toHaveLength(2);
    return { tabs, close: () => Promise.all(contexts.map(context => context.close())) };
  } catch (error) {
    await Promise.all(contexts.map(context => context.close()));
    throw error;
  }
}

type Device = Awaited<ReturnType<typeof devices>>["tabs"][number];

async function enterSharedSession(device: Device) {
  await selectSession(sessionRows(desktopNavigation(device.page), "online"));
  await expect.poll(() => device.wire.received.some(frame => inner(frame)?.type === "attachment_capabilities")).toBe(true);
}

async function chooseDraft(device: Device, name: string, buffer: Buffer, mimeType: string) {
  const { page } = device;
  const previousUploads = device.sent().filter(frame => frame?.type === "attachment_begin").length;
  const previousReads = device.reads().length;
  await page.locator("input[type=file][multiple]").setInputFiles({ name, mimeType, buffer });
  const tile = page.getByRole("group", { name, exact: true }).and(page.locator(".pwa-attachment-tile[data-status=draft]"));
  const thumb = tile.locator(".pwa-attachment-tile-image");
  await expect(thumb).toBeVisible();
  await expect.poll(() => thumb.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await expect(tile.locator(".pwa-tile-video")).toBeVisible();
  await expect(tile.getByRole("button")).toHaveCount(1);
  await expect(tile.getByRole("button", { name: `移除 ${name}`, exact: true })).toBeVisible();
  await thumb.click();
  await expect(reader(page)).toHaveCount(0);
  await expect(page.locator("video")).toHaveCount(0);
  expect(device.sent().filter(frame => frame?.type === "attachment_begin")).toHaveLength(previousUploads);
  expect(device.reads()).toHaveLength(previousReads);
}

async function posterOnBoth(covers: Locator[], size: Dimensions, hasPoster = true, hasDuration = true) {
  const sources = [];
  for (const cover of covers) {
    await expect(cover).toBeVisible();
    const image = cover.locator("img");
    const duration = cover.locator(".pwa-video-duration");
    if (hasDuration) await expect(duration).toHaveText("0:12");
    else await expect(duration).toHaveCount(0);
    if (!hasPoster) {
      await expect(image).toHaveCount(0);
      continue;
    }
    await expect(image).toBeVisible();
    await expect(image).toHaveAttribute("src", /^data:image\/jpeg;base64,/);
    const ratio = size.width / size.height;
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth / img.naturalHeight)).toBeCloseTo(ratio, 1);
    sources.push(await image.getAttribute("src"));
  }
  if (hasPoster) expect(new Set(sources).size).toBe(1);
}

async function expectPlayback(video: Locator, size: Dimensions) {
  await expect(video).toBeVisible();
  await expect(video).toHaveAttribute("playsinline", "");
  await expect.poll(() => video.evaluate((node: HTMLVideoElement) => ({
    width: node.videoWidth, height: node.videoHeight, duration: node.duration,
  }))).toEqual({ ...size, duration: DURATION_SECONDS });
  await expect.poll(() => video.evaluate((node: HTMLVideoElement) => !node.paused && !node.ended && node.currentTime > 0)).toBe(true);
}

async function downloadExact(page: Page, control: Locator, name: string, original: Buffer) {
  const [download] = await Promise.all([page.waitForEvent("download"), control.click()]);
  expect(download.suggestedFilename()).toBe(name);
  expect(readFileSync(await download.path())).toEqual(original);
}

async function closeReader(page: Page, surface: Locator) {
  await surface.getByRole("button", { name: "关闭文件阅读器", exact: true }).click();
  await expect(reader(page)).toHaveCount(0);
}

async function verifyDesktopLightbox(page: Page) {
  const split = desktopReader(page);
  const overlay = overlayReader(page);
  const video = player(split);
  const node = await video.elementHandle();
  const originalSize = page.viewportSize()!;
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(player(overlay)).toBeVisible();
  await expect.poll(() => node.evaluate(v => !(v as HTMLVideoElement).paused && v.isConnected)).toBe(true);
  await page.setViewportSize(originalSize);
  await expect(video).toBeVisible();
  expect(await video.evaluate((v, original) => v === original, node)).toBe(true);
  const timeBefore = await video.evaluate((element: HTMLVideoElement) => {
    element.volume = 0.4;
    element.muted = true;
    return element.currentTime;
  });
  const expand = split.getByRole("button", { name: /全屏查看/ });
  await expand.click();
  await expect(player(overlay)).toBeVisible();
  await expect(player(page)).toHaveCount(1);
  expect(await player(overlay).evaluate((element, original) => element === original, node)).toBe(true);
  await expect.poll(() => player(overlay).evaluate((element: HTMLVideoElement) => element.paused ? 0 : element.currentTime)).toBeGreaterThan(timeBefore);
  await player(overlay).evaluate((element: HTMLVideoElement) => {
    element.pause();
    element.currentTime = 4;
  });
  await page.keyboard.press("Escape");
  await expect(overlay).toHaveCount(0);
  await expect(video).toBeVisible();
  await expect(expand).toBeFocused();
  expect(await video.evaluate((element, original) => element === original, node)).toBe(true);
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => ({
    paused: element.paused, currentTime: element.currentTime, volume: element.volume, muted: element.muted,
  }))).toEqual({ paused: true, currentTime: 4, volume: 0.4, muted: true });
  await video.evaluate(async (element: HTMLVideoElement) => {
    await element.requestFullscreen();
    if (document.fullscreenElement !== element || !element.paused) throw new Error("系统全屏未保留暂停状态");
    await element.play();
    await document.exitFullscreen();
  });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused ? 0 : v.currentTime)).toBeGreaterThan(4);
  await expand.click();
  await expect(player(overlay)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(overlay).toHaveCount(0);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused ? 0 : v.currentTime)).toBeGreaterThan(4);
  await closeReader(page, split);
  expect(await node.evaluate(element => (element as HTMLVideoElement).paused)).toBe(true);
  await node.dispose();
}

async function verifyAttachment(sender: Device, peer: Device, name: string, size: Dimensions, bytes: Buffer, before: { sender: number; peer: number }, phone: boolean) {
  const local = attachment(sender.page, name);
  const remote = attachment(peer.page, name);
  const { sender: senderReads, peer: peerReads } = before;
  await posterOnBoth([local.locator(".pwa-video-cover"), remote.locator(".pwa-video-cover")], size);
  expect(peer.reads()).toHaveLength(peerReads);
  expect(sender.reads()).toHaveLength(senderReads);
  await local.click();
  const split = desktopReader(sender.page);
  await expectPlayback(player(split), size);
  await downloadExact(sender.page, split.locator("a[download]"), name, bytes);
  if (phone) await closeReader(sender.page, split);
  else await verifyDesktopLightbox(sender.page);
  await expect(local).toBeFocused();
  expect(sender.reads()).toHaveLength(senderReads);
  expect(peer.reads()).toHaveLength(peerReads);

  if (phone) await peer.page.setViewportSize(PHONE);
  await remote.click();
  const surface = phone ? overlayReader(peer.page) : desktopReader(peer.page);
  if (phone) await expect(surface).toHaveAttribute("data-image-reader", "true");
  await expectPlayback(player(surface), size);
  const read = peer.reads().slice(peerReads);
  expect(read.filter(frame => frame?.type !== "file_read")).toEqual([
    expect.objectContaining({ type: "file_attachment_open", attachment_id: await remote.getAttribute("data-attachment-id") }),
  ]);
  expect(read.some(frame => frame?.type === "file_read")).toBe(true);
  await downloadExact(peer.page, surface.locator("a[download]"), name, bytes);
  expect(peer.reads()).toHaveLength(peerReads + read.length);
  if (phone) {
    const clip = player(surface);
    const bounds = (await clip.boundingBox())!;
    // Chromium 原生时间轴在底部操作行下方，横拖不能触发阅读器的返回手势。
    await clip.evaluate((v: HTMLVideoElement) => v.pause());
    const y = bounds.y + bounds.height - 18;
    await peer.page.mouse.move(bounds.x + bounds.width * 0.15, y);
    await peer.page.mouse.down();
    await peer.page.mouse.move(bounds.x + bounds.width * 0.7, y, { steps: 8 });
    await peer.page.mouse.up();
    await expect.poll(() => clip.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(6);
    await expect.poll(() => peer.page.evaluate(() => history.state?.piDeckFileReader)).toBe(true);
    await peer.page.goBack();
    await expect(reader(peer.page)).toHaveCount(0);
  } else await closeReader(peer.page, surface);
  await expect(remote).toBeFocused();
}

test("真实 Host：横屏 MP4 随首发、竖屏 MP4 随对端续发，各端按点击取回原件", async ({ browser }) => {
  const world = await startWorld();
  let setup: Awaited<ReturnType<typeof devices>> | undefined;
  try {
    setup = await devices(browser, world);
    const [a, b] = setup.tabs;
    const horizontal = videoBytes(HORIZONTAL);
    const vertical = videoBytes(VERTICAL);
    const first = "首条-横屏.mp4";
    const second = "续发-竖屏.mp4";
    await chooseDraft(a, first, horizontal, "video/mp4");
    await submitFirstMessage(a.page, "横屏视频随首条消息发出");
    await expect(reply(a.page)).toBeVisible();
    await enterSharedSession(b);
    await verifyAttachment(a, b, first, HORIZONTAL, horizontal, { sender: 0, peer: 0 }, false);

    const beforeFollowUp = { sender: b.reads().length, peer: a.reads().length };
    await chooseDraft(b, second, vertical, "application/octet-stream");
    await composer(b.page).fill("从另一设备续发竖屏视频");
    await sendMessage(b.page).click();
    for (const device of [a, b]) await expect(reply(device.page)).toHaveCount(2);
    expect(b.sent().filter(frame => frame?.type === "attachment_begin")).toEqual([
      expect.objectContaining({ file_name: second, mime_type: "application/octet-stream" }),
    ]);
    await verifyAttachment(b, a, second, VERTICAL, vertical, beforeFollowUp, true);
  } finally {
    await setup?.close();
    await world.cleanup();
  }
});

/** 只看 fixture 的服务 PATH 和 macOS 补查目录；旧版无 fd: 支持时视为工具不可用。 */
function supportsFdTool(world: World, name: "ffmpeg" | "ffprobe") {
  const extra = process.platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : [];
  for (const dir of [...world.world.PATH.split(delimiter), ...extra]) {
    if (!isAbsolute(dir)) continue;
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      if (!statSync(path).isFile()) continue;
    } catch { continue; }
    const probe = spawnSync(path, ["-hide_banner", "-h", "protocol=fd"], { cwd: world.scratch, env: world.world, encoding: "utf8", timeout: 3000 });
    if (probe.status !== 0 || !/^\s*-fd\s+<int>/m.test(`${probe.stdout ?? ""}\n${probe.stderr ?? ""}`)) return false;
    if (name === "ffprobe") return true;
    const scale = spawnSync(path, ["-hide_banner", "-h", "filter=scale"], { cwd: world.scratch, env: world.world, encoding: "utf8", timeout: 3000 });
    return scale.status === 0 && scale.stdout.includes("reset_sar");
  }
  return false;
}

for (const unavailable of [false, true]) test(`真实 Host：${unavailable ? "抽帧失败后本地补图" : "受管环境提取封面"}，同轮交付、独立下载与正文链接`, async ({ browser }) => {
  const name = "交付.mp4";
  const image = "配图.png";
  const document = "说明.md";
  const clips = [name, image, document];
  const linked = "参考.mp4";
  const world = await startWorld({
    modelToolCall: (_, count) => count <= clips.length ? { name: "publish_file", args: { path: clips[count - 1] } } : undefined,
    modelReply: () => `交付完成，另外可看[参考录像](${linked})。`,
  });
  let setup: Awaited<ReturnType<typeof devices>> | undefined;
  try {
    const original = videoBytes(VERTICAL);
    writeFileSync(join(world.project, name), original);
    writeFileSync(join(world.project, image), readFileSync("public/app-icon-192.png"));
    writeFileSync(join(world.project, document), "# 同轮交付说明\n\n无需预读此文档。\n");
    writeFileSync(join(world.project, linked), videoBytes(HORIZONTAL));
    const marker = join(world.scratch, "extractions");
    if (unavailable) {
      // 仅覆盖临时 Host 的工具目录，即使本机有 Homebrew 也能稳定验收降级。
      writeFileSync(join(world.scratch, "ffmpeg"), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(marker)}, 'x'); process.exitCode = 1;`, { mode: 0o700 });
      world.world.PATH = `${world.scratch}${delimiter}${world.world.PATH}`;
    }
    const hasPoster = !unavailable && supportsFdTool(world, "ffmpeg");
    const hasDuration = hasPoster && supportsFdTool(world, "ffprobe");
    test.info().annotations.push({ type: "Host media tools", description: `JPEG=${hasPoster}, duration=${hasDuration}` });
    setup = await devices(browser, world);
    const [a, b] = setup.tabs;
    await submitFirstMessage(a.page, "一起交付视频、图片和文档");
    await enterSharedSession(b);
    const cards = (page: Page) => page.locator(".pwa-published-file");
    const card = (page: Page, file: string) => cards(page).and(page.getByRole("article", { name: file, exact: true }));
    const cover = (page: Page) => card(page, name).locator("button.pwa-video-cover");
    const link = (page: Page) => page.locator("button.pwa-file-reference").filter({ hasText: "参考录像" });
    for (const device of [a, b]) {
      const { page } = device;
      const rows = page.locator(".pwa-message-list > :is(.pwa-message.assistant, .pwa-published-file, .pwa-turn-meta)");
      await expect.poll(() => rows.evaluateAll(nodes => nodes.map(node => node.querySelector(".pwa-published-name")?.textContent ?? (node.matches(".pwa-turn-meta") ? "time" : "text"))))
        .toEqual(["text", ...clips, "time"]);
      await expect(link(page)).toBeVisible();
      await expect(card(page, image).locator("img")).toBeVisible();
    }
    await posterOnBoth([cover(a.page), cover(b.page)], VERTICAL, hasPoster, hasDuration);
    for (const device of [a, b]) {
      // W42 仍自动取小图片；它是首轮唯一允许发出的 file_open 和 file_read。
      const imageId = await card(device.page, image).getAttribute("data-publication-id");
      expect(device.reads().filter(frame => frame?.type !== "file_read")).toEqual([
        expect.objectContaining({ type: "file_open", publication_id: imageId }),
      ]);
      const imageTransfer = device.wire.received.map(resourceFrame).find(frame => frame?.type === "file_opened" && frame.publication_id === imageId);
      expect(imageTransfer?.transfer_id).toEqual(expect.any(String));
      const chunks = device.reads().filter(frame => frame?.type === "file_read");
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.every(frame => frame?.transfer_id === imageTransfer?.transfer_id)).toBe(true);
    }

    const videoId = await card(a.page, name).getAttribute("data-publication-id");
    expect(videoId).toEqual(expect.any(String));
    const opensForVideo = (device: Device) => device.reads().filter(frame => frame?.type === "file_open" && frame.publication_id === videoId);
    await downloadExact(a.page, card(a.page, name).getByRole("button", { name: "下载", exact: true }), name, original);
    await expect(reader(a.page)).toHaveCount(0);
    await expect(a.page.locator("video")).toHaveCount(0);
    expect(opensForVideo(a)).toEqual([expect.objectContaining({ publication_id: videoId })]);
    expect(opensForVideo(b)).toHaveLength(0);

    await cover(b.page).click();
    await expectPlayback(player(desktopReader(b.page)), VERTICAL);
    expect(opensForVideo(b)).toEqual([expect.objectContaining({ publication_id: videoId })]);
    await closeReader(b.page, desktopReader(b.page));
    if (!hasPoster) {
      const localImage = cover(b.page).locator("img");
      await expect(localImage).toBeVisible();
      await expect.poll(() => localImage.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
      await expect(cover(a.page).locator("img")).toHaveCount(0);
    }

    await b.page.setViewportSize(PHONE);
    const reference = link(b.page);
    await reference.scrollIntoViewIfNeeded();
    expect(b.reads().filter(frame => frame?.type === "file_reference_open")).toHaveLength(0);
    await reference.click();
    const phone = overlayReader(b.page);
    await expect(phone).toHaveAttribute("data-image-reader", "true");
    await expectPlayback(player(phone), HORIZONTAL);
    expect(b.reads().filter(frame => frame?.type === "file_reference_open")).toHaveLength(1);
    await downloadExact(b.page, phone.locator("a[download]"), linked, videoBytes(HORIZONTAL));
    await expect.poll(() => b.page.evaluate(() => history.state?.piDeckFileReader)).toBe(true);
    await b.page.goBack();
    await expect(reader(b.page)).toHaveCount(0);
    await expect(reference).toBeFocused();
    await b.page.setViewportSize(DESKTOP);
    await b.page.reload();
    await selectSession(sessionRows(desktopNavigation(b.page), "online").first());
    await expect(cover(b.page)).toBeVisible();
    await expect(cover(b.page).locator("img")).toHaveCount(hasPoster ? 1 : 0);
    if (unavailable) expect(readFileSync(marker, "utf8")).toBe("x");
  } finally {
    await setup?.close();
    await world.cleanup();
  }
});
