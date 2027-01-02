import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, renameSync, statSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { FILE_BLOCK_BYTES } from '@pi-air/protocol/outer';
import { expect, type Browser, type BrowserContext, type Locator, type Page } from 'playwright/test';
import {
  test, desktopNavigation, observeWire, pairPage, prepareContext, reply, resourceFrame, selectSession,
  sessionRows, startWorld, submitFirstMessage, type Wire, type World,
} from './fixture';

const MOVIE = 'movie.mp4';
const LINK_TEXT = '恢复样片';
const MEDIA_URL = /^\/_air_media\/v1\/[^/]+$/;
const PAUSE_MS = 120_000;
const PAUSE_BYTES = 4 * FILE_BLOCK_BYTES;
const DISCONNECT_MS = 5_000;
const CLOSE_OBSERVATION_MS = 6_000;
const RECOVERY_TIMEOUT_MS = 20_000;
const movieSample = (vertical = false) => fileURLToPath(new URL(
  `../../src/test/fixtures/${vertical ? '180x320' : '320x180'}.mp4`, import.meta.url));
const surface = (page: Page) => page.locator('.pwa-file-reader');
const player = (page: Page) => surface(page).locator('video[controls]');

type ObservedWire = Awaited<ReturnType<typeof observeWire>>;
type ObserveOptions = NonNullable<Parameters<typeof observeWire>[2]>;
type Frame = NonNullable<ReturnType<typeof resourceFrame>>;
const frames = (wire: ObservedWire, direction: 'sent' | 'received', type: string) => wire[direction]
  .map(resourceFrame).filter((frame): frame is Frame => frame?.type === type);
const requestedBytes = (wire: ObservedWire) => frames(wire, 'sent', 'read').reduce((sum, frame) => sum + Number(frame.length), 0);

function remux(world: World, path: string, vertical = false) {
  // 复用仓库的真实视频轨，不带音轨；放大到可稳定跳出初始缓冲的长度。
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file', '-stream_loop', '599',
    '-i', movieSample(vertical), '-map', '0:v', '-c', 'copy', '-movflags', '+faststart', path],
  { cwd: world.project, env: { ...world.world, PATH: process.env.PATH }, timeout: 30_000 });
  return statSync(path).size;
}

function padMp4(path: string, size: number) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(size - statSync(path).size);
  header.write('free', 4, 'ascii');
  appendFileSync(path, header);
  truncateSync(path, size);
}

async function pairedTab(browser: Browser, world: World, contexts: BrowserContext[], options?: ObserveOptions) {
  const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 1440, height: 900 } });
  contexts.push(context);
  await context.route(url => /^https?:$/.test(url.protocol) && url.origin !== world.baseURL,
    route => route.abort('blockedbyclient'));
  // 页级 observeWire 只转发本次 Relay；其余 WebSocket 不会建立上游连接。
  await context.routeWebSocket('**/*', socket => socket.close());
  await prepareContext(context, world);
  const page = await context.newPage();
  const wire = await observeWire(page, world, options);
  await pairPage(page, world, wire);
  if (!await page.evaluate(async () => { await navigator.serviceWorker.ready; return !!navigator.serviceWorker.controller; })) {
    await page.reload();
  }
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  return { context, page, wire };
}

async function withWorld(browser: Browser, run: (world: World, tab: (options?: ObserveOptions) => ReturnType<typeof pairedTab>) => Promise<void>) {
  const world = await startWorld({ modelReply: body => body.messages.some(message =>
    message.role === 'user' && JSON.stringify(message.content ?? '').includes('查看恢复样片'))
    ? `[${LINK_TEXT}](${MOVIE})` : 'local fixture' });
  const contexts: BrowserContext[] = [];
  try {
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online();
    await run(world, options => pairedTab(browser, world, contexts, options));
  } finally {
    try { await Promise.all(contexts.map(context => context.close())); }
    finally { await world.cleanup(); }
  }
}

type Tab = Awaited<ReturnType<typeof pairedTab>>;

async function play(video: Locator) {
  // 恢复会先更换 src，有可能中止这一次原生 play()；最终用解码和时间推进验收。
  await video.evaluate((v: HTMLVideoElement) => { v.muted = true; void v.play().catch(() => undefined); });
}

async function waitPlaying(video: Locator, position: number, width = 320) {
  await expect.poll(() => video.evaluate((v: HTMLVideoElement, target) =>
    v.readyState >= 2 && !v.paused && !v.seeking && v.currentTime > target && v.currentTime < target + 10 ? v.videoWidth : 0,
  position), { timeout: RECOVERY_TIMEOUT_MS }).toBe(width);
}

