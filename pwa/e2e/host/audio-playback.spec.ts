import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page } from 'playwright/test';
import { test, observeWire, pairPage, prepareContext, resourceFrame, startWorld, submitFirstMessage } from './fixture';

const clips = ['第一段-旁白.mp3', '录音-修改稿-包含完整会议记录和很长的文件名-第二十版-最终核对.wav', '末尾索引.m4a'];
const mime = ['audio/mpeg', 'audio/wav', 'audio/mp4'];
const card = (page: Page, name: string) => page.getByRole('article', { name, exact: true });
const button = (page: Page, name: string, action: string) => card(page, name).getByRole('button', { name: `${action} ${name}`, exact: true });
const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

function writeSamples(folder: string) {
  // 静音样本只用于浏览器原生解码和容器边界，不依赖第三方录音。
  for (const [i, file] of clips.entries()) execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    '-t', '45', '-c:a', ['libmp3lame', 'pcm_s16le', 'aac'][i], join(folder, file)]);
  copyFileSync('src/test/fixtures/320x180.mp4', join(folder, 'movie.mp4'));
  for (const name of ['a.png', 'b.png', 'c.png']) copyFileSync('public/app-icon-192.png', join(folder, name));
  writeFileSync(join(folder, 'fake.mp3'), 'not an audio file');
}

test('W46 断线后只有核验完整的原件能试听，原生自动播放被拒时保留手动播放入口', async ({ browser }) => {
  const world = await startWorld({ modelToolCall: (_, n) => n <= 2 ? { name: 'publish_file', args: { path: clips[n - 1] } } : undefined });
  const context = await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block' });
  const resume = Promise.withResolvers<void>();
  try {
    writeSamples(world.project);
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    let offline = false;
    const wire = await observeWire(page, world, { beforeConnect: async () => { if (offline) await resume.promise; } });
    await pairPage(page, world, wire);
    await submitFirstMessage(page, '交付两件录音');
    const [uncached, cached] = clips;
    await expect(button(page, uncached, '试听')).toBeVisible({ timeout: 30_000 });
    const save = page.waitForEvent('download');
    await card(page, cached).getByRole('button', { name: '下载', exact: true }).click();
    expect(digest(await (await save).path())).toBe(digest(join(world.project, cached)));
    offline = true;
    wire.disconnect();
    await expect(button(page, uncached, '试听')).toHaveCount(0);
    await expect(button(page, cached, '试听')).toBeVisible();
    const opens = () => wire.sent.map(resourceFrame).filter(f => f?.type === 'file_open');
    expect(opens()).toHaveLength(1);
    await page.evaluate(() => {
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        HTMLMediaElement.prototype.play = play;
        document.body.dataset.playBlocked = 'true';
        return Promise.reject(new DOMException('gesture required', 'NotAllowedError'));
      };
    });
    await button(page, cached, '试听').click();
    const audio = card(page, cached).locator('audio[controls]');
    await expect(audio).toHaveAttribute('src', /^blob:/);
    await expect(page.locator('body')).toHaveAttribute('data-play-blocked', 'true');
    expect(await audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
    await audio.evaluate((a: HTMLAudioElement) => a.play());
    await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeGreaterThan(0);
    await button(page, cached, '收起试听').click();
    await expect(audio).toHaveCount(0);
    offline = false; resume.resolve();
    await expect(button(page, uncached, '试听')).toBeVisible({ timeout: 30_000 });
    expect(opens()).toHaveLength(1);
  } finally { resume.resolve(); await context.close(); await world.cleanup(); }
});

