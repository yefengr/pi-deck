// 在 pwa/ 下执行：node scripts/media-smoke.mjs <渠道产物目录>。仅使用隔离的 loopback 样例和生产 SW。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, expect } from "playwright/test";
import { build } from "vite";
import { startStaticPreview } from "./start-e2e-server.mjs";

const [channel] = process.argv.slice(2);
assert(channel, "需要渠道产物目录");
const bytes = 200 * 1024 * 1024;
const block = 256 * 1024;
const fixture = resolve("src/test/fixtures/320x180.mp4");
const base = resolve("../.pi/tmp");
await mkdir(base, { recursive: true });
const root = await mkdtemp(join(base, "media-"));
const outDir = join(root, "dist");
const browser = await chromium.launch();

async function storage(page, other) {
  const hash = createHash("sha256");
  for (let offset = 0; offset < bytes; offset += block) hash.update(Buffer.alloc(block, offset / block));
  const expected = hash.digest("hex");
  const download = page.waitForEvent("download", { timeout: 90_000 });
  await page.evaluate(async args => { window.releaseFile = await window.sample.save(...args); }, [bytes, expected]);
  assert.equal(await other.evaluate(() => window.sample.inspect()), 1, "另一页不得清除活动临时件");
  const actual = createHash("sha256");
  const path = await (await download).path();
  assert.equal((await stat(path)).size, bytes);
  for await (const chunk of createReadStream(path)) actual.update(chunk);
  assert.equal(actual.digest("hex"), expected);
  await page.evaluate(() => window.releaseFile());
  assert.equal(await other.evaluate(() => window.sample.inspect()), 0);
  console.log("OPFS 写入、关闭复读、跨页持锁、浏览器下载摘要及回收通过", bytes);
}

async function playback(page, other, fast) {
  const sample = join(root, `${fast ? "head" : "tail"}.mp4`);
  execFileSync("ffmpeg", ["-loglevel", "error", "-stream_loop", "599", "-i", fixture, "-map", "0:v", "-c", "copy",
    ...(fast ? ["-movflags", "+faststart"] : []), sample]);
  const { size } = await stat(sample);
  await page.locator("input").setInputFiles(sample);
  const first = await page.evaluate(async () => {
    const stream = window.stream = window.sample.play(document.querySelector("input").files[0]);
    await stream.resume();
    stream.pause();
    return { url: stream.url, reads: stream.reads, duration: stream.video.duration };
  });
  assert(first.duration > 7000);
  const total = reads => reads.reduce((n, [, count]) => n + count, 0);
  assert(total(first.reads) < size / 2, "起播前不应下载整件");
  assert.equal(await page.evaluate(async url => (await fetch(url)).status, first.url), 404);
  assert.equal(await other.evaluate(async url => {
    const video = document.createElement("video");
    video.muted = true;
    video.src = url;
    return video.play().then(() => true, () => false);
  }, first.url), false, "其他页面不得借 URL 读取");
  const reads = () => page.evaluate(() => window.stream.reads);
  await page.waitForTimeout(350);
  assert(total(await reads()) - total(first.reads) <= 1024 * 1024);
  const before = (await reads()).length;
  await page.evaluate(() => window.stream.seek());
  await expect.poll(async () => (await reads()).slice(before).some(([offset]) => offset > size * .65)).toBe(true);
  await page.waitForTimeout(350);
  const sought = (await reads()).slice(before);
  assert(total(sought) <= 1024 * 1024);
  await page.evaluate(() => window.stream.resume());
  await page.waitForFunction(() => !window.stream.video.seeking && window.stream.video.currentTime >= window.stream.video.duration * .8);
  const count = await page.evaluate(() => { window.stream.close(); return window.stream.reads.length; });
  await page.waitForTimeout(200);
  assert.equal((await reads()).length, count);
  assert.equal(await page.evaluate(() => window.stream.streams()), 0);
  console.log({ fast, size, firstBytes: total(first.reads), seekBytes: total(sought), offsets: sought.map(([offset]) => offset) });
}

async function longPause(page) {
  const position = await page.evaluate(async () => {
    const stream = window.stream = window.sample.play(document.querySelector("input").files[0]);
    await stream.resume();
    stream.pause();
    stream.seek();
    return stream.video.currentTime;
  });
  assert(position > 5000);
  const before = await page.evaluate(() => window.stream.reads.length);
  await page.waitForTimeout(120_000);
  const after = await page.evaluate(() => { window.stream.close(); return window.stream.reads.length; });
  assert(after - before <= 4);
  // 本次浏览器完全隔离。主动回收 SW，显式创建新意图，不能依赖原生播放器重试旧流。
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await cdp.detach();
  await page.evaluate(async target => {
    const stream = window.stream = window.sample.play(document.querySelector("input").files[0]);
    await new Promise((resolve, reject) => {
      stream.video.onloadedmetadata = resolve;
      stream.video.onerror = reject;
    });
    stream.video.currentTime = target;
    await stream.resume();
  }, position);
  await page.waitForFunction(target => !window.stream.video.paused && window.stream.video.currentTime > target, position);
  await page.evaluate(() => window.stream.close());
  console.log("暂停 120 秒、回收 SW、重开样例并定位续播通过");
}

async function check(kind, folder) {
  await cp(folder, outDir, { recursive: true });
  // 不运行真实产品或连接 Relay；保留生产 Worker 及它安装时请求的全部静态依赖。
  await writeFile(join(outDir, "index.html"), `<!DOCTYPE html><!-- PI_AIR_RELEASE_SHELL --><input type="file">
    <script type="module">import * as sample from '/sample.js'; window.sample = sample;</script>`);
  await build({ configFile: false, publicDir: false, logLevel: "error", build: { target: "es2022", outDir, emptyOutDir: false,
    lib: { entry: resolve("scripts/media-smoke-page.ts"), formats: ["es"], fileName: () => "sample.js" } } });
  const preview = await startStaticPreview({ root, port: 0, host: "127.0.0.1" });
  const origin = `http://127.0.0.1:${preview.httpServer.address().port}`;
  const context = await browser.newContext({ acceptDownloads: true });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    await page.goto(`${origin}/app`);
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/sw.js", { scope: "/app" });
      await navigator.serviceWorker.ready;
    });
    await page.reload();
    const other = await context.newPage();
    await other.goto(`${origin}/app`);
    for (const tab of [page, other]) await tab.waitForFunction(() => window.sample && !!navigator.serviceWorker.controller);
    console.log(kind, browser.version());
    await playback(page, other, true);
    await playback(page, other, false);
    await storage(page, other);
    if (process.argv.includes("--long")) await longPause(page);
  } finally {
    await context.close();
    await preview.close();
    await rm(outDir, { recursive: true, force: true });
    for (const name of ["head", "tail"]) await rm(join(root, `${name}.mp4`), { force: true });
  }
}
try {
  await check("standalone", resolve("dist"));
  await check("channel", resolve(channel, "shell"));
} finally {
  await browser.close();
  await rm(root, { recursive: true, force: true });
}
