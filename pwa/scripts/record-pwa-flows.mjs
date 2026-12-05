import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { expect } from "playwright/test";
import { createServer } from "vite";
import { SCENE_VIEWPORTS } from "../src/test/screenshots/scene-manifest.ts";
import { RECORDING_SCENARIOS } from "../src/test/screenshots/shared/recording-scenario.ts";
import { renderRecordingReview } from "./pwa-recording-review.mjs";

const pwaRoot = fileURLToPath(new URL("../", import.meta.url));
const outputRoot = fileURLToPath(new URL("../../.pi/tmp/pwa-recordings/", import.meta.url));
const recordingsConfig = join(pwaRoot, "vite.recordings.config.ts");
const flows = {
  "01-onboarding": { label: "安装与配对", load: async () => (await import("../src/test/screenshots/flows/01-onboarding.mjs")).runOnboarding },
  "02-workspace": { label: "跨电脑工作区", load: async () => (await import("../src/test/screenshots/flows/02-workspace.mjs")).runWorkspace },
  "03-conversation": { label: "会话与排队", load: async () => (await import("../src/test/screenshots/flows/03-conversation.mjs")).runConversation },
  "04-readers-settings": { label: "阅读器与设置", load: async () => (await import("../src/test/screenshots/flows/04-readers-settings.mjs")).runReadersSettings },
};
const layouts = {
  desktop: { viewport: SCENE_VIEWPORTS.desktop.viewport },
  mobile: { viewport: SCENE_VIEWPORTS.mobile.viewport, isMobile: true, hasTouch: true },
};
const timeoutMs = 12_000;
const reviewHoldMs = 450;

async function waitForFirstFrame(firstFrame) {
  let timeout;
  try {
    return await Promise.race([firstFrame, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Playwright 未收到视频首帧")), timeoutMs);
    })]);
  } finally {
    clearTimeout(timeout);
  }
}

async function captureFlow(browser, origin, viteToken, stage, flow, layout) {
  const file = `${flow.id}-${layout}.webm`;
  const device = layouts[layout];
  const context = await browser.newContext({ ...device, deviceScaleFactor: 1, locale: "zh-CN", timezoneId: "Asia/Shanghai",
    reducedMotion: "no-preference", serviceWorkers: "block" });
  const violations = [];
  try {
    await context.route("**/*", (route) => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      violations.push(`非录屏服务请求：${route.request().url()}`);
      return route.abort("blockedbyclient");
    });
    await context.routeWebSocket("**/*", (socket) => {
      const url = new URL(socket.url());
      // Vite 8 的开发样式客户端仍尝试建立 HMR socket（含端口 0 回退）。两种尝试也拦截，但不是 Relay 流量。
      const isViteClient = url.protocol === "ws:" && url.hostname === "127.0.0.1" && url.pathname === "/"
        && (url.port === new URL(origin).port || url.port === "0") && url.searchParams.get("token") === viteToken;
      if (!isViteClient) violations.push(`录屏中尝试打开 WebSocket：${url.origin}${url.pathname}`);
      socket.close({ code: 1008, reason: "Recording uses an in-memory relay" });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);
    page.on("pageerror", (error) => violations.push(error.message));
    const { width, height } = device.viewport;
    const steps = [];
    let firstFrameTimestamp;
    let protocol;
    let frameCount = 0;
    const firstFrame = Promise.withResolvers();
    await page.screencast.start({ path: join(stage, file), size: { width, height }, onFrame(frame) {
      frameCount++;
      if (frameCount === 1) firstFrame.resolve(frame);
    } });
    try {
      const frame = await waitForFirstFrame(firstFrame.promise);
      firstFrameTimestamp = frame.timestamp;
      if (!Number.isFinite(firstFrameTimestamp) || Math.abs(Date.now() - firstFrameTimestamp) > timeoutMs
        || frame.viewportWidth !== width || frame.viewportHeight !== height) {
        throw new Error(`视频首帧的时钟或视口异常：${firstFrameTimestamp} @ ${frame.viewportWidth}×${frame.viewportHeight}`);
      }
      // Chromium 的帧时间戳与 Node wall clock 同为 epoch 毫秒；只扣除首个实际编码帧的时间。
      const elapsed = () => Math.round(performance.timeOrigin + performance.now() - firstFrameTimestamp);
      const step = async (label, action) => {
        const startMs = elapsed();
        try { await action(); } catch (error) {
          const audit = await page.evaluate(() => window.__pwaRecording?.snapshot()).catch(() => undefined);
          if (audit) console.error(`${flow.id}/${layout} 协议审计：${JSON.stringify(audit)}`);
          throw new Error(`${flow.id}/${layout}：节点「${label}」未完成`, { cause: error });
        }
        const settledMs = elapsed();
        if (startMs < (steps.at(-1)?.settledMs ?? 0) || settledMs < startMs) throw new Error("录屏时间轴未单调前进");
        steps.push({ label, startMs, settledMs });
        console.log(`${flow.id}/${layout}  ${startMs}–${settledMs}ms  ${label}`);
        // 断言通过后留出短暂的审阅停顿；不拿等待时间替代状态断言。
        await new Promise((resolve) => setTimeout(resolve, reviewHoldMs));
      };
      const url = new URL("/app", origin);
      if (flow.id !== "04-readers-settings") url.searchParams.set("recording", flow.id);
      protocol = await flow.run({ page, url: url.href, layout, step });
      if (violations.length) throw new Error(violations.join("\n"));
    } finally {
      await page.screencast.stop();
    }
    return { id: flow.id, label: flow.label, layout, file, width, height, firstFrameTimestamp, frameCount, steps, protocol };
  } finally {
    await context.close();
  }
}

