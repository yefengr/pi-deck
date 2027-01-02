import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'playwright/test';
import { test, composer, desktopNavigation, observeWire, pairPage, prepareContext, resourceFrame, startLiveSession, startWorld } from './fixture';

test('W47 设置刷新：后台传输、待保存结果和草稿均须阻止刷新，处理完毕只刷新一次', async ({ browser }) => {
  const name = 'private-original.bin';
  const world = await startWorld({ modelToolCall: (_, n) => n === 1 ? { name: 'publish_file', args: { path: name } } : undefined });
  const context = await browser.newContext({ serviceWorkers: 'allow', acceptDownloads: true, viewport: { width: 1440, height: 900 } });
  try {
    const original = randomBytes(1024 * 1024 + 7);
    writeFileSync(join(world.project, name), original);
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    let held: (() => void) | undefined;
    const wire = await observeWire(page, world, { deliverFileOpened(deliver) { held = deliver; } });
    await pairPage(page, world, wire);
    if (!await page.evaluate(async () => { await navigator.serviceWorker.ready; return !!navigator.serviceWorker.controller; })) await page.reload();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await startLiveSession(page, wire, '交付原件以检查刷新保护');
    const card = page.getByRole('article', { name, exact: true });
    const settings = desktopNavigation(page).getByRole('button', { name: '打开设置', exact: true });
    const back = page.getByRole('button', { name: '返回工作区', exact: true });
    const update = page.getByRole('button', { name: '刷新应用', exact: true });
    const warning = page.getByText('请先处理传输、待保存文件和附件草稿，停止播放，并确认文字草稿已自动保存。', { exact: true });
    let loads = 0;
    let downloads = 0;
    page.on('load', () => loads++);
    page.on('download', () => downloads++);
    const returnToWorkspace = async () => {
      await back.click();
      await expect(page.locator('.pwa-settings-view')).toHaveCount(0);
    };
    const blocked = async () => {
      await settings.click();
      await expect(warning).toHaveCount(0);
      await update.click();
      await expect(warning).toBeVisible();
      await expect(page.getByText(name, { exact: true })).not.toBeVisible();
      expect(loads).toBe(0);
    };
    await card.getByRole('button', { name: '下载', exact: true }).click();
    await expect.poll(() => !!held).toBe(true);
    await blocked();
    held!();
    await expect.poll(() => wire.received.map(resourceFrame).some(frame => frame?.type === 'file_closed')).toBe(true);
    await returnToWorkspace();
    const save = card.locator('a[download]');
    expect(downloads).toBe(0);
    await expect(card).toContainText('原件已就绪，点击保存。');
    await expect(save).toBeVisible();
    await blocked();
    await returnToWorkspace();
    await expect(save).toBeVisible();
    expect(downloads).toBe(0);
    const [file] = await Promise.all([page.waitForEvent('download'), save.click()]);
    expect(readFileSync(await file.path()).equals(original)).toBe(true);
    expect(downloads).toBe(1);
    expect(wire.sent.map(resourceFrame).filter(frame => frame?.type === 'file_open')).toHaveLength(1);
    await page.evaluate(() => new Promise<void>(resolve => {
      void navigator.locks.request('pi-air-drafts', () => new Promise<void>(release => {
        window.addEventListener('fixture-release', () => release(), { once: true });
        resolve();
      }));
    }));
    const draft = '未发送的本地草稿';
    await composer(page).fill(draft);
    await blocked();
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-release')));
    await expect.poll(() => page.evaluate(() => localStorage.getItem('pi-air-drafts'))).toContain(draft);
    const before = wire.received.length;
    await Promise.all([page.waitForEvent('load'), update.click()]);
    await expect.poll(() => wire.received.slice(before).some(frame => frame.type === 'device_state' && frame.online === true)).toBe(true);
    if (await back.isVisible()) await returnToWorkspace();
    await expect(composer(page)).toHaveValue(draft);
    expect(loads).toBe(1);
    expect(downloads).toBe(1);
  } finally { await context.close(); await world.cleanup(); }
});