async function openReference(tab: Tab, size: number, width = 320) {
  const before = requestedBytes(tab.wire);
  await tab.page.locator('.pwa-file-reference').filter({ hasText: LINK_TEXT }).click();
  const video = player(tab.page);
  await expect(video).toHaveAttribute('src', MEDIA_URL);
  await play(video);
  await waitPlaying(video, 0, width);
  const bytes = requestedBytes(tab.wire) - before;
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThan(size / 2);
  return video;
}

async function beginSeek(video: Locator) {
  return video.evaluate((v: HTMLVideoElement) => {
    v.pause();
    v.currentTime = v.duration * .8;
    return v.currentTime;
  });
}

function firstOpened(wire: ObservedWire, size: number) {
  const opened = frames(wire, 'received', 'file_opened');
  expect(opened).toEqual([expect.objectContaining({ byte_length: size, mime_type: 'video/mp4',
    resume_anchor: expect.any(String), transfer_id: expect.any(String), file_version: expect.any(String) })]);
  return opened[0]!;
}

async function anchoredOpen(wire: ObservedWire, first: Frame) {
  const opens = () => frames(wire, 'sent', 'file_reference_open');
  await expect.poll(() => opens().length, { timeout: RECOVERY_TIMEOUT_MS }).toBe(2);
  const [initial, resumed] = opens();
  expect(initial?.resume_anchor).toBeUndefined();
  expect(resumed).toMatchObject({ channel_id: initial?.channel_id, resume_anchor: first.resume_anchor, reference: initial?.reference });
  expect(resumed?.id).not.toBe(initial?.id);
  return resumed!;
}

async function resumedData(wire: ObservedWire, request: Frame, first: Frame, receivedBeforeResume: number) {
  const acknowledged = () => frames(wire, 'received', 'file_opened').find(frame => frame.in_reply_to === request.id);
  await expect.poll(acknowledged).toMatchObject({ resume_anchor: first.resume_anchor,
    file_version: first.file_version, byte_length: first.byte_length, transfer_id: expect.any(String) });
  const resumed = acknowledged()!;
  expect(resumed.transfer_id).not.toBe(first.transfer_id);
  const data = () => frames(wire, 'received', 'data').slice(receivedBeforeResume);
  await expect.poll(() => data().length).toBeGreaterThan(0);
  expect([...new Set(data().map(frame => frame.transfer_id))]).toEqual([resumed.transfer_id]);
  return resumed;
}

async function closeReader(tab: Tab, transfer?: Frame) {
  await surface(tab.page).getByRole('button', { name: '关闭文件阅读器', exact: true }).click();
  await expect(player(tab.page)).toHaveCount(0);
  await expect(surface(tab.page)).toHaveCount(0);
  if (transfer) {
    const closeIndex = () => tab.wire.sent.findIndex(route => {
      const frame = resourceFrame(route);
      return frame?.type === 'file_close' && frame.transfer_id === transfer.transfer_id;
    });
    await expect.poll(closeIndex).toBeGreaterThanOrEqual(0);
    await delay(500);
    expect(tab.wire.sent.slice(closeIndex() + 1).map(resourceFrame).filter(frame => frame?.type === 'read')).toHaveLength(0);
  }
}

async function stopMediaWorker(tab: Tab) {
  const script = await tab.page.evaluate(() => navigator.serviceWorker.controller?.scriptURL);
  expect(script).toBe(`${new URL(tab.page.url()).origin}/sw.js`);
  const cdp = await tab.context.newCDPSession(tab.page);
  try {
    let runningStatus: string | undefined;
    cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
      const active = versions.find(version => version.scriptURL === script && version.status === 'activated');
      if (active) runningStatus = active.runningStatus;
    });
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    await expect.poll(() => runningStatus).toBe('stopped');
  } finally { await cdp.detach(); }
}

function readGate() {
  let threshold = Infinity;
  let held: Frame | undefined;
  let attempts = 0;
  const deliverOutbound = (route: Wire, deliver: () => void) => {
    const frame = resourceFrame(route);
    if (frame?.type === 'read') {
      attempts++;
      if (Number(frame.offset) >= threshold) { held ??= frame; return; }
    }
    deliver();
  };
  return { deliverOutbound, held: () => held, attempts: () => attempts,
    hold: (size: number) => { threshold = size * .65; }, release: () => { threshold = Infinity; } };
}

