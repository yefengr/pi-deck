import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from 'playwright/test';
import { FILE_BLOCK_BYTES } from '@pi-air/protocol/outer';
import { test, observeWire, pairPage, prepareContext, resourceFrame, startWorld, submitFirstMessage } from './fixture';

for (const mode of ['resume', 'replaced', 'expired'] as const) test(`W47 下载短断线与同长替换：${mode}`, async ({ browser }) => {
  const world = await startWorld({ modelReply: () => '[原件](payload.bin)' });
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  try {
    const file = join(world.project, 'payload.bin');
    const content = randomBytes(10 * FILE_BLOCK_BYTES + 13);
    writeFileSync(file, content);
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const downloads: string[] = [];
    page.on('download', item => downloads.push(item.suggestedFilename()));
    const resumeOffset = 2 * FILE_BLOCK_BYTES;
    let heldTransfer: string | undefined;
    let reconnectAt = 0;
    const wire = await observeWire(page, world, {
      beforeConnect: async () => { if (Date.now() < reconnectAt) await delay(reconnectAt - Date.now()); },
      deliverOutbound(route, send) {
        const frame = resourceFrame(route);
        if (frame?.type === 'read' && Number(frame.offset) >= resumeOffset) {
          // 断线时旧代理仍可能收到在途请求，只对新句柄放开后续区间。
          heldTransfer ??= String(frame.transfer_id);
          if (frame.transfer_id === heldTransfer) return;
        }
        send();
      },
    });
    await pairPage(page, world, wire);
    await submitFirstMessage(page, '下载断线测试');
    const source = page.locator('.pwa-file-reference-item').filter({ hasText: '原件' });
    await source.getByRole('button', { name: '下载', exact: true }).click();
    // 代理收到回包不等于页面已校验并消费，等卡片确认连续字节后再断开。
    await expect(source.getByRole('status')).toContainText(`${resumeOffset.toLocaleString('zh-CN')} /`);
    expect(wire.received.filter(route => route.op === 'data')).toHaveLength(2);
    const opens = () => wire.sent.map(resourceFrame).filter(frame => frame?.type === 'file_reference_open');
    const first = wire.received.map(resourceFrame).find(frame => frame?.type === 'file_opened')!;
    const reads = () => wire.sent.map(resourceFrame).filter(frame => frame?.type === 'read');
    expect(opens()).toHaveLength(1);
    await expect.poll(() => heldTransfer).toBe(first.transfer_id);
    expect(reads().map(frame => frame?.offset)).toEqual([0, FILE_BLOCK_BYTES]);
    if (mode === 'replaced') writeFileSync(file, randomBytes(content.length));
    reconnectAt = Date.now() + (mode === 'expired' ? 32_000 : 5_000);
    const saved = mode === 'resume' ? page.waitForEvent('download', { timeout: 35_000 }) : undefined;
    wire.disconnect();
    if (mode === 'expired') {
      await delay(34_000);
      await expect(source.getByRole('alert')).toBeVisible();
      expect(opens()).toHaveLength(1);
    } else {
      await expect.poll(() => opens().length, { timeout: 20_000 }).toBe(2);
      expect(opens()[1]).toMatchObject({ channel_id: opens()[0]!.channel_id, resume_anchor: first.resume_anchor });
      if (!saved) await expect(source.getByRole('alert')).toBeVisible();
    }
    if (saved) {
      const item = await saved;
      expect(createHash('sha256').update(readFileSync(await item.path())).digest('hex')).toBe(createHash('sha256').update(content).digest('hex'));
      const resumeRequest = opens()[1]!;
      const resumed = wire.received.map(resourceFrame).find(frame => frame?.type === 'file_opened' && frame.in_reply_to === resumeRequest.id)!;
      expect(resumed).toMatchObject({ transfer_id: expect.any(String), resume_anchor: first.resume_anchor, file_version: first.file_version });
      expect(resumed.transfer_id).not.toBe(first.transfer_id);
      const resumedReads = reads().filter(frame => frame?.transfer_id === resumed.transfer_id);
      expect(resumedReads[0]).toMatchObject({ offset: resumeOffset });
      expect(reads()).toHaveLength(2 + resumedReads.length);
      expect(downloads).toEqual(['payload.bin']);
    } else {
      expect(reads()).toHaveLength(2);
      expect(downloads).toEqual([]);
      await expect(source.locator('a[download]')).toHaveCount(0);
    }
  } finally { await context.close(); await world.cleanup(); }
});