// 用浏览器读视频的真实尺寸与时长，不需要额外安装 ffprobe。
async function checkOfflineReview(browser, stage, recordings) {
  const context = await browser.newContext({ offline: true, serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(pathToFileURL(join(stage, "index.html")).href);
    const video = page.locator("video");
    for (const recording of recordings) {
      await page.locator("#flow").selectOption(recording.id);
      await page.locator("#layout").selectOption(recording.layout);
      await expect.poll(() => video.evaluate((element) => element.readyState), { timeout: timeoutMs }).toBeGreaterThanOrEqual(1);
      const metadata = await video.evaluate((element) => ({ width: element.videoWidth, height: element.videoHeight, duration: element.duration }));
      const durationMs = Math.round(metadata.duration * 1000);
      expect(metadata).toMatchObject({ width: recording.width, height: recording.height });
      expect(durationMs).toBeGreaterThan(recording.steps.at(-1).settledMs);
      const targetIndex = Math.floor(recording.steps.length / 2);
      const targetTime = recording.steps[targetIndex].startMs / 1000;
      await page.locator("#steps button").nth(targetIndex).click();
      await expect.poll(() => video.evaluate((element, time) => Math.abs(element.currentTime - time), targetTime)).toBeLessThan(0.05);
      for (const rate of ["0.25", "0.5", "1"]) {
        await page.locator("#rate").selectOption(rate);
        await expect.poll(() => video.evaluate((element) => element.playbackRate)).toBe(Number(rate));
      }
      await video.evaluate((element) => element.play());
      await expect.poll(() => video.evaluate((element) => element.currentTime)).toBeGreaterThan(targetTime + 0.1);
      await video.evaluate((element) => element.pause());
      recording.durationMs = durationMs;
      console.log(`${recording.file}  ${metadata.width}×${metadata.height}  ${durationMs}ms  file:// 回放、跳转和三档倍速通过`);
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}

async function main(args) {
  const ids = args[0] === "--" ? args.slice(1) : args;
  if (ids.some((id) => !RECORDING_SCENARIOS.includes(id))) {
    throw new Error(`未知录屏动线；可选：${RECORDING_SCENARIOS.join(", ")}`);
  }
  const selected = RECORDING_SCENARIOS.filter((id) => ids.length === 0 || ids.includes(id));
  await mkdir(outputRoot, { recursive: true });
  const stage = await mkdtemp(join(outputRoot, ".run-"));
  try {
    const server = await createServer({ root: pwaRoot, configFile: recordingsConfig, server: { host: "127.0.0.1", port: 0 } });
    try {
      await server.listen();
      const port = server.httpServer?.address()?.port;
      if (!port) throw new Error("录屏 Vite 服务没有监听 loopback 端口");
      const origin = `http://127.0.0.1:${port}`;
      const browser = await chromium.launch();
      try {
        const recordings = [];
        for (const id of selected) {
          const { label, load } = flows[id];
          const flow = { id, label, run: await load() };
          for (const layout of Object.keys(layouts)) recordings.push(await captureFlow(browser, origin, server.config.webSocketToken, stage, flow, layout));
        }
        const review = join(stage, "index.html");
        await writeFile(review, renderRecordingReview(recordings));
        await checkOfflineReview(browser, stage, recordings);
        await writeFile(review, renderRecordingReview(recordings));
        await writeFile(join(stage, "manifest.json"), `${JSON.stringify(recordings, null, 2)}\n`);
        for (const name of [...recordings.map(({ file }) => file), "manifest.json", "index.html"]) {
          await rename(join(stage, name), join(outputRoot, name));
        }
        console.log(pathToFileURL(join(outputRoot, "index.html")).href);
      } finally {
        await browser.close();
      }
    } finally {
      await server.close();
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