test('W46 交付音频：三种原生试听，分组、定位、互斥、下载独立及正文只下载', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const paths = ['a.png', 'movie.mp4', clips[0], 'b.png', 'c.png', ...clips.slice(1), 'fake.mp3'];
  const world = await startWorld({ modelToolCall: (_, n) => n <= paths.length ? { name: 'publish_file', args: { path: paths[n - 1] } } : undefined,
    modelReply: () => `文件已交付。[正文中的音频](<${clips[1]}>)` });
  const context = await browser.newContext({ acceptDownloads: true, serviceWorkers: 'allow', viewport: { width: 1440, height: 900 } });
  try {
    writeSamples(world.project);
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    if (!await page.evaluate(async () => { await navigator.serviceWorker.ready; return !!navigator.serviceWorker.controller; })) await page.reload();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await submitFirstMessage(page, '交付用于试听的文件');
    await expect(page.locator('button.pwa-file-reference')).toBeVisible({ timeout: 30_000 });
    const groups = page.locator('.pwa-message-list > [data-media-members]');
    await expect(groups).toHaveCount(2);
    for (const group of await groups.all()) await expect(group.locator('[data-publication-id]')).toHaveCount(2);
    await expect(page.getByRole('button', { name: /^试听 / })).toHaveCount(3);
    const audio = page.locator('audio[controls]');
    const frames = () => wire.sent.map(resourceFrame);
    const opened = () => wire.received.map(resourceFrame).filter(f => f?.type === 'file_opened' && mime.includes(String(f?.mime_type)));
    const audioIds = await Promise.all(clips.map(name => card(page, name).getAttribute('data-publication-id')));
    const requests = () => frames().filter(f => f?.type === 'file_open' && audioIds.includes(String(f?.publication_id)));
    await card(page, clips[0]).scrollIntoViewIfNeeded();
    expect(requests()).toHaveLength(0);
    await expect(audio).toHaveCount(0);
    for (const [i, name] of clips.entries()) {
      if (i === 1) await page.setViewportSize({ width: 390, height: 844 });
      await button(page, name, '试听').click();
      await expect(audio).toHaveCount(1);
      await expect(audio).toHaveAttribute('aria-label', name);
      await expect(audio).toHaveAttribute('src', /^\/_air_media\/v1\//);
      await expect(page.locator('.pwa-file-reader')).toHaveCount(0);
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => !a.paused && a.currentTime > 0 && a.duration > 44)).toBe(true);
      expect(opened().at(-1)).toMatchObject({ preview: { kind: 'audio' }, mime_type: mime[i], publication_id: audioIds[i] });
      await audio.evaluate((a: HTMLAudioElement) => { a.pause(); a.currentTime = 36; });
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused && !a.seeking && a.currentTime === 36)).toBe(true);
      await expect.poll(() => card(page, name).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      if (i < 2) await card(page, name).screenshot({ path: info.outputPath(`${i ? 'narrow' : 'desktop'}-audio.png`) });
      await audio.evaluate((a: HTMLAudioElement) => a.play());
      if (i === 1) {
        const save = page.waitForEvent('download');
        await card(page, name).getByRole('button', { name: '下载', exact: true }).click();
        await button(page, name, '收起试听').click();
        await expect(audio).toHaveCount(0);
        expect(digest(await (await save).path())).toBe(digest(join(world.project, name)));
        const before = requests().length;
        await button(page, name, '试听').click();
        await expect(audio).toHaveAttribute('src', /^blob:/);
        await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentTime > 0)).toBe(true);
        expect(requests()).toHaveLength(before);
        await page.setViewportSize({ width: 1440, height: 900 });
      }
    }
    await groups.first().getByRole('button', { name: /播放视频/ }).click();
    await expect(page.locator('video[controls]')).toBeVisible();
    await expect(audio).toHaveCount(0);
    await page.getByRole('button', { name: '关闭文件阅读器', exact: true }).click();
    await expect(page.locator('.pwa-file-reader')).toHaveCount(0);
    await page.locator('button.pwa-file-reference').click();
    await expect(page.locator('.pwa-file-reader')).toBeVisible();
    await expect(audio).toHaveCount(0);
    await expect.poll(() => wire.received.map(resourceFrame).find(f => f?.type === 'file_opened' && f.reference)).toMatchObject({ preview: { kind: 'none' } });
    expect(requests()).toHaveLength(4);
  } finally { await context.close(); await world.cleanup(); }
});
