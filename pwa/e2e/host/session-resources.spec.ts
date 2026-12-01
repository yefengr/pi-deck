import { expect, test } from "playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inner, observeWire, pairPage, prepareContext, startWorld } from "./fixture";

test("真实 PWA 上传并下载原件；扩展弹窗取消后会话仍可发送", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
  try {
    writeFileSync(join(world.agentDir, "extensions", "browser-fixture.ts"), `export default (pi) => {
      pi.registerCommand('fixture-dialog', { description: 'Isolated fixture', handler: async (_args, ctx) => {
        const selected = await ctx.ui.select('Synthetic choice', ['Only choice']);
        if (selected !== undefined) throw new Error('Expected no selection');
      } });
    };`);
    const project = await world.cli("project", "add", world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await page.getByRole("button", { name: `启动 ${project.name}`, exact: true }).click();
    await expect(page.locator('.pwa-console-row[data-state="ready"]')).toHaveCount(1);
    await page.getByRole("button", { name: /进入.*的会话/ }).click();
    const composer = page.getByPlaceholder("向 Pi 发送消息…");
    const send = page.getByRole("button", { name: "发送消息", exact: true });
    await expect(composer).toBeEnabled();
    await composer.fill("/fixture-dialog");
    await send.click();
    await expect(page.getByText("Pi Deck 暂不支持此扩展弹窗，已安全取消。", { exact: true })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(world.inputs).toHaveLength(0);

    const name = "deck-attachment-fixture.txt";
    const content = Buffer.from("附件原件字节\nDeck synthetic file\n");
    await expect.poll(() => wire.received.some((frame) => inner(frame)?.type === "attachment_capabilities")).toBe(true);
    await page.locator("input[type=file][multiple]").setInputFiles({ name, mimeType: "text/plain", buffer: content });
    await composer.fill("带附件的正式消息");
    await send.click();
    const card = page.locator(".pwa-message-list").getByRole("group", { name, exact: true });
    await expect(card).toBeVisible();
    await expect(page.locator(".pwa-message-list").getByText("local fixture", { exact: true })).toBeVisible();
    await card.getByRole("button", { name: `下载 ${name}`, exact: true }).click();
    const save = card.getByRole("link", { name: `保存 ${name}`, exact: true });
    await expect(save).toBeVisible();
    const [download] = await Promise.all([page.waitForEvent("download"), save.click()]);
    expect(download.suggestedFilename()).toBe(name);
    expect(readFileSync(await download.path())).toEqual(content);
    expect(world.inputs).toHaveLength(1);
    expect(world.inputs[0].text).toContain("带附件的正式消息");
  } finally { await context.close(); await world.cleanup(); }
});
