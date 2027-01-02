import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from 'playwright/test';
import { FILE_BLOCK_BYTES } from '@pi-air/protocol/outer';
import { test, observeWire, pairPage, prepareContext, resourceFrame, startWorld, submitFirstMessage } from './fixture';

for (const mode of ['head', 'tail', 'uncontrolled'] as const) test(`W47 真实按需播放与独立保存：${mode}`, async ({ browser }) => {
  const world = await startWorld({ modelReply: () => '[视频](movie.mp4)' });
  const controlled = mode !== 'uncontrolled';
  const context = await browser.newContext({ acceptDownloads: true, serviceWorkers: controlled ? 'allow' : 'block', viewport: { width: 1440, height: 900 } });
  try {
    const movie = join(world.project, 'movie.mp4');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-stream_loop', '599', '-i', 'src/test/fixtures/320x180.mp4',
      '-map', '0:v', '-c', 'copy', ...(mode === 'head' ? ['-movflags', '+faststart'] : []), movie]);
    const size = statSync(movie).size;
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    const frames = () => wire.sent.map(resourceFrame);
    const reads = () => frames().filter(f => f?.type === 'read');
    const total = () => reads().reduce((n, f) => n + Number(f?.length), 0);
    await pairPage(page, world, wire);
    if (controlled) {
      if (!await page.evaluate(async () => { await navigator.serviceWorker.ready; return !!navigator.serviceWorker.controller; })) await page.reload();
      await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    }
    await submitFirstMessage(page, '查看视频');
    await page.locator('.pwa-file-reference').filter({ hasText: '视频' }).click();
    const surface = page.locator('.pwa-file-reader');
    const player = surface.locator('video');
    if (!controlled) {
      await expect(surface.getByText('请重新打开应用后再播放，或下载原件。')).toBeVisible();
      await expect(player).toHaveCount(0);
      expect(reads()).toHaveLength(0);
    } else {
      await expect(player).toHaveAttribute('src', /^\/_air_media\/v1\/[^/]+$/);
      await player.evaluate(async (video: HTMLVideoElement) => {
        if (video.readyState < 2) await new Promise<void>(resolve => video.addEventListener('loadeddata', () => resolve(), { once: true }));
        video.pause();
      });
      const first = total();
      expect(first).toBeGreaterThan(0);
      expect(first).toBeLessThan(size / 2);
      await delay(500);
      expect(total() - first).toBeLessThanOrEqual(4 * FILE_BLOCK_BYTES);
      const paused = total();
      const next = reads().length;
      await player.evaluate((v: HTMLVideoElement) => { v.currentTime = v.duration * .8; });
      await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.paused && !v.seeking && v.currentTime >= v.duration * .8)).toBe(true);
      await delay(500);
      expect(total() - paused).toBeLessThanOrEqual(4 * FILE_BLOCK_BYTES);
      expect(reads().slice(next).some(f => Number(f?.offset) > size * .65)).toBe(true);
      expect(total()).toBeLessThan(size);
      expect(frames().filter(f => f?.type === 'file_digest')).toHaveLength(0);
      console.log({ mode, first, paused, seek: total() - paused, size });
      await player.evaluate((v: HTMLVideoElement) => v.play());
      await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.currentTime > v.duration * .8)).toBe(true);
    }
    await expect(surface.locator('a[download]')).toHaveCount(0);
    const download = page.waitForEvent('download');
    await surface.getByRole('button', { name: '下载', exact: true }).click();
    await expect.poll(() => frames().filter(f => f?.type === 'file_digest')).toHaveLength(1);
    await surface.getByRole('button', { name: '关闭文件阅读器', exact: true }).click();
    await expect(player).toHaveCount(0);
    const item = await download;
    const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
    expect(digest(await item.path())).toBe(digest(movie));
    const handles = wire.received.map(resourceFrame).filter(f => f?.type === 'file_opened').map(f => f?.transfer_id);
    expect(new Set(handles).size).toBe(2);
    for (const id of handles) expect(frames().filter(f => f?.type === 'file_close' && f.transfer_id === id)).toHaveLength(1);
    const closed = reads().length;
    await delay(500);
    expect(reads()).toHaveLength(closed);
  } finally { await context.close(); await world.cleanup(); }
});