test('W47 媒体恢复：暂停 120 秒并回收 SW 后从原位置续播', async ({ browser }) => {
  test.setTimeout(240_000);
  await withWorld(browser, async (world, newTab) => {
    const size = remux(world, join(world.project, MOVIE));
    const tab = await newTab();
    await submitFirstMessage(tab.page, '查看恢复样片');
    const video = await openReference(tab, size);
    const first = firstOpened(tab.wire, size);
    const oldUrl = await video.getAttribute('src');
    const beforeSeek = frames(tab.wire, 'sent', 'read').length;
    const target = await beginSeek(video);
    expect(target).toBeGreaterThan(120);
    await expect.poll(() => video.evaluate((v: HTMLVideoElement, time) =>
      v.paused && !v.seeking && Math.abs(v.currentTime - time) < .1, target)).toBe(true);
    expect(frames(tab.wire, 'sent', 'read').slice(beforeSeek).some(frame => Number(frame.offset) > size * .65)).toBe(true);
    const paused = requestedBytes(tab.wire);
    await delay(PAUSE_MS);
    await stopMediaWorker(tab);
    expect(requestedBytes(tab.wire) - paused).toBeLessThanOrEqual(PAUSE_BYTES);
    expect(frames(tab.wire, 'sent', 'file_reference_open')).toHaveLength(1);
    const received = frames(tab.wire, 'received', 'data').length;
    expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
    await play(video);
    await expect(video).toHaveAttribute('src', MEDIA_URL);
    await expect(video).not.toHaveAttribute('src', oldUrl!);
    const request = await anchoredOpen(tab.wire, first);
    const transfer = await resumedData(tab.wire, request, first, received);
    await waitPlaying(video, target);
    await closeReader(tab, transfer);
  });
});

for (const replace of [false, true]) test(`W47 媒体恢复：${replace ? '断线期间同长替换不混播' : '短断线复用原锚并更换 transfer_id'}`, async ({ browser }) => {
  await withWorld(browser, async (world, newTab) => {
    const file = join(world.project, MOVIE);
    const replacement = join(world.project, 'replacement.mp4');
    let size = remux(world, file);
    if (replace) {
      // 不同画面、同一长度且两份均为合法 MP4；在离线窗内用 rename 原子换件。
      size = Math.max(size, remux(world, replacement, true)) + 8;
      padMp4(file, size);
      padMp4(replacement, size);
    }
    const gate = readGate();
    let reconnectAt = 0;
    const tab = await newTab({ deliverOutbound: gate.deliverOutbound, beforeConnect: async () => {
      if (!reconnectAt) return;
      await delay(Math.max(0, reconnectAt - Date.now()));
      gate.release(); // 只放行新连接，不投递旧连接截住的 read。
    } });
    await submitFirstMessage(tab.page, '查看恢复样片');
    const video = await openReference(tab, size);
    const first = firstOpened(tab.wire, size);
    gate.hold(size);
    const target = await beginSeek(video);
    await expect.poll(gate.held).toMatchObject({ transfer_id: first.transfer_id });
    reconnectAt = Date.now() + DISCONNECT_MS;
    tab.wire.disconnect(); // fixture 同时关闭浏览器侧和真实 Relay 侧代理连接。
    if (replace) {
      renameSync(replacement, file);
      expect(statSync(file).size).toBe(size);
    }
    const received = frames(tab.wire, 'received', 'data').length;
    const reads = frames(tab.wire, 'sent', 'read').length;
    await play(video);
    const request = await anchoredOpen(tab.wire, first);
    if (!replace) {
      const transfer = await resumedData(tab.wire, request, first, received);
      await waitPlaying(video, target);
      expect(frames(tab.wire, 'received', 'data').slice(received).some(frame => Number(frame.offset) > size * .65)).toBe(true);
      await closeReader(tab, transfer);
      return;
    }
    await expect.poll(() => frames(tab.wire, 'received', 'file_error').find(frame => frame.in_reply_to === request.id))
      .toMatchObject({ code: 'file_changed' });
    await expect(surface(tab.page).getByRole('button', { name: '重试', exact: true })).toBeVisible();
    await expect(video).toHaveCount(0);
    expect(frames(tab.wire, 'received', 'file_opened')).toHaveLength(1);
    expect(frames(tab.wire, 'received', 'data')).toHaveLength(received);
    expect(frames(tab.wire, 'sent', 'read')).toHaveLength(reads);
    await closeReader(tab);
    await openReference(tab, size, 180);
    const fresh = frames(tab.wire, 'sent', 'file_reference_open')[2];
    expect(fresh?.resume_anchor).toBeUndefined();
    const opened = frames(tab.wire, 'received', 'file_opened').find(frame => frame.in_reply_to === fresh?.id);
    expect(opened).toMatchObject({ byte_length: size });
    expect(opened?.file_version).not.toBe(first.file_version);
    await closeReader(tab, opened);
  });
});

