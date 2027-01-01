import { expect, type Page } from 'playwright/test';
import { jpeg, sendLargeMessage } from '../../../host/test/large-message-fixture.mjs';
import { test, desktopNavigation, inner, observeWire, pairPage, prepareContext, reply, selectSession, sessionRows,
  startEmptyLiveSession, startWorld, stopFixtureSlot, type Wire } from './fixture';

async function verifyMessage(page: Page, ids: string[], maximum: boolean) {
  const row = page.locator('.pwa-user-row:not(.pwa-pending)');
  await expect(row).toHaveCount(1);
  if (maximum) await expect(row).toContainText('中文 "引号"');
  const cards = row.locator('[data-attachment-id]');
  await expect(cards).toHaveCount(ids.length);
  expect(await cards.evaluateAll(elements => elements.map(node => node.getAttribute('data-attachment-id')))).toEqual(ids);
  const thumbnails = cards.locator('img.pwa-attachment-thumb');
  await expect(thumbnails).toHaveCount(ids.length);
  const images = await thumbnails.evaluateAll(async nodes => Promise.all(nodes.map(async node => {
    const image = node as HTMLImageElement;
    await image.decode();
    return [image.naturalWidth, image.naturalHeight, image.src];
  })));
  for (const [index, image] of images.entries()) {
    expect(image).toEqual([16, 8, `data:image/jpeg;base64,${jpeg(index).toString('base64')}`]);
  }
}

for (const maximum of [false, true]) test(`W47 实时与停机重组：20 份 32 KiB 缩略图及${maximum ? '最大编码正文' : '空正文'}`, async ({ browser }) => {
  test.setTimeout(360_000);
  const world = await startWorld();
  const live = await browser.newContext();
  try {
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online(); await prepareContext(live, world);
    const page = await live.newPage();
    // 实时阶段不注入延迟。只旁听原生 WebSocket，避免大事件逐帧往返 Playwright 代理。
    const wire = { received: [] as Wire[] };
    let closed = 0;
    page.on('websocket', socket => {
      if (new URL(socket.url()).origin !== world.relayUrl) return;
      socket.on('framereceived', ({ payload }) => {
        if (typeof payload === 'string') wire.received.push(JSON.parse(payload) as Wire);
      });
      socket.on('close', () => { closed++; });
    });
    await pairPage(page, world, wire);
    await startEmptyLiveSession(page, world, wire);
    const [slot] = await world.cli('ps');
    // 配对临时连接已经结束；只统计正式发送开始后的断线。
    const initialCloses = closed;
    const offset = wire.received.length;
    const ids = await sendLargeMessage(world, slot, maximum);
    await expect(reply(page)).toBeVisible({ timeout: 30_000 }).catch(async error => {
      const seen = wire.received.slice(offset).map(inner);
      console.info({ closed, inputs: world.inputs.length, fragments: seen.filter(frame => frame?.type === 'timeline_event_fragment').length,
        timeline: seen.filter(frame => frame?.type === 'timeline_event').map(frame => (frame?.event as { kind: string }).kind),
        resets: seen.filter(frame => frame?.type === 'reset').map(frame => frame?.reason), cards: await page.locator('[data-attachment-id]').count() });
      throw error;
    });
    await verifyMessage(page, ids, maximum);
    const frames = wire.received.slice(offset).map(inner);
    console.info({ maximum, initialCloses, closed, liveFragments: frames.filter(frame => frame?.type === 'timeline_event_fragment').length });
    expect(closed).toBe(initialCloses);
    expect(frames.some(frame => frame?.type === 'reset')).toBe(false);
    expect(frames.filter(frame => frame?.type === 'timeline_event_fragment').length).toBeGreaterThan(10);
    await stopFixtureSlot(world, slot);
    for (const rtt of [50, 150]) {
      // 一次请求只对应一片，在回程加完整 RTT。每档都是新配对、空 IndexedDB。
      // 矮窗口覆盖正文已占满首屏、必须上翻才会读到上一页附件元数据的情况。
      const reader = await browser.newContext(maximum && rtt === 50 ? { viewport: { width: 1280, height: 425 } } : {});
      try {
        await prepareContext(reader, world);
        const history = await reader.newPage();
        const parts = new Map<string, number[]>();
        const completed = new Set<string>();
        const snapshots = new Set<string>();
        let lastProgress = Date.now();
        let retries = 0;
        const observed = await observeWire(history, world, { deliverHistory(result, deliver) {
          for (const part of result.fragments) {
            // 60 秒硬过期后按锚点重开，不能把新快照从 0 起读当作旧快照的重复片。
            snapshots.add(result.snapshot_id);
            const key = JSON.stringify([result.snapshot_id, part.event_id]);
            const indices = parts.get(key) ?? [];
            if (!indices.includes(part.index)) lastProgress = Date.now();
            indices.push(part.index);
            parts.set(key, indices);
            if (part.final) completed.add(part.event_id);
          }
          setTimeout(deliver, rtt);
        } });
        await pairPage(history, world, observed);
        await selectSession(sessionRows(desktopNavigation(history), 'stopped'));
        const retry = history.getByRole('button', { name: '重试', exact: true });
        const list = history.locator('.pwa-message-list');
        let scrolled = false;
        lastProgress = Date.now();
        // 两个大事件逐片往返，允许多轮主动续读；无新片时不能靠反复重试耗完总时限。
        await expect.poll(async () => {
          const count = await history.locator('.pwa-user-row img.pwa-attachment-thumb').count();
          if (count === 20) return count;
          if (Date.now() - lastProgress > 18_000) throw new Error(`停机历史无进展：${JSON.stringify({ rtt, retries, parts: [...parts.values()] })}`);
          if (maximum && !scrolled && completed.size === 1 && parts.size === 1) {
            scrolled = await list.evaluate(el => {
              if (el.scrollTop <= 0 || !el.querySelector('.pwa-user-row')) return false;
              el.dispatchEvent(new WheelEvent('wheel', { deltaY: -500 }));
              el.scrollTop = 0;
              return true;
            });
          }
          if (await retry.isVisible()) { await retry.click(); retries++; }
          return count;
        }, { timeout: 150_000, intervals: [150, 250] }).toBe(20);
        await verifyMessage(history, ids, maximum);
        expect(completed.size).toBeGreaterThanOrEqual(maximum ? 2 : 1);
        const invalidations = observed.received.map(inner).filter(frame => frame?.type === 'read_session_history_result' && (frame.error as { code?: string } | undefined)?.code === 'invalid_cursor');
        expect(snapshots.size).toBeLessThanOrEqual(1 + invalidations.length);
        for (const indices of parts.values()) {
          const unique = [...new Set(indices)];
          expect(unique).toEqual(unique.map((_, index) => index));
        }
        expect([...parts.values()].filter(indices => new Set(indices).size > 10).length).toBeGreaterThanOrEqual(maximum ? 2 : 1);
        expect(observed.sent.map(inner).some(frame => ['resume_slot', 'session_hello'].includes(String(frame?.type)))).toBe(false);
        expect((await world.cli('status')).active_workers).toBe(0);
        console.info({ maximum, rtt, scrolled, retries, snapshots: snapshots.size, fragments: [...parts.values()].map(indices => indices.length) });
      } finally { await reader.close(); }
    }
  } finally { await live.close(); await world.cleanup(); }
});
