import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'playwright/test';
import { test, composer, inner, observeWire, pairPage, prepareContext, reply, sendMessage, startEmptyLiveSession, startWorld } from './fixture';

const MiB = 1024 * 1024;

test('W47 文件容量：19 + 1 达到 400 MiB，拒绝第 21 件后仍完整交接原 20 件', async ({ browser }) => {
  test.setTimeout(240_000);
  const world = await startWorld();
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const bytes = randomBytes(20 * MiB);
    const files = Array.from({ length: 20 }, (_, index) => {
      const name = `capacity-${index}.bin`;
      const path = join(world.project, name);
      bytes.writeUInt32LE(index);
      writeFileSync(path, bytes);
      return { path, name, sha256: createHash('sha256').update(bytes).digest('hex') };
    });
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    // 只保留帧头。不要为了测试把 400 MiB 原件又常驻一份在 Playwright 内存里。
    const push = wire.sent.push.bind(wire.sent);
    wire.sent.push = (...routes) => push(...routes.map(route => route.op === 'upload' ? { ...route, file: { ...inner(route), bytes: undefined } } : route));
    await pairPage(page, world, wire);
    const baseline = await startEmptyLiveSession(page, world, wire);
    const picker = page.locator('input[type="file"][multiple]');
    await picker.setInputFiles(files.slice(0, 19).map(file => file.path));
    await expect(page.locator('.pwa-attachment-tile')).toHaveCount(19);
    await picker.setInputFiles(files[19].path);
    await expect(page.locator('.pwa-attachment-tile')).toHaveCount(20);
    await picker.setInputFiles({ name: 'overflow.txt', mimeType: 'text/plain', buffer: Buffer.from([1]) });
    await expect(page.locator('.pwa-attachment-tile')).toHaveCount(20);
    await expect(page.getByText('overflow.txt', { exact: true })).toHaveCount(0);
    await composer(page).fill('完整交接二十件');
    await sendMessage(page).click();
    await expect.poll(() => world.inputs.length, { timeout: 180_000 }).toBe(baseline + 1);
    await expect(reply(page)).toBeVisible();
    const uploaded = wire.received.map(inner).filter(frame => frame?.type === 'attachment_state' && frame.status === 'complete');
    const byName = new Map(uploaded.map(frame => {
      const descriptor = frame!.attachment as { attachment_id: string; file_name: string; sha256: string; byte_length: number };
      return [descriptor.file_name, descriptor];
    }));
    expect(byName.size).toBe(20);
    const ids = files.map(({ name, sha256 }) => {
      expect(byName.get(name)).toMatchObject({ sha256, byte_length: 20 * MiB });
      return byName.get(name)!.attachment_id;
    });
    expect(wire.sent.map(inner).filter(frame => frame?.type === 'user_message' && frame.text === '完整交接二十件'))
      .toEqual([expect.objectContaining({ attachment_ids: ids })]);
    expect(wire.sent.filter(route => route.op === 'upload').reduce((sum, route) => sum + Number(inner(route)?.length), 0)).toBe(400 * MiB);
    expect(wire.received.map(inner).some(frame => frame?.type === 'reset')).toBe(false);
  } finally { await context.close(); await world.cleanup(); }
});
