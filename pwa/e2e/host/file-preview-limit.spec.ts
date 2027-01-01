import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, createReadStream, openSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page } from 'playwright/test';
import { FILE_MAX_BYTES, FILE_PREVIEW_MAX_BYTES } from '@pi-air/protocol/session';
import { jpeg } from '../../../host/test/large-message-fixture.mjs';
import { test, inner, observeWire, pairPage, prepareContext, resourceFrame, startWorld, submitFirstMessage } from './fixture';

const sizes = [FILE_PREVIEW_MAX_BYTES, FILE_PREVIEW_MAX_BYTES + 1, FILE_MAX_BYTES];
const timeout = 120_000;
async function sha256(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function createDocument(path: string, size: number) {
  if (path.endsWith('.jpg')) {
    // 在完整 JPEG 的 EOI 后留空，不用超大像素或巨型数组测试文件长度。
    writeFileSync(path, jpeg(0));
    truncateSync(path, size);
    return;
  }
  const fd = openSync(path, 'wx');
  try {
    const block = Buffer.alloc(1024 * 1024, 'W47 plain text. ');
    for (let offset = 0; offset < size;) offset += writeSync(fd, block, 0, Math.min(size - offset, block.length));
  } finally { closeSync(fd); }
}

async function observeHeadings(page: Page, world: Parameters<typeof observeWire>[1]) {
  const wire = await observeWire(page, world);
  const receive = wire.received.push.bind(wire.received);
  // 保留头和长度断言，不在代理端留存整个下载。
  wire.received.push = (...routes) => receive(...routes.map(route => route.op === 'data'
    ? { ...route, file: { ...inner(route), bytes: undefined } } : route));
  return wire;
}

for (const extension of ['txt', 'jpg']) test(`W47 ${extension} 的 50 MiB、超一字节和 200 MiB 预览及保存`, async ({ browser }) => {
  test.setTimeout(420_000);
  const names = sizes.map(size => `limit-${size}.${extension}`);
  const world = await startWorld({ modelReply: () => names.map(name => `[${name}](${name})`).join('\n\n') });
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1440, height: 900 } });
  try {
    names.forEach((name, i) => createDocument(join(world.project, name), sizes[i]));
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeHeadings(page, world);
    await pairPage(page, world, wire);
    await submitFirstMessage(page, '查看文件');
    const reader = page.locator('.pwa-file-reader');
    for (const [i, name] of names.entries()) {
      const sent = wire.sent.length;
      const reads = () => wire.sent.slice(sent).map(resourceFrame).filter(frame => frame?.type === 'read');
      await page.locator('button.pwa-file-reference').filter({ hasText: name }).click();
      if (sizes[i] === FILE_PREVIEW_MAX_BYTES) {
        if (extension === 'txt') await expect(reader.locator('.pwa-file-reader-scroll')).toContainText('W47 plain text', { timeout });
        else await expect(reader.locator('.pwa-file-image-stage img')).toBeVisible({ timeout });
      } else {
        await expect(reader).toContainText('无法预览，可下载原件');
        expect(reads()).toHaveLength(0);
        expect(wire.sent.slice(sent).map(resourceFrame).some(frame => frame?.type === 'file_digest')).toBe(false);
        const save = page.waitForEvent('download', { timeout });
        await reader.getByRole('button', { name: '下载原件', exact: true }).click();
        const saved = await save;
        expect(await sha256(await saved.path())).toBe(await sha256(join(world.project, name)));
        await expect(reader.locator('.pwa-file-reader-scroll, .pwa-file-image-stage img')).toHaveCount(0);
        await saved.delete();
      }
      expect(reads().reduce((sum, frame) => sum + Number(frame?.length), 0)).toBe(sizes[i]);
      await reader.getByRole('button', { name: '关闭文件阅读器', exact: true }).click();
      await expect(reader).toHaveCount(0);
    }
  } finally { await context.close(); await world.cleanup(); }
});

function writeMovie(path: string, size: number) {
  const input = path.endsWith('.m4a') ? ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '45', '-c:a', 'aac']
    : ['-i', 'src/test/fixtures/320x180.mp4', '-map', '0:v', '-c', 'copy'];
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', ...input, '-movflags', '+faststart', path]);
  // 合法 free box 扩展到字节边界，不改变索引和媒体数据。
  const box = Buffer.from('0000000066726565', 'hex');
  box.writeUInt32BE(size - statSync(path).size);
  appendFileSync(path, box);
  truncateSync(path, size);
}

test('W47/W46 同样的三档长度不封锁按需 MP4 与交付 AAC', async ({ browser }) => {
  test.setTimeout(150_000);
  const audio = sizes.map(size => `clip-${size}.m4a`);
  const video = sizes.map(size => `movie-${size}.mp4`);
  const world = await startWorld({ modelToolCall: (_, n) => n <= audio.length ? { name: 'publish_file', args: { path: audio[n - 1] } } : undefined,
    modelReply: () => video.map(name => `[${name}](${name})`).join('\n\n') });
  const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 1440, height: 900 } });
  try {
    for (const files of [audio, video]) files.forEach((name, i) => writeMovie(join(world.project, name), sizes[i]));
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeHeadings(page, world);
    await pairPage(page, world, wire);
    if (!await page.evaluate(async () => { await navigator.serviceWorker.ready; return !!navigator.serviceWorker.controller; })) await page.reload();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await submitFirstMessage(page, '按需试听和播放');
    for (const [i, size] of sizes.entries()) for (const sound of [true, false]) {
      const before = wire.sent.length;
      const surface = sound ? page.getByRole('article', { name: audio[i], exact: true }) : page.locator('.pwa-file-reader');
      if (sound) await surface.getByRole('button', { name: `试听 ${audio[i]}` }).click();
      else await page.locator('button.pwa-file-reference').filter({ hasText: video[i] }).click();
      const player = surface.locator(sound ? 'audio' : 'video');
      await expect(player).toHaveAttribute('src', /\/_air_media\/v1\//);
      await player.evaluate((node: HTMLMediaElement) => node.play());
      await expect.poll(() => player.evaluate((node: HTMLMediaElement) => node.currentTime)).toBeGreaterThan(0);
      const frames = wire.sent.slice(before).map(resourceFrame);
      expect(frames.some(frame => frame?.type === 'file_digest')).toBe(false);
      const requested = frames.reduce((total, frame) => total + (frame?.type === 'read' ? Number(frame.length) : 0), 0);
      expect(requested).toBeGreaterThan(0);
      expect(requested).toBeLessThan(size / 2);
      await surface.getByRole('button', { name: sound ? `收起试听 ${audio[i]}` : '关闭文件阅读器', exact: true }).click();
      await expect(sound ? player : surface).toHaveCount(0);
    }
  } finally { await context.close(); await world.cleanup(); }
});