test('W47 先下载后播放：下载尚未返回摘要时独立起播，取消下载不打断视频', async ({ browser }) => {
  await withWorld(browser, async (world, newTab) => {
    const size = remux(world, join(world.project, MOVIE));
    let release: (() => void) | undefined;
    const tab = await newTab({ deliverOutbound(route, deliver) {
      if (resourceFrame(route)?.type === 'file_digest') release = deliver;
      else deliver();
    } });
    await submitFirstMessage(tab.page, '查看恢复样片');
    const item = tab.page.locator('.pwa-file-reference-item');
    await item.getByRole('button', { name: '下载', exact: true }).click();
    await expect.poll(() => !!release).toBe(true);
    const saved = firstOpened(tab.wire, size);
    const video = await openReference(tab, size);
    const opened = frames(tab.wire, 'received', 'file_opened');
    expect(opened).toHaveLength(2);
    const playing = opened[1];
    expect(playing.transfer_id).not.toEqual(saved.transfer_id);
    expect(frames(tab.wire, 'sent', 'read').every(f => f.transfer_id === playing.transfer_id)).toBe(true);
    await item.getByRole('button', { name: '取消', exact: true }).click();
    await expect.poll(() => frames(tab.wire, 'sent', 'file_close').map(f => f.transfer_id)).toEqual([saved.transfer_id]);
    release!();
    const target = await beginSeek(video);
    await play(video);
    await waitPlaying(video, target);
    await closeReader(tab, playing);
  });
});

test('W47 媒体恢复：关闭有待办范围的播放器后停止读取', async ({ browser }) => {
  await withWorld(browser, async (world, newTab) => {
    const size = remux(world, join(world.project, MOVIE));
    const gate = readGate();
    const tab = await newTab({ deliverOutbound: gate.deliverOutbound });
    await submitFirstMessage(tab.page, '查看恢复样片');
    const video = await openReference(tab, size);
    const first = firstOpened(tab.wire, size);
    gate.hold(size);
    await beginSeek(video);
    await expect.poll(gate.held).toMatchObject({ transfer_id: first.transfer_id });
    await closeReader(tab, first);
    const attempts = gate.attempts();
    gate.release();
    // 越过丢读回包的起测超时；既不续读，也不自动重新打开。
    await delay(CLOSE_OBSERVATION_MS);
    expect(gate.attempts()).toBe(attempts);
    expect(frames(tab.wire, 'sent', 'file_reference_open')).toHaveLength(1);
  });
});

test('W47 媒体恢复：已发附件先核验正式摘要再取媒体数据', async ({ browser }) => {
  await withWorld(browser, async (_world, newTab) => {
    const sender = await newTab();
    const name = '已发送样片.mp4';
    const content = readFileSync(movieSample());
    const sha256 = createHash('sha256').update(content).digest('hex');
    const add = sender.page.getByRole('button', { name: '添加附件', exact: true });
    await expect(add).toBeEnabled();
    const [chooser] = await Promise.all([sender.page.waitForEvent('filechooser'), add.click()]);
    await chooser.setFiles({ name, mimeType: 'video/mp4', buffer: content });
    await expect(sender.page.locator('.pwa-attachment-tile[data-status=draft]').and(sender.page.getByRole('group', { name, exact: true }))).toBeVisible();
    await submitFirstMessage(sender.page, '发送待核验的视频附件');
    await expect(reply(sender.page)).toBeVisible();
    // 第二个隔离上下文没有上传端原件缓存；在首个出站 read 当下记录已收到的真实摘要。
    let peer: Tab | undefined;
    let firstRead: { frame: Frame; digest: Frame | undefined } | undefined;
    const viewer = peer = await newTab({ deliverOutbound(route, deliver) {
      const frame = resourceFrame(route);
      if (!firstRead && frame?.type === 'read' && peer) firstRead = { frame,
        digest: frames(peer.wire, 'received', 'file_digest_result').find(result => result.transfer_id === frame.transfer_id) };
      deliver();
    } });
    await selectSession(sessionRows(desktopNavigation(viewer.page), 'online'));
    const card = viewer.page.locator('.pwa-user-row:not(.pwa-pending)').getByRole('button', { name: `播放视频 ${name}`, exact: true });
    await expect(card).toBeVisible();
    expect(frames(viewer.wire, 'sent', 'read')).toHaveLength(0);
    await card.click();
    const video = player(viewer.page);
    await expect(video).toHaveAttribute('src', MEDIA_URL);
    await play(video);
    await waitPlaying(video, 0);
    const first = firstOpened(viewer.wire, content.length);
    expect(frames(viewer.wire, 'sent', 'file_attachment_open')).toEqual([
      expect.objectContaining({ attachment_id: await card.getAttribute('data-attachment-id') }),
    ]);
    const requests = frames(viewer.wire, 'sent', 'file_digest');
    expect(requests).toEqual([expect.objectContaining({ transfer_id: first.transfer_id })]);
    expect(firstRead).toMatchObject({ frame: { transfer_id: first.transfer_id }, digest: { in_reply_to: requests[0]?.id,
      transfer_id: first.transfer_id, file_version: first.file_version, byte_length: content.length, sha256 } });
    expect(frames(viewer.wire, 'received', 'data').some(frame => frame.transfer_id === first.transfer_id)).toBe(true);
    await closeReader(viewer, first);
  });
});
