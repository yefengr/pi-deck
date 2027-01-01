import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, expect } from 'playwright/test';
import { inner, observeWire, pairPage, prepareContext, reply, startWorld, submitFirstMessage, test } from './fixture';

test('真实 Host：登录失败不投递，修复后手动重试，扩展可通过登录 PATH 操作本地页面', async ({ page, context }) => {
  const world = await startWorld();
  const home = world.world.HOME!;
  const profile = join(home, process.platform === 'darwin' ? '.zshrc' : '.bash_profile');
  const bin = join(home, 'bin');
  const isolated = await chromium.launchServer({ host: '127.0.0.1' });
  try {
    // 真实的浏览器命令仅安装在临时登录 PATH，不使用机器上的浏览器配置或外部站点。
    mkdirSync(bin);
    writeFileSync(join(bin, 'fixture-browser.mjs'), `#!${process.execPath}
      import { chromium } from ${JSON.stringify(import.meta.resolve('playwright'))};
      const browser = await chromium.connect(process.env.FIXTURE_BROWSER);
      try {
        const page = await browser.newPage();
        await page.setContent('<button onclick="this.textContent=42">run</button>');
        await page.getByRole('button').click();
        console.log(await page.getByRole('button').innerText());
      } finally { await browser.close(); }`, { mode: 0o700 });
    writeFileSync(join(world.agentDir, 'extensions', 'browser-fixture.ts'), `
      import { writeFileSync } from 'node:fs';
      export default pi => pi.on('session_start', async () => {
        const result = await pi.exec('fixture-browser.mjs', [], { timeout: 10000 });
        if (!result.code) writeFileSync('clicked', result.stdout.trim());
      });`);
    writeFileSync(profile, 'echo fixture-private-banner >&2; exit 1\n');
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online();
    await prepareContext(context, world);
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    const text = '检查本地工具';
    await submitFirstMessage(page, text);
    const timeline = page.locator('.pwa-message-list');
    await expect(timeline.getByText(/登录 Shell 初始化失败/)).toBeVisible();
    await expect(timeline.getByText(text, { exact: true })).toHaveCount(1);
    expect(world.inputs).toHaveLength(0);
    writeFileSync(profile, `export PATH="$HOME/bin:/usr/bin:/bin" FIXTURE_BROWSER='${isolated.wsEndpoint()}'\n`);
    await timeline.getByRole('button', { name: '重试发送', exact: true }).click();
    await expect(reply(page)).toBeVisible();
    expect(readFileSync(join(world.project, 'clicked'), 'utf8')).toBe('42');
    expect(world.inputs).toHaveLength(1);
    expect(wire.sent.map(inner).filter(frame => frame?.type === 'start_slot')).toHaveLength(2);
    expect(JSON.stringify(wire.received.map(inner))).not.toContain('fixture-private-banner');
  } finally {
    await isolated.close();
    await world.cleanup();
  }
});
